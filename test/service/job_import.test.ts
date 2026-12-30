import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import type { DaemonComponent, RunningDaemon, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { OwnershipRefusedError } from "../../src/daemon/ownership.ts";
import { STARTUP_REPORT_FILE } from "../../src/daemon/startup_report.ts";
import { submitInput, waitForSubmission } from "../../src/host/conversation_control.ts";
import { ImportRefusedError, importDatabase } from "../../src/host/database_import.ts";
import { createSeatedConversation } from "../../src/host/seating.ts";
import { JOB_TOOL_NAMES } from "../../src/jobs/job_model.ts";
import { JOB_SCHEMA_VERSION } from "../../src/jobs/job_store.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { startTimer, until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const OWNER_ONLY = 0o600;
const DATABASE_NAME = "the-intern.sqlite";
const SCRIPT_INPUT = "script";
const quietLogger = createLogger({ stream: { write: () => true } });
const webCaller: Caller = { actor: { kind: "team_member", wayIn: "web interface" } };

type Job = { id: string; number: string; leadConversation: string; related?: string[] };
type Instance = {
    env: HermeticEnv;
    daemon: RunningDaemon;
    invoke<T = unknown>(name: string, input: unknown): Promise<T>;
    /** Completes a new In progress job through its lead's complete tool, with an answer that attaches the file. */
    completeWithFile(file: { name: string; content: string }, answer: string): Promise<string>;
    stop(): Promise<void>;
};

async function newEnv(): Promise<HermeticEnv> {
    const env = await createHermeticEnv();
    return env;
}

async function startInstance(env: HermeticEnv): Promise<Instance> {
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    let scriptedCall: { name: string; arguments: Record<string, unknown> } | undefined;
    const answer: FauxResponseFactory = async (context) => {
        fake.appendResponses([answer]);
        const scripted = context.messages.some(
            (message) => message.role === "user" && JSON.stringify(message.content).includes(SCRIPT_INPUT),
        );
        const alreadyCalled = context.messages.some((message) => message.role === "toolResult");
        if (scripted && scriptedCall && !alreadyCalled) {
            return fauxAssistantMessage([fauxToolCall(scriptedCall.name, scriptedCall.arguments as never)], {
                stopReason: "toolUse",
            });
        }
        return fauxAssistantMessage("done");
    };
    fake.setResponses([answer]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    const agents = await createAgentsComponent({ logger: quietLogger });
    const jobs = await createJobsComponent({ agents, logger: quietLogger, turnEndRule: false });
    let captured: ServiceContext | undefined;
    const probe: DaemonComponent = {
        name: "probe",
        start: async (ctx) => {
            captured = ctx;
        },
    };
    const daemon = runTestDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: quietLogger,
        sections: agents.sections,
        components: [agents.component, jobs.component, probe],
        operations: [...agents.operations, ...jobs.operations],
        prepareModels: (runtime) => {
            const implementation = getApiProvider(fake.api);
            if (!implementation) throw new Error("the fake model's api is not registered");
            runtime.models.registerNativeProvider(
                createProvider({
                    id: provider,
                    auth: { apiKey: { name: "Fake", resolve: async () => ({ auth: {} }) } },
                    models: fake.models,
                    api: { stream: implementation.stream, streamSimple: implementation.streamSimple },
                }),
            );
            return runtime.models;
        },
    });
    await until("the daemon to become ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });
    return {
        env,
        daemon,
        invoke: <T>(name: string, input: unknown) => daemon.catalogue.invoke(name, input, webCaller) as Promise<T>,
        async completeWithFile(file, answerText) {
            const ctx = captured as ServiceContext;
            const workspace = await mkdtemp(join(tmpdir(), "bob-import-workspace-"));
            deferCleanup(() => rm(workspace, { recursive: true, force: true }));
            await writeFile(join(workspace, file.name), file.content);
            const { job } = await ctx.jobStore.insertJob({
                letter: "C",
                requestText: "renew the certificate",
                origin: { kind: "request", wayIn: "command line" },
                leadStart: {},
            });
            const daemonAuthor = { kind: "daemon" } as const;
            await ctx.jobStore.applyAction(job.id, "start", {}, daemonAuthor);
            await ctx.jobStore.updateFields(job.id, { definitionOfDone: "renewed" }, daemonAuthor);
            const seat = { ...agents.runtime().catalog.seatFor("bob"), tools: [...JOB_TOOL_NAMES], workspace };
            const { conversationId } = await createSeatedConversation(ctx.host, {
                scope: "job-import-test",
                key: job.id,
                job: { jobId: job.id, isLead: true, origin: { kind: "request", wayIn: "command line" }, depth: 0 },
                seat,
                actor: { kind: "team_member", wayIn: "command line" },
            });
            scriptedCall = {
                name: "complete_job",
                arguments: { justification: "renewed", answer: answerText, files: [file.name] },
            };
            const submission = await submitInput(ctx.host, conversationId, {
                content: SCRIPT_INPUT,
                requestId: "import-script",
                busyMode: "reject",
            });
            await waitForSubmission(ctx.host, submission.submissionId, WAIT_MS);
            scriptedCall = undefined;
            assert.equal((await ctx.jobStore.getJob(job.id)).status, "done");
            return job.id;
        },
        stop: async () => {
            await daemon.stop();
        },
    };
}

/** An instance with two jobs, a worklog entry and a Related link, exported to a file and stopped. */
async function exportedFile(): Promise<{ file: string; jobs: Job[]; leadEntries: number }> {
    const source = await startInstance(await newEnv());
    const first = await source.invoke<Job>("jobs.create", { text: "first" });
    const second = await source.invoke<Job>("jobs.create", { text: "second" });
    await source.invoke("jobs.worklog.add", { job: first.id, text: "a note" });
    await source.invoke("jobs.relate", { job: first.number, other: second.number });
    for (const job of [first, second]) {
        await until(
            "the lead to be idle",
            async () => {
                const info = await source.invoke<{ status: string }>("conversations.get", {
                    conversationId: job.leadConversation,
                });
                return info.status === "idle";
            },
            { timeoutMs: WAIT_MS },
        );
    }
    const file = join(source.env.root, "export.sqlite");
    const leadEntries = await entryCount(source, first.leadConversation);
    await source.invoke("jobs.export", { path: file });
    await source.stop();
    return { file, jobs: [first, second], leadEntries };
}

async function entryCount(instance: Instance, conversationId: string): Promise<number> {
    const page = await instance.invoke<{ entries: unknown[] }>("conversations.entries", { conversationId });
    return page.entries.length;
}

/** A minimal file that carries only the two schema version tables. */
function versionOnlyFile(path: string, versions: { job?: number; durable?: number }): string {
    const database = new DatabaseSync(path);
    if (versions.job !== undefined) {
        database.exec("CREATE TABLE intern_schema (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)");
        database.exec(`INSERT INTO intern_schema (id, version) VALUES (1, ${versions.job})`);
    }
    if (versions.durable !== undefined) {
        database.exec("CREATE TABLE durable_schema (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL)");
        database.exec(`INSERT INTO durable_schema (singleton, version) VALUES (1, ${versions.durable})`);
    }
    database.close();
    return path;
}

async function refusal(promise: Promise<unknown>): Promise<ImportRefusedError> {
    try {
        await promise;
    } catch (error) {
        assert.ok(error instanceof ImportRefusedError, `expected ImportRefusedError, got ${String(error)}`);
        return error;
    }
    throw new Error("the import was not refused");
}

async function snapshot(directory: string): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const name of (await readdir(directory)).sort()) {
        result[name] = (await readFile(join(directory, name))).toString("base64");
    }
    return result;
}

describe("the import step", () => {
    it("returns the answer and the kept file of a job from an export, as at completion", async () => {
        const content = "report at completion";
        const source = await startInstance(await newEnv());
        const jobId = await source.completeWithFile({ name: "report.pdf", content }, "The certificate is renewed.");
        const file = join(source.env.root, "export.sqlite");
        await source.invoke("jobs.export", { path: file });
        await source.stop();
        const target = await newEnv();

        await importDatabase({ components: COMPONENT_SCHEMAS, stateDir: target.stateDir, file });
        const instance = await startInstance(target);

        const shown = await instance.invoke<{ answer: { text: string; files: { path: string; size: number }[] } }>(
            "jobs.get",
            { job: jobId },
        );
        assert.equal(shown.answer.text, "The certificate is renewed.");
        assert.deepEqual(
            shown.answer.files.map((kept) => ({ path: kept.path.split("/").pop(), size: kept.size })),
            [{ path: "report.pdf", size: content.length }],
        );
        const read = await instance.invoke<{ name: string; size: number; content: AsyncIterable<Uint8Array> }>(
            "jobs.answer.read",
            { job: jobId, file: 1 },
        );
        const chunks: Uint8Array[] = [];
        for await (const chunk of read.content) chunks.push(chunk);
        assert.equal(read.name, "report.pdf");
        assert.equal(read.size, content.length);
        assert.equal(Buffer.concat(chunks).toString("utf8"), content);
    });

    it("restores every job of an export into a new instance and continues its counter", async () => {
        const { file, jobs, leadEntries } = await exportedFile();
        const target = await newEnv();

        await importDatabase({ components: COMPONENT_SCHEMAS, stateDir: target.stateDir, file });
        const instance = await startInstance(target);

        const listed = await instance.invoke<{ jobs: Job[] }>("jobs.list", {});
        const numbers = listed.jobs.map((job) => job.number).sort();
        assert.deepEqual(numbers, jobs.map((job) => job.number).sort());
        const [first, second] = jobs as [Job, Job];
        const restored = await instance.invoke<Job>("jobs.get", { job: first.number });
        assert.deepEqual(restored.related, [second.number]);
        const worklog = await instance.invoke<{ entries?: { text?: string }[] }>("jobs.worklog.list", {
            job: first.number,
        });
        assert.ok(JSON.stringify(worklog).includes("a note"));
        const history = await instance.invoke<{ entries?: unknown[] }>("jobs.history.list", { job: first.number });
        assert.ok((history.entries?.length ?? 0) >= 1);
        assert.equal(await entryCount(instance, first.leadConversation), leadEntries);
        assert.ok(leadEntries > 0);
        const next = await instance.invoke<Job>("jobs.create", { text: "third" });
        const letter = first.number.split("-")[0];
        assert.equal(next.number, `${letter}-3`);
    });

    it("migrates an imported version 2 file to the current version at its next start, with its jobs intact", async () => {
        const { file, jobs } = await exportedFile();
        const older = new DatabaseSync(file);
        older.exec("DROP TABLE intern_model_errors");
        older.exec("ALTER TABLE intern_jobs DROP COLUMN model_error");
        older.exec("DROP INDEX intern_jobs_by_mail_category");
        older.exec("ALTER TABLE intern_jobs DROP COLUMN mail_category");
        older.exec("ALTER TABLE intern_jobs DROP COLUMN hold");
        older.exec("DROP TABLE intern_component_schema");
        older.exec("DROP TABLE IF EXISTS intern_mail_intake");
        older.exec("DROP TABLE IF EXISTS intern_mail_messages");
        older.exec("DROP TABLE IF EXISTS intern_mail_thread");
        older.exec("DROP TABLE IF EXISTS intern_mail_outbox");
        older.exec("DROP INDEX intern_jobs_by_mail_account");
        older.exec("ALTER TABLE intern_jobs DROP COLUMN mail_account");
        older.exec("ALTER TABLE intern_jobs DROP COLUMN mail_message");
        older.exec("ALTER TABLE intern_jobs DROP COLUMN request_mark");
        older.exec("DROP TABLE intern_job_changes");
        older.exec("DROP TABLE intern_job_keys");
        older.exec("DROP INDEX intern_jobs_by_schedule_instant");
        older.exec("DROP INDEX intern_jobs_by_schedule");
        older.exec("DROP TABLE IF EXISTS intern_schedules_skips");
        older.exec("ALTER TABLE intern_jobs DROP COLUMN schedule_entry");
        older.exec("ALTER TABLE intern_jobs DROP COLUMN schedule_fired_at");
        older.exec("DROP INDEX intern_jobs_by_front_desk");
        older.exec("DROP TABLE intern_answer_chunks");
        older.exec("DROP TABLE intern_answer_files");
        older.exec("ALTER TABLE intern_jobs DROP COLUMN answer_text");
        older.exec("UPDATE intern_schema SET version = 2");
        older.close();
        const target = await newEnv();

        await importDatabase({ components: COMPONENT_SCHEMAS, stateDir: target.stateDir, file });
        const instance = await startInstance(target);

        const listed = await instance.invoke<{ jobs: Job[] }>("jobs.list", {});
        assert.deepEqual(listed.jobs.map((job) => job.number).sort(), jobs.map((job) => job.number).sort());
        await instance.stop();
        const migrated = new DatabaseSync(join(target.stateDir, DATABASE_NAME), { readOnly: true });
        const row = migrated.prepare("SELECT version FROM intern_schema WHERE id = 1").get() as { version: number };
        migrated.close();
        assert.equal(row.version, JOB_SCHEMA_VERSION);
    });

    it("creates the imported database owner-only and leaves nothing else behind", async () => {
        const { file } = await exportedFile();
        const target = await newEnv();

        await importDatabase({ components: COMPONENT_SCHEMAS, stateDir: target.stateDir, file });

        assert.equal((await stat(join(target.stateDir, DATABASE_NAME))).mode & 0o777, OWNER_ONLY);
        assert.deepEqual(await readdir(target.stateDir), [DATABASE_NAME]);
    });

    it("creates the database owner-only from a file that others can read", async () => {
        const target = await newEnv();
        const file = versionOnlyFile(join(target.root, "export.sqlite"), { job: 1, durable: 1 });
        await chmod(file, 0o644);

        await importDatabase({ components: COMPONENT_SCHEMAS, stateDir: target.stateDir, file });

        assert.equal((await stat(join(target.stateDir, DATABASE_NAME))).mode & 0o777, OWNER_ONLY);
    });

    it("opens a WAL-mode export without leaving files next to it", async () => {
        const { file } = await exportedFile();
        const folder = join(file, "..");
        const before = (await readdir(folder)).sort();

        await importDatabase({ components: COMPONENT_SCHEMAS, stateDir: (await newEnv()).stateDir, file });

        assert.deepEqual((await readdir(folder)).sort(), before);
    });

    it("refuses when the state directory holds a database file", async () => {
        const target = await newEnv();
        const database = join(target.stateDir, DATABASE_NAME);
        await writeFile(database, "existing", { mode: OWNER_ONLY });
        const file = versionOnlyFile(join(target.root, "export.sqlite"), { job: 1, durable: 1 });
        const before = await snapshot(target.stateDir);

        const error = await refusal(importDatabase({ components: COMPONENT_SCHEMAS, stateDir: target.stateDir, file }));

        assert.match(error.message, /holds a database file/);
        assert.deepEqual(await snapshot(target.stateDir), before);
    });

    for (const suffix of ["-wal", "-shm"]) {
        it(`refuses when only a ${suffix} file is left`, async () => {
            const target = await newEnv();
            await writeFile(join(target.stateDir, `${DATABASE_NAME}${suffix}`), "leftover", { mode: OWNER_ONLY });
            const file = versionOnlyFile(join(target.root, "export.sqlite"), { job: 1, durable: 1 });
            const before = await snapshot(target.stateDir);

            const error = await refusal(
                importDatabase({ components: COMPONENT_SCHEMAS, stateDir: target.stateDir, file }),
            );

            assert.match(error.message, new RegExp(`${DATABASE_NAME}${suffix}`));
            assert.deepEqual(await snapshot(target.stateDir), before);
        });
    }

    it("refuses while a daemon runs and changes nothing", async () => {
        const running = await startInstance(await newEnv());
        const file = versionOnlyFile(join(running.env.root, "export.sqlite"), { job: 1, durable: 1 });

        const error = await refusal(
            importDatabase({ components: COMPONENT_SCHEMAS, stateDir: running.env.stateDir, file }),
        );

        assert.match(error.message, /running daemon/);
        assert.ok(error.cause instanceof OwnershipRefusedError);
        assert.equal(running.daemon.phase(), "ready");
    });

    it("refuses a newer job schema naming both versions and changes nothing", async () => {
        const target = await newEnv();
        const newer = JOB_SCHEMA_VERSION + 1;
        const file = versionOnlyFile(join(target.root, "export.sqlite"), { job: newer, durable: 1 });
        const before = await snapshot(target.stateDir);

        const error = await refusal(importDatabase({ components: COMPONENT_SCHEMAS, stateDir: target.stateDir, file }));

        assert.match(error.message, /job schema/);
        assert.ok(error.message.includes(`version ${newer}`));
        assert.ok(error.message.includes(`version ${JOB_SCHEMA_VERSION}`));
        assert.deepEqual(await snapshot(target.stateDir), before);
    });

    it("refuses a newer pi-durable schema naming both versions and changes nothing", async () => {
        const target = await newEnv();
        const newer = CURRENT_SQLITE_SCHEMA_VERSION + 1;
        const file = versionOnlyFile(join(target.root, "export.sqlite"), { job: 1, durable: newer });
        const before = await snapshot(target.stateDir);

        const error = await refusal(importDatabase({ components: COMPONENT_SCHEMAS, stateDir: target.stateDir, file }));

        assert.match(error.message, /pi-durable schema/);
        assert.ok(error.message.includes(`version ${newer}`));
        assert.ok(error.message.includes(`version ${CURRENT_SQLITE_SCHEMA_VERSION}`));
        assert.deepEqual(await snapshot(target.stateDir), before);
    });

    it("refuses a file that is missing or is not a database and changes nothing", async () => {
        const target = await newEnv();
        const notDatabase = join(target.root, "plain.txt");
        await writeFile(notDatabase, "this is not a database file at all, just text");
        const before = await snapshot(target.stateDir);

        const missing = await refusal(
            importDatabase({
                components: COMPONENT_SCHEMAS,
                stateDir: target.stateDir,
                file: join(target.root, "nope"),
            }),
        );
        const plain = await refusal(
            importDatabase({ components: COMPONENT_SCHEMAS, stateDir: target.stateDir, file: notDatabase }),
        );

        assert.match(missing.message, /nope/);
        assert.match(plain.message, /not a SQLite database/);
        assert.deepEqual(await snapshot(target.stateDir), before);
    });

    it("refuses when the state directory does not exist", async () => {
        const target = await newEnv();
        const file = versionOnlyFile(join(target.root, "export.sqlite"), { job: 1, durable: 1 });

        const error = await refusal(
            importDatabase({ components: COMPONENT_SCHEMAS, stateDir: join(target.root, "absent"), file }),
        );

        assert.match(error.message, /state directory .* does not exist/);
    });

    it("holds the single-owner lock while it runs, so a daemon started meanwhile is refused", async () => {
        const target = await newEnv();
        const file = versionOnlyFile(join(target.root, "export.sqlite"), { job: 1, durable: 1 });
        const lines: string[] = [];
        let meanwhile: number | undefined;
        // A daemon that wrongly starts is stopped when the test ends, and the wait for its exit ends at the deadline.
        const deadline = (_daemon: RunningDaemon) =>
            new Promise<undefined>((resolve) => {
                startTimer(() => resolve(undefined), WAIT_MS, { unref: true });
            });

        await importDatabase(
            { components: COMPONENT_SCHEMAS, stateDir: target.stateDir, file },
            {
                whileOwned: async () => {
                    const daemon = runTestDaemon({
                        flags: {
                            configDir: target.configDir,
                            stateDir: target.stateDir,
                            dataDir: target.dataDir,
                            runtimeDir: target.runtimeDir,
                        },
                        env: target.env,
                        homeDir: target.root,
                        logger: createLogger({
                            stream: {
                                write: (line: string) => {
                                    lines.push(line);
                                    return true;
                                },
                            },
                        }),
                    });
                    meanwhile = await Promise.race([daemon.exited, deadline(daemon)]);
                },
            },
        );

        assert.equal(meanwhile, 1);
        assert.ok(lines.some((line) => /step=3/.test(line) && line.includes(`pid ${process.pid}`)));
        assert.deepEqual((await readdir(target.stateDir)).sort(), [
            "pi-agent",
            "secrets",
            STARTUP_REPORT_FILE,
            DATABASE_NAME,
        ]);
    });

    it("releases the lock after a refusal", async () => {
        const target = await newEnv();
        const file = versionOnlyFile(join(target.root, "export.sqlite"), { job: JOB_SCHEMA_VERSION + 1 });
        await refusal(importDatabase({ components: COMPONENT_SCHEMAS, stateDir: target.stateDir, file }));

        assert.deepEqual(await readdir(target.stateDir), []);
    });
});

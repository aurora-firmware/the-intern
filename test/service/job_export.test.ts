import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { DaemonComponent, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { submitInput, waitForSubmission } from "../../src/host/conversation_control.ts";
import { backupDatabase, DatabaseInUseError } from "../../src/host/database_copy.ts";
import { type HostDatabase, hostDatabase, openHostDatabase } from "../../src/host/harness_host.ts";
import { createSeatedConversation } from "../../src/host/seating.ts";
import { steerConversation } from "../../src/host/steering.ts";
import { JOB_TOOL_NAMES } from "../../src/jobs/job_model.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { type Caller, ServiceError } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { pause, until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const OWNER_ONLY = 0o600;
const SCRIPT_INPUT = "script";
const quietLogger = createLogger({ stream: { write: () => true } });
const webCaller: Caller = { actor: { kind: "team_member", wayIn: "web interface" } };

type CreatedJob = { id: string; number: string; leadConversation: string };
type Started = {
    env: HermeticEnv;
    ctx: ServiceContext;
    /** Holds every model call from now on until `release` is called. */
    hold(): { release(): void; started: Promise<void> };
    create(): Promise<CreatedJob>;
    invoke<T = unknown>(name: string, input: unknown): Promise<T>;
    /** Completes a new In progress job through its lead's complete tool, with an answer that attaches the file. */
    completeWithFile(file: { name: string; content: string }, answer: string): Promise<string>;
};

async function start(): Promise<Started> {
    const env = await createHermeticEnv();
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    let gate: { open: Promise<void>; entered(): void } | undefined;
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
        if (gate) {
            gate.entered();
            await gate.open;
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
    const ctx = captured as ServiceContext;
    const invoke = <T>(name: string, input: unknown) => daemon.catalogue.invoke(name, input, webCaller) as Promise<T>;
    return {
        env,
        ctx,
        hold() {
            const entered = Promise.withResolvers<void>();
            const open = Promise.withResolvers<void>();
            gate = { open: open.promise, entered: entered.resolve };
            return {
                release() {
                    gate = undefined;
                    open.resolve();
                },
                started: entered.promise,
            };
        },
        async create() {
            const job = await invoke<CreatedJob>("jobs.create", { text: "do it" });
            await until("idle", async () => (await ctx.host.conversationInfo(job.leadConversation))?.busy === false, {
                timeoutMs: WAIT_MS,
            });
            return job;
        },
        invoke,
        async completeWithFile(file, answerText) {
            const workspace = await mkdtemp(join(tmpdir(), "bob-export-workspace-"));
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
                scope: "job-export-test",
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
                requestId: "export-script",
                busyMode: "reject",
            });
            await waitForSubmission(ctx.host, submission.submissionId, WAIT_MS);
            scriptedCall = undefined;
            assert.equal((await ctx.jobStore.getJob(job.id)).status, "done");
            return job.id;
        },
    };
}

async function rowCounts(database: HostDatabase): Promise<Record<string, number>> {
    const tables = await database.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    const counts: Record<string, number> = {};
    for (const { name } of tables) {
        const row = await database.get<{ n: number }>(`SELECT count(*) AS n FROM "${name}"`);
        counts[name] = row?.n ?? 0;
    }
    return counts;
}

async function namesStarting(directory: string, prefix: string): Promise<string[]> {
    return (await readdir(directory)).filter((name) => name.startsWith(prefix));
}

async function assertInvalidPath(promise: Promise<unknown>): Promise<void> {
    await assert.rejects(promise, (error) => {
        assert.ok(error instanceof ServiceError);
        assert.equal(error.code, "invalid_input");
        assert.match(error.message, /\bpath\b/);
        return true;
    });
}

describe("jobs.export", () => {
    it("copies the whole database owner-only while a run goes on", async () => {
        const started = await start();
        const first = await started.create();
        await started.create();
        await started.invoke("jobs.worklog.add", { job: first.id, text: "a note" });
        const target = join(started.env.root, "backup.sqlite");
        const held = started.hold();
        await steerConversation(started.ctx.host, first.leadConversation, {
            content: "carry on",
            mode: "followUp",
            actor: { kind: "team_member", wayIn: "web interface" },
            requestId: "export-test-1",
        });
        await held.started;
        assert.equal((await started.ctx.host.conversationInfo(first.leadConversation))?.busy, true);
        const before = await rowCounts(hostDatabase(started.ctx.host));

        const result = await started.invoke<{ path: string; size: number }>("jobs.export", { path: target });

        assert.equal(result.path, target);
        assert.equal(result.size, (await stat(target)).size);
        assert.equal((await stat(target)).mode & 0o777, OWNER_ONLY);
        assert.deepEqual(await namesStarting(started.env.root, "backup"), ["backup.sqlite"]);
        held.release();
        await until(
            "the held run to finish",
            async () => (await started.ctx.host.conversationInfo(first.leadConversation))?.busy === false,
            { timeoutMs: WAIT_MS },
        );
        const copy = await openHostDatabase(target);
        const after = await rowCounts(copy);
        await copy.close();
        assert.deepEqual(Object.keys(after), Object.keys(before));
        for (const [table, count] of Object.entries(before)) {
            assert.ok((after[table] ?? 0) >= count, `${table} has ${after[table]} rows, expected at least ${count}`);
        }
        assert.equal(after.intern_jobs, 2);
        assert.ok((after.intern_worklog ?? 0) >= 1);
        assert.ok((after.intern_history ?? 0) >= 2);
    });

    it("waits for a transaction in progress and copies nothing it didn't commit", async () => {
        const started = await start();
        const database = hostDatabase(started.ctx.host);
        await database.exec("CREATE TABLE intern_probe (name TEXT NOT NULL)");
        const finish = Promise.withResolvers<void>();
        const transaction = database.transaction(async (tx) => {
            await tx.run("INSERT INTO intern_probe (name) VALUES (?)", "never committed");
            await finish.promise;
            throw new Error("roll back");
        });
        transaction.catch(() => {});
        const target = join(started.env.root, "waited.sqlite");
        const exporting = started.invoke<{ size: number }>("jobs.export", { path: target });
        await pause(150, "the export waits for the open transaction, and nothing shows that it is waiting");
        await assert.rejects(stat(target), { code: "ENOENT" });
        finish.resolve();
        await assert.rejects(transaction, /roll back/);

        const result = await exporting;

        assert.equal(result.size, (await stat(target)).size);
        const copy = await openHostDatabase(target);
        assert.deepEqual(await copy.all("SELECT name FROM intern_probe"), []);
        await copy.close();
        assert.deepEqual(await namesStarting(started.env.root, ".waited"), []);
    });

    it("gives up with an error and leaves nothing behind when a transaction outlasts the attempts", async () => {
        const started = await start();
        const finish = Promise.withResolvers<void>();
        const transaction = hostDatabase(started.ctx.host).transaction(() => finish.promise);
        const target = join(started.env.root, "gave_up.sqlite");

        await assert.rejects(
            backupDatabase(started.ctx.host, target, { attempts: 3, retryDelayMs: 1 }),
            DatabaseInUseError,
        );

        finish.resolve();
        await transaction;
        assert.deepEqual(await namesStarting(started.env.root, "gave_up"), []);
        assert.deepEqual(await namesStarting(started.env.root, ".gave_up"), []);
    });

    it("fails with busy, saying the database is in use, when a transaction outlasts the wait", async () => {
        const started = await start();
        const finish = Promise.withResolvers<void>();
        const transaction = hostDatabase(started.ctx.host).transaction(() => finish.promise);
        const target = join(started.env.root, "busy.sqlite");

        await assert.rejects(started.invoke("jobs.export", { path: target }), (error) => {
            assert.ok(error instanceof ServiceError);
            assert.equal(error.code, "busy");
            assert.match(error.message, /in use/);
            return true;
        });

        finish.resolve();
        await transaction;
        assert.deepEqual(await namesStarting(started.env.root, "busy"), []);
        assert.deepEqual(await namesStarting(started.env.root, ".busy"), []);
    });

    it("copies only what was committed when a transaction opens between the check and the copy", async () => {
        const started = await start();
        const database = hostDatabase(started.ctx.host);
        await database.exec("CREATE TABLE intern_probe (name TEXT NOT NULL)");
        const finish = Promise.withResolvers<void>();
        const opened = Promise.withResolvers<void>();
        let transaction: Promise<void> | undefined;
        const target = join(started.env.root, "raced.sqlite");

        const copying = backupDatabase(started.ctx.host, target, {
            afterCheck: async () => {
                transaction = database.transaction(async (tx) => {
                    await tx.run("INSERT INTO intern_probe (name) VALUES (?)", "never committed");
                    opened.resolve();
                    await finish.promise;
                    throw new Error("roll back");
                });
                transaction.catch(() => {});
                await opened.promise;
            },
        });
        await opened.promise;
        await pause(150, "the copy waits for the open transaction, and nothing shows that it is waiting");
        await assert.rejects(stat(target), { code: "ENOENT" });
        finish.resolve();
        await assert.rejects(async () => transaction, /roll back/);
        await copying;

        const copy = await openHostDatabase(target);
        assert.deepEqual(await copy.all("SELECT name FROM intern_probe"), []);
        await copy.close();
        assert.deepEqual(await namesStarting(started.env.root, ".raced"), []);
    });

    it("refuses a relative path, naming path, and writes nothing", async () => {
        const started = await start();
        await assertInvalidPath(started.invoke("jobs.export", { path: "export_relative.sqlite" }));
        assert.deepEqual(await namesStarting(process.cwd(), "export_relative"), []);
    });

    it("refuses an existing file, naming path, and leaves it as it was", async () => {
        const started = await start();
        const target = join(started.env.root, "taken.sqlite");
        await writeFile(target, "keep me");
        await assertInvalidPath(started.invoke("jobs.export", { path: target }));
        assert.equal((await stat(target)).size, "keep me".length);
        assert.deepEqual(await namesStarting(started.env.root, "taken"), ["taken.sqlite"]);
    });

    it("refuses a path whose folder doesn't exist, naming path", async () => {
        const started = await start();
        const target = join(started.env.root, "absent", "backup.sqlite");
        await assertInvalidPath(started.invoke("jobs.export", { path: target }));
        assert.deepEqual(await namesStarting(started.env.root, "absent"), []);
    });

    it("writes a file that holds the answer's text and its kept file, as at completion", async () => {
        const started = await start();
        const content = "report at completion";
        const jobId = await started.completeWithFile({ name: "report.pdf", content }, "The certificate is renewed.");
        const target = join(started.env.root, "with_answer.sqlite");

        await started.invoke("jobs.export", { path: target });

        const copy = await openHostDatabase(target);
        const job = await copy.get<{ answer_text: string }>("SELECT answer_text FROM intern_jobs WHERE id = ?", jobId);
        const files = await copy.all<{ id: string; path: string; size: number }>(
            "SELECT id, path, size FROM intern_answer_files WHERE job = ? AND position IS NOT NULL",
            jobId,
        );
        const chunks = await copy.all<{ bytes: Uint8Array }>(
            "SELECT bytes FROM intern_answer_chunks WHERE file = ? ORDER BY seq",
            files[0]?.id,
        );
        await copy.close();
        assert.equal(job?.answer_text, "The certificate is renewed.");
        assert.equal(files.length, 1);
        assert.equal(files[0]?.size, content.length);
        assert.equal(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.bytes))).toString("utf8"), content);
    });
});

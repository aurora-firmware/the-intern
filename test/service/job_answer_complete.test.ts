/**
 * The answer and attached files of `complete_job` (S-004 REQ-013 AC-013.4, REQ-025 AC-025.2): the lead's complete
 * tool requires an answer for every job, keeps a copy of each attached file, and leaves the job In progress, with no
 * answer and no staged row, when a path can't be kept. Run on the fake model.
 */
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
    type FauxProviderRegistration,
    type FauxResponseFactory,
    fauxAssistantMessage,
    fauxToolCall,
} from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { type DaemonComponent, type RunningDaemon, runDaemon, type ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { submitInput, waitForSubmission } from "../../src/host/conversation_control.ts";
import { createSeatedConversation } from "../../src/host/seating.ts";
import { JOB_TOOL_NAMES, type Letter } from "../../src/jobs/job_model.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { type MailDecision, type MailPolicy, setMailPolicy } from "../../src/jobs/mail_policy.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(20_000);
const POLL_MS = 10;
const SCRIPT_INPUT = "script";
const quietLogger = createLogger({ stream: { write: () => true } });
const LEAD_ANSWER = "The certificate is renewed.";

const envs: HermeticEnv[] = [];
const daemons: RunningDaemon[] = [];
const fakes: FauxProviderRegistration[] = [];
const folders: string[] = [];

afterEach(async () => {
    for (const daemon of daemons.splice(0)) await daemon.stop();
    for (const fake of fakes.splice(0)) fake.unregister();
    for (const env of envs.splice(0)) await env.dispose();
    for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

type Call = { name: string; arguments: Record<string, unknown> };
type ToolResultSeen = { text: string; isError: boolean };
type ModelContext = Parameters<FauxResponseFactory>[0];

const textOf = (content: unknown): string =>
    typeof content === "string"
        ? content
        : (content as { type: string; text?: string }[]).map((block) => block.text ?? "").join("");

const toolResultsOf = (context: ModelContext): ToolResultSeen[] =>
    context.messages.flatMap((message) =>
        message.role === "toolResult" ? [{ text: textOf(message.content), isError: message.isError }] : [],
    );

// Only the conversation a test drives follows the script; the lead conversations that jobs start answer "done".
const isScripted = (context: ModelContext): boolean =>
    context.messages.some((message) => message.role === "user" && textOf(message.content) === SCRIPT_INPUT);

async function start() {
    const env = await createHermeticEnv();
    envs.push(env);
    const workspace = await mkdtemp(join(tmpdir(), "bob-answer-workspace-"));
    folders.push(workspace);
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    let script: Call[] = [];
    let lastResults: ToolResultSeen[] = [];
    let step = 0;
    const respond: FauxResponseFactory = async (context) => {
        fake.appendResponses([respond]);
        if (!isScripted(context)) return fauxAssistantMessage("done");
        const seen = toolResultsOf(context);
        lastResults = seen.slice(seen.length - step);
        const next = script[step];
        step += 1;
        if (next === undefined) return fauxAssistantMessage("finished");
        return fauxAssistantMessage([fauxToolCall(next.name, next.arguments as never)], { stopReason: "toolUse" });
    };
    fake.setResponses([respond]);
    fakes.push(fake);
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
    const daemon = runDaemon({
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
    daemons.push(daemon);
    const deadline = Date.now() + WAIT_MS;
    while (daemon.phase() !== "ready") {
        if (Date.now() > deadline) throw new Error("the daemon did not become ready");
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    const ctx = captured as ServiceContext;
    let turn = 0;
    return {
        ctx,
        workspace,
        invoke: (name: string, input: unknown) =>
            daemon.catalogue.invoke(name, input, { actor: { kind: "team_member", wayIn: "command line" } }),
        // An In progress job of the letter, with a definition of done and a lead conversation seated in `workspace`.
        async leadOf(letter: Letter): Promise<{ jobId: string; lead: string }> {
            const { job } = await ctx.jobStore.insertJob({
                letter,
                requestText: "renew the certificate",
                origin: { kind: "request", wayIn: "command line" },
                leadStart: {},
            });
            const daemonAuthor = { kind: "daemon" } as const;
            await ctx.jobStore.applyAction(job.id, "start", {}, daemonAuthor);
            await ctx.jobStore.updateFields(job.id, { definitionOfDone: "renewed" }, daemonAuthor);
            const seat = { ...agents.runtime().catalog.seatFor("gp"), tools: [...JOB_TOOL_NAMES], workspace };
            const { conversationId } = await createSeatedConversation(ctx.host, {
                scope: "job-answer-complete-test",
                key: job.id,
                job: {
                    jobId: job.id,
                    isLead: true,
                    origin: { kind: "request", wayIn: "command line" },
                    depth: 0,
                },
                seat,
                actor: { kind: "team_member", wayIn: "command line" },
            });
            return { jobId: job.id, lead: conversationId };
        },
        async run(conversationId: string, calls: Call[]): Promise<ToolResultSeen[]> {
            script = calls;
            step = 0;
            turn += 1;
            const submission = await submitInput(ctx.host, conversationId, {
                content: SCRIPT_INPUT,
                requestId: `script-${turn}`,
                busyMode: "reject",
            });
            await waitForSubmission(ctx.host, submission.submissionId, WAIT_MS);
            return lastResults;
        },
    };
}

type Started = Awaited<ReturnType<typeof start>>;

const complete = (args: Record<string, unknown>): Call[] => [
    { name: "complete_job", arguments: { justification: "renewed", ...args } },
];

// Removing the rows that have no position reports how many there were.
const stagedRows = (started: Started): Promise<number> => started.ctx.jobStore.removeUnlinkedAnswerFiles();

async function readAll(started: Started, jobId: string, position: number): Promise<string> {
    const read = await started.ctx.jobStore.readAnswerFile(jobId, position);
    const chunks: Uint8Array[] = [];
    for await (const chunk of read.content) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
}

describe("complete_job with an answer", () => {
    for (const letter of ["C", "S", "A", "E"] as const) {
        it(`refuses a justification with no answer for a ${letter} job, naming the answer, and the job stays In progress`, async () => {
            const started = await start();
            const { jobId, lead } = await started.leadOf(letter);

            const results = await started.run(lead, complete({}));

            assert.equal(results[0]?.isError, true, results[0]?.text);
            assert.match(results[0]?.text ?? "", /answer/);
            const job = await started.ctx.jobStore.getJob(jobId);
            assert.equal(job.status, "in_progress");
            assert.equal(job.answer, undefined);
        });
    }

    it("refuses a blank answer and the job stays In progress", async () => {
        const started = await start();
        const { jobId, lead } = await started.leadOf("C");

        const results = await started.run(lead, complete({ answer: "  \n" }));

        assert.equal(results[0]?.isError, true);
        assert.match(results[0]?.text ?? "", /answer/);
        assert.equal((await started.ctx.jobStore.getJob(jobId)).status, "in_progress");
    });

    for (const letter of ["C", "S", "A", "E"] as const) {
        it(`completes a ${letter} job and jobs.get returns the answer apart from the justification`, async () => {
            const started = await start();
            const { jobId, lead } = await started.leadOf(letter);

            await started.run(lead, complete({ answer: LEAD_ANSWER }));

            const shown = (await started.invoke("jobs.get", { job: jobId })) as {
                status: string;
                resolution: { justification: string };
                answer: { text: string; files: unknown[] };
            };
            assert.equal(shown.status, "done");
            assert.equal(shown.resolution.justification, "renewed");
            assert.deepEqual(shown.answer, { text: LEAD_ANSWER, files: [] });
        });
    }

    it("keeps a copy of a file given by a relative path and one by an absolute path, in the order given", async () => {
        const started = await start();
        const { jobId, lead } = await started.leadOf("C");
        await mkdir(join(started.workspace, "out"));
        await writeFile(join(started.workspace, "out", "report.txt"), "relative content");
        const absolute = join(started.workspace, "elsewhere.bin");
        await writeFile(absolute, "absolute content");

        await started.run(lead, complete({ answer: LEAD_ANSWER, files: ["out/report.txt", absolute] }));

        const job = await started.ctx.jobStore.getJob(jobId);
        assert.deepEqual(job.answer?.files, [
            { path: join(started.workspace, "out", "report.txt"), size: "relative content".length },
            { path: absolute, size: "absolute content".length },
        ]);
        assert.equal(await readAll(started, jobId, 1), "relative content");
        assert.equal(await readAll(started, jobId, 2), "absolute content");
    });

    it("keeps a file larger than one chunk whole", async () => {
        const started = await start();
        const { jobId, lead } = await started.leadOf("C");
        const content = Buffer.alloc(1024 * 1024 * 2 + 5, "x");
        await writeFile(join(started.workspace, "big.bin"), content);

        await started.run(lead, complete({ answer: LEAD_ANSWER, files: ["big.bin"] }));

        const job = await started.ctx.jobStore.getJob(jobId);
        assert.equal(job.answer?.files[0]?.size, content.length);
        assert.equal((await readAll(started, jobId, 1)).length, content.length);
    });

    it("names a missing path, keeps the job In progress with no answer and leaves no staged row", async () => {
        const started = await start();
        const { jobId, lead } = await started.leadOf("C");
        await writeFile(join(started.workspace, "first.txt"), "first");

        const results = await started.run(lead, complete({ answer: LEAD_ANSWER, files: ["first.txt", "missing.txt"] }));

        assert.equal(results[0]?.isError, true);
        assert.ok(results[0]?.text.includes(join(started.workspace, "missing.txt")), results[0]?.text);
        const job = await started.ctx.jobStore.getJob(jobId);
        assert.equal(job.status, "in_progress");
        assert.equal(job.answer, undefined);
        assert.equal(await stagedRows(started), 0);
    });

    it("names a folder, keeps the job In progress with no answer and leaves no staged row", async () => {
        const started = await start();
        const { jobId, lead } = await started.leadOf("C");
        await mkdir(join(started.workspace, "folder"));

        const results = await started.run(lead, complete({ answer: LEAD_ANSWER, files: ["folder"] }));

        assert.equal(results[0]?.isError, true);
        assert.ok(results[0]?.text.includes(join(started.workspace, "folder")), results[0]?.text);
        const job = await started.ctx.jobStore.getJob(jobId);
        assert.equal(job.status, "in_progress");
        assert.equal(job.answer, undefined);
        assert.equal(await stagedRows(started), 0);
    });

    it("refuses a path that is a link to nothing and keeps the job In progress", async () => {
        const started = await start();
        const { jobId, lead } = await started.leadOf("C");
        await symlink(join(started.workspace, "nowhere"), join(started.workspace, "dangling"));

        const results = await started.run(lead, complete({ answer: LEAD_ANSWER, files: ["dangling"] }));

        assert.equal(results[0]?.isError, true);
        assert.equal((await started.ctx.jobStore.getJob(jobId)).status, "in_progress");
    });
});

describe("complete_job when a file can't be kept", () => {
    // A file mode of 0 passes the regular file check and fails the read; the owner of a file reads it whatever its mode.
    it("names a file that can't be read, keeps the job In progress and leaves no staged row", {
        skip: process.getuid?.() === 0,
    }, async () => {
        const started = await start();
        const { jobId, lead } = await started.leadOf("C");
        const locked = join(started.workspace, "locked.txt");
        await writeFile(locked, "secret");
        await chmod(locked, 0);

        const results = await started.run(lead, complete({ answer: LEAD_ANSWER, files: ["locked.txt"] }));

        assert.equal(results[0]?.isError, true);
        assert.ok(results[0]?.text.includes(locked), results[0]?.text);
        const job = await started.ctx.jobStore.getJob(jobId);
        assert.equal(job.status, "in_progress");
        assert.equal(job.answer, undefined);
        assert.equal(await stagedRows(started), 0);
    });

    it("does not report a file as unreadable when the job store fails while keeping it", async () => {
        const started = await start();
        const { jobId, lead } = await started.leadOf("C");
        await writeFile(join(started.workspace, "report.txt"), "content");
        started.ctx.jobStore.appendAnswerChunk = async () => {
            throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR" });
        };

        const results = await started.run(lead, complete({ answer: LEAD_ANSWER, files: ["report.txt"] }));

        assert.deepEqual(
            results.filter((result) => result.text.includes("can't be read")),
            [],
        );
        const job = await started.ctx.jobStore.getJob(jobId);
        assert.equal(job.status, "in_progress");
        assert.equal(await stagedRows(started), 0);
    });

    // The daemon runs in this process, so its open files are this process's descriptors.
    it("closes the file when the job store fails while keeping it", {
        skip: process.platform !== "linux",
    }, async () => {
        const started = await start();
        const { lead } = await started.leadOf("C");
        const report = join(started.workspace, "report.txt");
        await writeFile(report, "content");
        started.ctx.jobStore.appendAnswerChunk = async () => {
            throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR" });
        };

        await started.run(lead, complete({ answer: LEAD_ANSWER, files: ["report.txt"] }));

        const deadline = Date.now() + WAIT_MS;
        while ((await openDescriptorsOf(report)) > 0 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
        assert.equal(await openDescriptorsOf(report), 0);
    });
});

/** How many of this process's file descriptors are open on `file`. */
async function openDescriptorsOf(file: string): Promise<number> {
    const links = await Promise.all(
        (await readdir("/proc/self/fd")).map((fd) => readlink(join("/proc/self/fd", fd)).catch(() => "")),
    );
    return links.filter((target) => target === file).length;
}

describe("complete_job on a job with the request mark", () => {
    it("asks the mail policy with the answer's text as its mailText", async () => {
        const started = await start();
        const asked: (string | undefined)[] = [];
        const policy: MailPolicy = {
            forBlock: async (): Promise<MailDecision> => ({ kind: "none" }),
            forComplete: async ({ mailText }): Promise<MailDecision> => {
                asked.push(mailText);
                return { kind: "none" };
            },
            emailDetails: async () => undefined,
            committed: () => {},
        };
        setMailPolicy(started.ctx.host, policy);
        const { lead } = await started.leadOf("E");

        await started.run(lead, complete({ answer: LEAD_ANSWER }));

        assert.deepEqual(asked, [LEAD_ANSWER]);
    });
});

/**
 * The read operation `jobs.answer.read` (S-004 REQ-025 AC-025.1): the kept copy of one file of a job's answer, named by
 * its position from 1, comes back with its name and size as a stream, whatever happens to the workspace file after the
 * job completes. Run on the fake model.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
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
import { createDeskComponent } from "../../src/desk/desk_component.ts";
import { submitInput, waitForSubmission } from "../../src/host/conversation_control.ts";
import { createSeatedConversation } from "../../src/host/seating.ts";
import { JOB_TOOL_NAMES, type Letter } from "../../src/jobs/job_model.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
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
    const workspace = await mkdtemp(join(tmpdir(), "bob-answer-read-workspace-"));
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
    const desk = await createDeskComponent({ agents, jobs, logger: quietLogger });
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
        components: [agents.component, jobs.component, desk.component, probe],
        operations: [...agents.operations, ...jobs.operations, ...desk.operations],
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
                scope: "job-answer-read-test",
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
type FileRead = { name: string; size: number; content: AsyncIterable<Uint8Array> };

async function readOperation(started: Started, input: unknown): Promise<{ name: string; size: number; text: string }> {
    const read = (await started.invoke("jobs.answer.read", input)) as FileRead;
    const chunks: Uint8Array[] = [];
    for await (const chunk of read.content) chunks.push(chunk);
    return { name: read.name, size: read.size, text: Buffer.concat(chunks).toString("utf8") };
}

async function refusalOf(started: Started, input: unknown): Promise<{ code: string; message: string }> {
    try {
        await started.invoke("jobs.answer.read", input);
    } catch (error) {
        return error as { code: string; message: string };
    }
    throw new Error("jobs.answer.read did not refuse");
}

async function completedWithFiles(started: Started): Promise<string> {
    const { jobId, lead } = await started.leadOf("C");
    await writeFile(join(started.workspace, "report.pdf"), "report at completion");
    await mkdir(join(started.workspace, "notes"));
    const summary = join(started.workspace, "notes", "summary.txt");
    await writeFile(summary, "summary at completion");
    await started.run(lead, [
        {
            name: "complete_job",
            arguments: { justification: "renewed", answer: LEAD_ANSWER, files: ["report.pdf", summary] },
        },
    ]);
    assert.equal((await started.ctx.jobStore.getJob(jobId)).status, "done");
    return jobId;
}

describe("jobs.answer.read", () => {
    it("returns each kept copy as at completion, with its name and size, after the workspace files change and go", async () => {
        const started = await start();
        const jobId = await completedWithFiles(started);
        await writeFile(join(started.workspace, "report.pdf"), "changed afterwards, and longer");
        await unlink(join(started.workspace, "notes", "summary.txt"));

        assert.deepEqual(await readOperation(started, { job: jobId, file: 1 }), {
            name: "report.pdf",
            size: "report at completion".length,
            text: "report at completion",
        });
        assert.deepEqual(await readOperation(started, { job: jobId, file: 2 }), {
            name: "summary.txt",
            size: "summary at completion".length,
            text: "summary at completion",
        });
    });

    it("refuses an unknown job not_found", async () => {
        const started = await start();

        assert.equal((await refusalOf(started, { job: "C-9999", file: 1 })).code, "not_found");
    });

    it("refuses a position the answer doesn't hold, and a job with no answer, not_found", async () => {
        const started = await start();
        const jobId = await completedWithFiles(started);
        const { jobId: open } = await started.leadOf("C");

        assert.equal((await refusalOf(started, { job: jobId, file: 3 })).code, "not_found");
        assert.equal((await refusalOf(started, { job: open, file: 1 })).code, "not_found");
    });

    for (const file of [0, -1, 1.5, "1", null, undefined]) {
        it(`refuses file ${JSON.stringify(file)} invalid_input`, async () => {
            const started = await start();
            const jobId = await completedWithFiles(started);

            const refusal = await refusalOf(started, { job: jobId, file });

            assert.equal(refusal.code, "invalid_input");
            assert.match(refusal.message, /file/);
        });
    }

    it("refuses the front desk's conversation id invalid_input", async () => {
        const started = await start();
        const { conversationId } = (await started.invoke("desk.get", {})) as { conversationId: string };

        const refusal = await refusalOf(started, { job: conversationId, file: 1 });

        assert.equal(refusal.code, "invalid_input");
        assert.match(refusal.message, /not a job conversation/);
    });
});

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { DaemonComponent, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { submitInput } from "../../src/host/conversation_control.ts";
import { createSeatedConversation, readConversationMeta } from "../../src/host/seating.ts";
import { steerConversation } from "../../src/host/steering.ts";
import {
    blockJob,
    type JobActionDeps,
    RERUN_NOTE,
    RESUME_REQUEST_PREFIX,
    startJob,
} from "../../src/jobs/job_actions.ts";
import type { JobAuthor } from "../../src/jobs/job_model.ts";
import { createJobsComponent, type WritePoint } from "../../src/jobs/jobs_component.ts";
import { DEFAULT_LEAD_ROLE } from "../../src/roles/shipped_roles.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const ANSWER = "the nightly build on ci-2";
const BLOCKED_REASON = "which build is failing?";
const quietLogger = createLogger({ stream: { write: () => true } });
const webCaller: Caller = { actor: { kind: "team_member", wayIn: "web interface" } };
const author: JobAuthor = { kind: "team_member", wayIn: "web interface" };

type CreatedJob = { id: string; number: string; leadConversation: string };
type Started = {
    ctx: ServiceContext;
    /** The deps the Jobs component itself uses: setting `options.afterWrite` hooks its listener too. */
    deps: JobActionDeps;
    /** The user messages of every model call so far, in order. */
    modelInputs: string[][];
    depsWith(afterWrite: (point: WritePoint, jobId: string) => void | Promise<void>): JobActionDeps;
    create(): Promise<CreatedJob>;
    submit(conversationId: string, requestId: string): Promise<unknown>;
};

const textOf = (message: Message): string => {
    const { content } = message;
    if (typeof content === "string") return content;
    return content.map((block) => ("text" in block ? block.text : "")).join("");
};

/** Holds the lead's first model call on `gate`, then has the lead call block_job in that run. */
type StartOptions = { blockOnFirstCallAfter?: Promise<void> };

async function start(options: StartOptions = {}): Promise<Started> {
    const env = await createHermeticEnv();
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    const modelInputs: string[][] = [];
    const answer = async (context: { messages: Message[] }) => {
        fake.appendResponses([answer]);
        modelInputs.push(context.messages.filter((m) => m.role === "user").map(textOf));
        if (modelInputs.length === 1 && options.blockOnFirstCallAfter !== undefined) {
            await options.blockOnFirstCallAfter;
            return fauxAssistantMessage([fauxToolCall("block_job", { reason: BLOCKED_REASON })], {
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
    const ctx = captured as ServiceContext;
    return {
        ctx,
        modelInputs,
        deps: { ctx, options: jobs.options },
        depsWith: (afterWrite) => ({ ctx, options: { ...jobs.options, afterWrite } }),
        async create() {
            const job = (await daemon.catalogue.invoke("jobs.create", { text: "do it" }, webCaller)) as CreatedJob;
            await until("the lead's first run to end", () => isIdle(ctx, job.leadConversation), { timeoutMs: WAIT_MS });
            return job;
        },
        submit: (conversationId, requestId) =>
            daemon.catalogue.invoke(
                "conversations.submit",
                { conversationId, content: ANSWER, requestId, busyMode: "reject" },
                webCaller,
            ),
    };
}

async function isIdle(ctx: ServiceContext, id: string): Promise<boolean> {
    return (await ctx.host.conversationInfo(id))?.busy === false;
}

const hasReceived = (started: Started, content: string) => started.modelInputs.some((users) => users.includes(content));

async function blockedJob(started: Started): Promise<CreatedJob> {
    const job = await started.create();
    await startJob(started.deps, job.id);
    await blockJob(started.deps, job.id, BLOCKED_REASON, author);
    return job;
}

async function historyOf(started: Started, jobId: string) {
    return (await started.ctx.jobStore.listHistory(jobId, { limit: 100 })).entries;
}

describe("input to a Blocked job's lead", () => {
    it("resumes the job when a team member submits to its parked lead, which continues with the answer", async () => {
        const started = await start();
        const job = await blockedJob(started);

        await started.submit(job.leadConversation, "answer-1");

        const stored = await started.ctx.jobStore.getJob(job.id);
        assert.equal(stored.status, "in_progress");
        assert.equal(stored.blockedReason, undefined);
        await until("the lead to receive the answer", () => hasReceived(started, ANSWER), { timeoutMs: WAIT_MS });
        assert.equal((await readConversationMeta(started.ctx.host, job.leadConversation))?.parked, null);
        const changes = (await historyOf(started, job.id)).filter((entry) => entry.field === "blockedReason");
        assert.deepEqual(
            changes.map((entry) => [entry.old, entry.new, entry.author]),
            [
                [null, BLOCKED_REASON, author],
                [BLOCKED_REASON, null, { kind: "daemon" }],
            ],
        );
    });

    it("commits the input to the lead conversation before it writes the resume", async () => {
        const started = await start();
        const job = await blockedJob(started);
        const seen: { status: string; isInputThere: boolean }[] = [];
        started.deps.options.afterWrite = async (point, jobId) => {
            if (point !== "lead-input") return;
            const { entries } = await started.ctx.host.readEntries(job.leadConversation, { limit: 100 });
            seen.push({
                status: (await started.ctx.jobStore.getJob(jobId)).status,
                isInputThere: JSON.stringify(entries).includes(ANSWER),
            });
        };

        await started.submit(job.leadConversation, "answer-1");

        assert.deepEqual(seen, [{ status: "blocked", isInputThere: true }]);
        assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "in_progress");
    });

    it("resumes the job and leaves the lead continuing when the input comes before the lead has parked", async () => {
        const started = await start();
        const job = await started.create();
        await startJob(started.deps, job.id);
        const deps = started.depsWith(async (point) => {
            if (point === "job-blocked") await started.submit(job.leadConversation, "answer-1");
        });

        await blockJob(deps, job.id, BLOCKED_REASON, author);

        assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "in_progress");
        assert.equal((await readConversationMeta(started.ctx.host, job.leadConversation))?.parked, null);
        await until("the lead to receive the answer", () => hasReceived(started, ANSWER), { timeoutMs: WAIT_MS });
        await until("the lead's run to end", () => isIdle(started.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
    });

    it("leaves the lead unparked when the input is read as Blocked before the park and resumes after it", async () => {
        const started = await start();
        const job = await started.create();
        await startJob(started.deps, job.id);
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let signalRead: () => void = () => undefined;
        const listenerRead = new Promise<void>((resolve) => {
            signalRead = resolve;
        });
        started.deps.options.afterWrite = async (point) => {
            if (point !== "lead-input") return;
            signalRead();
            await gate;
        };
        let submitted: Promise<unknown> = Promise.resolve();
        const deps = started.depsWith(async (point) => {
            if (point !== "job-blocked") return;
            submitted = started.submit(job.leadConversation, "answer-1");
            await listenerRead;
        });

        await blockJob(deps, job.id, BLOCKED_REASON, author);
        assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "blocked");
        assert.notEqual((await readConversationMeta(started.ctx.host, job.leadConversation))?.parked, null);
        release();
        await submitted;

        assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "in_progress");
        assert.equal((await readConversationMeta(started.ctx.host, job.leadConversation))?.parked, null);
        await until("the lead to receive the answer", () => hasReceived(started, ANSWER), { timeoutMs: WAIT_MS });
    });

    it("resumes the job when an agent steers its lead", async () => {
        const started = await start();
        const job = await blockedJob(started);

        await steerConversation(started.ctx.host, job.leadConversation, {
            content: ANSWER,
            mode: "steer",
            actor: { kind: "agent", conversationId: "1", role: DEFAULT_LEAD_ROLE },
            requestId: "steer-1",
        });

        assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "in_progress");
        await until("the lead to receive the steer", () => hasReceived(started, ANSWER), { timeoutMs: WAIT_MS });
    });

    it("leaves the status of a job that is not Blocked unchanged", async () => {
        const started = await start();
        const job = await started.create();
        await startJob(started.deps, job.id);
        const before = (await historyOf(started, job.id)).length;

        await started.submit(job.leadConversation, "answer-1");
        await until("the lead to receive the input", () => hasReceived(started, ANSWER), { timeoutMs: WAIT_MS });

        assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "in_progress");
        assert.equal((await historyOf(started, job.id)).length, before);
    });

    it("changes no job for input to a conversation that is not a lead", async () => {
        const started = await start();
        const job = await blockedJob(started);
        const { conversationId } = await createSeatedConversation(started.ctx.host, {
            scope: "test",
            key: "member",
            job: { jobId: job.id, isLead: false, origin: { kind: "request", wayIn: "test" }, depth: 1 },
            seat: started.deps.options.agents.runtime().catalog.seatFor(DEFAULT_LEAD_ROLE),
            actor: { kind: "team_member", wayIn: "test" },
        });

        await submitInput(started.ctx.host, conversationId, {
            content: "more",
            requestId: "more-1",
            busyMode: "followUp",
        });
        await until("the conversation to receive the input", () => hasReceived(started, "more"), {
            timeoutMs: WAIT_MS,
        });

        assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "blocked");
    });

    it("changes no job for input to a lead whose job the job store doesn't hold", async () => {
        const started = await start();
        const job = await blockedJob(started);
        const { conversationId } = await createSeatedConversation(started.ctx.host, {
            scope: "test",
            key: "orphan",
            job: { jobId: "no-such-job", isLead: true, origin: { kind: "request", wayIn: "test" }, depth: 0 },
            seat: started.deps.options.agents.runtime().catalog.seatFor(DEFAULT_LEAD_ROLE),
            actor: { kind: "team_member", wayIn: "test" },
        });

        await submitInput(started.ctx.host, conversationId, {
            content: "orphan input",
            requestId: "orphan-1",
            busyMode: "followUp",
        });
        await until("the orphan lead to receive the input", () => hasReceived(started, "orphan input"), {
            timeoutMs: WAIT_MS,
        });

        assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "blocked");
        assert.equal((await started.ctx.jobStore.listJobs({})).jobs.length, 1);
    });

    it("leaves the job Blocked and the lead parked when a repeated jobs.create resubmits the first input", async () => {
        const started = await start();
        const request = { text: "do it", idempotencyKey: "create-once" };
        const job = (await started.ctx.catalogue.invoke("jobs.create", request, webCaller)) as CreatedJob;
        await until("the lead's first run to end", () => isIdle(started.ctx, job.leadConversation), {
            timeoutMs: WAIT_MS,
        });
        await startJob(started.deps, job.id);
        await blockJob(started.deps, job.id, BLOCKED_REASON, author);

        await started.ctx.catalogue.invoke("jobs.create", request, webCaller);

        const stored = await started.ctx.jobStore.getJob(job.id);
        assert.equal(stored.status, "blocked");
        assert.equal(stored.blockedReason, BLOCKED_REASON);
        assert.notEqual((await readConversationMeta(started.ctx.host, job.leadConversation))?.parked, null);
    });

    it("leaves the job Blocked when a client repeats a submission the lead took before the block", async () => {
        const started = await start();
        const job = await started.create();
        await startJob(started.deps, job.id);
        await started.submit(job.leadConversation, "answer-1");
        await until("the lead to receive the input", () => hasReceived(started, ANSWER), { timeoutMs: WAIT_MS });
        await until("the lead's run to end", () => isIdle(started.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await blockJob(started.deps, job.id, BLOCKED_REASON, author);

        await started.submit(job.leadConversation, "answer-1");

        assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "blocked");
        assert.notEqual((await readConversationMeta(started.ctx.host, job.leadConversation))?.parked, null);
    });

    it("skips an input whose request id starts with resume:, which jobs.resume writes itself", async () => {
        const started = await start();
        const job = await blockedJob(started);

        await submitInput(started.ctx.host, job.leadConversation, {
            content: "resumed by a team member",
            requestId: `${RESUME_REQUEST_PREFIX}${job.id}:1`,
            busyMode: "followUp",
        });
        await until("the lead to receive the input", () => hasReceived(started, "resumed by a team member"), {
            timeoutMs: WAIT_MS,
        });

        assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "blocked");
    });

    for (const busyMode of ["followUp", "steer"] as const) {
        it(`resumes the job and leaves the lead unparked when ${busyMode} input queued before the lead's block_job`, async () => {
            let releaseFirstCall!: () => void;
            const firstCallGate = new Promise<void>((resolve) => {
                releaseFirstCall = resolve;
            });
            const started = await start({ blockOnFirstCallAfter: firstCallGate });
            const job = (await started.ctx.catalogue.invoke("jobs.create", { text: "do it" }, webCaller)) as CreatedJob;
            await until("the lead's first model call", () => started.modelInputs.length === 1, { timeoutMs: WAIT_MS });
            await started.ctx.catalogue.invoke(
                "conversations.submit",
                { conversationId: job.leadConversation, content: ANSWER, requestId: "queued-1", busyMode },
                webCaller,
            );

            releaseFirstCall();
            await until("the lead to receive the queued input", () => hasReceived(started, ANSWER), {
                timeoutMs: WAIT_MS,
            });
            await until("the lead's runs to end", () => isIdle(started.ctx, job.leadConversation), {
                timeoutMs: WAIT_MS,
            });

            assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "in_progress");
            assert.equal((await readConversationMeta(started.ctx.host, job.leadConversation))?.parked, null);
        });
    }
});

describe("jobs.resume while the job is resumed by another call", () => {
    const TEXT = "use build 42";
    const resumesOf = async (started: Started, jobId: string) =>
        (await historyOf(started, jobId)).filter(({ field, old }) => field === "status" && old === "blocked").length;
    const resume = (started: Started, jobId: string) =>
        started.ctx.catalogue.invoke("jobs.resume", { job: jobId, text: TEXT }, webCaller) as Promise<{
            status: string;
        }>;

    it("delivers its text beside the rerun's note and resumes the job once, ac_15", async () => {
        const started = await start();
        const job = await started.create();
        await startJob(started.deps, job.id);
        const model = (await readConversationMeta(started.ctx.host, job.leadConversation))?.seat.model as string;
        const failure = { kind: "failed", model, message: "the session ended" } as const;
        await blockJob(started.deps, job.id, failure.message, { kind: "daemon" }, undefined, undefined, failure);
        const resumed: { status: string }[] = [];
        started.deps.options.afterWrite = async (point) => {
            if (point === "rerun-noted") resumed.push(await resume(started, job.id));
        };

        await started.ctx.modelErrors.remove([model]);

        assert.deepEqual(
            resumed.map(({ status }) => status),
            ["in_progress"],
        );
        for (const text of [RERUN_NOTE, TEXT]) {
            await until(`the lead to receive "${text}"`, () => hasReceived(started, text), { timeoutMs: WAIT_MS });
        }
        assert.equal(await resumesOf(started, job.id), 1);
    });

    it("returns the job In progress when another resume is written after its read, ac_15", async () => {
        const started = await start();
        const job = await blockedJob(started);
        const { jobStore } = started.ctx;
        let isFirst = true;
        const removeHook = jobStore.onStatusChange(async () => {
            if (isFirst) {
                isFirst = false;
                await jobStore.applyAction(job.id, "resume", {}, { kind: "daemon" });
            }
            return {};
        });

        const resumed = await resume(started, job.id);
        removeHook();

        assert.equal(resumed.status, "in_progress");
        assert.equal(await resumesOf(started, job.id), 1);
        assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "in_progress");
        await until("the lead to receive the text", () => hasReceived(started, TEXT), { timeoutMs: WAIT_MS });
    });
});

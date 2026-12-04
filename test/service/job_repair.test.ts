import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { defineExtension, defineTask, InboxDoc } from "@earendil-works/pi-durable";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { DaemonComponent, RunningDaemon, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { hasQueuedInput, hasSubmissionWithRequestId } from "../../src/host/conversation_control.ts";
import { internalHarness } from "../../src/host/harness_host.ts";
import { parkConversation, unparkConversation } from "../../src/host/invocation.ts";
import { conversationMetaDoc, createSeatedConversation, readConversationMeta } from "../../src/host/seating.ts";
import { steerConversation } from "../../src/host/steering.ts";
import { blockJob, cancelJob, completeJob, type JobActionDeps } from "../../src/jobs/job_actions.ts";
import { type JobAuthor, reminderRequestId } from "../../src/jobs/job_model.ts";
import { deliverPendingHeld, repairJobs } from "../../src/jobs/job_repair.ts";
import { createJobsComponent, type WritePoint } from "../../src/jobs/jobs_component.ts";
import { REMINDER_TEXT } from "../../src/jobs/turn_end_rule.ts";
import { DEFAULT_LEAD_ROLE } from "../../src/roles/shipped_roles.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { pause, until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
// Only for the one wait that no event can replace; see its comment.
const SETTLE_MS = 300;
const HELD_TEXT = "the answer that reached the parked lead";
const REASON = "which build is failing?";
const quietLogger = createLogger({ stream: { write: () => true } });
const webCaller: Caller = { actor: { kind: "team_member", wayIn: "web interface" } };
const daemonAuthor = { kind: "daemon" } as const;
const teamMember: JobAuthor = { kind: "team_member", wayIn: "web interface" };

const gates: (() => void)[] = [];

afterEach(async () => {
    for (const release of gates.splice(0)) release();
});

type Booted = {
    daemon: RunningDaemon;
    ctx: ServiceContext;
    deps: JobActionDeps;
    createJob(): Promise<{ id: string; leadConversation: string }>;
    stop(): Promise<void>;
};
type BootOptions = {
    afterWrite?: (point: WritePoint, jobId: string) => void | Promise<void>;
    turnEndRule?: boolean;
    /** Waits for the daemon to leave the starting phase, ready or not. */
    isStartupExpectedToFail?: boolean;
    workerThreadCount?: number;
    /** Components that follow the Jobs component, for a test that adds an extension or observes startup. */
    components?: readonly DaemonComponent[];
    /** Components between the agents and the Jobs components: their `afterResume` runs before the Jobs delivery. */
    componentsBeforeJobs?: readonly DaemonComponent[];
    /** The daemon's log lines are appended here, for a test that checks what a failed startup names. */
    logLines?: string[];
    /** `false` returns once the daemon runs, ready or not, so a test can look at it while it is still starting. */
    isReadyAwaited?: boolean;
};
type Rig = {
    /** The user messages of every model call so far, in order, summarization requests excepted. */
    modelInputs: string[][];
    /** How many summarization requests the model has received; each is held until aborted. */
    summaryRequests(): number;
    /** Holds the model calls that start from now on until `release()`. */
    hold(): { release(): void };
    boot(options?: BootOptions): Promise<Booted>;
};

const textOf = (message: Message): string => {
    const { content } = message;
    if (typeof content === "string") return content;
    return content.map((block) => ("text" in block ? block.text : "")).join("");
};

const abortion = (signal: AbortSignal | undefined): Promise<void> =>
    new Promise((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));

// The model's window is 128000 tokens and a background compaction starts 32768 tokens below the blocking threshold.
// This reserve puts that start 100 tokens into the context and the blocking threshold far above it, so a lead's
// second turn starts a compaction that does not block it.
const BACKGROUND_COMPACTION_RESERVE = 128000 - 32768 - 100;

async function createRig(options: { isCompactingAtSecondTurn?: boolean } = {}): Promise<Rig> {
    const env = await createHermeticEnv();
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    const modelInputs: string[][] = [];
    let gate: Promise<void> | undefined;
    let summaryRequests = 0;
    const answer = async (context: { messages: Message[] }, streamOptions?: { signal?: AbortSignal }) => {
        fake.appendResponses([answer]);
        const isSummarization = context.messages.some(
            (message) => message.role === "system" && textOf(message).includes("context summarization assistant"),
        );
        if (isSummarization) {
            summaryRequests++;
            await abortion(streamOptions?.signal);
            return fauxAssistantMessage("the summary");
        }
        modelInputs.push(context.messages.filter((m) => m.role === "user").map(textOf));
        // A held call ends when it is released or aborted, so stopping the daemon does not wait for it.
        await Promise.race([gate, abortion(streamOptions?.signal)]);
        return fauxAssistantMessage("done");
    };
    fake.setResponses([answer]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({
            defaultProvider: provider,
            defaultModel: "model-one",
            ...(options.isCompactingAtSecondTurn && {
                compaction: { keepRecentTokens: 1, reserveTokens: BACKGROUND_COMPACTION_RESERVE },
            }),
        }),
    );
    return {
        modelInputs,
        summaryRequests: () => summaryRequests,
        hold() {
            let release: () => void = () => undefined;
            gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            gates.push(release);
            return {
                release: () => {
                    gate = undefined;
                    release();
                },
            };
        },
        async boot(bootOptions = {}) {
            const logger = bootOptions.logLines
                ? createLogger({ stream: { write: (line) => !!bootOptions.logLines?.push(String(line)) } })
                : quietLogger;
            const agents = await createAgentsComponent({ logger: quietLogger });
            const jobs = await createJobsComponent({
                agents,
                logger: quietLogger,
                turnEndRule: bootOptions.turnEndRule ?? false,
                ...(bootOptions.afterWrite && { afterWrite: bootOptions.afterWrite }),
            });
            let captured: ServiceContext | undefined;
            const probe: DaemonComponent = {
                name: "probe",
                start: async (ctx) => {
                    captured = ctx;
                },
            };
            const daemon = runTestDaemon({
                flags: {
                    configDir: env.configDir,
                    stateDir: env.stateDir,
                    dataDir: env.dataDir,
                    runtimeDir: env.runtimeDir,
                },
                env: env.env,
                homeDir: env.root,
                logger,
                sections: agents.sections,
                components: [
                    agents.component,
                    ...(bootOptions.componentsBeforeJobs ?? []),
                    jobs.component,
                    probe,
                    ...(bootOptions.components ?? []),
                ],
                operations: [...agents.operations, ...jobs.operations],
                ...(bootOptions.workerThreadCount !== undefined && {
                    workerThreadCount: bootOptions.workerThreadCount,
                }),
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
            if (bootOptions.isReadyAwaited === false) {
                // The caller waits for the phase it wants.
            } else if (bootOptions.isStartupExpectedToFail) {
                await until("the daemon to finish starting", () => daemon.phase() !== "starting", {
                    timeoutMs: WAIT_MS,
                });
            } else {
                await until("the daemon to become ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });
            }
            return {
                daemon,
                ctx: captured as ServiceContext,
                deps: { ctx: captured as ServiceContext, options: jobs.options },
                async createJob() {
                    return (await daemon.catalogue.invoke("jobs.create", { text: "do it" }, webCaller)) as {
                        id: string;
                        leadConversation: string;
                    };
                },
                async stop() {
                    await daemon.stop();
                },
            };
        },
    };
}

async function historyOf(ctx: ServiceContext, jobId: string) {
    return (await ctx.jobStore.listHistory(jobId, { limit: 100 })).entries;
}

async function repairsOf(ctx: ServiceContext, jobId: string) {
    return (await historyOf(ctx, jobId)).filter((entry) => entry.field === "repair");
}

const rulesOf = (repairs: { new: unknown }[]) => repairs.map((entry) => (entry.new as { rule: number }).rule);
const didsOf = (repairs: { new: unknown }[]) => repairs.map((entry) => entry.new);
const RULE_4 = { rule: 4, did: "Closed and aborted the conversations of the Done job" };

async function leadsOf(ctx: ServiceContext, jobId: string): Promise<string[]> {
    const leads: string[] = [];
    for (const { id } of await ctx.host.listConversations()) {
        const meta = await readConversationMeta(ctx.host, id);
        if (meta?.jobId === jobId && meta.isLead) leads.push(id);
    }
    return leads;
}

async function inboxOf(ctx: ServiceContext, conversationId: string): Promise<{ mode: string }[]> {
    return internalHarness(ctx.host).commit(async (tx) => {
        const { items } = await tx.doc(InboxDoc, Number(conversationId) as never);
        return items.map((item) => ({ mode: item.mode }));
    }, BACKGROUND_CONTEXT);
}

const isIdle = async (ctx: ServiceContext, id: string) => (await ctx.host.conversationInfo(id))?.busy === false;

const crashAt =
    (target: WritePoint) =>
    (point: WritePoint): void => {
        if (point === target) throw new Error(`crash at ${point}`);
    };

/**
 * A component whose repair, the last of the daemon's, records whether the host has resumed and how many model requests
 * were sent. No run starts before the host resumes, so a host not yet resumed shows that no run can send a request
 * during the repair, whatever the time a run would take to send one.
 */
function repairObserver(rig: { modelInputs: unknown[] }) {
    let isResumed = false;
    const atEndOfRepair = { isResumed: true, requests: -1 };
    const observer: DaemonComponent = {
        name: "observer",
        start: async () => undefined,
        checkModels: async (ctx) => {
            const resume = ctx.host.resume.bind(ctx.host);
            ctx.host.resume = () => {
                isResumed = true;
                resume();
            };
        },
        repair: async () => {
            atEndOfRepair.isResumed = isResumed;
            atEndOfRepair.requests = rig.modelInputs.length;
        },
    };
    return { observer, atEndOfRepair };
}

describe("rule 1: a job with no lead conversation", () => {
    it("starts the lead once, writes one repair entry and changes nothing at a second start", async () => {
        const rig = await createRig();
        const first = await rig.boot({ afterWrite: crashAt("job-created") });
        await assert.rejects(first.createJob(), /failed unexpectedly/);
        const [job] = (await first.ctx.jobStore.listJobs({})).jobs;
        assert.ok(job);
        assert.deepEqual(await leadsOf(first.ctx, job.id), []);
        await first.stop();

        const second = await rig.boot();

        const leads = await leadsOf(second.ctx, job.id);
        assert.equal(leads.length, 1);
        await until("the lead's first run", () => rig.modelInputs.length === 1, { timeoutMs: WAIT_MS });
        assert.equal((await second.ctx.jobStore.getJob(job.id)).status, "in_progress");
        const repairs = await repairsOf(second.ctx, job.id);
        assert.deepEqual(rulesOf(repairs), [1]);
        assert.deepEqual(repairs[0]?.author, daemonAuthor);
        assert.equal(repairs[0]?.old, null);
        await until("the lead to be idle", () => isIdle(second.ctx, leads[0] as string), { timeoutMs: WAIT_MS });
        const historyLength = (await historyOf(second.ctx, job.id)).length;
        await second.stop();

        const third = await rig.boot();

        assert.deepEqual(await leadsOf(third.ctx, job.id), leads);
        assert.equal((await historyOf(third.ctx, job.id)).length, historyLength);
        assert.equal(rig.modelInputs.length, 1);
    });

    it("cancels the job with the refusal as justification when the start is refused", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const { job } = await first.ctx.jobStore.insertJob({
            letter: "W",
            requestText: "do it",
            origin: { kind: "request", wayIn: "web interface" },
            leadStart: { role: "no-such-role", overrides: {}, actor: { kind: "team_member", wayIn: "web interface" } },
        });
        await first.stop();

        const second = await rig.boot();

        const stored = await second.ctx.jobStore.getJob(job.id);
        assert.equal(stored.status, "done");
        assert.equal(stored.resolution?.kind, "cancelled");
        assert.match(stored.resolution?.justification ?? "", /^The lead could not be started: .*no-such-role/);
        assert.deepEqual(rulesOf(await repairsOf(second.ctx, job.id)), [1]);
        assert.deepEqual(await leadsOf(second.ctx, job.id), []);
        const length = (await historyOf(second.ctx, job.id)).length;
        await second.stop();

        const third = await rig.boot();

        assert.equal((await historyOf(third.ctx, job.id)).length, length);
    });
});

describe("rule 1: a lead start cut short before its first input", () => {
    it("submits the first input once to the same lead, and a third start repairs nothing", async () => {
        const rig = await createRig();
        const first = await rig.boot({ afterWrite: crashAt("lead-created") });
        await assert.rejects(first.createJob(), /failed unexpectedly/);
        const [job] = (await first.ctx.jobStore.listJobs({})).jobs;
        assert.ok(job);
        const [createdLead] = await leadsOf(first.ctx, job.id);
        assert.ok(createdLead);
        assert.equal(await hasSubmissionWithRequestId(first.ctx.host, createdLead, `lead:${job.id}`), false);
        assert.equal((await first.ctx.jobStore.getJob(job.id)).status, "to_do");
        await first.stop();

        const second = await rig.boot();

        assert.deepEqual(await leadsOf(second.ctx, job.id), [createdLead]);
        await until("the lead's first run", () => rig.modelInputs.length === 1, { timeoutMs: WAIT_MS });
        assert.equal(rig.modelInputs[0]?.length, 1);
        assert.match(rig.modelInputs[0]?.[0] ?? "", /^W-1\n\ndo it\n/);
        await until("In progress", async () => (await second.ctx.jobStore.getJob(job.id)).status === "in_progress", {
            timeoutMs: WAIT_MS,
        });
        const repairs = await repairsOf(second.ctx, job.id);
        assert.deepEqual(rulesOf(repairs), [1]);
        assert.deepEqual(repairs[0]?.author, daemonAuthor);
        await until("the lead to be idle", () => isIdle(second.ctx, createdLead), { timeoutMs: WAIT_MS });
        const historyLength = (await historyOf(second.ctx, job.id)).length;
        await second.stop();

        const third = await rig.boot();

        assert.deepEqual(await leadsOf(third.ctx, job.id), [createdLead]);
        assert.equal((await historyOf(third.ctx, job.id)).length, historyLength);
        assert.equal(rig.modelInputs.length, 1);
    });

    it("cancels the job with the refusal as justification when the lead's role no longer resolves", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const { job } = await first.ctx.jobStore.insertJob({
            letter: "W",
            requestText: "do it",
            origin: { kind: "request", wayIn: "web interface" },
            leadStart: { role: "no-such-role", overrides: {}, actor: { kind: "team_member", wayIn: "web interface" } },
        });
        await createSeatedConversation(first.ctx.host, {
            scope: "job.lead",
            key: job.id,
            job: { jobId: job.id, isLead: true, origin: { kind: "request", wayIn: "web interface" }, depth: 0 },
            seat: first.deps.options.agents.runtime().catalog.seatFor(DEFAULT_LEAD_ROLE),
            actor: { kind: "team_member", wayIn: "web interface" },
        });
        await first.stop();

        const second = await rig.boot();

        const stored = await second.ctx.jobStore.getJob(job.id);
        assert.equal(stored.status, "done");
        assert.equal(stored.resolution?.kind, "cancelled");
        assert.match(stored.resolution?.justification ?? "", /^The lead could not be started: .*no-such-role/);
        assert.deepEqual(rulesOf(await repairsOf(second.ctx, job.id)), [1]);
        assert.equal(rig.modelInputs.length, 0);
    });

    it("reads no pi-durable submission for a job that is not To do", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const started = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, started.leadConversation), { timeoutMs: WAIT_MS });
        const done = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, done.leadConversation), { timeoutMs: WAIT_MS });
        await cancelJob(first.deps, done.id, "no longer needed", teamMember);
        await first.stop();
        const second = await rig.boot({ turnEndRule: false });
        const harness = internalHarness(second.ctx.host);
        const commit = harness.commit;
        let commits = 0;
        harness.commit = ((...args: Parameters<typeof commit>) => {
            commits += 1;
            return commit.apply(harness, args);
        }) as typeof commit;

        try {
            await repairJobs(second.deps);
        } finally {
            harness.commit = commit;
        }

        // The one commit is the single listing of the conversations; a submission read would add one per job.
        assert.equal(commits, 1);
    });
});

describe("rule 1: the cancel after a refused start of a lead that exists", () => {
    it("sends no model request before the host resumes, and leaves the closed lead idle after", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const heldCall = rig.hold();
        await first.createJob();
        await until("the other job's run to be in its model call", () => rig.modelInputs.length === 1, {
            timeoutMs: WAIT_MS,
        });
        const { job } = await first.ctx.jobStore.insertJob({
            letter: "W",
            requestText: "do it",
            origin: { kind: "request", wayIn: "web interface" },
            leadStart: { role: "no-such-role", overrides: {}, actor: { kind: "team_member", wayIn: "web interface" } },
        });
        const { conversationId: leadId } = await createSeatedConversation(first.ctx.host, {
            scope: "job.lead",
            key: job.id,
            job: { jobId: job.id, isLead: true, origin: { kind: "request", wayIn: "web interface" }, depth: 0 },
            seat: first.deps.options.agents.runtime().catalog.seatFor(DEFAULT_LEAD_ROLE),
            actor: { kind: "team_member", wayIn: "web interface" },
        });
        await first.stop();
        const requestsBeforeRestart = rig.modelInputs.length;
        const { observer, atEndOfRepair } = repairObserver(rig);

        const second = await rig.boot({ components: [observer] });

        assert.deepEqual(
            atEndOfRepair,
            { isResumed: false, requests: requestsBeforeRestart },
            "no run sends a request while the repair runs",
        );
        const stored = await second.ctx.jobStore.getJob(job.id);
        assert.equal(stored.status, "done");
        assert.equal(stored.resolution?.kind, "cancelled");
        assert.match(stored.resolution?.justification ?? "", /^The lead could not be started: .*no-such-role/);
        assert.equal((await readConversationMeta(second.ctx.host, leadId))?.closed, true);
        assert.equal(await isIdle(second.ctx, leadId), true);
        heldCall.release();
    });
});

describe("rule 1: the first input of a lead that exists", () => {
    it("sends no model request before the host resumes, then submits the first input once and runs the lead", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const heldCall = rig.hold();
        await first.createJob();
        await until("the other job's run to be in its model call", () => rig.modelInputs.length === 1, {
            timeoutMs: WAIT_MS,
        });
        const { job } = await first.ctx.jobStore.insertJob({
            letter: "W",
            requestText: "do it",
            origin: { kind: "request", wayIn: "web interface" },
            leadStart: {
                role: DEFAULT_LEAD_ROLE,
                overrides: {},
                actor: { kind: "team_member", wayIn: "web interface" },
            },
        });
        const { conversationId: leadId } = await createSeatedConversation(first.ctx.host, {
            scope: "job.lead",
            key: job.id,
            job: { jobId: job.id, isLead: true, origin: { kind: "request", wayIn: "web interface" }, depth: 0 },
            seat: first.deps.options.agents.runtime().catalog.seatFor(DEFAULT_LEAD_ROLE),
            actor: { kind: "team_member", wayIn: "web interface" },
        });
        await first.stop();
        const requestsBeforeRestart = rig.modelInputs.length;
        const { observer, atEndOfRepair } = repairObserver(rig);

        const second = await rig.boot({ components: [observer] });

        assert.deepEqual(
            atEndOfRepair,
            { isResumed: false, requests: requestsBeforeRestart },
            "no run sends a request while the repair runs",
        );
        assert.equal(await hasSubmissionWithRequestId(second.ctx.host, leadId, `lead:${job.id}`), true);
        await until("In progress", async () => (await second.ctx.jobStore.getJob(job.id)).status === "in_progress", {
            timeoutMs: WAIT_MS,
        });
        const leadInputs = rig.modelInputs.filter((inputs) => /^W-2\n\ndo it\n/.test(inputs[0] ?? ""));
        assert.equal(leadInputs.length, 1, "the lead of the repaired job runs once, on its first input");
        assert.deepEqual(rulesOf(await repairsOf(second.ctx, job.id)), [1]);
        heldCall.release();
    });
});

describe("rule 1: the first input of a lead that exists, when the delivery after the resume fails", () => {
    it("fails step 7, exits 1, and applies the rule again at the next start", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const { job } = await first.ctx.jobStore.insertJob({
            letter: "W",
            requestText: "do it",
            origin: { kind: "request", wayIn: "web interface" },
            leadStart: {
                role: DEFAULT_LEAD_ROLE,
                overrides: {},
                actor: { kind: "team_member", wayIn: "web interface" },
            },
        });
        const { conversationId: leadId } = await createSeatedConversation(first.ctx.host, {
            scope: "job.lead",
            key: job.id,
            job: { jobId: job.id, isLead: true, origin: { kind: "request", wayIn: "web interface" }, depth: 0 },
            seat: first.deps.options.agents.runtime().catalog.seatFor(DEFAULT_LEAD_ROLE),
            actor: { kind: "team_member", wayIn: "web interface" },
        });
        await first.stop();
        const failsAfterResume: DaemonComponent = {
            name: "fails-after-resume",
            afterResume: async () => {
                throw new Error("the submit failed after the resume");
            },
        };
        const logLines: string[] = [];

        const second = await rig.boot({
            componentsBeforeJobs: [failsAfterResume],
            isStartupExpectedToFail: true,
            logLines,
        });

        assert.equal(await second.daemon.exited, 1);
        const failure = logLines.find((line) => line.includes("startup failed"));
        assert.match(failure ?? "", /step=7 name="?restore admission and resume/);
        assert.match(failure ?? "", /the submit failed after the resume/);
        assert.equal(rig.modelInputs.length, 0, "the lead never took its first input");

        const third = await rig.boot();

        assert.equal(await hasSubmissionWithRequestId(third.ctx.host, leadId, `lead:${job.id}`), true);
        await until("the lead's first run", () => rig.modelInputs.length === 1, { timeoutMs: WAIT_MS });
        assert.match(rig.modelInputs[0]?.[0] ?? "", /^W-1\n\ndo it\n/);
        assert.deepEqual(rulesOf(await repairsOf(third.ctx, job.id)), [1, 1]);
        await until("the lead to be idle", () => isIdle(third.ctx, leadId), { timeoutMs: WAIT_MS });
        assert.equal(rig.modelInputs.length, 1, "the first input is held once");
    });
});

describe("rule 1: a job past To do with no lead conversation", () => {
    async function insertLeadlessJob(booted: Booted, status: "in_progress" | "blocked") {
        const { job } = await booted.ctx.jobStore.insertJob({
            letter: "W",
            requestText: "do it",
            origin: { kind: "request", wayIn: "web interface" },
            leadStart: {
                role: DEFAULT_LEAD_ROLE,
                overrides: {},
                actor: { kind: "team_member", wayIn: "web interface" },
            },
        });
        await booted.ctx.jobStore.applyAction(job.id, "start", {}, daemonAuthor);
        if (status === "blocked") {
            await booted.ctx.jobStore.applyAction(job.id, "block", { blockedReason: REASON }, daemonAuthor);
        }
        return job;
    }

    it("leaves an In progress job In progress until its lead has taken the first input", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const job = await insertLeadlessJob(first, "in_progress");
        await first.stop();
        const heldCall = rig.hold();
        let statusAtEndOfRepair: string | undefined;
        const observer: DaemonComponent = {
            name: "observer",
            start: async () => undefined,
            repair: async (ctx) => {
                statusAtEndOfRepair = (await ctx.jobStore.getJob(job.id)).status;
            },
        };

        const second = await rig.boot({ turnEndRule: true, components: [observer] });

        assert.equal(statusAtEndOfRepair, "in_progress", "no turn-end check judges a lead that has not run");
        const [leadId] = await leadsOf(second.ctx, job.id);
        assert.ok(leadId);
        assert.equal(await hasSubmissionWithRequestId(second.ctx.host, leadId, `lead:${job.id}`), true);
        assert.equal(await hasSubmissionWithRequestId(second.ctx.host, leadId, reminderRequestId(job.id, 0)), false);
        assert.deepEqual(rulesOf(await repairsOf(second.ctx, job.id)), [1]);
        heldCall.release();
    });

    it("gives a Blocked job its lead, parked for an answer, and its first input", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const job = await insertLeadlessJob(first, "blocked");
        await first.stop();

        const second = await rig.boot({ turnEndRule: true });

        const [leadId] = await leadsOf(second.ctx, job.id);
        assert.ok(leadId);
        assert.equal(await hasSubmissionWithRequestId(second.ctx.host, leadId, `lead:${job.id}`), true);
        await until("the lead's first run", () => rig.modelInputs.length === 1, { timeoutMs: WAIT_MS });
        await until("the lead to be idle", () => isIdle(second.ctx, leadId), { timeoutMs: WAIT_MS });
        // The first input resumes the job and unparks the lead; the lead's turn ends without a definition of done, so
        // the turn-end rule blocks the job again and parks the lead for an answer.
        await until(
            "the turn-end rule to block the job",
            async () => (await second.ctx.jobStore.getJob(job.id)).status === "blocked",
            { timeoutMs: WAIT_MS },
        );
        assert.equal((await readConversationMeta(second.ctx.host, leadId))?.parked?.waitingFor, "answer");
        assert.deepEqual(rulesOf(await repairsOf(second.ctx, job.id)), [1, 2]);
    });
});

describe("rule 1: a start that fails for another reason than a refusal", () => {
    it("fails the startup instead of cancelling the job", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        await first.ctx.jobStore.insertJob({
            letter: "W",
            requestText: "do it",
            origin: { kind: "request", wayIn: "web interface" },
            leadStart: null,
        });
        await first.stop();

        const second = await rig.boot({ isStartupExpectedToFail: true });

        assert.equal(second.daemon.phase(), "stopping");
        assert.equal(await second.daemon.exited, 1);
    });
});

describe("rules 3 and 2: a Blocked job", () => {
    it("sets the job In progress and delivers a held message before the lead would be parked", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        // The crash between the block and the park: the lead is parked for reports, and an answer is held.
        await parkConversation(first.ctx.host, job.leadConversation, { waitingFor: "reports", continueOn: "all" });
        await first.ctx.jobStore.applyAction(job.id, "block", { blockedReason: REASON }, daemonAuthor);
        await steerConversation(first.ctx.host, job.leadConversation, {
            content: HELD_TEXT,
            mode: "followUp",
            actor: { kind: "team_member", wayIn: "web interface" },
            requestId: "held-1",
        });
        assert.equal((await readConversationMeta(first.ctx.host, job.leadConversation))?.held.length, 1);
        await first.stop();

        const second = await rig.boot();

        const stored = await second.ctx.jobStore.getJob(job.id);
        assert.equal(stored.status, "in_progress");
        assert.equal(stored.blockedReason, undefined);
        const meta = await readConversationMeta(second.ctx.host, job.leadConversation);
        assert.equal(meta?.parked, null);
        assert.deepEqual(meta?.held, []);
        await until("the lead to take the message", () => rig.modelInputs.some((users) => users.includes(HELD_TEXT)), {
            timeoutMs: WAIT_MS,
        });
        assert.deepEqual(rulesOf(await repairsOf(second.ctx, job.id)), [3]);
    });
});

describe("rule 2: a Blocked job whose lead is not parked", () => {
    it("parks the lead for an answer and writes one repair entry", async () => {
        const rig = await createRig();
        const first = await rig.boot({ afterWrite: crashAt("job-blocked") });
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await assert.rejects(blockJob(first.deps, job.id, REASON, teamMember), /crash at job-blocked/);
        assert.equal((await readConversationMeta(first.ctx.host, job.leadConversation))?.parked, null);
        await first.stop();

        const second = await rig.boot();

        const meta = await readConversationMeta(second.ctx.host, job.leadConversation);
        assert.deepEqual(meta?.parked, { waitingFor: "answer", continueOn: "each" });
        assert.equal((await second.ctx.jobStore.getJob(job.id)).status, "blocked");
        assert.deepEqual(rulesOf(await repairsOf(second.ctx, job.id)), [2]);
    });

    it("writes nothing for a parked lead, and an older held message stays held", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await parkConversation(first.ctx.host, job.leadConversation, { waitingFor: "reports", continueOn: "all" });
        await steerConversation(first.ctx.host, job.leadConversation, {
            content: HELD_TEXT,
            mode: "followUp",
            actor: teamMember,
            requestId: "held-1",
        });
        await blockJob(first.deps, job.id, REASON, teamMember);
        await first.stop();

        const second = await rig.boot();

        assert.deepEqual(await repairsOf(second.ctx, job.id), []);
        assert.equal((await second.ctx.jobStore.getJob(job.id)).status, "blocked");
        const meta = await readConversationMeta(second.ctx.host, job.leadConversation);
        assert.equal(meta?.parked?.waitingFor, "answer");
        assert.equal(meta?.held.length, 1);
    });
});

describe("rule 3: input the lead has not taken", () => {
    it("resumes the job and unparks the lead when input is queued for the run the lead is in", async () => {
        const rig = await createRig();
        const first = await rig.boot({ afterWrite: crashAt("lead-input") });
        const heldCall = rig.hold();
        const job = await first.createJob();
        await until("the lead's run to be in its model call", () => rig.modelInputs.length === 1, {
            timeoutMs: WAIT_MS,
        });
        // The lead blocks the job from inside its run, and an answer queues for that run.
        await blockJob(first.deps, job.id, REASON, teamMember);
        await assert.rejects(
            steerConversation(first.ctx.host, job.leadConversation, {
                content: HELD_TEXT,
                mode: "followUp",
                actor: teamMember,
                requestId: "answer-1",
            }),
        );
        assert.equal((await first.ctx.jobStore.getJob(job.id)).status, "blocked");
        assert.equal(await hasQueuedInput(first.ctx.host, job.leadConversation), true);
        await first.stop();

        const second = await rig.boot();

        const stored = await second.ctx.jobStore.getJob(job.id);
        assert.equal(stored.status, "in_progress");
        assert.equal(stored.blockedReason, undefined);
        assert.equal((await readConversationMeta(second.ctx.host, job.leadConversation))?.parked, null);
        assert.deepEqual(rulesOf(await repairsOf(second.ctx, job.id)), [3]);
        heldCall.release();
        await until("the lead to take the answer", () => rig.modelInputs.some((users) => users.includes(HELD_TEXT)), {
            timeoutMs: WAIT_MS,
        });
    });

    it("unparks the lead when the input queued before the park and the crash came before the resume", async () => {
        const rig = await createRig();
        const steerAnswer = (ctx: ServiceContext, leadId: string) =>
            steerConversation(ctx.host, leadId, {
                content: HELD_TEXT,
                mode: "followUp",
                actor: teamMember,
                requestId: "answer-1",
            });
        let leadId = "";
        let ctxOfFirst: ServiceContext | undefined;
        const first = await rig.boot({
            afterWrite: async (point) => {
                // The answer queues for the running lead after the block is written and before the lead parks.
                if (point === "job-blocked") await assert.rejects(steerAnswer(ctxOfFirst as ServiceContext, leadId));
                if (point === "lead-input") throw new Error("crash at lead-input");
            },
        });
        ctxOfFirst = first.ctx;
        const heldCall = rig.hold();
        const job = await first.createJob();
        leadId = job.leadConversation;
        await until("the lead's run to be in its model call", () => rig.modelInputs.length === 1, {
            timeoutMs: WAIT_MS,
        });
        // The block finds the queued answer and goes on to the resume, where the crash cuts it short.
        await assert.rejects(blockJob(first.deps, job.id, REASON, teamMember), /crash at lead-input/);
        assert.equal((await first.ctx.jobStore.getJob(job.id)).status, "blocked");
        assert.equal(await hasQueuedInput(first.ctx.host, job.leadConversation), true);
        assert.notEqual((await readConversationMeta(first.ctx.host, job.leadConversation))?.parked, null);
        await first.stop();

        const second = await rig.boot();

        assert.equal((await second.ctx.jobStore.getJob(job.id)).status, "in_progress");
        assert.equal((await readConversationMeta(second.ctx.host, job.leadConversation))?.parked, null);
        assert.deepEqual(rulesOf(await repairsOf(second.ctx, job.id)), [3]);
        heldCall.release();
        await until("the lead to take the answer", () => rig.modelInputs.some((users) => users.includes(HELD_TEXT)), {
            timeoutMs: WAIT_MS,
        });
    });

    it("leaves the job Blocked and the lead parked when the lead's inbox holds only a queued write", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await blockJob(first.deps, job.id, REASON, teamMember);
        await queueResetBeforeClosedMark(first.ctx, job.leadConversation);
        assert.deepEqual(
            (await inboxOf(first.ctx, job.leadConversation)).map((item) => item.mode),
            ["write"],
        );
        await first.stop();

        const second = await rig.boot();

        assert.equal((await second.ctx.jobStore.getJob(job.id)).status, "blocked");
        assert.equal((await readConversationMeta(second.ctx.host, job.leadConversation))?.parked?.waitingFor, "answer");
        assert.equal(await hasQueuedInput(second.ctx.host, job.leadConversation), true);
        assert.deepEqual(rulesOf(await repairsOf(second.ctx, job.id)), []);
    });
});

describe("rule 3: a held message of a parked lead", () => {
    it("sends no model request before the host resumes, then delivers the message once", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await parkConversation(first.ctx.host, job.leadConversation, { waitingFor: "reports", continueOn: "all" });
        await first.ctx.jobStore.applyAction(job.id, "block", { blockedReason: REASON }, daemonAuthor);
        await steerConversation(first.ctx.host, job.leadConversation, {
            content: HELD_TEXT,
            mode: "followUp",
            actor: teamMember,
            requestId: "held-1",
        });
        const heldCall = rig.hold();
        await first.createJob();
        await until("the other job's run to be in its model call", () => rig.modelInputs.length === 2, {
            timeoutMs: WAIT_MS,
        });
        await first.stop();
        const requestsBeforeRestart = rig.modelInputs.length;
        const { observer, atEndOfRepair } = repairObserver(rig);

        const second = await rig.boot({ components: [observer] });

        assert.deepEqual(
            atEndOfRepair,
            { isResumed: false, requests: requestsBeforeRestart },
            "no run sends a request while the repair runs",
        );
        assert.equal((await second.ctx.jobStore.getJob(job.id)).status, "in_progress");
        const meta = await readConversationMeta(second.ctx.host, job.leadConversation);
        assert.equal(meta?.parked, null);
        assert.deepEqual(meta?.held, []);
        await until("the lead to take the message", () => rig.modelInputs.some((users) => users.includes(HELD_TEXT)), {
            timeoutMs: WAIT_MS,
        });
        assert.equal(rig.modelInputs.filter((users) => users.includes(HELD_TEXT)).length, 1);
        assert.deepEqual(rulesOf(await repairsOf(second.ctx, job.id)), [3]);
        heldCall.release();
    });
});

describe("rule 3: the delivery of held messages is owed past the repair", () => {
    async function bootWithHeldMessage(rig: Rig, isParked: boolean) {
        const first = await rig.boot();
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await parkConversation(first.ctx.host, job.leadConversation, { waitingFor: "reports", continueOn: "all" });
        await first.ctx.jobStore.applyAction(job.id, "block", { blockedReason: REASON }, daemonAuthor);
        await steerConversation(first.ctx.host, job.leadConversation, {
            content: HELD_TEXT,
            mode: "followUp",
            actor: teamMember,
            requestId: "held-1",
        });
        if (!isParked) await unparkConversation(first.ctx.host, job.leadConversation);
        await first.stop();
        return job;
    }

    it("keeps the job Blocked until the host has resumed", async () => {
        const rig = await createRig();
        const job = await bootWithHeldMessage(rig, true);
        let statusAtEndOfRepair = "";
        let ctxAtRepair: ServiceContext | undefined;
        const observer: DaemonComponent = {
            name: "observer",
            start: async () => undefined,
            repair: async (ctx) => {
                ctxAtRepair = ctx;
                statusAtEndOfRepair = (await ctx.jobStore.getJob(job.id)).status;
            },
        };

        const second = await rig.boot({ components: [observer] });

        assert.ok(ctxAtRepair);
        assert.equal(statusAtEndOfRepair, "blocked");
        assert.equal((await second.ctx.jobStore.getJob(job.id)).status, "in_progress");
    });

    it("does not park a lead that holds a message and is not parked", async () => {
        const rig = await createRig();
        const job = await bootWithHeldMessage(rig, false);

        const second = await rig.boot();

        assert.deepEqual(rulesOf(await repairsOf(second.ctx, job.id)), [3]);
        assert.equal((await readConversationMeta(second.ctx.host, job.leadConversation))?.parked, null);
        await until("the lead to take the message", () => rig.modelInputs.some((users) => users.includes(HELD_TEXT)), {
            timeoutMs: WAIT_MS,
        });
    });

    it("applies the rule again at the next start when the start stops after the repair", async () => {
        const rig = await createRig();
        const job = await bootWithHeldMessage(rig, true);
        const crash: DaemonComponent = {
            name: "crash",
            start: async () => undefined,
            repair: async () => {
                throw new Error("crash after the jobs repair");
            },
        };
        const failed = await rig.boot({ components: [crash], isStartupExpectedToFail: true });
        await failed.stop();

        const second = await rig.boot();

        assert.equal((await second.ctx.jobStore.getJob(job.id)).status, "in_progress");
        assert.deepEqual(rulesOf(await repairsOf(second.ctx, job.id)), [3, 3]);
        await until("the lead to take the message", () => rig.modelInputs.some((users) => users.includes(HELD_TEXT)), {
            timeoutMs: WAIT_MS,
        });
        assert.equal(rig.modelInputs.filter((users) => users.includes(HELD_TEXT)).length, 1);
    });
});

describe("rule 3: a block the lead makes while the held messages are delivered", () => {
    it("stands: the job stays Blocked and the lead stays parked for an answer", async () => {
        const rig = await createRig();
        const daemon = await rig.boot();
        const job = await daemon.createJob();
        await until("the lead to be idle", () => isIdle(daemon.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await parkConversation(daemon.ctx.host, job.leadConversation, { waitingFor: "reports", continueOn: "all" });
        await daemon.ctx.jobStore.applyAction(job.id, "block", { blockedReason: REASON }, daemonAuthor);
        await steerConversation(daemon.ctx.host, job.leadConversation, {
            content: HELD_TEXT,
            mode: "followUp",
            actor: teamMember,
            requestId: "held-1",
        });
        // The lead's run blocks the job the first time the delivery reads the job after its submit resumed it.
        let isBlockedByLead = false;
        const blockOnceResumed = async (): Promise<void> => {
            if (isBlockedByLead || (await daemon.ctx.jobStore.getJob(job.id)).status !== "in_progress") return;
            isBlockedByLead = true;
            await blockJob(daemon.deps, job.id, "lead asks", daemonAuthor);
        };
        const jobStore = new Proxy(daemon.ctx.jobStore, {
            get(target, property) {
                const member = Reflect.get(target, property, target);
                if (typeof member !== "function") return member;
                if (property !== "getJob" && property !== "listHistory") return member.bind(target);
                return async (...args: unknown[]) => {
                    await blockOnceResumed();
                    return member.apply(target, args);
                };
            },
        });

        await deliverPendingHeld({ ctx: { ...daemon.ctx, jobStore }, options: daemon.deps.options }, [
            { conversationId: job.leadConversation, jobId: job.id },
        ]);

        assert.ok(isBlockedByLead, "the lead blocked the job after the delivery's submit");
        assert.equal((await daemon.ctx.jobStore.getJob(job.id)).status, "blocked");
        const parked = (await readConversationMeta(daemon.ctx.host, job.leadConversation))?.parked;
        assert.deepEqual(parked, { waitingFor: "answer", continueOn: "each" });
    });
});

describe("rule 3: input the lead took since the job blocked", () => {
    it("resumes the job when an idle parked lead took the answer before the crash", async () => {
        const rig = await createRig();
        const first = await rig.boot({ afterWrite: crashAt("lead-input") });
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await blockJob(first.deps, job.id, REASON, teamMember);
        // The answer reaches the idle lead and is taken; the crash comes before the job's resume is written.
        await assert.rejects(
            steerConversation(first.ctx.host, job.leadConversation, {
                content: HELD_TEXT,
                mode: "followUp",
                actor: teamMember,
                requestId: "answer-1",
            }),
            /crash at lead-input/,
        );
        assert.equal((await first.ctx.jobStore.getJob(job.id)).status, "blocked");
        assert.equal(await hasQueuedInput(first.ctx.host, job.leadConversation), false);
        assert.equal((await readConversationMeta(first.ctx.host, job.leadConversation))?.held.length, 0);
        await until("the lead to be idle again", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await first.stop();

        const second = await rig.boot();

        const stored = await second.ctx.jobStore.getJob(job.id);
        assert.equal(stored.status, "in_progress");
        assert.equal(stored.blockedReason, undefined);
        assert.equal((await readConversationMeta(second.ctx.host, job.leadConversation))?.parked, null);
        assert.deepEqual(rulesOf(await repairsOf(second.ctx, job.id)), [3]);
    });
});

describe("rule 4: a Done job with a conversation that isn't closed", () => {
    it("closes and aborts a parked lead and writes one repair entry", async () => {
        const rig = await createRig();
        const first = await rig.boot({ afterWrite: crashAt("job-cancelled") });
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await blockJob(first.deps, job.id, REASON, teamMember);
        await assert.rejects(cancelJob(first.deps, job.id, "no longer needed", teamMember), /crash at job-cancelled/);
        assert.notEqual((await readConversationMeta(first.ctx.host, job.leadConversation))?.parked, null);
        await first.stop();

        const second = await rig.boot();

        const meta = await readConversationMeta(second.ctx.host, job.leadConversation);
        assert.equal(meta?.closed, true);
        assert.equal(meta?.parked, null);
        assert.deepEqual(didsOf(await repairsOf(second.ctx, job.id)), [RULE_4]);
        const length = (await historyOf(second.ctx, job.id)).length;
        await second.stop();

        const third = await rig.boot();

        assert.equal((await historyOf(third.ctx, job.id)).length, length);
    });

    it("closes an idle lead that waits for nothing", async () => {
        const rig = await createRig();
        const first = await rig.boot({ afterWrite: crashAt("job-completed") });
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await first.ctx.jobStore.updateFields(job.id, { definitionOfDone: "the work is stopped" }, teamMember);
        await assert.rejects(completeJob(first.deps, job.id, "done", teamMember), /crash at job-completed/);
        await first.stop();

        const second = await rig.boot();

        assert.equal((await readConversationMeta(second.ctx.host, job.leadConversation))?.closed, true);
        assert.equal(await isIdle(second.ctx, job.leadConversation), true);
        assert.deepEqual(didsOf(await repairsOf(second.ctx, job.id)), [RULE_4]);
        assert.equal(rig.modelInputs.length, 1);
    });
});

describe("rule 4: a closed conversation of a Done job with a run or queued input", () => {
    it("aborts a closed lead whose run was in flight when its mark was committed", async () => {
        const rig = await createRig();
        const first = await rig.boot({ afterWrite: crashAt("conversations-closed") });
        const heldCall = rig.hold();
        const job = await first.createJob();
        await until("the lead's run to be in its model call", () => rig.modelInputs.length === 1, {
            timeoutMs: WAIT_MS,
        });
        await assert.rejects(cancelJob(first.deps, job.id, "no longer needed", teamMember), /crash at conversations/);
        assert.equal((await readConversationMeta(first.ctx.host, job.leadConversation))?.closed, true);
        await first.stop();

        const second = await rig.boot();

        assert.deepEqual(didsOf(await repairsOf(second.ctx, job.id)), [RULE_4]);
        assert.equal((await readConversationMeta(second.ctx.host, job.leadConversation))?.closed, true);
        assert.equal(await isIdle(second.ctx, job.leadConversation), true);
        heldCall.release();
        assert.equal(rig.modelInputs.length, 1);
    });

    it("aborts a closed lead with input queued for its run, which no model turn takes", async () => {
        const rig = await createRig();
        const first = await rig.boot({ afterWrite: crashAt("conversations-closed") });
        const heldCall = rig.hold();
        const job = await first.createJob();
        await until("the lead's run to be in its model call", () => rig.modelInputs.length === 1, {
            timeoutMs: WAIT_MS,
        });
        await steerConversation(first.ctx.host, job.leadConversation, {
            content: HELD_TEXT,
            mode: "followUp",
            actor: teamMember,
            requestId: "queued-1",
        });
        assert.equal(await hasQueuedInput(first.ctx.host, job.leadConversation), true);
        await assert.rejects(cancelJob(first.deps, job.id, "no longer needed", teamMember), /crash at conversations/);
        await first.stop();

        const second = await rig.boot();

        assert.deepEqual(didsOf(await repairsOf(second.ctx, job.id)), [RULE_4]);
        assert.equal(await isIdle(second.ctx, job.leadConversation), true);
        heldCall.release();
        await second.stop();
        assert.equal(rig.modelInputs.length, 1);
        assert.ok(!rig.modelInputs.flat().includes(HELD_TEXT));
    });

    it("aborts an idle closed lead whose inbox still holds an input", async () => {
        const rig = await createRig();
        const first = await rig.boot({ afterWrite: crashAt("conversations-closed") });
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await assert.rejects(cancelJob(first.deps, job.id, "no longer needed", teamMember), /crash at conversations/);
        // No public path leaves input queued on an idle conversation, so the test places one in its inbox.
        await internalHarness(first.ctx.host).commit(async (tx) => {
            const id = Number(job.leadConversation) as never;
            const submission = await tx.createSubmission({ conversationId: id, type: "input", status: "queued" });
            (await tx.doc(InboxDoc, id)).items.push({
                id: submission.id,
                mode: "followUp",
                content: HELD_TEXT as never,
            });
        }, BACKGROUND_CONTEXT);
        await first.stop();

        const second = await rig.boot();

        assert.deepEqual(didsOf(await repairsOf(second.ctx, job.id)), [RULE_4]);
        assert.equal(await isIdle(second.ctx, job.leadConversation), true);
        assert.equal(rig.modelInputs.length, 1);
    });
});

describe("rule 4: a closed idle conversation of a Done job with a running compaction", () => {
    it("fires, records the repair and aborts the compaction, which places no summary and sends no request", async () => {
        const rig = await createRig({ isCompactingAtSecondTurn: true });
        const first = await rig.boot({ afterWrite: crashAt("conversations-closed") });
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await steerConversation(first.ctx.host, job.leadConversation, {
            content: HELD_TEXT,
            mode: "followUp",
            actor: teamMember,
            requestId: "second-turn",
        });
        await until("the compaction to run", () => rig.modelInputs.length === 2 && rig.summaryRequests() === 1, {
            timeoutMs: WAIT_MS,
        });
        await assert.rejects(cancelJob(first.deps, job.id, "no longer needed", teamMember), /crash at conversations/);
        assert.equal((await readConversationMeta(first.ctx.host, job.leadConversation))?.closed, true);
        await first.stop();

        const second = await rig.boot();

        assert.deepEqual(didsOf(await repairsOf(second.ctx, job.id)), [RULE_4]);
        assert.equal(await isIdle(second.ctx, job.leadConversation), true);
        assert.equal(rig.summaryRequests(), 1, "the compaction sends no further request");
        assert.equal(rig.modelInputs.length, 2, "no model turn follows");
        const { entries } = await second.ctx.host.readEntries(job.leadConversation, { limit: 100 });
        assert.ok(!entries.some((entry) => entry.kind === "pi.compaction"), "no compaction entry is placed");
    });
});

describe("rules 3 and 4: jobs with nothing to repair", () => {
    it("writes nothing for an In progress job whose parked lead holds a message for its reports", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await parkConversation(first.ctx.host, job.leadConversation, { waitingFor: "reports", continueOn: "all" });
        await steerConversation(first.ctx.host, job.leadConversation, {
            content: HELD_TEXT,
            mode: "followUp",
            actor: teamMember,
            requestId: "held-1",
        });
        await first.stop();

        const second = await rig.boot();

        assert.deepEqual(await repairsOf(second.ctx, job.id), []);
        assert.equal((await readConversationMeta(second.ctx.host, job.leadConversation))?.held.length, 1);
    });

    it("writes nothing for a Done job whose conversations are closed, idle and without queued input", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await cancelJob(first.deps, job.id, "no longer needed", teamMember);
        assert.equal((await readConversationMeta(first.ctx.host, job.leadConversation))?.closed, true);
        assert.equal(await hasQueuedInput(first.ctx.host, job.leadConversation), false);
        await first.stop();

        const second = await rig.boot();

        assert.deepEqual(await repairsOf(second.ctx, job.id), []);
    });
});

describe("rule 4: a Done job whose compaction was aborted when the job ended", () => {
    it("writes no repair at the next start", async () => {
        const rig = await createRig({ isCompactingAtSecondTurn: true });
        const first = await rig.boot();
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await steerConversation(first.ctx.host, job.leadConversation, {
            content: HELD_TEXT,
            mode: "followUp",
            actor: teamMember,
            requestId: "second-turn",
        });
        await until("the compaction to run", () => rig.modelInputs.length === 2 && rig.summaryRequests() === 1, {
            timeoutMs: WAIT_MS,
        });
        await cancelJob(first.deps, job.id, "no longer needed", teamMember);
        await until("the compaction to stop", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        assert.equal(await hasQueuedInput(first.ctx.host, job.leadConversation), false);
        await first.stop();

        const second = await rig.boot();

        assert.deepEqual(await repairsOf(second.ctx, job.id), []);
        assert.equal(rig.summaryRequests(), 1);
    });
});

describe("the cost of the repair", () => {
    it("lists the conversations once, however many Done jobs the instance holds", async () => {
        const rig = await createRig();
        const booted = await rig.boot({ turnEndRule: true });
        for (let count = 0; count < 5; count += 1) {
            const job = await booted.createJob();
            await until("the lead to be idle", () => isIdle(booted.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
            await cancelJob(booted.deps, job.id, "no longer needed", teamMember);
        }
        const { host } = booted.ctx;
        const listConversations = host.listConversations;
        let listings = 0;
        host.listConversations = () => {
            listings += 1;
            return listConversations();
        };

        try {
            await repairJobs(booted.deps);
        } finally {
            host.listConversations = listConversations;
        }

        assert.equal(listings, 1);
    });
});

// What a conversation closed before v0.10 can hold: a queued reset behind the closed mark, which closing now empties.
async function queueResetBeforeClosedMark(ctx: ServiceContext, conversationId: string): Promise<void> {
    const id = Number(conversationId) as never;
    await internalHarness(ctx.host).commit(async (tx) => {
        const submission = await tx.createSubmission({ conversationId: id, type: "write", status: "queued" });
        (await tx.doc(InboxDoc, id)).items.push({
            id: submission.id,
            mode: "write",
            entry: { kind: "pi.reset", head: "self" },
        } as never);
    }, BACKGROUND_CONTEXT);
}

describe("rule 4: a closed conversation of a Done job with a queued write", () => {
    it("writes no repair over two starts for an idle closed lead whose inbox holds only a reset", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await cancelJob(first.deps, job.id, "no longer needed", teamMember);
        await queueResetBeforeClosedMark(first.ctx, job.leadConversation);
        const modes = (await inboxOf(first.ctx, job.leadConversation)).map((item) => item.mode);
        assert.ok(modes.includes("write"), "the reset is queued");
        assert.ok(!modes.some((mode) => mode === "steer" || mode === "followUp"), "no input is queued");
        assert.equal((await readConversationMeta(first.ctx.host, job.leadConversation))?.closed, true);
        await first.stop();

        for (const start of ["second", "third"]) {
            const booted = await rig.boot();
            assert.deepEqual(await repairsOf(booted.ctx, job.id), [], `${start} start`);
            await booted.stop();
        }
    });
});

describe("rule 4: an unclosed conversation of a Done job with queued items", () => {
    it("empties the inbox when it closes the conversation, and a repeated start writes nothing more", async () => {
        const rig = await createRig();
        const first = await rig.boot({ afterWrite: crashAt("job-cancelled") });
        const heldCall = rig.hold();
        const job = await first.createJob();
        await until("the lead's run to be in its model call", () => rig.modelInputs.length === 1, {
            timeoutMs: WAIT_MS,
        });
        await first.daemon.catalogue.invoke("conversations.reset", { conversationId: job.leadConversation }, webCaller);
        assert.deepEqual(
            (await inboxOf(first.ctx, job.leadConversation)).map((item) => item.mode),
            ["write"],
        );
        await assert.rejects(cancelJob(first.deps, job.id, "no longer needed", teamMember), /crash at job-cancelled/);
        await first.stop();

        const second = await rig.boot();

        assert.deepEqual(didsOf(await repairsOf(second.ctx, job.id)), [RULE_4]);
        assert.deepEqual(await inboxOf(second.ctx, job.leadConversation), []);
        await second.stop();
        const third = await rig.boot();
        assert.deepEqual(didsOf(await repairsOf(third.ctx, job.id)), [RULE_4]);
        assert.deepEqual(await inboxOf(third.ctx, job.leadConversation), []);
        heldCall.release();
    });
});

describe("rule 4: unclosed conversations that run or await a report", () => {
    it("aborts a lead whose run was in flight", async () => {
        const rig = await createRig();
        const first = await rig.boot({ afterWrite: crashAt("job-cancelled") });
        const heldCall = rig.hold();
        const job = await first.createJob();
        await until("the lead's run to be in its model call", () => rig.modelInputs.length === 1, {
            timeoutMs: WAIT_MS,
        });
        await assert.rejects(cancelJob(first.deps, job.id, "no longer needed", teamMember), /crash at job-cancelled/);
        await first.stop();

        const second = await rig.boot();

        assert.deepEqual(didsOf(await repairsOf(second.ctx, job.id)), [RULE_4]);
        assert.equal((await readConversationMeta(second.ctx.host, job.leadConversation))?.closed, true);
        assert.equal(await isIdle(second.ctx, job.leadConversation), true);
        heldCall.release();
        assert.equal(rig.modelInputs.length, 1);
    });

    it("clears a lead that awaits a report", async () => {
        const rig = await createRig();
        const first = await rig.boot({ afterWrite: crashAt("job-cancelled") });
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await assert.rejects(cancelJob(first.deps, job.id, "no longer needed", teamMember), /crash at job-cancelled/);
        await internalHarness(first.ctx.host).commit(async (tx) => {
            const meta = await tx.doc(conversationMetaDoc, Number(job.leadConversation) as never);
            meta.awaiting.push("99");
        }, BACKGROUND_CONTEXT);
        await first.stop();

        const second = await rig.boot();

        const meta = await readConversationMeta(second.ctx.host, job.leadConversation);
        assert.equal(meta?.closed, true);
        assert.deepEqual(meta?.awaiting, []);
        assert.deepEqual(didsOf(await repairsOf(second.ctx, job.id)), [RULE_4]);
    });
});

describe("the turn-end check at startup", () => {
    /** Boots a daemon whose turn-end hook throws from its `crashOn`th call on, and counts the calls. */
    async function bootCrashingAtTurnEnd(rig: Rig, crashOn: number) {
        const calls = { count: 0 };
        const booted = await rig.boot({
            turnEndRule: true,
            afterWrite: (point) => {
                if (point !== "turn-ended") return;
                calls.count += 1;
                if (calls.count >= crashOn) throw new Error("crash at turn-ended");
            },
        });
        return { booted, calls };
    }

    async function createJobWithDefinitionOfDone(rig: Rig, booted: Booted) {
        const heldCall = rig.hold();
        const job = await booted.createJob();
        await until("the lead's run to be in its model call", () => rig.modelInputs.length === 1, {
            timeoutMs: WAIT_MS,
        });
        await booted.ctx.jobStore.updateFields(job.id, { definitionOfDone: "the report is filed" }, teamMember);
        heldCall.release();
        return job;
    }

    const isReminderSubmitted = (booted: Booted, job: { id: string; leadConversation: string }) =>
        hasSubmissionWithRequestId(booted.ctx.host, job.leadConversation, reminderRequestId(job.id, 0));

    it("reminds the lead of an In progress job whose turn ended before the daemon handled it", async () => {
        const rig = await createRig();
        const { booted: first, calls } = await bootCrashingAtTurnEnd(rig, 1);
        const job = await createJobWithDefinitionOfDone(rig, first);
        await until("the turn-end hook", () => calls.count === 1, { timeoutMs: WAIT_MS });
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await first.stop();

        const second = await rig.boot({ turnEndRule: true });

        assert.equal(await isReminderSubmitted(second, job), true);
        await until("the reminder to arrive", () => rig.modelInputs.some((users) => users.includes(REMINDER_TEXT)), {
            timeoutMs: WAIT_MS,
        });
        assert.deepEqual(await repairsOf(second.ctx, job.id), []);
    });

    it("sends no model request before the host resumes, then submits the reminder once", async () => {
        const rig = await createRig();
        const { booted: first, calls } = await bootCrashingAtTurnEnd(rig, 1);
        const job = await createJobWithDefinitionOfDone(rig, first);
        await until("the turn-end hook", () => calls.count === 1, { timeoutMs: WAIT_MS });
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        const heldCall = rig.hold();
        await first.createJob();
        await until("the other job's run to be in its model call", () => rig.modelInputs.length === 2, {
            timeoutMs: WAIT_MS,
        });
        await first.stop();
        const requestsBeforeRestart = rig.modelInputs.length;
        const { observer, atEndOfRepair } = repairObserver(rig);

        const second = await rig.boot({ turnEndRule: true, components: [observer] });

        assert.deepEqual(
            atEndOfRepair,
            { isResumed: false, requests: requestsBeforeRestart },
            "no run sends a request while the repair runs",
        );
        assert.equal(await isReminderSubmitted(second, job), true);
        await until("the reminder to arrive", () => rig.modelInputs.some((users) => users.includes(REMINDER_TEXT)), {
            timeoutMs: WAIT_MS,
        });
        assert.equal(rig.modelInputs.filter((users) => users.includes(REMINDER_TEXT)).length, 1);
        heldCall.release();
    });

    it("blocks the job when the reminder was spent before the restart", async () => {
        const rig = await createRig();
        const { booted: first, calls } = await bootCrashingAtTurnEnd(rig, 2);
        const job = await createJobWithDefinitionOfDone(rig, first);
        await until("the second turn-end hook", () => calls.count === 2, { timeoutMs: WAIT_MS });
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await first.stop();

        const second = await rig.boot({ turnEndRule: true });

        const stored = await second.ctx.jobStore.getJob(job.id);
        assert.equal(stored.status, "blocked");
        assert.ok(stored.blockedReason);
        assert.notEqual((await readConversationMeta(second.ctx.host, job.leadConversation))?.parked, null);
        const blocks = (await historyOf(second.ctx, job.id)).filter((entry) => entry.new === "blocked");
        assert.deepEqual(
            blocks.map((entry) => entry.author),
            [daemonAuthor],
        );
    });

    it("blocks the job when its definition of done is empty", async () => {
        const rig = await createRig();
        const { booted: first, calls } = await bootCrashingAtTurnEnd(rig, 1);
        const job = await first.createJob();
        await until("the turn-end hook", () => calls.count === 1, { timeoutMs: WAIT_MS });
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await first.stop();

        const second = await rig.boot({ turnEndRule: true });

        assert.equal((await second.ctx.jobStore.getJob(job.id)).status, "blocked");
        assert.equal(await isReminderSubmitted(second, job), false);
    });

    it("applies nothing when the Jobs component has no turn-end rule", async () => {
        const rig = await createRig();
        const { booted: first, calls } = await bootCrashingAtTurnEnd(rig, 1);
        const job = await createJobWithDefinitionOfDone(rig, first);
        await until("the turn-end hook", () => calls.count === 1, { timeoutMs: WAIT_MS });
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await first.stop();

        const second = await rig.boot({ turnEndRule: false });

        assert.equal(await isReminderSubmitted(second, job), false);
    });

    it("leaves a lead whose run resumes alone", async () => {
        const rig = await createRig();
        const { booted: first } = await bootCrashingAtTurnEnd(rig, 1);
        const heldCall = rig.hold();
        const job = await first.createJob();
        await until("the lead's run to be in its model call", () => rig.modelInputs.length === 1, {
            timeoutMs: WAIT_MS,
        });
        await first.ctx.jobStore.updateFields(job.id, { definitionOfDone: "the report is filed" }, teamMember);
        await first.stop();

        const second = await rig.boot({ turnEndRule: true });

        assert.equal(await isReminderSubmitted(second, job), false);
        assert.equal((await second.ctx.jobStore.getJob(job.id)).status, "in_progress");
        heldCall.release();
    });
});

// Tasks of a test extension on a Done job's lead: one that lives until it is aborted, and one whose abort is held until
// the test lets it finish. They show which work rule 4 marks and what the daemon waits for before it is ready.
const untilSignalled = (signal: AbortSignal) =>
    new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
    });
const heldAborts = { entered: false, release: Promise.withResolvers<void>() };
const abortedOutcome = { status: "terminal", outcome: { status: "aborted" } } as never;
const livingTask = (name: string) =>
    defineTask<null, { phase: "living" }, null>({
        name,
        version: 1,
        initial: () => ({ phase: "living" }),
        phases: { living: async (_task, runtime) => untilSignalled(runtime.signal) },
        abort: async (_task, runtime, taskContext) => {
            if (name === SLOW_ABORT_TASK) {
                heldAborts.entered = true;
                await heldAborts.release.promise;
            }
            await runtime.commit(() => abortedOutcome, taskContext);
        },
    });
const BACKGROUND_TASK = "test.background_living";
const SLOW_ABORT_TASK = "test.slow_abort";
const backgroundTask = livingTask(BACKGROUND_TASK);
const slowAbortTask = livingTask(SLOW_ABORT_TASK);
const taskComponent: DaemonComponent = {
    name: "test-tasks",
    extensions: [defineExtension({ name: "test-tasks", tasks: [backgroundTask, slowAbortTask] })],
};

async function createTaskOn(
    ctx: ServiceContext,
    conversationId: string,
    task: typeof backgroundTask,
    isBackground: boolean,
): Promise<void> {
    const conversation = await internalHarness(ctx.host).conversation(
        Number(conversationId) as never,
        BACKGROUND_CONTEXT,
    );
    assert.ok(conversation, "the conversation exists");
    await conversation.commit(
        (tx) => tx.createTask(task, null, { ownership: { kind: "conversation" }, background: isBackground }),
        BACKGROUND_CONTEXT,
    );
}

async function liveTasksOf(ctx: ServiceContext) {
    return (await internalHarness(ctx.host).inspect(BACKGROUND_CONTEXT)).tasks.map((task) => task.record);
}

describe("rule 4: queued input of a closed conversation of a Done job", () => {
    it("settles a queued input and a queued write unanswered and sends no request for them", async () => {
        const rig = await createRig();
        const first = await rig.boot();
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await cancelJob(first.deps, job.id, "no longer needed", teamMember);
        const id = Number(job.leadConversation) as never;
        const queued = await internalHarness(first.ctx.host).commit(async (tx) => {
            const input = await tx.createSubmission({ conversationId: id, type: "input", status: "queued" });
            const write = await tx.createSubmission({ conversationId: id, type: "write", status: "queued" });
            const items = (await tx.doc(InboxDoc, id)).items;
            items.push({ id: input.id, mode: "followUp", content: HELD_TEXT as never });
            items.push({ id: write.id, mode: "write", entry: { kind: "pi.reset", head: "self" } } as never);
            return { input: input.id, write: write.id };
        }, BACKGROUND_CONTEXT);
        await first.stop();

        const second = await rig.boot();

        assert.deepEqual(didsOf(await repairsOf(second.ctx, job.id)), [RULE_4]);
        assert.deepEqual(await inboxOf(second.ctx, job.leadConversation), []);
        const harness = internalHarness(second.ctx.host);
        for (const submission of [queued.input, queued.write]) {
            const record = await (await harness.submission(submission, BACKGROUND_CONTEXT))?.status(BACKGROUND_CONTEXT);
            assert.equal(record?.status, "unanswered");
        }
        assert.equal(rig.modelInputs.length, 1, "no request follows");
        assert.ok(!rig.modelInputs.flat().includes(HELD_TEXT));
    });
});

describe("rule 4: background work of a closed conversation of a Done job", () => {
    it("leaves a background task that is not a compaction running, and aborts the ordinary task beside it", async () => {
        const rig = await createRig();
        const first = await rig.boot({ components: [taskComponent] });
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await cancelJob(first.deps, job.id, "no longer needed", teamMember);
        await createTaskOn(first.ctx, job.leadConversation, backgroundTask, true);
        await createTaskOn(first.ctx, job.leadConversation, slowAbortTask, false);
        heldAborts.release.resolve();
        await first.stop();

        const second = await rig.boot({ components: [taskComponent] });

        assert.deepEqual(didsOf(await repairsOf(second.ctx, job.id)), [RULE_4]);
        const tasks = await liveTasksOf(second.ctx);
        assert.deepEqual(
            tasks.map((task) => task.kind),
            [BACKGROUND_TASK],
            "only the background task is live",
        );
        assert.equal(tasks[0]?.abortRequested, false, "the background task is not marked");
    });

    it("aborts a background compaction", async () => {
        const rig = await createRig({ isCompactingAtSecondTurn: true });
        const first = await rig.boot({ afterWrite: crashAt("conversations-closed") });
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await steerConversation(first.ctx.host, job.leadConversation, {
            content: HELD_TEXT,
            mode: "followUp",
            actor: teamMember,
            requestId: "second-turn",
        });
        await until("the compaction to run", () => rig.modelInputs.length === 2 && rig.summaryRequests() === 1, {
            timeoutMs: WAIT_MS,
        });
        await assert.rejects(cancelJob(first.deps, job.id, "no longer needed", teamMember), /crash at conversations/);
        assert.deepEqual(
            (await liveTasksOf(first.ctx)).filter((task) => task.background).map((task) => task.kind),
            ["pi.compaction"],
            "a background compaction is live",
        );
        await first.stop();

        const second = await rig.boot();

        assert.deepEqual(await liveTasksOf(second.ctx), [], "the compaction is aborted");
    });
});

describe("rule 4: the wait after the host resumes", () => {
    it("keeps the daemon starting until the marked conversation is idle", async () => {
        heldAborts.entered = false;
        heldAborts.release = Promise.withResolvers<void>();
        const rig = await createRig();
        const first = await rig.boot({ components: [taskComponent] });
        const job = await first.createJob();
        await until("the lead to be idle", () => isIdle(first.ctx, job.leadConversation), { timeoutMs: WAIT_MS });
        await cancelJob(first.deps, job.id, "no longer needed", teamMember);
        await createTaskOn(first.ctx, job.leadConversation, slowAbortTask, false);
        await first.stop();
        heldAborts.entered = false;

        const second = await rig.boot({ components: [taskComponent], isReadyAwaited: false });

        await until("the abort of the marked task to begin", () => heldAborts.entered, { timeoutMs: WAIT_MS });
        // Not an event: the startup shows no step between the start of the abort and the opening of the listeners.
        await pause(
            SETTLE_MS,
            "the startup shows no step between the start of the abort and the opening of the listeners",
        );
        assert.equal(second.daemon.phase(), "starting", "listeners do not open while the abort is running");
        heldAborts.release.resolve();
        await until("the daemon to become ready", () => second.daemon.phase() === "ready", { timeoutMs: WAIT_MS });
    });
});

import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { DaemonComponent, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { hasQueuedInput } from "../../src/host/conversation_control.ts";
import { createSeatedConversation, readConversationMeta, SEAT_RECORD_KIND } from "../../src/host/seating.ts";
import { createJobsComponent, type WritePoint } from "../../src/jobs/jobs_component.ts";
import { scheduledRunNotice } from "../../src/prompt/role_prompt.ts";
import {
    type LeadStart,
    MAX_KEY_LENGTH,
    ScheduledRunBusyError,
    startLeadConversation,
} from "../../src/service/job_operations.ts";
import { type Caller, ServiceError } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const quietLogger = createLogger({ stream: { write: () => true } });
const caller: Caller = { actor: { kind: "team_member", wayIn: "cli" } };
const cliCaller: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
const scheduleOrigin = { kind: "schedule", entry: "nightly", fireTime: "2026-10-31T02:00:00Z" } as const;
const requestOrigin = { kind: "request", wayIn: "cli" } as const;

type JobResult = {
    id: string;
    number: string;
    status: string;
    statedBy?: string;
    request: { text: string; origin: unknown };
    resolution?: { kind: string; justification: string };
    leadConversation?: string;
};
type AfterWrite = (point: WritePoint, jobId: string) => void | Promise<void>;

// What the tests name of a lead's start; the rest is the default of a team member's request over the command line.
type LeadStartInput = Pick<LeadStart, "jobId" | "firstInput"> & Partial<LeadStart>;

type Started = {
    ctx: ServiceContext;
    provider: string;
    startLead(input: LeadStartInput): Promise<{ conversationId: string; created: boolean }>;
    create(input: Record<string, unknown>, as?: Caller): Promise<JobResult>;
    invoke(name: string, input: unknown): Promise<unknown>;
    folder(name: string): Promise<string>;
    seatConversation(slot?: { scope: string; key: string }): Promise<string>;
    answerCount(conversationId: string): Promise<number>;
    userInputs(conversationId: string): Promise<string[]>;
    seatRecords(conversationId: string): Promise<unknown[]>;
    conversationCount(): Promise<number>;
};

async function start(afterWrite?: (started: Started) => AfterWrite): Promise<Started> {
    const env = await createHermeticEnv({ helperRole: true });
    const fake = registerFauxProvider({
        models: [
            { id: "model-one", reasoning: true },
            { id: "model-two", reasoning: true },
        ],
    });
    const answer = async () => {
        fake.appendResponses([answer]);
        return fauxAssistantMessage("done");
    };
    fake.setResponses([answer]);
    deferCleanup(() => fake.unregister());
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    const agents = await createAgentsComponent({ logger: quietLogger });
    let started: Started | undefined;
    const jobs = await createJobsComponent({
        agents,
        logger: quietLogger,
        turnEndRule: false,
        ...(afterWrite && { afterWrite: (point, jobId) => afterWrite(started as Started)(point, jobId) }),
    });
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
    started = {
        ctx,
        provider,
        create: (input, as = caller) => daemon.catalogue.invoke("jobs.create", input, as) as never,
        invoke: (name, input) => daemon.catalogue.invoke(name, input, caller),
        startLead: (input) =>
            startLeadConversation(ctx, agents, {
                origin: requestOrigin,
                overrides: {},
                actor: { kind: "team_member", wayIn: "cli" },
                ...input,
            }),
        async folder(name) {
            const path = join(env.root, name);
            await mkdir(path);
            await chmod(path, 0o700);
            await agents.runtime().workspaces.register(path);
            return path;
        },
        async seatConversation(slot = { scope: "test", key: "existing" }) {
            const { conversationId } = await createSeatedConversation(ctx.host, {
                ...slot,
                job: { jobId: "other-job", isLead: true, origin: requestOrigin, depth: 0 },
                seat: agents.runtime().catalog.seatFor("helper"),
                actor: caller.actor as never,
            });
            return conversationId;
        },
        async userInputs(conversationId) {
            const page = await ctx.host.readEntries(conversationId, { limit: 100 });
            return page.entries.filter((entry) => entry.kind === "pi.user").map((entry) => JSON.stringify(entry.data));
        },
        async answerCount(conversationId) {
            const page = await ctx.host.readEntries(conversationId, { limit: 100 });
            return page.entries.filter((entry) => entry.kind === "pi.assistant").length;
        },
        async seatRecords(conversationId) {
            const page = await ctx.host.readEntries(conversationId, { limit: 100 });
            return page.entries.filter((entry) => entry.kind === SEAT_RECORD_KIND).map((entry) => entry.data);
        },
        async conversationCount() {
            return (await ctx.host.listConversations()).length;
        },
    };
    return started;
}

async function refusalCode(action: Promise<unknown>): Promise<string> {
    try {
        await action;
    } catch (error) {
        assert.ok(error instanceof ServiceError, `expected ServiceError, got ${String(error)}`);
        return error.code;
    }
    throw new Error("expected the operation to be refused");
}

async function waitForInputs(started: Started, conversationId: string, count: number): Promise<string[]> {
    return until(
        `${count} inputs of ${conversationId}`,
        async () => {
            const inputs = await started.userInputs(conversationId);
            return inputs.length >= count ? inputs : undefined;
        },
        { timeoutMs: WAIT_MS },
    );
}

// The text of the one user message a fake-model input records.
function firstInputText(input: string | undefined): string | undefined {
    const [message] = JSON.parse(input ?? "[]") as { content: string }[];
    return message?.content;
}

// Returns the answer count once it reaches `count` or the wait ends.
async function waitForIdleAndEmpty(started: Started, conversationId: string): Promise<void> {
    const { host } = started.ctx;
    await until(
        "the conversation to be idle with nothing queued",
        async () =>
            !(
                (await host.conversationInfo(conversationId))?.busy !== false ||
                (await hasQueuedInput(host, conversationId))
            ),
        { timeoutMs: WAIT_MS },
    );
}

async function waitForAnswers(started: Started, conversationId: string, count: number) {
    return until(
        `${count} answers of ${conversationId}`,
        async () => {
            const answers = await started.answerCount(conversationId);
            return answers >= count ? answers : undefined;
        },
        { timeoutMs: WAIT_MS },
    );
}

describe("startLeadConversation", () => {
    it("seats the lead conversation as bob with its defaults, its job links and the first input", async () => {
        const started = await start();

        const result = await started.startLead({
            jobId: "job-1",
            firstInput: "plan the release",
        });

        assert.equal(result.created, true);
        const meta = await readConversationMeta(started.ctx.host, result.conversationId);
        assert.equal(meta?.seat.role, "bob");
        assert.equal(meta?.jobId, "job-1");
        assert.equal(meta?.isLead, true);
        assert.equal(meta?.depth, 0);
        assert.deepEqual(meta?.origin, requestOrigin);
        const inputs = await waitForInputs(started, result.conversationId, 1);
        assert.equal(inputs.length, 1);
        assert.match(inputs[0] ?? "", /plan the release/);
    });

    it("seats the named role with the model, thinking level and workspace a request names", async () => {
        const started = await start();
        const workspace = await started.folder("elsewhere");

        const { conversationId } = await started.startLead({
            jobId: "job-2",
            firstInput: "go",
            role: "helper",
            overrides: { model: `${started.provider}/model-two`, thinkingLevel: "low", workspace },
        });

        const meta = await readConversationMeta(started.ctx.host, conversationId);
        assert.equal(meta?.seat.role, "helper");
        assert.equal(meta?.seat.model, `${started.provider}/model-two`);
        assert.equal(meta?.seat.thinkingLevel, "low");
        assert.equal(meta?.seat.workspace, workspace);
    });

    it("records an agent's job as a follow-up of the agent's own conversation, with the agent as seat actor", async () => {
        const started = await start();
        const own = await started.seatConversation();
        const origin = { kind: "follow_up", conversationId: own } as const;
        const actor = { kind: "agent", conversationId: own, role: "helper" } as const;

        const { conversationId } = await started.startLead({ jobId: "follow-up", firstInput: "go", origin, actor });

        const meta = await readConversationMeta(started.ctx.host, conversationId);
        assert.deepEqual(meta?.origin, origin);
        const [record] = (await started.seatRecords(conversationId)) as { actor: unknown }[];
        assert.deepEqual(record?.actor, actor);
    });

    it("records the origin of each job source kind, seats the role it names with its defaults, and the job source as the seat actor", async () => {
        const started = await start();
        const helperDefaults = await readConversationMeta(started.ctx.host, await started.seatConversation());
        const origins = [{ kind: "schedule", entry: "nightly", fireTime: "2026-10-31T02:00:00Z" }];
        const actor = { kind: "job_source", source: "schedule" } as const;

        for (const [index, origin] of origins.entries()) {
            const { conversationId } = await started.startLead({
                jobId: `source-${index}`,
                firstInput: "go",
                origin: origin as LeadStart["origin"],
                role: "helper",
                actor,
            });
            const meta = await readConversationMeta(started.ctx.host, conversationId);
            assert.deepEqual(meta?.origin, origin);
            assert.deepEqual(meta?.seat, helperDefaults?.seat);
            const [record] = (await started.seatRecords(conversationId)) as { actor: unknown }[];
            assert.deepEqual(record?.actor, actor);
        }
    });

    it("returns the original conversation on a repeat and submits the first input once", async () => {
        const started = await start();
        const first = await started.startLead({ jobId: "job-3", firstInput: "only once" });
        await waitForInputs(started, first.conversationId, 1);
        const before = await started.conversationCount();

        await waitForAnswers(started, first.conversationId, 1);

        const repeat = await started.startLead({ jobId: "job-3", firstInput: "only once" });
        // A second submission would be queued or start another turn, so an idle conversation with an empty inbox has
        // answered every submission it got.
        await waitForIdleAndEmpty(started, first.conversationId);
        const duplicateAnswers = await started.answerCount(first.conversationId);

        assert.deepEqual(repeat, { conversationId: first.conversationId, created: false });
        assert.equal(await started.conversationCount(), before);
        assert.equal(duplicateAnswers, 1);
        assert.equal((await started.userInputs(first.conversationId)).length, 1);
    });

    it("submits the first input to a conversation created before a crash, once", async () => {
        const started = await start();
        const existing = await started.seatConversation({ scope: "job.lead", key: "job-9" });

        await started.startLead({ jobId: "job-9", firstInput: "repair me" });
        await started.startLead({ jobId: "job-9", firstInput: "repair me" });

        const inputs = await waitForInputs(started, existing, 1);
        assert.equal(inputs.length, 1);
        assert.match(inputs[0] ?? "", /repair me/);
    });

    it("returns the conversation that holds the job's key in the job.lead scope", async () => {
        const started = await start();
        const existing = await started.seatConversation({ scope: "job.lead", key: "job-8" });

        const result = await started.startLead({ jobId: "job-8", firstInput: "go" });

        assert.deepEqual(result, { conversationId: existing, created: false });
    });

    it("refuses an unknown role and creates nothing", async () => {
        const started = await start();
        const before = await started.conversationCount();

        const code = await refusalCode(started.startLead({ jobId: "job-4", firstInput: "go", role: "nobody" }));

        assert.equal(code, "not_found");
        assert.equal(await started.conversationCount(), before);
    });

    it("refuses an override that cannot be resolved and creates nothing", async () => {
        const started = await start();
        const before = await started.conversationCount();

        const code = await refusalCode(
            started.startLead({ jobId: "job-5", firstInput: "go", overrides: { model: "nope/none" } }),
        );

        assert.ok(code === "not_found" || code === "invalid_input");
        assert.equal(await started.conversationCount(), before);
    });
});

describe("jobs.create", () => {
    const text = "rotate the staging TLS certificate";

    it("seats the lead as bob with a first input carrying the number and the text", async () => {
        const started = await start();

        const job = await started.create({ text }, cliCaller);

        assert.equal(job.number, "C-1");
        assert.ok(job.status === "to_do" || job.status === "in_progress");
        assert.ok(job.leadConversation);
        const meta = await readConversationMeta(started.ctx.host, job.leadConversation);
        assert.equal(meta?.seat.role, "bob");
        assert.equal(meta?.jobId, job.id);
        const inputs = await waitForInputs(started, job.leadConversation, 1);
        assert.equal(firstInputText(inputs[0]), `C-1\n\n${text}`);
    });

    it("submits a scheduled run's first input as the number, the text and the scheduled run notice", async () => {
        const started = await start();
        const source: Caller = { actor: { kind: "job_source", source: "s" } };

        const job = await started.create({ text, origin: scheduleOrigin }, source);

        const inputs = await waitForInputs(started, job.leadConversation as string, 1);
        assert.equal(firstInputText(inputs[0]), `S-1\n\n${text}\n\n${scheduledRunNotice(scheduleOrigin.entry)}`);
    });

    it("numbers jobs per letter of their way in", async () => {
        const started = await start();
        const email: Caller = { actor: { kind: "team_member", wayIn: "email" } };

        const numbers = [
            (await started.create({ text }, cliCaller)).number,
            (await started.create({ text }, cliCaller)).number,
            (await started.create({ text }, email)).number,
            (await started.create({ text }, cliCaller)).number,
        ];

        assert.deepEqual(numbers, ["C-1", "C-2", "E-1", "C-3"]);
    });

    it("records the message ID and sender an email way in observes in the origin and numbers the job E", async () => {
        const started = await start();
        const observed = { messageId: "<m1@example.org>", sender: "ana@example.org" };
        const email: Caller = { actor: { kind: "team_member", wayIn: "email", observed } };

        const job = await started.create({ text }, email);

        assert.equal(job.number, "E-1");
        assert.deepEqual(job.request.origin, { kind: "request", wayIn: "email", observed });
    });

    it("refuses an unknown role, a way in without a letter and a caller-named origin, using no number", async () => {
        const started = await start();
        const parent = await started.create({ text }, cliCaller);
        const agent: Caller = { actor: { kind: "agent", conversationId: parent.leadConversation as string } };
        const before = await started.conversationCount();
        const origin = { kind: "request", wayIn: "email" };

        const refused = [
            started.create({ text, role: "nobody" }, cliCaller),
            started.create({ text }, caller),
            started.create({ text }, { actor: { kind: "team_member" } }),
            started.create({ text, origin }, cliCaller),
            started.create({ text, origin }, agent),
        ];

        for (const call of refused) assert.equal(await refusalCode(call), "invalid_input");
        assert.equal(await started.conversationCount(), before);
        assert.equal((await started.create({ text }, cliCaller)).number, "C-2");
    });

    it("refuses an override named by an agent, using no number", async () => {
        const started = await start();
        const parent = await started.create({ text }, cliCaller);
        const agent: Caller = { actor: { kind: "agent", conversationId: parent.leadConversation as string } };
        const before = await started.conversationCount();

        assert.equal(await refusalCode(started.create({ text, model: "x" }, agent)), "invalid_input");

        assert.equal(await started.conversationCount(), before);
        assert.equal((await started.create({ text }, agent)).number, "A-1");
    });

    it("seats a scheduled job's lead with the role, model, thinking level and workspace the job source names", async () => {
        const started = await start();
        const workspace = await started.folder("scheduled");
        const source: Caller = { actor: { kind: "job_source", source: "s" } };
        const overrides = { model: `${started.provider}/model-two`, thinkingLevel: "low", workspace };

        const job = await started.create({ text, role: "helper", ...overrides, origin: scheduleOrigin }, source);

        const meta = await readConversationMeta(started.ctx.host, job.leadConversation as string);
        assert.equal(meta?.seat.role, "helper");
        assert.equal(meta?.seat.thinkingLevel, "low");
        assert.equal(meta?.seat.workspace, workspace);
        const [record] = (await started.seatRecords(job.leadConversation as string)) as { actor: unknown }[];
        assert.deepEqual(record?.actor, { kind: "job_source", source: "s" });
    });

    it("records a scheduled job's on-demand details in the job's origin and leaves them out of the conversation's", async () => {
        const started = await start();
        const source: Caller = { actor: { kind: "job_source", source: "s" } };
        const onDemand = { wayIn: "email", observed: { messageId: "<m@x>", sender: "ana@example.org" } };

        const job = await started.create({ text, origin: { ...scheduleOrigin, onDemand } }, source);

        assert.deepEqual(job.request.origin, { ...scheduleOrigin, onDemand });
        const meta = await readConversationMeta(started.ctx.host, job.leadConversation as string);
        assert.deepEqual(meta?.origin, scheduleOrigin);
    });

    it("refuses a team member's or an agent's schedule origin, creating nothing", async () => {
        const started = await start();
        const parent = await started.create({ text }, cliCaller);
        const agent: Caller = { actor: { kind: "agent", conversationId: parent.leadConversation as string } };
        const before = await started.conversationCount();

        const refused = [
            started.create({ text, origin: scheduleOrigin }, cliCaller),
            started.create({ text, origin: scheduleOrigin }, agent),
        ];

        for (const call of refused) assert.equal(await refusalCode(call), "invalid_input");
        assert.equal(await started.conversationCount(), before);
        assert.equal((await started.create({ text }, cliCaller)).number, "C-2");
    });

    it("refuses a second start of a schedule entry while its job is open with busy naming the number, using no number", async () => {
        const started = await start();
        const source: Caller = { actor: { kind: "job_source", source: "s" } };
        const first = await started.create({ text, origin: scheduleOrigin }, source);
        const before = await started.conversationCount();
        const again = { ...scheduleOrigin, fireTime: "2026-11-01T02:00:00Z" };

        const error = await started.create({ text, origin: again }, source).then(
            () => undefined,
            (thrown: unknown) => thrown,
        );

        assert.ok(error instanceof ScheduledRunBusyError);
        assert.equal(error.code, "busy");
        assert.equal(error.openRun, first.number);
        assert.match(error.message, new RegExp(first.number));
        assert.equal(await started.conversationCount(), before);
        const other = { ...again, entry: "weekly" };
        assert.equal((await started.create({ text, origin: other }, source)).number, "S-2");
    });

    it("accepts a job source's idempotency key longer than a caller's limit", async () => {
        const started = await start();
        const source: Caller = { actor: { kind: "job_source", source: "s" } };
        const idempotencyKey = "k".repeat(MAX_KEY_LENGTH + 20);

        const job = await started.create({ text, idempotencyKey, origin: scheduleOrigin }, source);

        assert.equal(job.number, "S-1");
        assert.equal(await refusalCode(started.create({ text, idempotencyKey }, cliCaller)), "invalid_input");
    });

    it("refuses a job source naming no origin, a request or a follow-up, using no number", async () => {
        const started = await start();
        const source: Caller = { actor: { kind: "job_source", source: "t" } };
        const trigger = { kind: "trigger", trigger: "ci", event: "build-failed" };
        const schedule = { kind: "schedule", entry: "nightly", fireTime: "2026-10-31T02:00:00Z" };
        const origins = [
            undefined,
            { kind: "request", wayIn: "cli" },
            { kind: "follow_up", conversationId: "1" },
            trigger,
        ];

        for (const origin of origins) {
            const code = await refusalCode(started.create({ text, ...(origin && { origin }) }, source));
            assert.equal(code, "invalid_input", `origin ${origin?.kind ?? "none"}`);
        }

        assert.equal(await started.conversationCount(), 0);
        assert.equal((await started.create({ text, origin: schedule }, source)).number, "S-1");
    });

    it("refuses an agent caller whose conversation doesn't exist, creating nothing", async () => {
        const started = await start();
        const agent: Caller = { actor: { kind: "agent", conversationId: "999999" } };

        assert.equal(await refusalCode(started.create({ text }, agent)), "not_found");

        assert.equal(await started.conversationCount(), 0);
        assert.equal((await started.create({ text }, cliCaller)).number, "C-1");
    });

    it("records an agent's job as a follow-up of its own conversation and a job source's stated origin", async () => {
        const started = await start();
        const parent = await started.create({ text }, cliCaller);
        const agent: Caller = { actor: { kind: "agent", conversationId: parent.leadConversation as string } };
        const schedule = { kind: "schedule", entry: "nightly", fireTime: "2026-10-31T02:00:00Z" };

        const followUp = await started.create({ text }, agent);
        const scheduled = await started.create(
            { text, origin: schedule },
            { actor: { kind: "job_source", source: "s" } },
        );

        assert.equal(followUp.number, "A-1");
        assert.deepEqual(followUp.request.origin, {
            kind: "follow_up",
            jobId: parent.id,
            conversationId: parent.leadConversation,
        });
        assert.equal(scheduled.number, "S-1");
        assert.deepEqual(scheduled.request.origin, schedule);
    });

    it("records statedBy apart from the origin", async () => {
        const started = await start();

        const job = await started.create({ text, statedBy: "Ana" }, cliCaller);

        assert.equal(job.statedBy, "Ana");
        assert.deepEqual(job.request.origin, { kind: "request", wayIn: "command line" });
    });

    it("returns the original job when an idempotency key repeats", async () => {
        const started = await start();

        const first = await started.create({ text, idempotencyKey: "k-1" }, cliCaller);
        const repeat = await started.create({ text, idempotencyKey: "k-1" }, cliCaller);

        assert.equal(repeat.id, first.id);
        assert.equal(repeat.number, "C-1");
        assert.equal(repeat.leadConversation, first.leadConversation);
        assert.equal(await started.conversationCount(), 1);
        assert.equal((await started.create({ text }, cliCaller)).number, "C-2");
    });

    it("sets the job Done as cancelled, by the daemon, when the lead's start is refused after the write", async () => {
        const started = await start((self) => async (point) => {
            if (point === "job-created") await self.invoke("roles.remove", { name: "reviewer" });
        });
        await started.invoke("roles.create", {
            name: "reviewer",
            instructions: "Review the work.",
            tools: ["read"],
            skills: [],
        });

        const job = await started.create({ text, role: "reviewer" }, cliCaller);

        assert.equal(job.status, "done");
        assert.equal(job.resolution?.kind, "cancelled");
        assert.match(job.resolution?.justification ?? "", /reviewer/);
        assert.equal(job.leadConversation, undefined);
        const history = await started.ctx.jobStore.listHistory(job.id, {});
        assert.ok(history.entries.some((entry) => entry.field === "status" && entry.author.kind === "daemon"));
        assert.equal(await started.conversationCount(), 0);
    });
});

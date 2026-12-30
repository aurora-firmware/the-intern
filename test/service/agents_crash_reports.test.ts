import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type DaemonProcess, type FakeScript, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_BOUND_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(90_000);
const ENTRIES_LIMIT = 200;
const FAKE_PROVIDER = "faux";
const FAKE_MODEL = "faux-1";
const WAITING_STATUS = "waiting for a worker thread";
const JOB_PROMPTS = ["job A", "job B"];

type Entry = { kind: string; data: unknown };
type Listing = { id: string; status: string };
type Status = {
    workerThreads: { inUse: number; waiting: { conversationId: string; position: number }[] };
};

// New seats resolve their model from the pi agent folder's default, which here is the fake model.
async function hermetic(): Promise<HermeticEnv> {
    const env = await createHermeticEnv({ helperRole: true });
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: FAKE_PROVIDER, defaultModel: FAKE_MODEL }),
    );
    return env;
}

/** Starts a daemon whose slow answers wait for `releaseRuns()`, so a run lasts until the test has seen what it needs. */
function start(env: HermeticEnv, script: FakeScript, options: { workerThreads?: number } = {}): DaemonProcess {
    const daemon = startDaemon({ hermetic: env, script, holdSlowAnswers: true, turnEndRule: false, ...options });
    return daemon;
}

async function crash(daemon: DaemonProcess): Promise<void> {
    daemon.kill9();
    await daemon.exited;
}

/** Creates a job with `jobs.create`; the daemon runs without the turn-end rule, so no stop blocks the job. */
async function createJob(daemon: DaemonProcess, text: string): Promise<{ jobId: string; leadId: string }> {
    const job = (await daemon.invoke("jobs.create", { text })) as { id: string; leadConversation?: string };
    assert.ok(job.leadConversation, "the created job names its lead conversation");
    return { jobId: job.id, leadId: job.leadConversation };
}

const entriesOf = async (daemon: DaemonProcess, conversationId: string): Promise<Entry[]> =>
    (
        (await daemon.invoke("conversations.entries", { conversationId, limit: ENTRIES_LIMIT })) as {
            entries: Entry[];
        }
    ).entries;

const listingOf = async (daemon: DaemonProcess, conversationId: string): Promise<Listing> =>
    (await daemon.invoke("conversations.get", { conversationId })) as Listing;

const conversationsOfJob = async (daemon: DaemonProcess, jobId: string): Promise<Listing[]> =>
    (await daemon.invoke("conversations.list", { jobId })) as Listing[];

const statusOf = async (daemon: DaemonProcess): Promise<Status> => (await daemon.invoke("daemon.status", {})) as Status;

// The hold record is an intern.steer entry with no text; the delivered message is one that carries it.
const takesSteer = (text: string) => (entry: Entry) =>
    entry.kind === "intern.steer" && JSON.stringify(entry.data).includes(text);
const carriesReport = (text: string) => (entry: Entry) =>
    entry.kind === "intern.report" && JSON.stringify(entry.data).includes(text);
const mentions = (text: string) => (entry: Entry) =>
    entry.kind === "pi.assistant" && JSON.stringify(entry.data).includes(text);
// A lead's first input is the job's number, its Request text and the lead's duty, so the echo holds the text inside.
const answers = (requestText: string) => (entry: Entry) =>
    entry.kind === "pi.assistant" && JSON.stringify(entry.data).includes("echo: ") && mentions(requestText)(entry);

/** Creates a job whose lead parks on two invoked agents whose held answers are not yet reported. */
async function startParkedLead(daemon: DaemonProcess): Promise<{ jobId: string; leadId: string }> {
    const created = await createJob(daemon, "lead work");
    await until("the lead to park", async () => (await listingOf(daemon, created.leadId)).status === "parked", {
        timeoutMs: WAIT_BOUND_MS,
    });
    return created;
}

async function invokedOf(daemon: DaemonProcess, jobId: string, leadId: string): Promise<string[]> {
    const conversations = await conversationsOfJob(daemon, jobId);
    return conversations.map((conversation) => conversation.id).filter((id) => id !== leadId);
}

async function untilIdle(daemon: DaemonProcess, conversationIds: string[]): Promise<void> {
    await until(
        "every conversation to be idle",
        async () => {
            for (const id of conversationIds) if ((await listingOf(daemon, id)).status !== "idle") return false;
            return true;
        },
        { timeoutMs: WAIT_BOUND_MS },
    );
}

async function assertEachReportReachedLeadOnce(daemon: DaemonProcess, leadId: string): Promise<void> {
    await until(
        "the lead to answer both reports",
        async () => {
            const entries = await entriesOf(daemon, leadId);
            return JOB_PROMPTS.every((prompt) => entries.some(mentions(`echo: echo: ${prompt}`)));
        },
        { timeoutMs: WAIT_BOUND_MS },
    );
    await untilIdle(daemon, [leadId]);
    const entries = await entriesOf(daemon, leadId);
    for (const prompt of JOB_PROMPTS) {
        assert.equal(entries.filter(carriesReport(`echo: ${prompt}`)).length, 1, `the report of ${prompt} came once`);
        assert.equal(entries.filter(mentions(`echo: echo: ${prompt}`)).length, 1, `the report of ${prompt} ran once`);
    }
}

describe("kill -9 while a conversation is parked", () => {
    it("keeps it parked without a worker thread and continues it when its reports arrive", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await hermetic();
        const first = start(env, "invoke-parked");
        await first.ready;
        const { jobId, leadId } = await startParkedLead(first);
        await crash(first);

        const second = start(env, "invoke-parked");
        await second.ready;

        assert.equal((await listingOf(second, leadId)).status, "parked");
        const { workerThreads } = await statusOf(second);
        assert.ok(
            !workerThreads.waiting.some((waiter) => waiter.conversationId === leadId),
            "the parked lead does not wait for a worker thread",
        );
        // An invoked agent shows as running while it reads its prompt, before it takes a worker thread.
        await until(
            "every worker thread in use to belong to a running invoked agent",
            async () => {
                const invokedListings = await Promise.all(
                    (await invokedOf(second, jobId, leadId)).map((conversationId) => listingOf(second, conversationId)),
                );
                const runningInvoked = invokedListings.filter((listing) => listing.status === "running").length;
                return runningInvoked > 0 && (await statusOf(second)).workerThreads.inUse === runningInvoked;
            },
            { timeoutMs: WAIT_BOUND_MS },
        );
        second.releaseRuns();
        await assertEachReportReachedLeadOnce(second, leadId);
    });
});

describe("kill -9 while a report is being delivered", () => {
    it("delivers each report to the lead exactly once", { timeout: TEST_TIMEOUT_MS }, async () => {
        const env = await hermetic();
        const first = start(env, "invoke-parked-slow-lead");
        await first.ready;
        const { jobId, leadId } = await createJob(first, "lead work");
        // A report in the lead's entries means delivery has started; no answer to it yet means it is not finished.
        await until(
            "a report to be delivered to the lead and not yet answered",
            async () => {
                const entries = await entriesOf(first, leadId);
                const hasReport = JOB_PROMPTS.some((prompt) => entries.some(carriesReport(`echo: ${prompt}`)));
                const hasAnswer = entries.some(mentions("echo: echo: job"));
                return hasReport && !hasAnswer && (await listingOf(first, leadId)).status === "running";
            },
            { timeoutMs: WAIT_BOUND_MS },
        );
        const invokedIds = await invokedOf(first, jobId, leadId);
        await crash(first);

        const second = start(env, "invoke-parked-slow-lead");
        await second.ready;
        second.releaseRuns();

        await assertEachReportReachedLeadOnce(second, leadId);
        assert.deepEqual((await invokedOf(second, jobId, leadId)).toSorted(), invokedIds.toSorted());
    });
});

describe("kill -9 after an invoked agent's run failed and before its report was delivered", () => {
    it("delivers exactly one report of the failure after the next start (AC-019.6)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await hermetic();
        const options = { script: "invoke-parked-failing-agent", turnEndRule: true } as const;
        const first = startDaemon({ hermetic: env, holdSlowAnswers: true, killAtTaskFailure: true, ...options });
        await first.ready;
        // The kill can come before `jobs.create` is answered, so the job is read from the next daemon.
        first.invoke("jobs.create", { text: "lead work" }).catch(() => undefined);
        await first.exited;

        const second = startDaemon({ hermetic: env, holdSlowAnswers: true, ...options });
        await second.ready;
        const { jobs } = (await second.invoke("jobs.list", {})) as { jobs: { id: string }[] };
        const [job] = jobs;
        assert.ok(job, "the job was created");
        const { leadConversation: leadId } = (await second.invoke("jobs.get", { job: job.id })) as {
            leadConversation: string;
        };
        const carriesFailure = carriesReport("failed on a model error");
        await until(
            "the lead to answer the failure report",
            async () => (await entriesOf(second, leadId)).some(answers("failed on a model error")),
            { timeoutMs: WAIT_BOUND_MS },
        );
        await untilIdle(second, [leadId]);
        const waiting = (await second.invoke("jobs.get", { job: job.id })) as { status: string };
        assert.equal(waiting.status, "in_progress", "the job isn't blocked for the invoked agent's failure");

        second.releaseRuns();
        await until(
            "the lead to answer the other report",
            async () => (await entriesOf(second, leadId)).some(mentions("echo: echo: job B")),
            { timeoutMs: WAIT_BOUND_MS },
        );
        const entries = await entriesOf(second, leadId);
        assert.equal(entries.filter(carriesFailure).length, 1, "the report of the failure came once");
        assert.equal(entries.filter(carriesReport("echo: job B")).length, 1);
    });
});

describe("kill -9 while work waits for a worker thread", () => {
    it("keeps the waiting work waiting in the same order and runs all of it once", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await hermetic();
        const first = start(env, "slow", { workerThreads: 1 });
        await first.ready;
        const leadIds: string[] = [];
        for (const name of ["one", "two", "three"]) leadIds.push((await createJob(first, `work ${name}`)).leadId);
        await until("two leads to wait", async () => (await statusOf(first)).workerThreads.waiting.length === 2, {
            timeoutMs: WAIT_BOUND_MS,
        });
        const before = (await statusOf(first)).workerThreads.waiting;
        await crash(first);

        const second = start(env, "slow", { workerThreads: 1 });
        await second.ready;

        const after = (await statusOf(second)).workerThreads;
        assert.deepEqual(after.waiting, before, "the same conversations wait in the same positions");
        assert.equal(after.inUse, 1);
        const statuses = await Promise.all(before.map(({ conversationId }) => listingOf(second, conversationId)));
        assert.deepEqual(
            statuses.map((listing) => listing.status),
            [WAITING_STATUS, WAITING_STATUS],
        );
        second.releaseRuns();
        await untilIdle(second, leadIds);
        for (const [index, name] of ["one", "two", "three"].entries()) {
            const entries = await entriesOf(second, leadIds[index] as string);
            assert.equal(entries.filter(answers(`work ${name}`)).length, 1, `work ${name} ran once`);
        }
    });
});

describe("kill -9 while a message to a parked conversation is held", () => {
    it("delivers the held message once when the conversation continues", { timeout: TEST_TIMEOUT_MS }, async () => {
        const env = await hermetic();
        const first = start(env, "invoke-parked");
        await first.ready;
        const { leadId } = await startParkedLead(first);
        const submitted = await first.invoke("conversations.submit", {
            conversationId: leadId,
            content: "held note",
            requestId: "held-1",
            busyMode: "followUp",
        });
        assert.deepEqual(submitted, { held: true });
        await crash(first);

        const second = start(env, "invoke-parked");
        await second.ready;

        assert.equal((await listingOf(second, leadId)).status, "parked");
        assert.equal((await entriesOf(second, leadId)).filter(takesSteer("held note")).length, 0, "still held");
        second.releaseRuns();
        await until(
            "the held message to be answered",
            async () => (await entriesOf(second, leadId)).some(mentions("echo: held note")),
            { timeoutMs: WAIT_BOUND_MS },
        );
        await untilIdle(second, [leadId]);
        const entries = await entriesOf(second, leadId);
        assert.equal(entries.filter(takesSteer("held note")).length, 1, "the held message came once");
        assert.equal(entries.filter(mentions("echo: held note")).length, 1, "the held message ran once");
    });
});

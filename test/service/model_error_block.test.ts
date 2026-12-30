/**
 * A lead's turn that ends on a pi agent error blocks its job with the error (S-004 REQ-008), what keeps its own rule,
 * and the mark of such a job (REQ-006). The crash cases are in `jobs_crash.test.ts`.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { toConversationId } from "../../src/host/conversation_id.ts";
import { internalHarness } from "../../src/host/harness_host.ts";
import type { ConversationMeta } from "../../src/host/seating.ts";
import { changeSeat, conversationMetaDoc, readConversationMeta } from "../../src/host/seating.ts";
import { REMINDER_TEXT } from "../../src/jobs/turn_end_rule.ts";
import { leadConversationOf } from "../../src/service/job_operations.ts";
import type { DaemonStatus } from "../../src/service/status_operation.ts";
import { deferCleanup } from "../support/cleanup.ts";
import {
    type DaemonProcess,
    HELD_INPUT,
    removeSecondModel,
    SECOND_MODEL,
    startDaemon,
    stepsInput,
    writeSecondModel,
} from "../support/daemon_process.ts";
import type { FakeReply } from "../support/fake_model.ts";
import { HELPER_ROLE } from "../support/helper_role.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { waitForJobStatus } from "../support/job_status.ts";
import {
    createJob,
    DAEMON_AUTHOR,
    historyOf,
    type JobView,
    jobOf,
    STOPPED_REASON,
    steersWith,
    TEST_TIMEOUT_MS,
    untilStatus,
} from "../support/jobs_crash_support.ts";
import { scaled } from "../support/time_scale.ts";
import { start as startInProcess } from "../support/turn_end_fixture.ts";
import { until } from "../support/wait.ts";

const FAKE_MODEL = "faux/faux-1";
const WAIT_MS = scaled(30_000);
const MESSAGE = "the account has no access to this model";
const RERUNS_BY_ITSELF = "(the job reruns by itself once the error clears)";
const ERROR_REASON = `pi agent error on ${FAKE_MODEL}: ${MESSAGE} ${RERUNS_BY_ITSELF}`;
const HOLD_LINE = "the mail the job owes is held";
const FAILURE: FakeReply = { modelError: MESSAGE };
const DEFINE: FakeReply = { toolCall: { name: "update_job", arguments: { definitionOfDone: "the report is filed" } } };
const INVOKE_HELD: FakeReply = {
    toolCall: {
        name: "invoke",
        arguments: {
            agents: [{ role: HELPER_ROLE, contextMode: "clean", jobPrompt: HELD_INPUT }],
            // biome-ignore lint/suspicious/noThenProperty: `then` is the invoke tool's parameter name
            then: "steerable",
        },
    },
};

async function boot(env: HermeticEnv, holdAtTurnEnd?: string, workerThreads?: number): Promise<DaemonProcess> {
    const daemon = startDaemon({
        hermetic: env,
        script: "steps",
        ...(holdAtTurnEnd !== undefined && { holdAtTurnEnd }),
        ...(workerThreads !== undefined && { workerThreads }),
    });
    await daemon.ready;
    return daemon;
}

/** The provider of `SECOND_MODEL`: it refuses every request and keeps its path. */
async function startSecondProvider(): Promise<{ baseUrl: string; requests: string[] }> {
    const requests: string[] = [];
    const server = createServer((request, response) => {
        requests.push(request.url ?? "");
        response.writeHead(400).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    deferCleanup(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

const errorsOf = async (daemon: DaemonProcess) =>
    ((await daemon.invoke("daemon.status", {})) as DaemonStatus).modelErrors;

const untilJobIs = (daemon: DaemonProcess, job: JobView, status: string) =>
    waitForJobStatus(async () => (await jobOf(daemon, job.id)).status, status);

/** The job's last block is by the daemon with the reason, its lead is parked, and it got no reminder. */
async function assertBlockedByDaemon(daemon: DaemonProcess, job: JobView, reason: string): Promise<void> {
    const lead = job.leadConversation as string;
    assert.equal((await jobOf(daemon, job.id)).blockedReason, reason);
    const history = await historyOf(daemon, job.id);
    assert.deepEqual(history.findLast((entry) => entry.new === "blocked")?.author, DAEMON_AUTHOR);
    assert.deepEqual(history.findLast((entry) => entry.new === reason)?.author, DAEMON_AUTHOR);
    assert.equal(await steersWith(daemon, lead, REMINDER_TEXT), 0, "no reminder was submitted");
    await untilStatus(daemon, lead, "parked");
}

describe("a lead's turn that ends on a pi agent error", () => {
    for (const [name, steps] of [
        ["an empty", [FAILURE]],
        ["a written", [DEFINE, FAILURE]],
    ] as const) {
        it(`blocks the job at once with ${name} definition of done, ac_008_10`, {
            timeout: TEST_TIMEOUT_MS,
        }, async () => {
            const daemon = await boot(await createHermeticEnv());

            const job = await createJob(daemon, stepsInput(...steps));
            await untilJobIs(daemon, job, "blocked");

            await assertBlockedByDaemon(daemon, job, ERROR_REASON);
        });
    }

    it("blocks the job when its seat names a model the service no longer knows, with no request, ac_008_11", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await createHermeticEnv();
        const provider = await startSecondProvider();
        await writeSecondModel(env, provider.baseUrl);
        const first = await boot(env);
        const job = await createJob(first, "the text of the lead");
        const lead = job.leadConversation as string;
        await untilJobIs(first, job, "blocked");
        await untilStatus(first, lead, "parked");
        await first.invoke("conversations.seat", { conversationId: lead, role: "bob", model: SECOND_MODEL });
        first.signal("SIGTERM");
        await first.exited;
        await removeSecondModel(env);
        const second = await boot(env);

        await second.invoke("conversations.submit", { conversationId: lead, content: "go on", requestId: "go-on" });
        const message = `Model ${SECOND_MODEL} is not available`;
        const reason = `pi agent error on ${SECOND_MODEL}: ${message} ${RERUNS_BY_ITSELF}`;
        const blocks = async () => (await historyOf(second, job.id)).filter((entry) => entry.new === "blocked").length;
        await until("the block after the input", async () => (await blocks()) === 2, { timeoutMs: WAIT_MS });

        // A request could go to the seat's own model or to another one in its place.
        assert.deepEqual(provider.requests, []);
        const requests = (await second.invoke("test.modelRequests", {})) as { firstUserText: string }[];
        assert.ok(!requests.some(({ firstUserText }) => firstUserText.includes("the text of the lead")));
        await assertBlockedByDaemon(second, job, reason);
        const [error, ...others] = await errorsOf(second);
        assert.deepEqual([error?.model, error?.kind, error?.message, others], [SECOND_MODEL, "unknown", message, []]);
        assert.equal(error?.conversations[0]?.conversationId, lead);
    });

    it("leaves the job In progress while the lead awaits an agent, and a stop then keeps its reason, ac_008_12", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const daemon = await boot(await createHermeticEnv({ helperRole: true }));
        const job = await createJob(daemon, stepsInput(INVOKE_HELD, FAILURE));
        const lead = job.leadConversation as string;
        await until("the pi agent error", async () => (await errorsOf(daemon)).length === 1, { timeoutMs: WAIT_MS });
        await untilStatus(daemon, lead, "idle");
        // The rule takes the leads' stops one at a time, so once a later job is Blocked this lead's stop was judged.
        const marker = await createJob(daemon, stepsInput(FAILURE));
        await untilJobIs(daemon, marker, "blocked");
        assert.equal((await jobOf(daemon, job.id)).status, "in_progress");
        assert.doesNotMatch(daemon.stderr(), /turn-end check failed/, "the rule waits, and tries no block");

        await daemon.invoke("conversations.abort", { conversationId: lead });
        await untilJobIs(daemon, job, "blocked");

        await assertBlockedByDaemon(daemon, job, STOPPED_REASON);
        const { number } = (await jobOf(daemon, marker.id)) as JobView & { number: string };
        assert.deepEqual((await errorsOf(daemon))[0]?.jobs, [number], "the stopped job is no affected job");
    });

    it("blocks a job whose mail is held with the hold, ac_008_12", { timeout: TEST_TIMEOUT_MS }, async () => {
        const daemon = await boot(await createHermeticEnv(), HOLD_LINE);

        const job = await createJob(daemon, stepsInput(FAILURE));
        await untilJobIs(daemon, job, "blocked");

        await assertBlockedByDaemon(daemon, job, HOLD_LINE);
        const [error] = await errorsOf(daemon);
        assert.deepEqual([error?.message, error?.jobs], [MESSAGE, []]);
    });

    it("no longer counts the job once it is answered and its lead blocks it with a question", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const daemon = await boot(await createHermeticEnv());
        const job = await createJob(daemon, stepsInput(FAILURE));
        await untilJobIs(daemon, job, "blocked");
        assert.equal((await errorsOf(daemon))[0]?.jobs.length, 1);
        const lead = job.leadConversation as string;
        await untilStatus(daemon, lead, "parked");

        const content = stepsInput({ toolCall: { name: "block_job", arguments: { reason: "which build?" } } });
        await daemon.invoke("conversations.submit", { conversationId: lead, content, requestId: "answer" });
        await until("the question", async () => (await jobOf(daemon, job.id)).blockedReason === "which build?", {
            timeoutMs: WAIT_MS,
        });

        const [error] = await errorsOf(daemon);
        assert.deepEqual([error?.message, error?.jobs], [MESSAGE, []]);
        assert.ok(error?.conversations.some(({ conversationId }) => conversationId === lead));
    });
});

describe("a lead's run that ends before the resume it caused is written", () => {
    const UNKNOWN_MODEL = "gone/model-g";
    const TEXT = "answer me";

    /** A Blocked job with a parked lead, whose next resume is written only once the rule has judged the lead's run. */
    async function blockedWithLateResume() {
        const started = await startInProcess({});
        const { jobStore, host } = started.ctx;
        const job = await started.createJob(TEXT);
        const lead = job.leadConversation;
        const isBlocked = async () => (await started.status(job.id)) === "blocked";
        await until("the first block", isBlocked, { timeoutMs: WAIT_MS });
        await until("the parked lead", async () => (await readConversationMeta(host, lead))?.parked != null, {
            timeoutMs: WAIT_MS,
        });
        const applyAction = jobStore.applyAction;
        jobStore.applyAction = async (jobId, action, ...rest) => {
            if (jobId === job.id && action === "resume") {
                const judged = async () => started.turnEndsOf(job.id) === 2 && (await started.isIdle(lead));
                await until("the end of the lead's run", judged, { timeoutMs: WAIT_MS });
                await started.barrier();
            }
            return applyAction(jobId, action, ...rest);
        };
        const untilBlockedAgain = () =>
            until(
                "the block after the resume",
                async () => (await started.statusChanges(job.id)).filter((e) => e.new === "blocked").length === 2,
                { timeoutMs: WAIT_MS },
            );
        const reason = async () => (await jobStore.getJob(job.id)).blockedReason;
        return { ...started, job, lead, untilBlockedAgain, reason };
    }

    const answers = {
        "conversations.submit": (job: { id: string; leadConversation: string }) => ({
            conversationId: job.leadConversation,
            content: "go on",
            requestId: "go-on",
        }),
        "jobs.resume": (job: { id: string }) => ({ job: job.id, text: "go on" }),
    };
    for (const [operation, inputOf] of Object.entries(answers)) {
        it(`blocks the job with the unknown model after ${operation}, ac_008_11`, {
            timeout: TEST_TIMEOUT_MS,
        }, async () => {
            const started = await blockedWithLateResume();
            const seat = { ...started.leadSeat(), model: UNKNOWN_MODEL };
            await changeSeat(started.ctx.host, started.lead, { seat, actor: { kind: "daemon" } });

            await started.invoke(operation, inputOf(started.job));
            await started.untilBlockedAgain();

            const message = `Model ${UNKNOWN_MODEL} is not available`;
            assert.equal(await started.reason(), `pi agent error on ${UNKNOWN_MODEL}: ${message} ${RERUNS_BY_ITSELF}`);
        });
    }

    it("applies the present rule to a run that ended without an error", { timeout: TEST_TIMEOUT_MS }, async () => {
        const started = await blockedWithLateResume();

        await started.invoke("conversations.submit", answers["conversations.submit"](started.job));
        await started.untilBlockedAgain();

        assert.equal(await started.reason(), "no definition of done");
    });
});

describe("a To do job whose lead's first run ends on a pi agent error", () => {
    const UNKNOWN_MODEL = "gone/model-g";
    const TEXT = "start me";

    /** A daemon in which each new lead is seated on an unknown model before it gets its first input. */
    async function startOnUnknownModel(atTurnEnd?: (leadId: string) => Promise<void>) {
        const started = await startInProcess({});
        const { host, jobStore } = started.ctx;
        const seat = { ...started.leadSeat(), model: UNKNOWN_MODEL };
        started.hooks.onWrite = async (point, jobId) => {
            if (point !== "lead-created" && point !== "turn-ended") return;
            const leadId = (await leadConversationOf(host, jobId)) as string;
            if (point === "lead-created") await changeSeat(host, leadId, { seat, actor: { kind: "daemon" } });
            else await atTurnEnd?.(leadId);
        };
        const newStatuses = async (jobId: string) => (await started.statusChanges(jobId)).map((entry) => entry.new);
        const jobOfId = (jobId: string) => jobStore.getJob(jobId);
        return { ...started, newStatuses, jobOfId };
    }

    it("is started and then blocked with a component's hold, ac_008_12", { timeout: TEST_TIMEOUT_MS }, async () => {
        const started = await startOnUnknownModel();
        started.ctx.jobs.onTurnEnd(async () => ({ line: HOLD_LINE }));

        const job = await started.createJob(TEXT);
        await until("the block", async () => (await started.status(job.id)) === "blocked", { timeoutMs: WAIT_MS });

        assert.equal((await started.jobOfId(job.id)).blockedReason, HOLD_LINE);
        assert.deepEqual((await started.newStatuses(job.id)).slice(-2), ["in_progress", "blocked"]);
    });

    it("stays To do when its lead holds a live stop mark", { timeout: TEST_TIMEOUT_MS }, async () => {
        const started = await startOnUnknownModel(async (leadId) => {
            const { host } = started.ctx;
            const newest = await host.readNewestEntryId(leadId);
            await internalHarness(host).commit(async (tx) => {
                const meta = (await tx.doc(conversationMetaDoc, toConversationId(leadId))) as ConversationMeta;
                meta.stopped = newest as string;
            }, BACKGROUND_CONTEXT);
        });

        const job = await started.createJob(TEXT);
        // The rule judges one stop at a time, so once a second job was judged the first one's check is done.
        await started.barrier();

        assert.equal(await started.status(job.id), "to_do");
        assert.ok(!(await started.newStatuses(job.id)).includes("in_progress"));
    });

    it("stays To do when a team member stops the lead before its first run", { timeout: TEST_TIMEOUT_MS }, async () => {
        const daemon = await boot(await createHermeticEnv(), undefined, 1);
        const running = await createJob(daemon, HELD_INPUT);
        await untilJobIs(daemon, running, "in_progress");
        const job = await createJob(daemon, stepsInput(FAILURE));
        await untilStatus(daemon, job.leadConversation as string, "waiting for a worker thread");

        await daemon.invoke("conversations.abort", { conversationId: job.leadConversation });
        daemon.releaseRuns();
        await untilJobIs(daemon, running, "blocked");

        assert.equal((await jobOf(daemon, job.id)).status, "to_do");
        assert.deepEqual(await errorsOf(daemon), []);
    });
});

/**
 * The check of the connection, `models.check` (S-002 REQ-024, ADR-019 decisions 4 and 6): which pi agent errors it
 * clears, which it keeps, the requests it sends, and that nothing else clears a failed request's error.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CHECK_TEXT, type ModelCheckResult } from "../../src/models/model_errors.ts";
import type { DaemonStatus } from "../../src/service/status_operation.ts";
import {
    type AnswerSwitch,
    type DaemonProcess,
    type ModelRequestRecord,
    removeSecondModel,
    SECOND_MODEL,
    SHORT_READ_PERIOD_MS,
    startDaemon,
    stepsInput,
    writeSecondModel,
} from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { waitForJobStatus } from "../support/job_status.ts";
import { entriesOf, type JobView, jobOf, TEST_TIMEOUT_MS } from "../support/jobs_crash_support.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const FAUX_1 = "faux/faux-1";
const FAUX_2 = "faux/faux-2";
const FAUX_3 = "faux/faux-3";
const FIRST = "the session of this account ended";
const LATER = "the usage limit of this account is reached";
const FAILING = stepsInput({ modelError: FIRST });
const NOTHING: ModelCheckResult = { cleared: [], kept: [] };

type Start = Partial<Parameters<typeof startDaemon>[0]>;

async function boot(env: HermeticEnv, options: Start = {}): Promise<DaemonProcess> {
    const daemon = startDaemon({ hermetic: env, script: "steps", moreModels: ["faux-2", "faux-3"], ...options });
    await daemon.ready;
    return daemon;
}

const statusOf = async (daemon: DaemonProcess) => (await daemon.invoke("daemon.status", {})) as DaemonStatus;
const errorsOf = async (daemon: DaemonProcess) => (await statusOf(daemon)).modelErrors;
const check = async (daemon: DaemonProcess) => (await daemon.invoke("models.check", {})) as ModelCheckResult;
const setAnswers = (daemon: DaemonProcess, answers: AnswerSwitch) => daemon.invoke("test.setAnswers", answers);
const requestsOf = async (daemon: DaemonProcess) =>
    (await daemon.invoke("test.modelRequests", {})) as ModelRequestRecord[];
const checksOf = async (daemon: DaemonProcess) =>
    (await requestsOf(daemon)).filter(({ lastUserText }) => lastUserText === CHECK_TEXT);
const deskOf = async (daemon: DaemonProcess) =>
    ((await daemon.invoke("desk.get", {})) as { conversationId: string }).conversationId;

const submit = (daemon: DaemonProcess, conversationId: string, content: string, requestId = content) =>
    daemon.invoke("conversations.submit", { conversationId, content, requestId });

const untilError = (daemon: DaemonProcess, model: string, message?: string) =>
    until(
        `the pi agent error on ${model}`,
        async () =>
            (await errorsOf(daemon)).find((e) => e.model === model && (message === undefined || e.message === message)),
        { timeoutMs: WAIT_MS },
    );

const untilAnswer = (daemon: DaemonProcess, conversationId: string, text: string) =>
    until(
        `the answer "${text}"`,
        async () =>
            (await entriesOf(daemon, conversationId)).some(
                ({ kind, data }) => kind === "pi.assistant" && JSON.stringify(data).includes(text),
            ),
        { timeoutMs: WAIT_MS },
    );

/** A job whose lead is on the model, once it is Blocked. */
async function blockedJob(daemon: DaemonProcess, text: string, model: string): Promise<JobView> {
    const job = (await daemon.invoke("jobs.create", { text, model })) as JobView;
    await waitForJobStatus(async () => (await jobOf(daemon, job.id)).status, "blocked");
    return job;
}

/** A daemon with a pi agent error on `faux-1`, from a request of the front desk. */
async function bootWithDeskError(options: Start = {}): Promise<{ daemon: DaemonProcess; env: HermeticEnv }> {
    const env = await createHermeticEnv();
    const daemon = await boot(env, options);
    await submit(daemon, await deskOf(daemon), FAILING);
    await untilError(daemon, FAUX_1);
    return { daemon, env };
}

describe("models.check", () => {
    it("clears the model that answers and the one not in use, and keeps the failing and the unknown one, ac_024_5", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await createHermeticEnv();
        await writeSecondModel(env);
        const first = await boot(env);
        await submit(first, await deskOf(first), FAILING);
        await untilError(first, FAUX_1);
        await blockedJob(first, FAILING, FAUX_2);
        const ended = await blockedJob(first, FAILING, FAUX_3);
        await first.invoke("jobs.cancel", { job: ended.id, justification: "no longer needed" });
        const { leadConversation } = await blockedJob(first, "an answer", FAUX_1);
        const lead = leadConversation as string;
        await first.invoke("conversations.seat", { conversationId: lead, role: "bob", model: SECOND_MODEL });
        first.signal("SIGTERM");
        await first.exited;
        await removeSecondModel(env);
        const daemon = await boot(env);
        await submit(daemon, lead, "go on");
        await untilError(daemon, SECOND_MODEL);
        const before = await errorsOf(daemon);
        assert.deepEqual(
            before.map(({ model }) => model),
            [FAUX_1, FAUX_2, FAUX_3, SECOND_MODEL],
        );
        await setAnswers(daemon, { model: "faux-2", requests: "checks", error: LATER });
        const usage = await daemon.invoke("usage.get", {});

        const result = await check(daemon);

        assert.deepEqual(result.cleared, [FAUX_1, FAUX_3]);
        assert.deepEqual(result.kept, [{ ...before[1], message: LATER }, before[3]]);
        assert.deepEqual(await errorsOf(daemon), result.kept);
        const requested = (await requestsOf(daemon)).filter(({ model }) => model !== "");
        assert.deepEqual(requested.map(({ model, lastUserText }) => [model, lastUserText]).sort(), [
            ["faux-1", CHECK_TEXT],
            ["faux-2", CHECK_TEXT],
        ]);
        assert.deepEqual(await daemon.invoke("usage.get", {}), usage);
    });

    it("sends one request for two calls made while a check runs, and gives both the same result, ac_024_5", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const { daemon } = await bootWithDeskError();
        await setAnswers(daemon, { model: "faux-1", requests: "checks", isHeld: true });

        const calls = [check(daemon), check(daemon)];
        const received = () => daemon.invoke("test.operationsReceived", { name: "models.check" });
        await until("both calls", async () => (await received()) === 2, { timeoutMs: WAIT_MS });
        await until("the request", async () => (await checksOf(daemon)).length > 0, { timeoutMs: WAIT_MS });
        await setAnswers(daemon, { model: "faux-1", requests: "checks" });

        const expected = { cleared: [FAUX_1], kept: [] };
        assert.deepEqual(await Promise.all(calls), [expected, expected]);
        assert.equal((await checksOf(daemon)).length, 1);
    });

    it("sends no request and returns empty lists when there is no error, ac_024_5", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const daemon = await boot(await createHermeticEnv());

        assert.deepEqual(await check(daemon), NOTHING);

        assert.deepEqual(await checksOf(daemon), []);
    });

    it("ends the request of a model that gives no answer within the bound and keeps its error, ac_024_5", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const { daemon } = await bootWithDeskError({ timings: { modelCheckTimeoutMs: 300 } });
        await setAnswers(daemon, { model: "faux-1", requests: "checks", isHeld: true });

        const { cleared, kept } = await check(daemon);

        assert.deepEqual([cleared, kept.map(({ model }) => model)], [[], [FAUX_1]]);
        assert.equal(kept[0]?.message, "The model gave no answer within 0.3 seconds");
        assert.deepEqual(await errorsOf(daemon), kept);
        await until("the end of the request", async () => (await checksOf(daemon))[0]?.isAborted, {
            timeoutMs: WAIT_MS,
        });
    });

    it("keeps the error of a model on which a request failed while the check ran, req_024", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const { daemon } = await bootWithDeskError();
        await setAnswers(daemon, { model: "faux-1", requests: "checks", isHeld: true });
        const running = check(daemon);
        await until("the request", async () => (await checksOf(daemon)).length > 0, { timeoutMs: WAIT_MS });

        await submit(daemon, await deskOf(daemon), stepsInput({ modelError: LATER }));
        await untilError(daemon, FAUX_1, LATER);
        await setAnswers(daemon, { model: "faux-1", requests: "checks" });

        const { cleared, kept } = await running;
        assert.deepEqual([cleared, kept.map(({ message }) => message)], [[], [LATER]]);
    });

    it("ends at once when the daemon stops, and keeps the error, req_024", { timeout: TEST_TIMEOUT_MS }, async () => {
        const { daemon, env } = await bootWithDeskError();
        await setAnswers(daemon, { model: "faux-1", requests: "checks", isHeld: true });
        const running = check(daemon).catch(() => undefined);
        await until("the request", async () => (await checksOf(daemon)).length > 0, { timeoutMs: WAIT_MS });

        daemon.signal("SIGTERM");

        assert.equal((await daemon.exited).code, 0);
        await running;
        assert.doesNotMatch(daemon.stderr(), /job store write failed/);
        const [error, ...others] = await errorsOf(await boot(env));
        assert.deepEqual([error?.message, others], [FIRST, []]);
    });
});

describe("a failed request's error without a check", () => {
    it("stays after a request on the model succeeds and the pi agent folder is read again, ac_024_6", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const { daemon, env } = await bootWithDeskError({ timings: { piAgentReadPeriodMs: SHORT_READ_PERIOD_MS } });
        const errors = await errorsOf(daemon);

        const other = await blockedJob(daemon, "a job that is answered", FAUX_1);
        await untilAnswer(daemon, other.leadConversation as string, "a job that is answered");
        const settings = { defaultProvider: "faux", defaultModel: "faux-1", defaultThinkingLevel: "off" };
        await writeFile(join(env.piAgentDir, "settings.json"), JSON.stringify(settings));
        await until(
            "the reading of the folder",
            async () => (await statusOf(daemon)).defaultModel?.thinkingLevel === "off",
            { timeoutMs: WAIT_MS },
        );

        const facts = ({ model, message, since }: (typeof errors)[number]) => ({ model, message, since });
        assert.deepEqual((await errorsOf(daemon)).map(facts), errors.map(facts));
        assert.deepEqual(await checksOf(daemon), []);
    });
});

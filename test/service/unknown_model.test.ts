/**
 * Work on a model the service's pi doesn't know while the daemon runs (S-001 REQ-003 and REQ-027, S-002 REQ-024,
 * S-004 REQ-006, ADR-014 decision 9, ADR-019 decisions 4 and 5): a role without a model waits and runs once it has
 * one, a conversation seated on an unknown model fails with a notice, and the jobs the error blocked resume. The tests
 * start a daemon with a short reading period of its isolated pi agent folder, whose `models.json` gives or takes away
 * `SECOND_MODEL`, which a fake model server answers.
 */
import assert from "node:assert/strict";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { NOTICE_KIND } from "../../src/host/model_wait.ts";
import { RERUN_NOTE } from "../../src/jobs/job_actions.ts";
import type { ModelCheckResult } from "../../src/models/model_errors.ts";
import type { DaemonStatus } from "../../src/service/status_operation.ts";
import { startFakeModelServer } from "../install/fake_model_server.ts";
import { deferCleanup } from "../support/cleanup.ts";
import {
    type DaemonProcess,
    type ModelRequestRecord,
    removeSecondModel,
    SECOND_MODEL,
    SHORT_READ_PERIOD_MS,
    startDaemon,
    stepsInput,
    writeSecondModel,
} from "../support/daemon_process.ts";
import { HELPER_ROLE } from "../support/helper_role.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { waitForJobStatus } from "../support/job_status.ts";
import {
    createJob,
    DAEMON_AUTHOR,
    entriesOf,
    type HistoryEntry,
    historyOf,
    type JobView,
    jobOf,
    steersWith,
    TEST_TIMEOUT_MS,
} from "../support/jobs_crash_support.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const FAKE_MODEL = "faux/faux-1";
const UNKNOWN_MODEL = "faux/not-there";
/** A reading period no test reaches. */
const NO_READING_MS = 3_600_000;

type Start = Partial<Parameters<typeof startDaemon>[0]>;
type Rig = Awaited<ReturnType<typeof boot>>;
type SeatData = { next: { role: string; model: string | null; thinkingLevel?: string }; actor: { kind: string } };

/** A daemon whose default is the fake model, on a folder that knows `SECOND_MODEL` when `isSecondKnown`. */
async function boot(options: Start & { config?: string; isSecondKnown?: boolean } = {}) {
    const { config, isSecondKnown = false, ...start } = options;
    const env = await createHermeticEnv({ helperRole: true });
    const server = await startFakeModelServer(() => "the second model's answer");
    deferCleanup(() => server.close());
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }),
    );
    if (config !== undefined) await appendFile(join(env.configDir, "config.toml"), config);
    if (isSecondKnown) await writeSecondModel(env, server.baseUrl);
    const timings = { piAgentReadPeriodMs: SHORT_READ_PERIOD_MS };
    const daemon = startDaemon({ hermetic: env, script: "steps", turnEndRule: false, timings, ...start });
    await daemon.ready;
    return { env, server, daemon, learnSecond: () => writeSecondModel(env, server.baseUrl) };
}

const ownModel = (role: string, model: string): string => `\n[roles.${role}]\nmodel = "${model}"\n`;

const errorsOf = async (daemon: DaemonProcess) =>
    ((await daemon.invoke("daemon.status", {})) as DaemonStatus).modelErrors;
const deskOf = async (daemon: DaemonProcess) =>
    ((await daemon.invoke("desk.get", {})) as { conversationId: string }).conversationId;
const requestsOf = async (daemon: DaemonProcess) =>
    ((await daemon.invoke("test.modelRequests", {})) as ModelRequestRecord[]).filter(({ model }) => model !== "");
const requestsWith = async (daemon: DaemonProcess, text: string) =>
    (await requestsOf(daemon)).filter(({ firstUserText }) => firstUserText.includes(text)).length;
const leadOf = (job: JobView) => job.leadConversation as string;

const noticesOf = async (daemon: DaemonProcess, conversationId: string) =>
    (await entriesOf(daemon, conversationId))
        .filter(({ kind }) => kind === NOTICE_KIND)
        .map(({ data }) => data as { notice: string; model?: string; text: string });
const answersOf = async (daemon: DaemonProcess, conversationId: string) =>
    (await entriesOf(daemon, conversationId)).filter(({ kind }) => kind === "pi.assistant").length;
const newestSeat = async (daemon: DaemonProcess, conversationId: string) =>
    (await entriesOf(daemon, conversationId)).findLast(({ kind }) => kind === "intern.seat")?.data as SeatData;

const untilNotices = (daemon: DaemonProcess, conversationId: string, count = 1) =>
    until("the notice", async () => (await noticesOf(daemon, conversationId)).length === count, {
        timeoutMs: WAIT_MS,
    });
const untilAnswers = (daemon: DaemonProcess, conversationId: string, count = 1) =>
    until("the answer", async () => (await answersOf(daemon, conversationId)) >= count, { timeoutMs: WAIT_MS });
const untilNoErrors = (daemon: DaemonProcess) =>
    until("the pi agent errors to clear", async () => (await errorsOf(daemon)).length === 0, { timeoutMs: WAIT_MS });
const untilStatus = (daemon: DaemonProcess, job: JobView, status: string) =>
    waitForJobStatus(async () => (await jobOf(daemon, job.id)).status, status);

async function submit(daemon: DaemonProcess, conversationId: string, content: string): Promise<unknown> {
    const { submissionId } = (await daemon.invoke("conversations.submit", {
        conversationId,
        content,
        requestId: content,
    })) as { submissionId: string };
    return daemon.invoke("submissions.wait", { submissionId, timeoutMs: WAIT_MS });
}

/** The conversation waits, with one notice that names the model. */
async function assertWaits(daemon: DaemonProcess, conversationId: string, model: string): Promise<void> {
    await untilNotices(daemon, conversationId);
    const [notice] = await noticesOf(daemon, conversationId);
    assert.deepEqual([notice?.notice, notice?.model], ["unknown_model", model]);
    assert.ok(notice?.text.includes(model) && notice.text.includes("waits"), notice?.text);
}

/** The daemon gave the conversation the model, and its input was answered with one notice in all. */
async function assertTakenUp(daemon: DaemonProcess, conversationId: string, model: string): Promise<void> {
    await untilAnswers(daemon, conversationId);
    const seat = await newestSeat(daemon, conversationId);
    assert.deepEqual([seat.next.model, seat.actor], [model, DAEMON_AUTHOR]);
    assert.equal((await noticesOf(daemon, conversationId)).length, 1);
}

describe("a role whose own model is unknown", () => {
    it("keeps its job To do and off the default, until the role gets a known model, ac_027_11, ac_023_3", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const { daemon } = await boot({ config: ownModel("bob", UNKNOWN_MODEL) });
        const job = await createJob(daemon, "a waiting job");
        await assertWaits(daemon, leadOf(job), UNKNOWN_MODEL);
        assert.equal((await jobOf(daemon, job.id)).status, "to_do");
        assert.deepEqual(
            (await errorsOf(daemon)).map(({ model, conversations }) => [model, conversations[0]?.conversationId]),
            [[UNKNOWN_MODEL, leadOf(job)]],
        );
        assert.equal(await requestsWith(daemon, "a waiting job"), 0);

        await daemon.invoke("roles.change", { name: "bob", model: FAKE_MODEL });

        await assertTakenUp(daemon, leadOf(job), FAKE_MODEL);
        assert.equal((await jobOf(daemon, job.id)).status, "in_progress");
        assert.equal(await requestsWith(daemon, "a waiting job"), 1);
        assert.deepEqual(await errorsOf(daemon), []);
    });

    for (const mode of ["full", "compact", "clean"]) {
        it(`makes a ${mode} handoff to it wait, until the role gets a known model, req_027`, {
            timeout: TEST_TIMEOUT_MS,
        }, async () => {
            const { daemon } = await boot({ config: `model = "${UNKNOWN_MODEL}"\n` });
            const handoff = { role: HELPER_ROLE, contextMode: mode, note: "carry on" };
            const job = await createJob(daemon, stepsInput({ toolCall: { name: "handoff", arguments: handoff } }));
            await assertWaits(daemon, leadOf(job), UNKNOWN_MODEL);
            const before = (await requestsOf(daemon)).length;

            await daemon.invoke("roles.change", { name: HELPER_ROLE, model: FAKE_MODEL });

            await until("the new agent's request", async () => (await requestsOf(daemon)).length > before, {
                timeoutMs: WAIT_MS,
            });
            const seat = await newestSeat(daemon, leadOf(job));
            assert.deepEqual([seat.next.role, seat.next.model, seat.actor], [HELPER_ROLE, FAKE_MODEL, DAEMON_AUTHOR]);
            assert.equal((await noticesOf(daemon, leadOf(job))).length, 1);
        });
    }

    it("makes an agent invoked with it wait, and its report arrives once the role has a model, req_027", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const { daemon } = await boot({ config: `model = "${UNKNOWN_MODEL}"\n` });
        const agents = [{ role: HELPER_ROLE, contextMode: "clean", jobPrompt: "look at the build" }];
        // biome-ignore lint/suspicious/noThenProperty: `then` is the invoke tool's parameter name
        const call = { name: "invoke", arguments: { agents, then: "parked" } };
        const job = await createJob(daemon, stepsInput({ toolCall: call }));
        const invoked = await until(
            "the invoked agent",
            async () => {
                const listed = (await daemon.invoke("conversations.list", { jobId: job.id })) as { id: string }[];
                return listed.find(({ id }) => id !== leadOf(job))?.id;
            },
            { timeoutMs: WAIT_MS },
        );
        await assertWaits(daemon, invoked, UNKNOWN_MODEL);
        const reports = async () =>
            (await entriesOf(daemon, leadOf(job)))
                .filter(({ kind }) => kind === "intern.report")
                .map(({ data }) => (data as { content: string }).content);

        await daemon.invoke("roles.change", { name: HELPER_ROLE, model: FAKE_MODEL });

        await assertTakenUp(daemon, invoked, FAKE_MODEL);
        const isAnswer = (content: string) => content.includes("echo: look at the build");
        await until("the report", async () => (await reports()).some(isAnswer), { timeoutMs: WAIT_MS });
        assert.equal((await reports()).length, 1, "the agent sent no report while it waited");
    });

    for (const { name, chosen, ofRole, expected } of [
        {
            name: "keeps its thinking level, also one the model doesn't support,",
            chosen: "high",
            ofRole: "off",
            expected: "high",
        },
        { name: "takes the role's thinking level when it has none", chosen: undefined, ofRole: "off", expected: "off" },
    ]) {
        it(`${name} once its seat gets the role's model, req_005`, { timeout: TEST_TIMEOUT_MS }, async () => {
            const { daemon } = await boot({ config: ownModel("desk", UNKNOWN_MODEL) });
            const desk = await deskOf(daemon);
            await daemon.invoke("conversations.seat", { conversationId: desk, role: "desk", thinkingLevel: chosen });
            assert.equal((await newestSeat(daemon, desk)).next.thinkingLevel, chosen);

            await daemon.invoke("roles.change", { name: "desk", model: FAKE_MODEL, thinkingLevel: ofRole });

            await until("the role's model", async () => (await newestSeat(daemon, desk)).next.model === FAKE_MODEL, {
                timeoutMs: WAIT_MS,
            });
            const { next, actor } = await newestSeat(daemon, desk);
            // The fake model supports no level but `off`, so `high` is one it doesn't support.
            assert.deepEqual([next.thinkingLevel, actor], [expected, DAEMON_AUTHOR]);
        });
    }

    it("lets the waiting conversations run in the order of their input once pi knows it, req_027", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const rig = await boot({
            workerThreads: 1,
            config: ownModel("bob", SECOND_MODEL) + ownModel("desk", SECOND_MODEL),
        });
        const { daemon, server } = rig;
        const texts = ["the first job", "the desk's message", "the last job"];
        const jobs: JobView[] = [];
        for (const text of texts) {
            if (text.includes("job")) {
                const job = await createJob(daemon, text);
                jobs.push(job);
                await assertWaits(daemon, leadOf(job), SECOND_MODEL);
            } else {
                await submit(daemon, await deskOf(daemon), text);
                await assertWaits(daemon, await deskOf(daemon), SECOND_MODEL);
            }
        }

        await rig.learnSecond();

        for (const id of [...jobs.map(leadOf), await deskOf(daemon)]) await assertTakenUp(daemon, id, SECOND_MODEL);
        const answered = server
            .requests()
            .map((transcript) => transcript.findLast(({ role }) => role === "user")?.text ?? "");
        assert.deepEqual(
            answered.map((last) => texts.find((text) => last.includes(text))),
            texts,
        );
        await untilNoErrors(daemon);
    });
});

/** The daemon's pi no longer knows `SECOND_MODEL`, and the status says so. */
async function forgetSecond({ env, daemon }: { env: HermeticEnv; daemon: DaemonProcess }): Promise<void> {
    await removeSecondModel(env);
    await until("the error", async () => (await errorsOf(daemon)).some(({ model }) => model === SECOND_MODEL), {
        timeoutMs: WAIT_MS,
    });
}

describe("a conversation seated on a model that became unknown", () => {
    it("says that the message was not answered, and answers only a message sent after its move, ac_027_12", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const rig = await boot({ isSecondKnown: true });
        const { daemon } = rig;
        const desk = await deskOf(daemon);
        await daemon.invoke("conversations.seat", { conversationId: desk, role: "desk", model: SECOND_MODEL });
        await forgetSecond(rig);

        assert.deepEqual(await submit(daemon, desk, "a lost message"), { state: "unanswered", reason: "no_model" });

        await untilNotices(daemon, desk);
        const [notice] = await noticesOf(daemon, desk);
        assert.deepEqual([notice?.notice, notice?.model], ["unknown_model", SECOND_MODEL]);
        assert.match(notice?.text ?? "", /second\/model-two.*not answered/);
        assert.equal((await newestSeat(daemon, desk)).next.model, SECOND_MODEL, "the seat keeps its model");

        await daemon.invoke("conversations.seat", { conversationId: desk, role: "desk", model: FAKE_MODEL });
        await untilNoErrors(daemon);
        assert.deepEqual(await daemon.invoke("tasks.live", { conversationId: desk }), []);
        assert.equal(await answersOf(daemon, desk), 0, "the move starts no run");

        await submit(daemon, desk, "a message sent again");
        await untilAnswers(daemon, desk);
        assert.equal(await answersOf(daemon, desk), 1);
        assert.equal(rig.server.requests().length, 0, "no request went to the unknown model");
        assert.equal((await noticesOf(daemon, desk)).length, 1);
    });

    it("gives each message that is not answered its own notice, ac_027_12", { timeout: TEST_TIMEOUT_MS }, async () => {
        const rig = await boot({ isSecondKnown: true });
        const desk = await deskOf(rig.daemon);
        await rig.daemon.invoke("conversations.seat", { conversationId: desk, role: "desk", model: SECOND_MODEL });
        await forgetSecond(rig);

        for (const [index, text] of ["one", "two"].entries()) {
            await submit(rig.daemon, desk, text);
            await untilNotices(rig.daemon, desk, index + 1);
        }
    });
});

/** A job Blocked because its lead, on `SECOND_MODEL`, ran after pi forgot it. */
async function blockedForUnknown(rig: Rig, text: string): Promise<JobView> {
    const { daemon } = rig;
    const job = (await daemon.invoke("jobs.create", { text, model: SECOND_MODEL })) as JobView;
    await untilStatus(daemon, job, "blocked");
    return job;
}

/**
 * The daemon resumed the job once, with one note. The lead ends its new run without a definition of done, which blocks
 * the job again. The test waits for that block, because a second note would be in the transcript by then.
 */
async function assertResumedOnce(daemon: DaemonProcess, job: JobView): Promise<void> {
    const isResume = ({ old, new: next, author }: HistoryEntry) =>
        old === "blocked" && next === "in_progress" && isDeepStrictEqual(author, DAEMON_AUTHOR);
    const isBlockedAgain = async () => {
        const history = await historyOf(daemon, job.id);
        const resumedAt = history.findIndex(isResume);
        return resumedAt !== -1 && history.slice(resumedAt).some(({ new: next }) => next === "blocked");
    };
    await until("the daemon's resume and the next block", isBlockedAgain, { timeoutMs: WAIT_MS });
    assert.equal(await steersWith(daemon, leadOf(job), RERUN_NOTE), 1);
    const history = await historyOf(daemon, job.id);
    assert.equal(history.filter(isResume).length, 1);
    assert.ok(!history.some(({ field }) => field === "repair"), "nothing was repaired");
}

describe("the jobs the error of an unknown model blocked", () => {
    /** Two jobs whose leads fail on `SECOND_MODEL` after pi forgot it. Without the timer, only the check reads. */
    async function bootWithBlockedJobs({ hasTimer }: { hasTimer: boolean }) {
        const timings = { piAgentReadPeriodMs: hasTimer ? SHORT_READ_PERIOD_MS : NO_READING_MS };
        const rig = await boot({ isSecondKnown: true, turnEndRule: true, timings });
        const { daemon } = rig;
        const jobs = [await blockedForUnknown(rig, "the first job"), await blockedForUnknown(rig, "the second job")];
        await removeSecondModel(rig.env);
        const { kept } = (await daemon.invoke("models.check", {})) as ModelCheckResult;
        assert.deepEqual(
            kept.map(({ model, kind }) => [model, kind]),
            [[SECOND_MODEL, "unknown"]],
        );
        for (const job of jobs) {
            await daemon.invoke("jobs.resume", { job: job.id });
            await until(
                "the job to be Blocked for the unknown model",
                async () => (await jobOf(daemon, job.id)).blockedReason?.includes(SECOND_MODEL),
                { timeoutMs: WAIT_MS },
            );
        }
        return { ...rig, jobs };
    }

    it("resume with one note each and no repair once pi knows it, req_006", { timeout: TEST_TIMEOUT_MS }, async () => {
        const { daemon, jobs, learnSecond } = await bootWithBlockedJobs({ hasTimer: true });

        await learnSecond();

        for (const job of jobs) {
            await assertResumedOnce(daemon, job);
        }
        await untilNoErrors(daemon);
    });

    it("resume by the check too, which reports the error its reading cleared, ac_024_5", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const { daemon, jobs, learnSecond } = await bootWithBlockedJobs({ hasTimer: false });
        await learnSecond();

        const result = (await daemon.invoke("models.check", {})) as ModelCheckResult;

        assert.deepEqual(result, { cleared: [SECOND_MODEL], kept: [] });
        for (const job of jobs) {
            await assertResumedOnce(daemon, job);
        }
    });
});

describe("a job Blocked for a pi agent error whose lead has no model", () => {
    it("resumes with one note once the daemon gives the seat its role's model, req_006", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const { daemon } = await boot({
            turnEndRule: true,
            moreModels: ["faux-2"],
            config: `model = "${UNKNOWN_MODEL}"\n`,
        });
        const job = await createJob(daemon, stepsInput({ modelError: "the usage limit is reached" }));
        await untilStatus(daemon, job, "blocked");
        await daemon.invoke("conversations.seat", { conversationId: leadOf(job), role: HELPER_ROLE });
        assert.equal((await newestSeat(daemon, leadOf(job))).next.model, null);
        assert.equal((await jobOf(daemon, job.id)).status, "blocked");

        await daemon.invoke("roles.change", { name: HELPER_ROLE, model: "faux/faux-2" });

        await assertResumedOnce(daemon, job);
    });

    it("isn't a job of the unknown model its lead waits for, req_024", { timeout: TEST_TIMEOUT_MS }, async () => {
        const { daemon } = await boot({ turnEndRule: true, config: `model = "${UNKNOWN_MODEL}"\n` });
        const job = await createJob(daemon, stepsInput({ modelError: "the usage limit is reached" }));
        await untilStatus(daemon, job, "blocked");
        await daemon.invoke("conversations.seat", { conversationId: leadOf(job), role: HELPER_ROLE });
        await daemon.invoke("conversations.compact", { conversationId: leadOf(job) });
        await assertWaits(daemon, leadOf(job), UNKNOWN_MODEL);

        const error = (await errorsOf(daemon)).find(({ model }) => model === UNKNOWN_MODEL);

        assert.deepEqual(
            error?.conversations.map(({ conversationId }) => conversationId),
            [leadOf(job)],
        );
        assert.deepEqual(error?.jobs, []);
    });
});

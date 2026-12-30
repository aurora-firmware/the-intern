/**
 * Starting while a configured model is unknown to the service's pi (S-001 REQ-003 and REQ-027, S-002 REQ-002 and
 * REQ-024, ADR-014 decision 9): the daemon starts, the work of a role without a model waits with a notice that names
 * the model, and the pi agent error shows and clears by itself. The tests start a daemon on an isolated pi agent
 * folder, with a short reading period, and rewrite the folder between or during the runs.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { createClient } from "../../src/client/client.ts";
import { nodeTransport } from "../../src/client/node_transport.ts";
import { NOTICE_KIND } from "../../src/host/model_wait.ts";
import { RERUN_NOTE } from "../../src/jobs/job_actions.ts";
import { localSocketPath } from "../../src/listeners/socket_path.ts";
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
    writeSecondModel,
} from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { waitForJobStatus } from "../support/job_status.ts";
import {
    createJob,
    DAEMON_AUTHOR,
    entriesOf,
    type HistoryEntry,
    historyOf,
    jobOf,
    steersWith,
    TEST_TIMEOUT_MS,
} from "../support/jobs_crash_support.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const FAKE_MODEL = "faux/faux-1";
const UNKNOWN_MODEL = "faux/not-there";

type Start = Partial<Parameters<typeof startDaemon>[0]>;
type SeatData = { next: { role: string; model: string | null }; actor: { kind: string } };

/** Names the default model in the pi agent folder. */
const nameDefault = (env: HermeticEnv, model: string): Promise<void> => {
    const [defaultProvider, defaultModel] = model.split("/");
    return writeFile(join(env.piAgentDir, "settings.json"), JSON.stringify({ defaultProvider, defaultModel }));
};

async function boot(env: HermeticEnv, options: Start = {}): Promise<DaemonProcess> {
    const timings = { piAgentReadPeriodMs: SHORT_READ_PERIOD_MS };
    const daemon = startDaemon({ hermetic: env, script: "steps", timings, ...options });
    await daemon.ready;
    return daemon;
}

async function stop(daemon: DaemonProcess): Promise<void> {
    daemon.signal("SIGTERM");
    await daemon.exited;
}

const errorsOf = async (daemon: DaemonProcess) =>
    ((await daemon.invoke("daemon.status", {})) as DaemonStatus).modelErrors;
const deskOf = async (daemon: DaemonProcess) =>
    ((await daemon.invoke("desk.get", {})) as { conversationId: string }).conversationId;
const requestsOf = async (daemon: DaemonProcess) =>
    ((await daemon.invoke("test.modelRequests", {})) as ModelRequestRecord[]).filter(({ model }) => model !== "");

const noticesOf = async (daemon: DaemonProcess, conversationId: string) =>
    (await entriesOf(daemon, conversationId))
        .filter(({ kind }) => kind === NOTICE_KIND)
        .map(({ data }) => data as { notice: string; model?: string; text: string });

const untilNoErrors = (daemon: DaemonProcess) =>
    until("the pi agent errors to clear", async () => (await errorsOf(daemon)).length === 0, { timeoutMs: WAIT_MS });

async function submit(daemon: DaemonProcess, conversationId: string, content: string): Promise<unknown> {
    const { submissionId } = (await daemon.invoke("conversations.submit", {
        conversationId,
        content,
        requestId: content,
    })) as { submissionId: string };
    return daemon.invoke("submissions.wait", { submissionId, timeoutMs: WAIT_MS });
}

describe("a start with an unknown configured model", () => {
    for (const { name, prepare } of [
        { name: "pi agent's default", prepare: (env: HermeticEnv) => nameDefault(env, UNKNOWN_MODEL) },
        {
            name: "a role's own model",
            prepare: async (env: HermeticEnv) => {
                await nameDefault(env, FAKE_MODEL);
                const table = `[roles.triage]\nmodel = "${UNKNOWN_MODEL}"\nthinking_level = "high"\n`;
                await writeFile(join(env.configDir, "config.toml"), table);
            },
        },
    ]) {
        it(`reaches ready and reports the error on both listeners, for ${name}, ac_002_4`, {
            timeout: TEST_TIMEOUT_MS,
        }, async () => {
            const env = await createHermeticEnv();
            await prepare(env);
            const daemon = await boot(env, { networkListener: true });

            for (const transport of [
                nodeTransport({ socketPath: localSocketPath(env.runtimeDir) }),
                nodeTransport({ baseUrl: `http://127.0.0.1:${await daemon.networkPort()}` }),
            ]) {
                const status = (await createClient(transport).invoke("daemon.status", {})) as DaemonStatus;
                assert.equal(status.phase, "ready");
                assert.deepEqual(
                    status.modelErrors.map(({ model, kind, message, conversations }) => ({
                        model,
                        kind,
                        message,
                        conversations,
                    })),
                    [
                        {
                            model: UNKNOWN_MODEL,
                            kind: "unknown",
                            message: `Model ${UNKNOWN_MODEL} is not available`,
                            conversations: [],
                        },
                    ],
                );
            }
        });
    }

    it("lets the front desk's messages wait with one notice, also after a restart, and answers each once, ac_027_10", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await createHermeticEnv();
        await nameDefault(env, UNKNOWN_MODEL);
        const first = await boot(env);
        const desk = await deskOf(first);
        assert.deepEqual(await submit(first, desk, "the first message"), { state: "unanswered", reason: "no_model" });
        await until("the notice", async () => (await noticesOf(first, desk)).length > 0, { timeoutMs: WAIT_MS });
        assert.deepEqual(
            (await errorsOf(first)).map(({ model, conversations, jobs }) => ({ model, conversations, jobs })),
            [{ model: UNKNOWN_MODEL, conversations: [{ conversationId: desk, job: null, role: "desk" }], jobs: [] }],
        );
        const since = (await errorsOf(first))[0]?.since;
        await stop(first);

        const daemon = await boot(env);
        await submit(daemon, desk, "the second message");
        const [notice, ...others] = await noticesOf(daemon, desk);
        assert.deepEqual([notice?.notice, notice?.model, others], ["unknown_model", UNKNOWN_MODEL, []]);
        assert.match(notice?.text ?? "", /faux\/not-there.*waits/);
        assert.equal((await errorsOf(daemon))[0]?.since, since, "the error keeps its first time");
        assert.deepEqual(await requestsOf(daemon), []);

        await nameDefault(env, FAKE_MODEL);

        await until(
            "the front desk's answer",
            async () => (await entriesOf(daemon, desk)).some(({ kind }) => kind === "pi.assistant"),
            { timeoutMs: WAIT_MS },
        );
        await untilNoErrors(daemon);
        const entries = await entriesOf(daemon, desk);
        const seat = entries.findLast(({ kind }) => kind === "intern.seat")?.data as SeatData;
        assert.deepEqual([seat.next.model, seat.actor], [FAKE_MODEL, DAEMON_AUTHOR]);
        const requests = await requestsOf(daemon);
        assert.equal(requests.length, 1, "one request answers the messages that waited");
        for (const text of ["the first message", "the second message"]) {
            assert.equal(await steersWith(daemon, desk, text), 1, `"${text}" is in the transcript once`);
        }
        assert.equal((await noticesOf(daemon, desk)).length, 1);
    });
});

describe("a start after a seat's model became unknown", () => {
    /** An idle lead of an open job on `SECOND_MODEL`, which the second start's pi doesn't know. */
    async function bootWithIdleLead() {
        const env = await createHermeticEnv();
        await nameDefault(env, FAKE_MODEL);
        await writeSecondModel(env);
        const first = await boot(env, { turnEndRule: false });
        const job = await createJob(first, "a plain job");
        const lead = job.leadConversation as string;
        await until(
            "the lead's answer",
            async () => (await entriesOf(first, lead)).some(({ kind }) => kind === "pi.assistant"),
            { timeoutMs: WAIT_MS },
        );
        await first.invoke("conversations.seat", { conversationId: lead, role: "bob", model: SECOND_MODEL });
        await stop(first);
        await removeSecondModel(env);
        const daemon = await boot(env, { turnEndRule: false });
        return { env, daemon, job, lead };
    }

    for (const { name, clear } of [
        {
            name: "the job ends",
            clear: ({ daemon, job }: Awaited<ReturnType<typeof bootWithIdleLead>>) =>
                daemon.invoke("jobs.cancel", { job: job.id, justification: "no longer needed" }),
        },
        {
            name: "pi knows the model",
            clear: ({ env }: Awaited<ReturnType<typeof bootWithIdleLead>>) => writeSecondModel(env),
        },
    ]) {
        it(`shows the error before anyone writes, and clears it with no check once ${name}, ac_024_4`, {
            timeout: TEST_TIMEOUT_MS,
        }, async () => {
            const rig = await bootWithIdleLead();
            const [error, ...others] = await errorsOf(rig.daemon);
            assert.deepEqual([error?.model, error?.kind, others], [SECOND_MODEL, "unknown", []]);
            assert.deepEqual(
                error?.conversations.map(({ conversationId }) => conversationId),
                [rig.lead],
            );

            await clear(rig);

            await untilNoErrors(rig.daemon);
            assert.deepEqual(await requestsOf(rig.daemon), [], "clearing it sent no request");
        });
    }

    it("resumes the job the error blocked, with one note and no repair, once pi knows the model, ac_018_3", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await createHermeticEnv();
        const server = await startFakeModelServer(() => "the second model's answer");
        deferCleanup(() => server.close());
        await nameDefault(env, FAKE_MODEL);
        await writeSecondModel(env, server.baseUrl);
        const first = await boot(env);
        const job = await createJob(first, "a job that asks nothing");
        const lead = job.leadConversation as string;
        await waitForJobStatus(async () => (await jobOf(first, job.id)).status, "blocked");
        await first.invoke("conversations.seat", { conversationId: lead, role: "bob", model: SECOND_MODEL });
        await stop(first);
        await removeSecondModel(env);
        const second = await boot(env);
        await second.invoke("jobs.resume", { job: job.id });
        await waitForJobStatus(async () => (await jobOf(second, job.id)).status, "blocked");
        assert.match((await jobOf(second, job.id)).blockedReason ?? "", /second\/model-two/);
        assert.deepEqual((await errorsOf(second))[0]?.jobs.length, 1);
        await stop(second);
        await writeSecondModel(env, server.baseUrl);

        const daemon = await boot(env);

        // The lead's new run ends without a definition of done, which blocks the job again. The test waits for that
        // block, because a second note would be in the transcript by then.
        const isResume = ({ old, new: next, author }: HistoryEntry) =>
            old === "blocked" && next === "in_progress" && isDeepStrictEqual(author, DAEMON_AUTHOR);
        const isBlockedAgain = async () => {
            const history = await historyOf(daemon, job.id);
            const resumedAt = history.findIndex(isResume);
            return resumedAt !== -1 && history.slice(resumedAt).some(({ new: next }) => next === "blocked");
        };
        await until("the daemon's resume and the next block", isBlockedAgain, { timeoutMs: WAIT_MS });
        assert.equal(await steersWith(daemon, lead, RERUN_NOTE), 1);
        const history = await historyOf(daemon, job.id);
        assert.equal(history.filter(isResume).length, 1);
        assert.ok(!history.some(({ field }) => field === "repair"), "nothing was repaired");
    });
});

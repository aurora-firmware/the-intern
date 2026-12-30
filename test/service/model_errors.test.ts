/**
 * Pi agent errors in `daemon.status` (S-002 REQ-003, REQ-024): one for each model, kept across restarts, with a message
 * that is safe to show and the jobs and conversations seated on the model now.
 */
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { createLogger } from "../../src/daemon/logger.ts";
import { submitInput, waitForSubmission } from "../../src/host/conversation_control.ts";
import { internalHarness, openHarnessHost } from "../../src/host/harness_host.ts";
import { watchModelFailures } from "../../src/host/host_observation.ts";
import { lastModelFailure } from "../../src/host/model_failure.ts";
import { changeSeat, createSeatedConversation } from "../../src/host/seating.ts";
import { RERUNS_BY_ITSELF } from "../../src/jobs/job_actions.ts";
import { whatToDo } from "../../src/models/model_error_text.ts";
import type { DaemonStatus } from "../../src/service/status_operation.ts";
import { deferCleanup } from "../support/cleanup.ts";
import {
    type DaemonProcess,
    HELD_INPUT,
    SECOND_MODEL,
    SUMMARY_ERROR_MESSAGE,
    startDaemon,
    stepsInput,
    writeSecondModel,
} from "../support/daemon_process.ts";
import { createFakeModel, type FakeReply } from "../support/fake_model.ts";
import { HELPER_ROLE } from "../support/helper_role.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { waitForJobStatus } from "../support/job_status.ts";
import {
    createJob,
    entriesOf,
    type JobView,
    jobOf,
    TEST_TIMEOUT_MS,
    untilInProgress,
    untilStatus,
} from "../support/jobs_crash_support.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const FAKE_MODEL = "faux/faux-1";
const WAIT_MS = scaled(30_000);
const FIRST = "the account has no access to this model";
const SECOND = "the session of this account ended";
const SAFE_TO_SHOW = "badred key [redacted] was refused";
const UNSAFE = "bad\u001b[31mred\u001b[0m key sk-proj-abcdef1234567890\nwas refused";

const failing = (modelError: string) => stepsInput({ modelError });
const invoking = (jobPrompt: string): FakeReply => ({
    toolCall: {
        name: "invoke",
        // biome-ignore lint/suspicious/noThenProperty: `then` is the invoke tool's parameter name
        arguments: { agents: [{ role: HELPER_ROLE, contextMode: "clean", jobPrompt }], then: "steerable" },
    },
});

async function boot(env: HermeticEnv): Promise<DaemonProcess> {
    const daemon = startDaemon({ hermetic: env, script: "steps" });
    await daemon.ready;
    return daemon;
}

const errorsOf = async (daemon: DaemonProcess) =>
    ((await daemon.invoke("daemon.status", {})) as DaemonStatus).modelErrors;

const untilError = (daemon: DaemonProcess, message: string) =>
    until(`the pi agent error "${message}"`, async () => (await errorsOf(daemon)).find((e) => e.message === message), {
        timeoutMs: WAIT_MS,
    });

const deskOf = async (daemon: DaemonProcess) =>
    ((await daemon.invoke("desk.get", {})) as { conversationId: string }).conversationId;

const submit = (daemon: DaemonProcess, conversationId: string, content: string) =>
    daemon.invoke("conversations.submit", { conversationId, content, requestId: content });

const untilBlocked = (daemon: DaemonProcess, job: JobView) =>
    waitForJobStatus(async () => (await jobOf(daemon, job.id)).status, "blocked");

const numberOf = async (daemon: DaemonProcess, job: JobView) =>
    ((await jobOf(daemon, job.id)) as JobView & { number: string }).number;

const actor = { kind: "daemon" } as const;

async function openHost() {
    const env = await createHermeticEnv();
    const fake = createFakeModel((transcript) => (transcript.at(-1)?.text === "fail" ? { modelError: FIRST } : "fine"));
    const { stream, streamSimple } = getApiProvider(fake.api) as NonNullable<ReturnType<typeof getApiProvider>>;
    const models = createModels();
    models.setProvider(
        createProvider({
            id: fake.getModel().provider,
            auth: { apiKey: { name: "Fake", resolve: async () => ({ auth: {} }) } },
            models: fake.models,
            api: { stream, streamSimple },
        }),
    );
    const host = await openHarnessHost({
        databaseFile: join(env.root, "state.sqlite"),
        models,
        harnessSettings: {},
        extensions: [],
        defaultCwd: env.root,
        logger: createLogger({ stream: { write: () => true } }),
    });
    deferCleanup(() => host.close());
    host.resume();
    const seatOn = (model: string) => ({ role: "bob", model, workspace: env.root, tools: [], skills: [] });
    const seated = async (model: string): Promise<string> => {
        const job = { jobId: "job-1", isLead: true, origin: { kind: "request", wayIn: "cli" }, depth: 0 } as const;
        const created = { scope: "test", key: model, job, seat: seatOn(model), actor };
        return (await createSeatedConversation(host, created)).conversationId;
    };
    const send = async (id: string, content: string) => {
        const input = { content, requestId: content, busyMode: "followUp" } as const;
        const { submissionId } = await submitInput(host, id, input);
        await waitForSubmission(host, submissionId, WAIT_MS);
    };
    const move = (id: string, model: string) => changeSeat(host, id, { seat: seatOn(model), actor });
    return { host, seated, send, move };
}

describe("a pi agent error in the status", () => {
    it("is absent before a failure, then names the model, message, time, job, lead and what to do, ac_003_5", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const daemon = await boot(await createHermeticEnv());
        const desk = await deskOf(daemon);
        assert.deepEqual(await errorsOf(daemon), []);
        const before = Date.now();

        const job = await createJob(daemon, failing(FIRST));
        await untilBlocked(daemon, job);

        const [error, ...others] = await errorsOf(daemon);
        assert.deepEqual(others, []);
        const number = await numberOf(daemon, job);
        const { since, ...rest } = error as NonNullable<typeof error>;
        assert.deepEqual(rest, {
            model: FAKE_MODEL,
            kind: "failed",
            message: FIRST,
            jobs: [number],
            conversations: [
                { conversationId: desk, job: null, role: "desk" },
                { conversationId: job.leadConversation, job: number, role: "bob" },
            ],
            whatToDo: whatToDo("failed"),
        });
        assert.equal(new Date(since).toISOString(), since);
        assert.ok(Date.parse(since) >= before && Date.parse(since) <= Date.now(), since);
    });

    it("says to check the connection for a failed request, and to choose a model for an unknown one, req_024", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await createHermeticEnv();
        const unknown = { defaultProvider: "faux", defaultModel: "not-there" };
        await writeFile(join(env.piAgentDir, "settings.json"), JSON.stringify(unknown));
        const daemon = await boot(env);
        const onFake = { text: failing(FIRST), model: FAKE_MODEL };
        await untilBlocked(daemon, (await daemon.invoke("jobs.create", onFake)) as JobView);

        const errors = await errorsOf(daemon);

        const todo = (kind: string) => errors.find((error) => error.kind === kind)?.whatToDo ?? "";
        assert.match(todo("failed"), /Then check the connection on the Status page\.$/);
        assert.match(todo("unknown"), /^Choose a model The Intern knows /);
        assert.match(todo("unknown"), /The error then clears by itself\.$/);
    });

    it("comes from an invoked agent too, and counts no job as blocked for it", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const daemon = await boot(await createHermeticEnv({ helperRole: true }));

        await createJob(daemon, stepsInput(invoking(failing(FIRST)), "I wait for the agent."));

        const error = await untilError(daemon, FIRST);
        assert.deepEqual(error.jobs, []);
        assert.ok(error.conversations.some(({ role }) => role === HELPER_ROLE));
    });

    for (const end of ["stop", "kill -9"] as const) {
        it(`keeps the first time and the latest message of a model across a ${end}, ac_024_1`, {
            timeout: TEST_TIMEOUT_MS,
        }, async () => {
            const env = await createHermeticEnv();
            const first = await boot(env);
            await submit(first, await deskOf(first), failing(FIRST));
            const { since } = await untilError(first, FIRST);
            const job = await createJob(first, failing(SECOND));
            await untilBlocked(first, job);
            const [error, ...others] = await errorsOf(first);
            assert.deepEqual([error?.message, error?.since, others], [SECOND, since, []]);

            first.signal(end === "stop" ? "SIGTERM" : "SIGKILL");
            await first.exited;
            const second = await boot(env);

            assert.deepEqual(await errorsOf(second), [error]);
        });
    }

    it("shows the provider's message with no control sequence and no key, in the reason too, ac_024_2", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const daemon = await boot(await createHermeticEnv());

        const job = await createJob(daemon, failing(UNSAFE));
        await untilBlocked(daemon, job);

        assert.equal((await errorsOf(daemon))[0]?.message, SAFE_TO_SHOW);
        assert.equal(
            (await jobOf(daemon, job.id)).blockedReason,
            `pi agent error on ${FAKE_MODEL}: ${SAFE_TO_SHOW} ${RERUNS_BY_ITSELF}`,
        );
    });

    it("lists the jobs and conversations seated on the model now, ac_024_3", { timeout: TEST_TIMEOUT_MS }, async () => {
        const env = await createHermeticEnv();
        await writeSecondModel(env);
        const daemon = await boot(env);
        const desk = await deskOf(daemon);
        const asking = stepsInput({ toolCall: { name: "block_job", arguments: { reason: "which build?" } } });
        const asked = await createJob(daemon, asking);
        await untilBlocked(daemon, asked);
        const running = await createJob(daemon, HELD_INPUT);
        await untilInProgress(daemon, running.id);
        const failed = await createJob(daemon, failing(FIRST));
        await untilBlocked(daemon, failed);
        const cancelled = await createJob(daemon, failing(FIRST));
        await untilBlocked(daemon, cancelled);
        await daemon.invoke("jobs.cancel", { job: cancelled.id, justification: "no longer needed" });
        const listed = async () => {
            const [error] = await errorsOf(daemon);
            return { jobs: error?.jobs, conversations: error?.conversations.map((c) => c.conversationId).sort() };
        };

        assert.deepEqual(await listed(), {
            jobs: [await numberOf(daemon, failed)],
            conversations: [desk, ...[asked, running, failed].map((job) => job.leadConversation)].sort(),
        });

        await daemon.invoke("conversations.seat", {
            conversationId: failed.leadConversation,
            role: "bob",
            model: SECOND_MODEL,
        });

        assert.deepEqual(await listed(), {
            jobs: [],
            conversations: [desk, ...[asked, running].map((job) => job.leadConversation)].sort(),
        });
    });

    it("comes from a failed compaction, which leaves the job In progress, ac_024_7", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await createHermeticEnv({ helperRole: true });
        const settings = { defaultProvider: "faux", defaultModel: "faux-1", compaction: { keepRecentTokens: 1 } };
        await writeFile(join(env.piAgentDir, "settings.json"), JSON.stringify(settings));
        const daemon = await boot(env);
        const job = await createJob(daemon, stepsInput(invoking(HELD_INPUT), "I wait for the agent."));
        const lead = job.leadConversation as string;
        await until(
            "the lead's answer",
            async () => JSON.stringify(await entriesOf(daemon, lead)).includes("I wait for the agent."),
            { timeoutMs: WAIT_MS },
        );
        await untilStatus(daemon, lead, "idle");
        assert.deepEqual(await errorsOf(daemon), []);

        await daemon.invoke("conversations.compact", { conversationId: lead });

        const error = await untilError(daemon, `Summarization failed: ${SUMMARY_ERROR_MESSAGE}`);
        assert.deepEqual([error.model, error.kind, error.jobs], [FAKE_MODEL, "failed", []]);
        // The rule judges one stop at a time, so once a later job is Blocked a stop of this lead was judged too.
        await untilBlocked(daemon, await createJob(daemon, failing(FIRST)));
        assert.equal((await jobOf(daemon, job.id)).status, "in_progress");
    });

    it("is absent while a lead waits because its seat has no model, and nothing blocks", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await createHermeticEnv();
        await rm(env.piAgentDir, { recursive: true });
        const daemon = startDaemon({ hermetic: env, realModels: true });
        await daemon.ready;

        const job = await createJob(daemon, "wait for a model");
        await until(
            "the notice in the lead",
            async () =>
                (await entriesOf(daemon, job.leadConversation as string)).some((e) => e.kind === "intern.notice"),
            { timeoutMs: WAIT_MS },
        );

        assert.deepEqual(await errorsOf(daemon), []);
        assert.equal((await jobOf(daemon, job.id)).status, "to_do");
    });
});

describe("lastModelFailure", () => {
    it("names the model the run was on after the seat changed, for both kinds, ac_008_11", async () => {
        const { host, seated, send, move } = await openHost();
        const onKnown = await seated(FAKE_MODEL);
        const onUnknown = await seated("gone/model-g");
        await send(onKnown, "fail");
        await send(onUnknown, "hello");

        await move(onKnown, "other/model");
        await move(onUnknown, FAKE_MODEL);

        const { runId: _failed, ...failed } = (await lastModelFailure(host, onKnown)) ?? { runId: "" };
        assert.deepEqual(failed, { kind: "failed", model: FAKE_MODEL, message: FIRST });
        const { runId: _unknown, ...unknown } = (await lastModelFailure(host, onUnknown)) ?? { runId: "" };
        const message = "Model gone/model-g is not available";
        assert.deepEqual(unknown, { kind: "unknown", model: "gone/model-g", message });
    });

    it("is undefined before a run and after a later run that succeeded, and gives each failed run its own id", async () => {
        const { host, seated, send } = await openHost();
        const id = await seated(FAKE_MODEL);
        assert.equal(await lastModelFailure(host, id), undefined);
        await send(id, "fail");
        const first = await lastModelFailure(host, id);
        assert.match(first?.runId ?? "", /^\d+$/);

        await send(id, "hello");

        assert.equal(await lastModelFailure(host, id), undefined);
    });
});

describe("a failure whose conversation can't be read", () => {
    // The failure of a request a compaction made: no entry names its model, so only the seat could.
    const taskOf = (kind: string, conversationId: string) => ({
        type: "task",
        value: {
            id: 7,
            conversationId,
            kind,
            state: {
                status: "terminal",
                outcome: { status: "failed", error: { message: FIRST, detail: { reason: "model_error" } } },
            },
        },
    });

    for (const [kind, runLines] of [
        ["pi.generation", 1],
        ["pi.compaction", 0],
    ] as const) {
        it(`is logged with the read error and records nothing, for a failed ${kind}`, async () => {
            const { host, seated } = await openHost();
            const conversationId = await seated(FAKE_MODEL);
            const harness = internalHarness(host);
            let publish: (publication: { changes: unknown[] }) => void = () => undefined;
            harness.observeCommits = ((observer: { advance: typeof publish }) => {
                publish = observer.advance;
                return { detach: () => undefined };
            }) as unknown as typeof harness.observeCommits;
            harness.snapshot = async () => {
                throw new Error("the host is closing");
            };
            const lines: string[] = [];
            const recorded: unknown[] = [];
            const watch = watchModelFailures(host, {
                logger: createLogger({ stream: { write: (chunk) => lines.push(String(chunk)) > 0 } }),
                jobNumber: async () => "C-1",
                record: async (failure) => void recorded.push(failure),
            });

            publish({ changes: [taskOf(kind, conversationId)] });
            await watch.stop();

            const failed = lines.filter((line) => line.includes("model request failed"));
            assert.equal(failed.length, runLines, lines.join(""));
            for (const line of failed) assert.match(line, /model=unknown .*no access to this model/);
            const unread = lines.filter((line) => line.includes("could not read the conversation of a pi agent error"));
            assert.equal(unread.length, 1, lines.join(""));
            assert.match(unread[0] ?? "", new RegExp(`conversation=${conversationId} .*the host is closing`));
            assert.deepEqual(recorded, []);
        });
    }
});

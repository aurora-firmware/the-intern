/**
 * The front desk notices of `bob chat` on a terminal (S-005 REQ-009 AC-009.5, AC-009.6, ADR-016 decisions 6 and 7): a
 * Blocked notice with the reason and a Done notice with the answer and files for a job the front desk created, none
 * for a job created directly, and the notices rebuilt in their place by time at start. `bob chat` runs on a
 * pseudo-terminal; the daemon runs in this process on the fake model.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createDeskComponent } from "../../src/desk/desk_component.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createLocalSocketComponent } from "../../src/listeners/local_socket.ts";
import { createSchedulesComponent } from "../../src/schedules/schedules_component.ts";
import type { Caller } from "../../src/service/operations.ts";
import { runBob } from "../support/bob_process.ts";
import { createFakeModel, type FakeReply, type FakeTranscript } from "../support/fake_model.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { hasScript, type PtySession, runInPty } from "../support/pty.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const TEST_TIMEOUT_MS = scaled(90_000);
const SKIP_REASON = "util-linux `script` is missing";
const BLOCK_TEXT = "need the staging key";
const ANSWER_TEXT = "The report is attached.";
const FILE_CONTENT = "twelve bytes";
const DIRECT_TEXT = "direct work";
const WAITING_PREFIX = "wait ";
const ENTRY_NAME = "backups-check";
const ENTRY_CRON = "0 0 29 2 *";
const SCHEDULED_TEXT = `${DIRECT_TEXT} of the schedule`;
const RUN_REQUEST = "start the schedule run";
const RUN_STARTED = "the run is started";
const COMMAND_LINE: Caller = { actor: { kind: "team_member", wayIn: "command line" } };

type JobView = { id: string; number: string; status: string };

const toolResults = (transcript: FakeTranscript) => transcript.filter((turn) => turn.role === "toolResult").length;

/**
 * The lead of a job whose text is `BLOCK_TEXT` blocks with it, and after the team member's answer defines its done and
 * completes with an answer attaching `filePath`. A job whose text is `DIRECT_TEXT` completes at once the same way; one
 * whose text starts with `WAITING_PREFIX` only says it waits. A run of the schedule entry, whose request is
 * `SCHEDULED_TEXT`, completes the same way as a direct job. The front desk answers `desk reply <its text>`, and to
 * `RUN_REQUEST` calls its run tool on the entry, then says `RUN_STARTED`.
 */
function script(filePath: string): (transcript: FakeTranscript) => FakeReply {
    const complete = {
        toolCall: {
            name: "complete_job",
            arguments: { justification: "Done", answer: ANSWER_TEXT, files: [filePath] },
        },
    };
    const update = { toolCall: { name: "update_job", arguments: { definitionOfDone: "The work is done" } } };
    return (transcript) => {
        if (transcript.findLast((turn) => turn.role === "user")?.text === RUN_REQUEST) {
            if (transcript.at(-1)?.role === "toolResult") return RUN_STARTED;
            return { toolCall: { name: "run_schedule", arguments: { name: ENTRY_NAME } } };
        }
        const first = transcript.find((turn) => turn.role === "user")?.text ?? "";
        const results = toolResults(transcript);
        if (first.includes(BLOCK_TEXT)) {
            if (results === 0) return { toolCall: { name: "block_job", arguments: { reason: BLOCK_TEXT } } };
            if (results === 1) return transcript.at(-1)?.role === "user" ? update : "blocked";
            return results === 2 ? complete : "done";
        }
        if (first.includes(DIRECT_TEXT)) {
            if (results === 0) return update;
            return results === 1 ? complete : "done";
        }
        if (first.includes(WAITING_PREFIX)) return "waiting";
        return `desk reply ${transcript.findLast((turn) => turn.role === "user")?.text ?? ""}`;
    };
}

async function startDaemon() {
    const env = await createHermeticEnv();
    const filePath = join(env.root, "report.txt");
    await writeFile(filePath, FILE_CONTENT);
    const fake = createFakeModel(script(filePath));
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: fake.getModel().id }),
    );
    const logger = createLogger({ stream: { write: () => true } });
    const agents = await createAgentsComponent({ logger });
    const jobs = await createJobsComponent({ agents, logger, turnEndRule: false });
    const desk = await createDeskComponent({ agents, jobs, logger });
    const schedules = await createSchedulesComponent({ logger });
    let captured: ServiceContext | undefined;
    const daemon = runTestDaemon({
        agents,
        jobs,
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger,
        sections: agents.sections,
        components: [
            agents.component,
            jobs.component,
            desk.component,
            schedules.component,
            createLocalSocketComponent(),
            {
                name: "probe",
                start: async (ctx) => {
                    captured = ctx;
                },
            },
        ],
        operations: [...agents.operations, ...jobs.operations, ...desk.operations],
        prepareModels: (runtime) => {
            const implementation = getApiProvider(fake.api);
            assert.ok(implementation, "the fake model's api is registered");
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
    const invoke = (name: string, input: unknown, caller: Caller = COMMAND_LINE) =>
        daemon.catalogue.invoke(name, input, caller);
    const deskId = ((await invoke("desk.get", {})) as { conversationId: string }).conversationId;
    await invoke("schedules.create", { name: ENTRY_NAME, cron: ENTRY_CRON, request: SCHEDULED_TEXT });
    const asDesk: Caller = { actor: { kind: "front_desk", conversationId: deskId, wayIn: "command line" } };
    assert.ok(captured, "the probe component has started");
    return { env, invoke, deskId, asDesk, filePath, ctx: captured };
}

type Started = Awaited<ReturnType<typeof startDaemon>>;

const jobOf = async (started: Started, job: string) => (await started.invoke("jobs.get", { job })) as JobView;

/** The run tool starts a run of the entry when the team member asks the front desk; the desk then says it did. */
async function deskStartsRun(started: Started): Promise<void> {
    await deskSays(started, RUN_REQUEST, RUN_STARTED);
}

async function createDeskJob(started: Started, text: string): Promise<JobView> {
    return (await started.invoke("jobs.create", { text }, started.asDesk)) as JobView;
}

/** The chat subscribes to the instance feed after its prompt, and `subscribe` adds its sink at once; no one else does. */
const untilSubscribed = (subscribe: { mock: { callCount(): number } }) =>
    until("the chat to subscribe to the front desk's notices", () => subscribe.mock.callCount() === 1, {
        timeoutMs: WAIT_MS,
    });

function chat(started: Started): PtySession {
    const session = runInPty(["chat"], { runtimeDir: started.env.runtimeDir });
    return session;
}

async function entriesOf(started: Started) {
    const page = (await started.invoke("conversations.entries", { conversationId: started.deskId })) as {
        entries: { kind: string }[];
    };
    return page.entries;
}

/** The desk answers a line the team member sends, so its transcript holds an entry of the time of that moment. */
async function deskSays(started: Started, text: string, reply = `desk reply ${text}`): Promise<void> {
    await started.invoke("conversations.submit", {
        conversationId: started.deskId,
        content: text,
        requestId: `request-${text}`,
        busyMode: "followUp",
    });
    await until(
        `the front desk to answer ${text}`,
        async () => JSON.stringify(await entriesOf(started)).includes(reply),
        { timeoutMs: WAIT_MS },
    );
}

const assistantTurns = (entries: { kind: string }[]) => entries.filter((entry) => entry.kind === "pi.assistant").length;

/** The one run of the entry, once it exists: the runs are the jobs of the schedules' letter, `S`. */
async function onlyRun(started: Started): Promise<JobView> {
    let found: JobView[] = [];
    await until(
        "the run of the schedule entry to exist",
        async () => {
            found = ((await started.invoke("jobs.list", { letter: "S" })) as { jobs: JobView[] }).jobs;
            return found.length === 1;
        },
        { timeoutMs: WAIT_MS },
    );
    return found[0] as JobView;
}

const positionsOf = (text: string, markers: readonly string[]) =>
    markers.map((marker) => {
        const position = text.indexOf(marker);
        assert.ok(position >= 0, `holds ${JSON.stringify(marker)}; got ${text}`);
        return position;
    });

describe("bob chat on a terminal, notices of the front desk's jobs", { skip: !hasScript() && SKIP_REASON }, () => {
    it("shows a Blocked notice with the reason, then a Done notice with the answer and the file", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const started = await startDaemon();
        const subscribed = t.mock.method(started.ctx.instanceFeed, "subscribe");
        const session = chat(started);
        await session.waitFor("output", "> ");
        await untilSubscribed(subscribed);

        const job = await createDeskJob(started, BLOCK_TEXT);
        await session.waitFor("output", `${job.number} blocked: ${BLOCK_TEXT}`);
        await started.invoke("jobs.resume", { job: job.id, text: "here is the key" });
        await session.waitFor("output", `${job.number} completed`);
        await session.waitFor("output", `  File: ${started.filePath} (${FILE_CONTENT.length} bytes)`);

        const output = session.output();
        const positions = positionsOf(output, [
            `${job.number} blocked: ${BLOCK_TEXT}`,
            `${job.number} completed`,
            `Answer: ${ANSWER_TEXT}`,
            `File: ${started.filePath} (${FILE_CONTENT.length} bytes)`,
        ]);
        assert.deepEqual(
            positions,
            [...positions].sort((a, b) => a - b),
            `in order; got ${output}`,
        );
    });

    it("shows no notice for a job created directly, and the front desk's transcript holds none and takes no turn", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const started = await startDaemon();
        const subscribed = t.mock.method(started.ctx.instanceFeed, "subscribe");
        const session = chat(started);
        await session.waitFor("output", "> ");
        await untilSubscribed(subscribed);

        const direct = (await started.invoke("jobs.create", { text: DIRECT_TEXT })) as JobView;
        await until("the direct job to be Done", async () => (await jobOf(started, direct.id)).status === "done", {
            timeoutMs: WAIT_MS,
        });
        const deskJob = await createDeskJob(started, BLOCK_TEXT);
        await session.waitFor("output", `${deskJob.number} blocked: ${BLOCK_TEXT}`);

        assert.ok(!session.output().includes(direct.number), `no notice of ${direct.number}; got ${session.output()}`);
        const kinds = (await entriesOf(started)).map((entry) => entry.kind);
        assert.ok(!kinds.includes("intern.notice"), `no notice entry; got ${kinds}`);
        assert.ok(!kinds.includes("pi.assistant"), `no model turn of the front desk; got ${kinds}`);
    });

    it("rebuilds the notices at start in their place by time, with one for a job without an answer", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const started = await startDaemon();
        const answered = await createDeskJob(started, DIRECT_TEXT);
        await until("the job to be Done", async () => (await jobOf(started, answered.id)).status === "done", {
            timeoutMs: WAIT_MS,
        });
        await deskSays(started, "two");
        const cancelled = await createDeskJob(started, `${WAITING_PREFIX}cancel`);
        const plain = await createDeskJob(started, `${WAITING_PREFIX}plain`);
        for (const job of [cancelled, plain]) {
            await until("the job to be In progress", async () => (await jobOf(started, job.id)).status !== "to_do", {
                timeoutMs: WAIT_MS,
            });
        }
        await started.invoke("jobs.cancel", { job: cancelled.id, justification: "Not needed" });
        await started.invoke("jobs.update", { job: plain.id, definitionOfDone: "Chosen" });
        await started.invoke("jobs.complete", { job: plain.id, justification: "Chosen" });
        await deskSays(started, "three");
        const blocked = await createDeskJob(started, BLOCK_TEXT);
        await until("the job to be Blocked", async () => (await jobOf(started, blocked.id)).status === "blocked", {
            timeoutMs: WAIT_MS,
        });

        const session = chat(started);
        await session.waitFor("output", `${blocked.number} blocked: ${BLOCK_TEXT}`);

        const output = session.output();
        const positions = positionsOf(output, [
            `${answered.number} completed`,
            "desk reply two",
            `${cancelled.number} cancelled`,
            `${plain.number} completed`,
            "desk reply three",
            `${blocked.number} blocked: ${BLOCK_TEXT}`,
        ]);
        assert.deepEqual(
            positions,
            [...positions].sort((a, b) => a - b),
            `in order; got ${output}`,
        );
    });

    it("shows a Done notice for a run the front desk started, and the front desk takes no turn after it", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const started = await startDaemon();
        const subscribed = t.mock.method(started.ctx.instanceFeed, "subscribe");
        const session = chat(started);
        await session.waitFor("output", "> ");
        await untilSubscribed(subscribed);

        await deskStartsRun(started);
        const turnsBefore = assistantTurns(await entriesOf(started));
        const run = await onlyRun(started);
        await session.waitFor("output", `${run.number} completed`);
        await session.waitFor("output", `Answer: ${ANSWER_TEXT}`);

        await until("the run to be Done", async () => (await jobOf(started, run.id)).status === "done", {
            timeoutMs: WAIT_MS,
        });
        const entries = await entriesOf(started);
        assert.equal(assistantTurns(entries), turnsBefore, "no model turn after the run started");
        assert.ok(!entries.some((entry) => entry.kind === "intern.notice"), "no notice entry");
    });

    it("shows no notice for a run started with bob schedules run", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const started = await startDaemon();
        const subscribed = t.mock.method(started.ctx.instanceFeed, "subscribe");
        const session = chat(started);
        await session.waitFor("output", "> ");
        await untilSubscribed(subscribed);

        const result = await runBob(["schedules", "run", ENTRY_NAME], {
            runtimeDir: started.env.runtimeDir,
            env: started.env.env,
        });
        assert.equal(result.status, 0, result.stderr);
        const run = await onlyRun(started);
        await until("the run to be Done", async () => (await jobOf(started, run.id)).status === "done", {
            timeoutMs: WAIT_MS,
        });
        const deskJob = await createDeskJob(started, DIRECT_TEXT);
        await session.waitFor("output", `${deskJob.number} completed`);

        assert.ok(!session.output().includes(run.number), `no notice of ${run.number}; got ${session.output()}`);
    });

    it("rebuilds the notice of a run the front desk started in its place by time", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const started = await startDaemon();
        const answered = await createDeskJob(started, DIRECT_TEXT);
        await until("the job to be Done", async () => (await jobOf(started, answered.id)).status === "done", {
            timeoutMs: WAIT_MS,
        });
        await deskStartsRun(started);
        const run = await onlyRun(started);
        await until("the run to be Done", async () => (await jobOf(started, run.id)).status === "done", {
            timeoutMs: WAIT_MS,
        });

        // The chat prints the last 10 lines of history: this transcript is exactly that long.
        const session = chat(started);
        await session.waitFor("output", `${run.number} completed`);

        const output = session.output();
        const positions = positionsOf(output, [
            `${answered.number} completed`,
            RUN_REQUEST,
            RUN_STARTED,
            `${run.number} completed`,
        ]);
        assert.deepEqual(
            positions,
            [...positions].sort((a, b) => a - b),
            `in order; got ${output}`,
        );
        assert.ok(output.includes(`Answer: ${ANSWER_TEXT}`), `holds the run's answer; got ${output}`);
    });
});

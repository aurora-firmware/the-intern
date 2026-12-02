/**
 * The front desk notices of `bob chat` on a terminal (S-005 REQ-009 AC-009.5, AC-009.6, ADR-016 decisions 6 and 7): a
 * Blocked notice with the reason and a Done notice with the answer and files for a job the front desk created, none
 * for a job created directly, and the notices rebuilt in their place by time at start. `bob chat` runs on a
 * pseudo-terminal; the daemon runs in this process on the fake model.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { type RunningDaemon, runDaemon } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createDeskComponent } from "../../src/desk/desk_component.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createLocalSocketComponent } from "../../src/listeners/local_socket.ts";
import type { Caller } from "../../src/service/operations.ts";
import { createFakeModel, type FakeReply, type FakeTranscript } from "../support/fake_model.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { hasScript, type PtySession, runInPty } from "../support/pty.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(20_000);
const POLL_MS = 10;
const TEST_TIMEOUT_MS = scaled(90_000);
const SKIP_REASON = "util-linux `script` is missing";
const BLOCK_TEXT = "need the staging key";
const ANSWER_TEXT = "The report is attached.";
const FILE_CONTENT = "twelve bytes";
const DIRECT_TEXT = "direct work";
const WAITING_PREFIX = "wait ";
const COMMAND_LINE: Caller = { actor: { kind: "team_member", wayIn: "command line" } };

type JobView = { id: string; number: string; status: string };

const envs: HermeticEnv[] = [];
const daemons: RunningDaemon[] = [];
const fakes: { unregister(): void }[] = [];
const sessions: PtySession[] = [];

afterEach(async () => {
    for (const session of sessions.splice(0)) {
        session.kill();
        await session.exited;
    }
    for (const daemon of daemons.splice(0)) await daemon.stop();
    for (const fake of fakes.splice(0)) fake.unregister();
    for (const env of envs.splice(0)) await env.dispose();
});

async function waitFor(what: string, isDone: () => Promise<boolean> | boolean): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (!(await isDone())) {
        assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
}

const toolResults = (transcript: FakeTranscript) => transcript.filter((turn) => turn.role === "toolResult").length;

/**
 * The lead of a job whose text is `BLOCK_TEXT` blocks with it, and after the team member's answer defines its done and
 * completes with an answer attaching `filePath`. A job whose text is `DIRECT_TEXT` completes at once the same way; one
 * whose text starts with `WAITING_PREFIX` only says it waits. The front desk answers `desk reply <its text>`.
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
    envs.push(env);
    const filePath = join(env.root, "report.txt");
    await writeFile(filePath, FILE_CONTENT);
    const fake = createFakeModel(script(filePath));
    fakes.push(fake);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: fake.getModel().id }),
    );
    const logger = createLogger({ stream: { write: () => true } });
    const agents = await createAgentsComponent({ logger });
    const jobs = await createJobsComponent({ agents, logger, turnEndRule: false });
    const desk = await createDeskComponent({ agents, jobs, logger });
    const daemon = runDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger,
        sections: agents.sections,
        components: [agents.component, jobs.component, desk.component, createLocalSocketComponent()],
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
    daemons.push(daemon);
    await waitFor("the daemon to become ready", () => daemon.phase() === "ready");
    const invoke = (name: string, input: unknown, caller: Caller = COMMAND_LINE) =>
        daemon.catalogue.invoke(name, input, caller);
    const deskId = ((await invoke("desk.get", {})) as { conversationId: string }).conversationId;
    const asDesk: Caller = { actor: { kind: "front_desk", conversationId: deskId, wayIn: "command line" } };
    return { env, invoke, deskId, asDesk, filePath };
}

type Started = Awaited<ReturnType<typeof startDaemon>>;

const jobOf = async (started: Started, job: string) => (await started.invoke("jobs.get", { job })) as JobView;

async function createDeskJob(started: Started, text: string): Promise<JobView> {
    return (await started.invoke("jobs.create", { text }, started.asDesk)) as JobView;
}

function chat(started: Started): PtySession {
    const session = runInPty(["chat"], { runtimeDir: started.env.runtimeDir });
    sessions.push(session);
    return session;
}

async function entriesOf(started: Started) {
    const page = (await started.invoke("conversations.entries", { conversationId: started.deskId })) as {
        entries: { kind: string }[];
    };
    return page.entries;
}

/** The desk answers a line the team member sends, so its transcript holds an entry of the time of that moment. */
async function deskSays(started: Started, text: string): Promise<void> {
    await started.invoke("conversations.submit", {
        conversationId: started.deskId,
        content: text,
        requestId: `request-${text}`,
        busyMode: "followUp",
    });
    await waitFor(`the front desk to answer ${text}`, async () =>
        JSON.stringify(await entriesOf(started)).includes(`desk reply ${text}`),
    );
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
    }, async () => {
        const started = await startDaemon();
        const session = chat(started);
        await session.waitFor("output", "> ");
        await new Promise((resolve) => setTimeout(resolve, scaled(300)));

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
    }, async () => {
        const started = await startDaemon();
        const session = chat(started);
        await session.waitFor("output", "> ");
        await new Promise((resolve) => setTimeout(resolve, scaled(300)));

        const direct = (await started.invoke("jobs.create", { text: DIRECT_TEXT })) as JobView;
        await waitFor("the direct job to be Done", async () => (await jobOf(started, direct.id)).status === "done");
        const deskJob = await createDeskJob(started, BLOCK_TEXT);
        await session.waitFor("output", `${deskJob.number} blocked: ${BLOCK_TEXT}`);

        assert.ok(!session.output().includes(direct.number), `no notice of ${direct.number}; got ${session.output()}`);
        const kinds = (await entriesOf(started)).map((entry) => entry.kind);
        assert.ok(!kinds.includes("intern.notice"), `no notice entry; got ${kinds}`);
        assert.ok(!kinds.includes("pi.assistant"), `no model turn of the front desk; got ${kinds}`);
    });

    it("rebuilds the notices at start in their place by time, none for a job without an answer", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const started = await startDaemon();
        await deskSays(started, "one");
        const answered = await createDeskJob(started, DIRECT_TEXT);
        await waitFor("the job to be Done", async () => (await jobOf(started, answered.id)).status === "done");
        await deskSays(started, "two");
        const cancelled = await createDeskJob(started, `${WAITING_PREFIX}cancel`);
        const plain = await createDeskJob(started, `${WAITING_PREFIX}plain`);
        for (const job of [cancelled, plain]) {
            await waitFor("the job to be In progress", async () => (await jobOf(started, job.id)).status !== "to_do");
        }
        await started.invoke("jobs.cancel", { job: cancelled.id, justification: "Not needed" });
        await started.invoke("jobs.update", { job: plain.id, definitionOfDone: "Chosen" });
        await started.invoke("jobs.complete", { job: plain.id, justification: "Chosen" });
        await deskSays(started, "three");
        const blocked = await createDeskJob(started, BLOCK_TEXT);
        await waitFor("the job to be Blocked", async () => (await jobOf(started, blocked.id)).status === "blocked");

        const session = chat(started);
        await session.waitFor("output", `${blocked.number} blocked: ${BLOCK_TEXT}`);

        const output = session.output();
        const positions = positionsOf(output, [
            "desk reply one",
            `${answered.number} completed`,
            "desk reply two",
            "desk reply three",
            `${blocked.number} blocked: ${BLOCK_TEXT}`,
        ]);
        assert.deepEqual(
            positions,
            [...positions].sort((a, b) => a - b),
            `in order; got ${output}`,
        );
        assert.ok(!output.includes(cancelled.number), `no notice of ${cancelled.number}; got ${output}`);
        assert.ok(!output.includes(plain.number), `no notice of ${plain.number}; got ${output}`);
    });
});

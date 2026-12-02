/**
 * The front desk notices of `bob chat` without a terminal (S-005 REQ-010 AC-010.5, ADR-016 decision 6): standard
 * output keeps only the front desk's answers, the Blocked notice of a front desk job that blocks while the command
 * waits goes to standard error, and a job that was Done before the command started gets none. The daemon runs in
 * this process on the fake model, which holds the front desk's answer until the test releases it.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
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
import { type BobChild, spawnBob } from "../support/bob_process.ts";
import { createFakeModel, type FakeReply, type FakeTranscript } from "../support/fake_model.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(20_000);
const POLL_MS = 10;
const TEST_TIMEOUT_MS = scaled(90_000);
const QUESTION = "what's running?";
const BLOCK_TEXT = "need the staging key";
const DIRECT_TEXT = "quick work";
const COMMAND_LINE: Caller = { actor: { kind: "team_member", wayIn: "command line" } };

type JobView = { id: string; number: string; status: string };

const envs: HermeticEnv[] = [];
const daemons: RunningDaemon[] = [];
const fakes: { unregister(): void }[] = [];
const children: BobChild[] = [];
const releases: (() => void)[] = [];

afterEach(async () => {
    // A held answer would keep a failed test from ending.
    for (const release of releases.splice(0)) release();
    for (const child of children.splice(0)) {
        child.endInput();
        await child.exited.catch(() => {});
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
const firstUserText = (transcript: FakeTranscript) => transcript.find((turn) => turn.role === "user")?.text ?? "";
const lastUserText = (transcript: FakeTranscript) => transcript.findLast((turn) => turn.role === "user")?.text ?? "";

/** A job whose text is `BLOCK_TEXT` defines its done, then blocks with it; one whose text is `DIRECT_TEXT` completes at once. */
function script(transcript: FakeTranscript): FakeReply {
    const first = firstUserText(transcript);
    const results = toolResults(transcript);
    if (first.includes(BLOCK_TEXT)) {
        if (results === 0) return { toolCall: { name: "update_job", arguments: { definitionOfDone: "Done" } } };
        return results === 1 ? { toolCall: { name: "block_job", arguments: { reason: BLOCK_TEXT } } } : "blocked";
    }
    if (first.includes(DIRECT_TEXT)) {
        if (results === 0) return { toolCall: { name: "update_job", arguments: { definitionOfDone: "Done" } } };
        if (results === 1) {
            return { toolCall: { name: "complete_job", arguments: { justification: "Done", answer: "Quick." } } };
        }
        return "done";
    }
    return `desk reply ${lastUserText(transcript)}`;
}

/** A promise and the call that settles it, for a test that decides when a held answer goes on. */
function holdBack() {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { held, release };
}

async function startDaemon() {
    const env = await createHermeticEnv();
    envs.push(env);
    // The front desk and the leads of its jobs run on one model. It holds back the lead's turn that blocks the job
    // and the front desk's answer to the question, each until its own promise settles.
    const jobsHold = holdBack();
    const deskHold = holdBack();
    releases.push(jobsHold.release, deskHold.release);
    let heldUntil = jobsHold.held;
    let isQuestionAsked = false;
    const fake = createFakeModel(script, {
        // `createFakeModel` reads `gate` right after `isGated` answers, so the gate is the one of that request.
        get gate() {
            return heldUntil;
        },
        isGated: (transcript) => {
            if (lastUserText(transcript) === QUESTION) {
                isQuestionAsked = true;
                heldUntil = deskHold.held;
                return true;
            }
            heldUntil = jobsHold.held;
            return toolResults(transcript) === 1 && firstUserText(transcript).includes(BLOCK_TEXT);
        },
    });
    fakes.push(fake);
    const provider = fake.getModel().provider;
    await writeFile(
        `${env.piAgentDir}/settings.json`,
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
    return {
        env,
        invoke,
        asDesk,
        releaseJobs: jobsHold.release,
        releaseDesk: deskHold.release,
        isQuestionAsked: () => isQuestionAsked,
    };
}

type Started = Awaited<ReturnType<typeof startDaemon>>;

const jobOf = async (started: Started, job: string) => (await started.invoke("jobs.get", { job })) as JobView;

async function createDeskJob(started: Started, text: string): Promise<JobView> {
    return (await started.invoke("jobs.create", { text }, started.asDesk)) as JobView;
}

/** Starts `bob chat` with the question written and standard input left open. */
function chatWithQuestion(started: Started): BobChild {
    const child = spawnBob(["chat"], { runtimeDir: started.env.runtimeDir, env: started.env.env });
    children.push(child);
    child.write(`${QUESTION}\n`);
    return child;
}

/** A front desk job that is In progress, its lead held back before it blocks. */
async function createRunningDeskJob(started: Started): Promise<JobView> {
    const job = await createDeskJob(started, BLOCK_TEXT);
    await waitFor("the job to be In progress", async () => (await jobOf(started, job.id)).status === "in_progress");
    return job;
}

describe("bob chat without a terminal, notices of the front desk's jobs", () => {
    it("writes only the answer to standard output and the Blocked notice with its reason to standard error", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const started = await startDaemon();
        const job = await createRunningDeskJob(started);
        const child = chatWithQuestion(started);
        await waitFor("the front desk to take the question", started.isQuestionAsked);

        started.releaseJobs();
        await child.waitFor("stderr", `${job.number} blocked: ${BLOCK_TEXT}`);
        assert.equal(child.stdout(), "", "the answer is still held while the notice shows");
        started.releaseDesk();
        child.endInput();

        assert.equal(await child.exited, 0, child.stderr());
        assert.equal(child.stdout(), `desk reply ${QUESTION}\n`);
        assert.ok(!child.stderr().includes("desk reply"), `no answer on standard error; got ${child.stderr()}`);
    });

    it("writes the cancelled notice to standard error and only the answer to standard output", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const started = await startDaemon();
        const job = await createRunningDeskJob(started);
        const child = chatWithQuestion(started);
        await waitFor("the front desk to take the question", started.isQuestionAsked);

        await started.invoke("jobs.cancel", { job: job.id, justification: "Not needed" });
        await child.waitFor("stderr", `${job.number} cancelled`);
        assert.equal(child.stdout(), "", "the answer is still held while the notice shows");
        started.releaseDesk();
        child.endInput();

        assert.equal(await child.exited, 0, child.stderr());
        assert.equal(child.stdout(), `desk reply ${QUESTION}\n`);
        assert.ok(!child.stderr().includes("desk reply"), `no answer on standard error; got ${child.stderr()}`);
    });

    it("writes no notice of a front desk job that was Done before the command started", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const started = await startDaemon();
        const done = await createDeskJob(started, DIRECT_TEXT);
        await waitFor("the job to be Done", async () => (await jobOf(started, done.id)).status === "done");
        const running = await createRunningDeskJob(started);
        const child = chatWithQuestion(started);
        await waitFor("the front desk to take the question", started.isQuestionAsked);

        started.releaseJobs();
        await child.waitFor("stderr", `${running.number} blocked: ${BLOCK_TEXT}`);
        started.releaseDesk();
        child.endInput();

        assert.equal(await child.exited, 0, child.stderr());
        assert.ok(!child.stderr().includes(done.number), `no notice of ${done.number}; got ${child.stderr()}`);
        assert.equal(child.stdout(), `desk reply ${QUESTION}\n`);
    });
});

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { RunningDaemon } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createLocalSocketComponent } from "../../src/listeners/local_socket.ts";
import { type BobChild, runBob, spawnBob } from "../support/bob_process.ts";
import { type DaemonProcess, type FakeScript, startDaemon } from "../support/daemon_process.ts";
import { createFakeModel, type FakeReply, type FakeTranscript } from "../support/fake_model.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const EXIT_OK = 0;
const EXIT_REFUSED = 1;
const WAIT_BOUND_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(90_000);
const FAKE_PROVIDER = "faux";
const FAKE_MODEL = "faux-1";
const JUSTIFICATION = "stopped by the team";

type JobView = { id: string; number: string; status: string; leadConversation: string };

const ANSWER_TEXT = "The report is attached.";
const ANSWER_FILE_CONTENT = "twelve bytes";
const COMMAND_LINE = { actor: { kind: "team_member", wayIn: "command line" } } as const;
const INVOKED_PROMPT = "job A";

const inProcessDaemons: RunningDaemon[] = [];

afterEach(async () => {
    for (const daemon of inProcessDaemons.splice(0)) await daemon.stop();
});

async function newEnv(): Promise<HermeticEnv> {
    const env = await createHermeticEnv({ helperRole: true });
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: FAKE_PROVIDER, defaultModel: FAKE_MODEL }),
    );
    return env;
}

async function readyDaemon(env: HermeticEnv, script: FakeScript): Promise<DaemonProcess> {
    const daemon = startDaemon({ hermetic: env, script });
    await daemon.ready;
    return daemon;
}

function jobsFollow(env: HermeticEnv, ...args: string[]): BobChild {
    const child = spawnBob(["jobs", "follow", ...args], { runtimeDir: env.runtimeDir, env: env.env });
    return child;
}

const jobOf = async (daemon: DaemonProcess, job: string): Promise<JobView> =>
    (await daemon.invoke("jobs.get", { job })) as JobView;

async function createJob(daemon: DaemonProcess): Promise<JobView> {
    const created = (await daemon.invoke("jobs.create", { text: "invoke and complete" })) as JobView;
    await until("the job to start", async () => (await jobOf(daemon, created.id)).status !== "to_do", {
        timeoutMs: WAIT_BOUND_MS,
    });
    return created;
}

async function leadEntryKinds(daemon: DaemonProcess, job: JobView): Promise<string[]> {
    const conversationId = (await jobOf(daemon, job.id)).leadConversation;
    const page = (await daemon.invoke("conversations.entries", { conversationId })) as { entries: { kind: string }[] };
    return page.entries.map(({ kind }) => kind);
}

function positionsOf(text: string, markers: readonly string[]): number[] {
    return markers.map((marker) => {
        const position = text.indexOf(marker);
        assert.ok(position >= 0, `the output holds ${JSON.stringify(marker)}; got ${text}`);
        return position;
    });
}

function lastUserText(transcript: FakeTranscript): string {
    return transcript.findLast((turn) => turn.role === "user")?.text ?? "";
}

/**
 * A lead that sets its definition of done, invokes one agent and, on the report, completes the job with an answer that
 * attaches the file at `filePath`; the invoked agent echoes its prompt.
 */
function leadAttachingFile(filePath: string): (transcript: FakeTranscript) => FakeReply {
    return (transcript) => {
        const lastText = lastUserText(transcript);
        if (lastText.includes(`echo: ${INVOKED_PROMPT}`)) {
            const justification = "The invoked agent reported";
            return {
                toolCall: {
                    name: "complete_job",
                    arguments: { justification, answer: ANSWER_TEXT, files: [filePath] },
                },
            };
        }
        if (lastText.startsWith(INVOKED_PROMPT)) return `echo: ${lastText}`;
        const hasResult = transcript.some((turn) => turn.role === "toolResult");
        if (hasResult) {
            const agents = [{ role: "helper", contextMode: "clean", jobPrompt: INVOKED_PROMPT }];
            // biome-ignore lint/suspicious/noThenProperty: `then` is the invoke tool's parameter name
            return { toolCall: { name: "invoke", arguments: { agents, then: "parked" } } };
        }
        return { toolCall: { name: "update_job", arguments: { definitionOfDone: "The invoked agent has reported" } } };
    };
}

type AnswerFixture = { env: HermeticEnv; filePath: string; release(): void; jobNumber: string };

/** A daemon in this process on the fake model of `leadAttachingFile`, whose lead's first run waits for `release`. */
async function startAnsweringDaemon(): Promise<AnswerFixture> {
    const env = await newEnv();
    const filePath = join(env.root, "report.txt");
    await writeFile(filePath, ANSWER_FILE_CONTENT);
    const hold = Promise.withResolvers<void>();
    const fake = createFakeModel(leadAttachingFile(filePath), {
        gate: hold.promise,
        isGated: (transcript) => transcript.length === 1 && !transcript[0].text.startsWith(INVOKED_PROMPT),
    });
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: fake.getModel().id }),
    );
    const logger = createLogger({ stream: { write: () => true } });
    const agents = await createAgentsComponent({ logger });
    const jobs = await createJobsComponent({ agents, logger, turnEndRule: false });
    const daemon = runTestDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger,
        sections: [...agents.sections],
        components: [agents.component, jobs.component, createLocalSocketComponent()],
        operations: [...agents.operations, ...jobs.operations],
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
    inProcessDaemons.push(daemon);
    await until("the daemon to be ready", async () => daemon.phase() === "ready", { timeoutMs: WAIT_BOUND_MS });
    const created = (await daemon.catalogue.invoke("jobs.create", { text: "invoke and complete" }, COMMAND_LINE)) as {
        number: string;
    };
    return { env, filePath, release: hold.resolve, jobNumber: created.number };
}

describe("bob jobs follow", () => {
    it("after a restart, prints the entries written meanwhile, not the status changes, and ends at Done", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await newEnv();
        const held = await readyDaemon(env, "gated");
        const job = await createJob(held);
        const child = jobsFollow(env, job.number);
        await child.waitFor("stdout", "input:");
        // A stopped follow can't subscribe again, so what follows happens while it is away, whatever the load.
        child.signal("SIGSTOP");
        held.kill9();
        await held.exited;
        const daemon = await readyDaemon(env, "gated");
        // Blocked while the lead's run is held: once it ends, the turn-end check acts on the job (S-004 REQ-008).
        await daemon.invoke("test.blockJob", { job: job.id, reason: "which build?" });
        daemon.releaseRuns();
        await until("the lead to answer", async () => (await leadEntryKinds(daemon, job)).includes("pi.assistant"), {
            timeoutMs: WAIT_BOUND_MS,
        });

        child.signal("SIGCONT");
        await daemon.invoke("jobs.cancel", { job: job.id, justification: JUSTIFICATION });

        assert.equal(await child.exited, EXIT_OK);
        const output = child.stdout();
        assert.ok(output.includes("assistant: echo:"), `the lead's answer written while away; got ${output}`);
        assert.ok(!output.includes(`${job.number} blocked`), `the missed status change is not printed; got ${output}`);
        assert.equal(output.split(`${job.number} done (cancelled): ${JUSTIFICATION}`).length, 2, output);
    });

    it("prints the activity of the lead and the invoked agent in order, then the resolution and the answer", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const { env, filePath, release, jobNumber } = await startAnsweringDaemon();
        const child = jobsFollow(env, jobNumber);
        await child.waitFor("stdout", "input:");

        release();

        assert.equal(await child.exited, EXIT_OK);
        const output = child.stdout();
        // No restart: everything arrives live. A change to Done is published as "job done" (S-004 Interfaces), so it
        // reads as the resolution line, not as a status change.
        const markers = [
            "calls update_job",
            "calls invoke",
            "report from conversation",
            "calls complete_job",
            `${jobNumber} done (completed)`,
            `Answer: ${ANSWER_TEXT}`,
            `  File: ${filePath} (${ANSWER_FILE_CONTENT.length} bytes)`,
        ];
        const positions = positionsOf(output, markers);
        assert.deepEqual(
            positions,
            [...positions].sort((a, b) => a - b),
            `in order; got ${output}`,
        );
        assert.ok(output.includes(`assistant: echo: ${INVOKED_PROMPT}`), "the invoked agent's activity");
    });

    it("prints the answer of a job that is already Done", { timeout: TEST_TIMEOUT_MS }, async () => {
        const { env, filePath, release, jobNumber } = await startAnsweringDaemon();
        release();
        const daemon = inProcessDaemons[0];
        await until(
            "the job to be Done",
            async () =>
                ((await daemon.catalogue.invoke("jobs.get", { job: jobNumber }, COMMAND_LINE)) as JobView).status ===
                "done",
            { timeoutMs: WAIT_BOUND_MS },
        );

        const result = await runBob(["jobs", "follow", jobNumber], { runtimeDir: env.runtimeDir, env: env.env });

        assert.equal(result.status, EXIT_OK);
        assert.ok(result.stdout.includes(`${jobNumber} done (completed)`), result.stdout);
        assert.ok(result.stdout.includes(`Answer: ${ANSWER_TEXT}`), result.stdout);
        assert.ok(result.stdout.includes(`  File: ${filePath} (${ANSWER_FILE_CONTENT.length} bytes)`), result.stdout);
    });

    it("prints the status changes of the job as they happen and ignores those of other jobs", async () => {
        const env = await newEnv();
        const daemon = await readyDaemon(env, "gated");
        const job = await createJob(daemon);
        const other = await createJob(daemon);
        const child = jobsFollow(env, job.number);
        await child.waitFor("stdout", "input:");

        await daemon.invoke("test.blockJob", { job: other.id, reason: "other reason" });
        await daemon.invoke("test.blockJob", { job: job.id, reason: "which build?" });
        await child.waitFor("stdout", `${job.number} blocked: which build?`);
        await daemon.invoke("jobs.resume", { job: job.id });
        await child.waitFor("stdout", `${job.number} resumed`);
        await daemon.invoke("jobs.cancel", { job: job.id, justification: JUSTIFICATION });

        assert.equal(await child.exited, EXIT_OK);
        assert.ok(child.stdout().includes(`${job.number} done (cancelled): ${JUSTIFICATION}`), child.stdout());
        assert.equal(child.stdout().split(`${job.number} blocked: which build?`).length, 2, "the block once");
        assert.equal(child.stdout().split(`${job.number} resumed`).length, 2, "the resume once");
        assert.ok(!child.stdout().includes("other reason"), "the other job's change is not printed");
        assert.ok(!child.stdout().includes("Answer:"), "a cancelled job has no answer");
    });

    it("stops following and exits 0 when interrupted", async () => {
        const env = await newEnv();
        const daemon = await readyDaemon(env, "gated");
        const job = await createJob(daemon);
        const child = jobsFollow(env, job.number);
        await child.waitFor("stdout", "input:");

        child.signal("SIGINT");

        assert.equal(await child.exited, EXIT_OK);
    });

    it("prints the resolution and exits 0 for a job that is already Done", { timeout: TEST_TIMEOUT_MS }, async () => {
        const env = await newEnv();
        const daemon = await readyDaemon(env, "invoke-and-complete");
        const job = await createJob(daemon);
        await until("the job to be Done", async () => (await jobOf(daemon, job.id)).status === "done", {
            timeoutMs: WAIT_BOUND_MS,
        });

        const result = await runBob(["jobs", "follow", job.number], { runtimeDir: env.runtimeDir, env: env.env });

        assert.equal(result.status, EXIT_OK);
        assert.ok(result.stdout.includes(`${job.number} done (completed)`), result.stdout);
    });

    it("prints the service's refusal and exits 1 for a job that doesn't exist", async () => {
        const env = await newEnv();
        await readyDaemon(env, "echo");

        const result = await runBob(["jobs", "follow", "C-99"], { runtimeDir: env.runtimeDir, env: env.env });

        assert.equal(result.status, EXIT_REFUSED);
        assert.ok(result.stderr.includes("not_found"), result.stderr);
    });

    it("prints the jobs.get answer and each feed snapshot and delta unchanged with --json", async () => {
        const env = await newEnv();
        const daemon = await readyDaemon(env, "echo");
        const job = await createJob(daemon);
        const child = jobsFollow(env, job.number, "--json");
        await child.waitFor("stdout", '"busy"');

        await daemon.invoke("jobs.cancel", { job: job.id, justification: JUSTIFICATION });

        assert.equal(await child.exited, EXIT_OK);
        const values = child
            .stdout()
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line) as Record<string, unknown>);
        assert.equal(values[0].number, job.number, "the first value is the jobs.get answer");
        assert.ok(
            values.some((value) => Array.isArray(value.jobs)),
            "the instance snapshot",
        );
        assert.ok(
            values.some((value) => "live" in value),
            "the conversation snapshot",
        );
        const done = values.find((value) => value.type === "job_done");
        assert.deepEqual(done?.resolution, { kind: "cancelled", justification: JUSTIFICATION });
    });
});

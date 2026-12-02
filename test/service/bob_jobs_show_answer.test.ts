/**
 * What `bob jobs show` prints of a job's answer (S-005 REQ-004 AC-004.2, AC-004.3; S-004 REQ-025): the answer and each
 * attached file's original path and size for a Done job, none for a cancelled job, and the answer a completion with
 * `--answer` stores. `bob` runs as a child process; the lead of the first job runs on the fake model.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
    type FauxProviderRegistration,
    type FauxResponseFactory,
    fauxAssistantMessage,
    fauxToolCall,
} from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { type RunningDaemon, runDaemon } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createLocalSocketComponent } from "../../src/listeners/local_socket.ts";
import { runBob } from "../support/bob_process.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(20_000);
const POLL_MS = 10;
const LEAD_REQUEST = "Renew the certificate";
const ANSWER_LINES = ["The certificate is renewed.", "It expires next year."];
const FILE_CONTENTS = { "renewal.txt": "renewed\n", "expiry.txt": "next year, on the first day\n" };

type JobView = {
    id: string;
    number: string;
    status: string;
    answer?: { text: string; files: { path: string; size: number }[] };
};

const envs: HermeticEnv[] = [];
const daemons: DaemonProcess[] = [];
const running: RunningDaemon[] = [];
const fakes: FauxProviderRegistration[] = [];
const folders: string[] = [];

afterEach(async () => {
    for (const daemon of daemons.splice(0)) {
        daemon.kill9();
        await daemon.exited;
    }
    for (const daemon of running.splice(0)) await daemon.stop();
    for (const fake of fakes.splice(0)) fake.unregister();
    for (const env of envs.splice(0)) await env.dispose();
    for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

const textOf = (content: unknown): string =>
    typeof content === "string"
        ? content
        : (content as { type: string; text?: string }[]).map((block) => block.text ?? "").join("");

async function waitFor(what: string, isDone: () => Promise<boolean> | boolean): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (!(await isDone())) {
        assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
}

// A daemon in this process whose lead, for the job asking for LEAD_REQUEST, defines the job's done and completes it
// with an answer that attaches two files; every other request is answered "done".
async function daemonWithScriptedLead(files: string[]) {
    const env = await createHermeticEnv();
    envs.push(env);
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    fakes.push(fake);
    const steps = [
        { name: "update_job", arguments: { definitionOfDone: "The certificate is renewed" } },
        {
            name: "complete_job",
            arguments: { justification: "Renewed", answer: ANSWER_LINES.join("\n"), files },
        },
    ];
    const respond: FauxResponseFactory = async (context) => {
        fake.appendResponses([respond]);
        const first = context.messages.find((message) => message.role === "user");
        if (first === undefined || !textOf(first.content).includes(LEAD_REQUEST)) return fauxAssistantMessage("done");
        const step = steps[context.messages.filter((message) => message.role === "assistant").length];
        if (step === undefined) return fauxAssistantMessage("finished");
        return fauxAssistantMessage([fauxToolCall(step.name, step.arguments as never)], { stopReason: "toolUse" });
    };
    fake.setResponses([respond]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    const logger = createLogger({ stream: { write: () => true } });
    const agents = await createAgentsComponent({ logger });
    const jobs = await createJobsComponent({ agents, logger, turnEndRule: false });
    const daemon = runDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger,
        sections: agents.sections,
        components: [agents.component, jobs.component, createLocalSocketComponent()],
        operations: [...agents.operations, ...jobs.operations],
        prepareModels: (runtime) => {
            const implementation = getApiProvider(fake.api);
            if (!implementation) throw new Error("the fake model's api is not registered");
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
    running.push(daemon);
    await waitFor("the daemon to become ready", () => daemon.phase() === "ready");
    return {
        env,
        invoke: (name: string, input: unknown) =>
            daemon.catalogue.invoke(name, input, { actor: { kind: "team_member", wayIn: "command line" } }),
    };
}

async function readyChildDaemon() {
    const env = await createHermeticEnv();
    envs.push(env);
    const daemon = startDaemon({ hermetic: env, turnEndRule: false });
    daemons.push(daemon);
    await daemon.ready;
    return { env, daemon };
}

const bob = (env: HermeticEnv, args: string[]) => runBob(args, { runtimeDir: env.runtimeDir, env: env.env });

async function inProgressJob(daemon: DaemonProcess): Promise<JobView> {
    const created = (await daemon.invoke("jobs.create", { text: "Pick the database" })) as JobView;
    const get = async () => (await daemon.invoke("jobs.get", { job: created.id })) as JobView;
    await waitFor("the job to be In progress", async () => (await get()).status === "in_progress");
    return get();
}

describe("bob jobs show with an answer", () => {
    it("prints the answer and each attached file's original path and size for a Done job", async () => {
        const folder = await mkdtemp(join(tmpdir(), "bob-show-answer-"));
        folders.push(folder);
        const paths = Object.entries(FILE_CONTENTS).map(([name]) => join(folder, name));
        for (const [name, content] of Object.entries(FILE_CONTENTS)) await writeFile(join(folder, name), content);
        const { env, invoke } = await daemonWithScriptedLead(paths);
        const created = (await invoke("jobs.create", { text: LEAD_REQUEST })) as JobView;
        await waitFor(
            "the job to be Done",
            async () => ((await invoke("jobs.get", { job: created.id })) as JobView).status === "done",
        );

        const result = await bob(env, ["jobs", "show", created.number]);

        assert.equal(result.status, 0, result.stderr);
        const lines = result.stdout.split("\n");
        const start = lines.indexOf(`Answer: ${ANSWER_LINES[0]}`);
        assert.notEqual(start, -1, result.stdout);
        const sizes = Object.values(FILE_CONTENTS).map((content) => Buffer.byteLength(content));
        assert.deepEqual(lines.slice(start, start + 4), [
            `Answer: ${ANSWER_LINES[0]}`,
            `    ${ANSWER_LINES[1]}`,
            `  File: ${paths[0]} (${sizes[0]} bytes)`,
            `  File: ${paths[1]} (${sizes[1]} bytes)`,
        ]);
        assert.ok(start < lines.indexOf("Worklog:"), "the answer comes before the worklog");
    });

    it("prints no answer for a cancelled job", async () => {
        const { env, daemon } = await readyChildDaemon();
        const job = await inProgressJob(daemon);
        await daemon.invoke("jobs.cancel", { job: job.id, justification: "Not needed" });

        const result = await bob(env, ["jobs", "show", job.number]);

        assert.equal(result.status, 0, result.stderr);
        assert.ok(!result.stdout.includes("Answer"), result.stdout);
    });

    it("completes an In progress job with --answer, prints the changed job and stores the answer", async () => {
        const { env, daemon } = await readyChildDaemon();
        const job = await inProgressJob(daemon);
        await daemon.invoke("jobs.update", { job: job.id, definitionOfDone: "Chosen" });

        const result = await bob(env, ["jobs", "complete", job.number, "Chosen", "--answer", "Use staging."]);

        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /Done/);
        const stored = (await daemon.invoke("jobs.get", { job: job.id })) as JobView;
        assert.deepEqual(stored.answer, { text: "Use staging.", files: [] });
        const shown = await bob(env, ["jobs", "show", job.number]);
        assert.ok(shown.stdout.split("\n").includes("Answer: Use staging."), shown.stdout);
    });
});

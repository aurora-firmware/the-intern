/**
 * Jobs with no answer on a job store from the release before the answer existed (S-004 REQ-025 AC-025.3, REQ-001): the
 * daemon opens a store at job schema version 7 holding a Done job, and a team member then completes one new job with
 * an answer, one with none, and cancels a third. Run on the fake model.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { type FauxProviderRegistration, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { type DaemonComponent, type RunningDaemon, runDaemon, type ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { openHostDatabase } from "../../src/host/harness_host.ts";
import { startJob } from "../../src/jobs/job_actions.ts";
import type { JobAuthor } from "../../src/jobs/job_model.ts";
import { JOB_MIGRATIONS } from "../../src/jobs/job_store.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import type { Caller } from "../../src/service/operations.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(20_000);
const POLL_MS = 10;
const quietLogger = createLogger({ stream: { write: () => true } });
const caller: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
const author: JobAuthor = { kind: "team_member", wayIn: "command line" };
const OLD_JOB = "j1";
const ANSWER = "The certificate is renewed.";

const envs: HermeticEnv[] = [];
const daemons: RunningDaemon[] = [];
const fakes: FauxProviderRegistration[] = [];

afterEach(async () => {
    for (const daemon of daemons.splice(0)) await daemon.stop();
    for (const fake of fakes.splice(0)) fake.unregister();
    for (const env of envs.splice(0)) await env.dispose();
});

type JobShown = { id: string; status: string; answer?: { text: string; files: unknown[] } };

async function waitFor(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (!(await check())) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
}

// The job store as the previous release writes it: schema version 7, holding one Done job.
async function seedPreviousRelease(env: HermeticEnv): Promise<void> {
    const db = await openHostDatabase(join(env.stateDir, "the-intern.sqlite"));
    try {
        await db.transaction(async (tx) => {
            for (let step = 0; step < 7; step++) await tx.exec(JOB_MIGRATIONS[step] as string);
            await tx.run("INSERT INTO intern_schema (id, version) VALUES (1, 7)");
        });
        await db.run(
            `INSERT INTO intern_jobs (id, letter, n, title, description, definition_of_done, status, resolution_kind,
                resolution_justification, request_text, origin, lead_start, created_at, updated_at, done_at)
             VALUES ('j1', 'E', 1, 'Old job', '', 'renewed', 'done', 'completed', 'renewed', 'a request',
                '{"kind":"request","wayIn":"email"}', '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
                '2026-01-01T00:00:00.000Z')`,
        );
    } finally {
        await db.close();
    }
}

async function start() {
    const env = await createHermeticEnv();
    envs.push(env);
    await seedPreviousRelease(env);
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    fakes.push(fake);
    const respond = async () => {
        fake.appendResponses([respond]);
        return fauxAssistantMessage("done");
    };
    fake.setResponses([respond]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    const agents = await createAgentsComponent({ logger: quietLogger });
    const jobs = await createJobsComponent({ agents, logger: quietLogger, turnEndRule: false });
    let captured: ServiceContext | undefined;
    const probe: DaemonComponent = {
        name: "probe",
        start: async (ctx) => {
            captured = ctx;
        },
    };
    const daemon = runDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: quietLogger,
        sections: agents.sections,
        components: [agents.component, jobs.component, probe],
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
    daemons.push(daemon);
    await waitFor(() => daemon.phase() === "ready", "the daemon to become ready");
    const ctx = captured as ServiceContext;
    const invoke = <T>(name: string, input: unknown): Promise<T> =>
        daemon.catalogue.invoke(name, input, caller) as Promise<T>;
    return {
        invoke,
        get: (job: string) => invoke<JobShown>("jobs.get", { job }),
        listed: async (job: string) =>
            (await invoke<{ jobs: JobShown[] }>("jobs.list", {})).jobs.find((candidate) => candidate.id === job),
        // A new job In progress with a definition of done, its lead idle.
        async inProgressJob(): Promise<string> {
            const created = (await invoke("jobs.create", { text: "renew the certificate" })) as {
                id: string;
                leadConversation: string;
            };
            await waitFor(
                async () => (await ctx.host.conversationInfo(created.leadConversation))?.busy === false,
                "the lead's first run to end",
            );
            await ctx.jobStore.updateFields(created.id, { definitionOfDone: "renewed" }, author);
            await startJob({ ctx, options: jobs.options }, created.id);
            return created.id;
        },
    };
}

describe("jobs with no answer on a store from the previous release", () => {
    it("returns the stored Done job from jobs.get and jobs.list with no answer", async () => {
        const started = await start();

        const shown = await started.get(OLD_JOB);
        const listed = await started.listed(OLD_JOB);

        assert.equal(shown.status, "done");
        assert.equal("answer" in shown, false);
        assert.equal(listed?.status, "done");
        assert.equal("answer" in (listed ?? {}), false);
    });

    it("completes a new job with an answer, returning it as text with no files", async () => {
        const started = await start();
        const job = await started.inProgressJob();

        await started.invoke("jobs.complete", { job, justification: "renewed", answer: ANSWER });

        assert.deepEqual((await started.get(job)).answer, { text: ANSWER, files: [] });
        assert.deepEqual((await started.listed(job))?.answer, { text: ANSWER, files: [] });
    });

    it("completes a job with no answer and cancels another, both with no answer", async () => {
        const started = await start();
        const completed = await started.inProgressJob();
        const cancelled = await started.inProgressJob();

        await started.invoke("jobs.complete", { job: completed, justification: "renewed" });
        await started.invoke("jobs.cancel", { job: cancelled, justification: "not needed" });

        for (const [job, status] of [
            [completed, "done"],
            [cancelled, "done"],
        ] as const) {
            const shown = await started.get(job);
            const listed = await started.listed(job);
            assert.equal(shown.status, status);
            assert.equal("answer" in shown, false);
            assert.equal(listed?.status, status);
            assert.equal("answer" in (listed ?? {}), false);
        }
    });
});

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
import type { JobOrigin } from "../../src/jobs/job_model.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { type Caller, ServiceError } from "../../src/service/operations.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(20_000);
const POLL_MS = 10;
const quietLogger = createLogger({ stream: { write: () => true } });
const webCaller: Caller = { actor: { kind: "team_member", wayIn: "web interface" } };
const daemonAuthor = { kind: "daemon" } as const;

const envs: HermeticEnv[] = [];
const daemons: RunningDaemon[] = [];
const fakes: FauxProviderRegistration[] = [];

afterEach(async () => {
    for (const daemon of daemons.splice(0)) await daemon.stop();
    for (const fake of fakes.splice(0)) fake.unregister();
    for (const env of envs.splice(0)) await env.dispose();
});

type Started = {
    ctx: ServiceContext;
    agents: Awaited<ReturnType<typeof createAgentsComponent>>;
    invoke<T = unknown>(name: string, input: unknown, as?: Caller): Promise<T>;
    seed(origin: JobOrigin): Promise<JobResult>;
};

async function start(): Promise<Started> {
    const env = await createHermeticEnv();
    envs.push(env);
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    fake.setResponses([async () => fauxAssistantMessage("done")]);
    fakes.push(fake);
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
    const deadline = Date.now() + WAIT_MS;
    while (daemon.phase() !== "ready") {
        if (Date.now() > deadline) throw new Error("the daemon did not become ready");
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    const ctx = captured as ServiceContext;
    return {
        ctx,
        agents,
        invoke: (name, input, as = webCaller) => daemon.catalogue.invoke(name, input, as) as never,
        async seed(origin) {
            const letter = origin.kind === "schedule" ? "S" : "C";
            const { job } = await ctx.jobStore.insertJob({ letter, requestText: "seeded", origin, leadStart: {} });
            return job as unknown as JobResult;
        },
    };
}

type JobResult = { id: string; number: string };
type Page = { jobs: JobResult[]; cursor?: string };

const FRONT_DESK = "conversation-front-desk";
const frontDeskOrigin: JobOrigin = { kind: "request", wayIn: "command line", frontDesk: FRONT_DESK };
const directOrigin: JobOrigin = { kind: "request", wayIn: "command line" };
const scheduleRunOrigin: JobOrigin = {
    kind: "schedule",
    entry: "nightly",
    fireTime: "2026-10-31T02:00:00Z",
    onDemand: { wayIn: "command line", frontDesk: FRONT_DESK },
};

describe("jobs.list with the frontDesk filter", () => {
    it("returns only the jobs the front desk created, newest first", async () => {
        const started = await start();
        const first = await started.seed(frontDeskOrigin);
        await started.seed(directOrigin);
        await started.seed(scheduleRunOrigin);
        const second = await started.seed(frontDeskOrigin);

        const page = await started.invoke<Page>("jobs.list", { frontDesk: true });

        assert.deepEqual(
            page.jobs.map((job) => job.number),
            [second.number, first.number],
        );
    });

    it("applies status and limit together and pages the result with a cursor", async () => {
        const started = await start();
        const front_desk_jobs: JobResult[] = [];
        for (let i = 0; i < 5; i++) front_desk_jobs.push(await started.seed(frontDeskOrigin));
        const direct = await started.seed(directOrigin);
        await started.ctx.jobStore.applyAction(direct.id, "start", {}, daemonAuthor);
        for (const job of front_desk_jobs.slice(0, 4)) {
            await started.ctx.jobStore.applyAction(job.id, "start", {}, daemonAuthor);
        }
        const wanted = front_desk_jobs
            .slice(0, 4)
            .map((job) => job.number)
            .reverse();

        const numbers: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
            const page: Page = await started.invoke<Page>("jobs.list", {
                frontDesk: true,
                status: "in_progress",
                limit: 3,
                ...(cursor && { cursor }),
            });
            pages++;
            numbers.push(...page.jobs.map((job) => job.number));
            cursor = page.cursor;
        } while (cursor !== undefined);

        assert.equal(pages, 2);
        assert.deepEqual(numbers, wanted);
    });

    it("refuses a frontDesk other than true, naming frontDesk", async () => {
        const started = await start();
        for (const value of [false, "true", 1, null]) {
            await assert.rejects(started.invoke("jobs.list", { frontDesk: value }), (error: unknown) => {
                assert.ok(error instanceof ServiceError);
                assert.equal(error.code, "invalid_input");
                assert.match(error.message, /frontDesk/);
                return true;
            });
        }
    });
});

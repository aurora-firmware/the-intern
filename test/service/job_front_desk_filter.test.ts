import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { DaemonComponent, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createDeskComponent } from "../../src/desk/desk_component.ts";
import type { JobOrigin } from "../../src/jobs/job_model.ts";
import { FRONT_DESK_ORIGIN_SQL } from "../../src/jobs/job_store.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createLocalSocketComponent } from "../../src/listeners/local_socket.ts";
import { createSchedulesComponent } from "../../src/schedules/schedules_component.ts";
import { type Caller, ServiceError } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const quietLogger = createLogger({ stream: { write: () => true } });
const webCaller: Caller = { actor: { kind: "team_member", wayIn: "web interface" } };
const daemonAuthor = { kind: "daemon" } as const;
const SCRIPT_INPUT = "script";
const ENTRY = "backups-check";
const DESK_ENTRY = "disk-check";

type Started = {
    ctx: ServiceContext;
    stateDir: string;
    agents: Awaited<ReturnType<typeof createAgentsComponent>>;
    invoke<T = unknown>(name: string, input: unknown, as?: Caller): Promise<T>;
    seed(origin: JobOrigin): Promise<JobResult>;
    /** One run of the front desk's model that makes `calls` after a team member wrote to it. */
    deskRun(calls: { name: string; arguments: Record<string, unknown> }[]): Promise<void>;
};

const textOf = (content: unknown): string =>
    typeof content === "string"
        ? content
        : (content as { type: string; text?: string }[]).map((block) => block.text ?? "").join("");

async function start(): Promise<Started> {
    const env = await createHermeticEnv();
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    let script: { name: string; arguments: Record<string, unknown> }[] = [];
    let step = 0;
    // Only the front desk's scripted run makes tool calls; every other conversation answers "done".
    const respond: FauxResponseFactory = async (context) => {
        fake.appendResponses([respond]);
        const isScripted = context.messages.some(
            (message) => message.role === "user" && textOf(message.content) === SCRIPT_INPUT,
        );
        const call = isScripted ? script[step] : undefined;
        if (call === undefined) return fauxAssistantMessage("done");
        step += 1;
        return fauxAssistantMessage([fauxToolCall(call.name, call.arguments as never, { id: `call-${step}` })], {
            stopReason: "toolUse",
        });
    };
    fake.setResponses([respond]);
    deferCleanup(() => fake.unregister());
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    const agents = await createAgentsComponent({ logger: quietLogger });
    const jobs = await createJobsComponent({ agents, logger: quietLogger, turnEndRule: false });
    const desk = await createDeskComponent({ agents, jobs, logger: quietLogger });
    const schedules = await createSchedulesComponent({ logger: quietLogger });
    let captured: ServiceContext | undefined;
    const probe: DaemonComponent = {
        name: "probe",
        start: async (ctx) => {
            captured = ctx;
        },
    };
    const daemon = runTestDaemon({
        agents,
        jobs,
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: quietLogger,
        sections: agents.sections,
        components: [
            agents.component,
            jobs.component,
            desk.component,
            schedules.component,
            createLocalSocketComponent(),
            probe,
        ],
        operations: [...agents.operations, ...jobs.operations, ...desk.operations],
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
    await until("the daemon to become ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });
    const ctx = captured as ServiceContext;
    const invoke = <T>(name: string, input: unknown, as: Caller = webCaller) =>
        daemon.catalogue.invoke(name, input, as) as Promise<T>;
    const deskId = (await invoke<{ conversationId: string }>("desk.get", {})).conversationId;
    let turn = 0;
    return {
        ctx,
        stateDir: env.stateDir,
        agents,
        invoke,
        async deskRun(calls) {
            script = calls;
            step = 0;
            turn += 1;
            const input = { conversationId: deskId, content: SCRIPT_INPUT, requestId: `script-${turn}` };
            const { submissionId } = await invoke<{ submissionId: string }>("conversations.submit", input);
            const waited = await invoke<{ state: string }>("submissions.wait", { submissionId, timeoutMs: WAIT_MS });
            assert.equal(waited.state, "done");
        },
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

describe("jobs.list with the frontDesk filter", () => {
    it("returns the job the front desk created and the run it started, newest first, ac_014_2", async () => {
        const started = await start();
        for (const name of [ENTRY, DESK_ENTRY]) {
            await started.invoke("schedules.create", { name, cron: "0 2 * * *", request: "Check the backups." });
        }
        await started.deskRun([{ name: "create_job", arguments: { text: "Made by the front desk." } }]);
        await started.invoke("schedules.run", { name: ENTRY });
        await started.invoke("jobs.create", { text: "Made by a team member." });
        await started.deskRun([{ name: "run_schedule", arguments: { name: DESK_ENTRY } }]);

        const all = await started.invoke<Page>("jobs.list", {});
        const page = await started.invoke<Page>("jobs.list", { frontDesk: true });

        assert.equal(all.jobs.length, 4);
        const kinds = (job: JobResult) => (job as unknown as { request: { origin: JobOrigin } }).request.origin;
        const byNumber = (wanted: (origin: JobOrigin) => boolean) =>
            all.jobs.filter((job) => wanted(kinds(job))).map((job) => job.number);
        const wanted = byNumber(
            (origin) =>
                (origin.kind === "request" && origin.frontDesk !== undefined) ||
                (origin.kind === "schedule" && origin.onDemand?.frontDesk !== undefined),
        );
        assert.equal(wanted.length, 2);
        assert.deepEqual(
            page.jobs.map((job) => job.number),
            wanted,
        );
        assert.ok(page.jobs.some((job) => kinds(job).kind === "schedule"));
        assert.ok(page.jobs.some((job) => kinds(job).kind === "request"));
    });

    it("reads the jobs through the partial index intern_jobs_by_front_desk, ac_014_2", async () => {
        const started = await start();
        await started.seed(frontDeskOrigin);
        const database = new DatabaseSync(join(started.stateDir, "the-intern.sqlite"), { readOnly: true });
        deferCleanup(() => database.close());

        const plan = database
            .prepare(
                `EXPLAIN QUERY PLAN SELECT j.id FROM intern_jobs j WHERE ${FRONT_DESK_ORIGIN_SQL}
                 ORDER BY j.created_at DESC, j.rowid DESC LIMIT 10`,
            )
            .all() as { detail: string }[];

        assert.ok(
            plan.some((step) => step.detail.includes("intern_jobs_by_front_desk")),
            JSON.stringify(plan),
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

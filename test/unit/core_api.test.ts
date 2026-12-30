import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AgentsComponent } from "../../src/agents/agents_component.ts";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import { createCoreApi } from "../../src/daemon/core_api.ts";
import type { ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { openHostDatabase } from "../../src/host/harness_host.ts";
import { STEER_RECORD_KIND } from "../../src/host/steering.ts";
import { createJobStore, migrateJobStore } from "../../src/jobs/job_store.ts";
import { createModelErrors, type ModelErrorStart } from "../../src/models/model_errors.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";

const SEAT = { role: "bob", model: null, workspace: "/work" };

function agentsWith(calls: unknown[]): AgentsComponent {
    const runtime = {
        catalog: {
            get: (role: string) => (role === "bob" ? { name: role } : undefined),
            seatFor: (role: string, overrides: unknown) => {
                calls.push(["seatFor", role, overrides]);
                return SEAT;
            },
            addReferenceSource: (source: { name: string }) => calls.push(["role source", source.name]),
        },
        workspaces: {
            isRegistered: (path: string) => path === "/work",
            list: () => [
                { path: "/work", kind: "registered" },
                { path: "/bob-default", kind: "role_default", role: "bob" },
                { path: "/other-default", kind: "role_default", role: "other" },
            ],
            addReferenceSource: (source: { name: string }) => calls.push(["workspace source", source.name]),
        },
    };
    return { runtime: () => runtime } as unknown as AgentsComponent;
}

describe("the component API the daemon builds", () => {
    it("answers role and workspace questions from the agents component's catalog and registry", () => {
        const calls: unknown[] = [];
        const core = createCoreApi({} as ServiceContext, { agents: agentsWith(calls) });

        assert.equal(core.roles.exists("bob"), true);
        assert.equal(core.roles.exists("nobody"), false);
        assert.deepEqual(core.roles.seatFor("bob", { model: "m" }), SEAT);
        core.roles.addReferenceSource({ name: "schedules", referrersOf: () => [] });
        assert.equal(core.workspaces.isRegistered("/work"), true);
        assert.equal(core.workspaces.isRegistered("/elsewhere"), false);
        assert.deepEqual(core.workspaces.defaultsOf("bob"), ["/bob-default"]);
        core.workspaces.addReferenceSource({ name: "schedules", referrersOf: () => [] });
        assert.deepEqual(calls, [
            ["seatFor", "bob", { model: "m" }],
            ["role source", "schedules"],
            ["workspace source", "schedules"],
        ]);
    });

    it("reads the phase and the job store from the context when called, so it can be built before step 4", async () => {
        const context = { status: { phase: () => "starting" } } as unknown as ServiceContext;
        const core = createCoreApi(context, {});
        Object.assign(context, {
            status: { phase: () => "ready" },
            jobStore: { jobByKey: async (key: string) => ({ id: `job of ${key}` }) },
        });

        assert.equal(core.phase(), "ready");
        assert.deepEqual(await core.jobs.jobByKey("k"), { id: "job of k" });
    });

    it("finds the way in of the latest team member input in a conversation, over every page of its entries", async () => {
        const steer = (actor: object) => ({ kind: STEER_RECORD_KIND, data: { actor } });
        const pages = [
            { entries: [steer({ kind: "team_member", wayIn: "command line" })], next: "second" },
            {
                entries: [
                    steer({ kind: "team_member", wayIn: "web interface" }),
                    steer({ kind: "agent", conversationId: "c-2" }),
                    { kind: "pi.assistant", data: {} },
                ],
            },
        ];
        const readEntries = async (_id: string, page: { after?: string }) => pages[page.after === "second" ? 1 : 0];
        const core = createCoreApi({ host: { readEntries } } as unknown as ServiceContext, {});

        assert.equal(await core.conversations.latestWayIn("c-1"), "web interface");
    });

    it("refuses a role question or a job creation when the daemon was started without the core component", async () => {
        const core = createCoreApi({} as ServiceContext, {});

        assert.throws(() => core.roles.exists("bob"), /without the agents component/);
        await assert.rejects(
            core.jobs.create({ text: "a request" }, { actor: { kind: "team_member" } }),
            /without the jobs component/,
        );
    });
});

const UNKNOWN_MODEL = "faux/not-there";

/** The model errors over a job store on a temporary database, with a hook that records what it is told. */
async function modelErrorsWithHook() {
    const env = await createHermeticEnv();
    const db = await openHostDatabase(join(env.dataDir, "bob.sqlite"));
    deferCleanup(() => db.close());
    await migrateJobStore(db, COMPONENT_SCHEMAS);
    const jobStore = createJobStore(db);
    const errors = createModelErrors({
        host: {} as ServiceContext["host"],
        jobStore,
        models: () => ({ getModel: () => undefined }) as unknown as ServiceContext["models"]["models"],
        streamSettings: {},
        readFolder: async () => undefined,
        modelsInUse: async () => new Set([UNKNOWN_MODEL]),
        checkTimeoutMs: 1,
        logger: createLogger({ stream: { write: () => true } }),
    });
    const started: ModelErrorStart[] = [];
    const calls: string[] = [];
    const rowModels = () =>
        jobStore.read(async (tx) => {
            const rows = await tx.all<{ model: string }>("SELECT model FROM intern_model_errors ORDER BY model");
            return rows.map((row) => row.model);
        });
    const remove = errors.onStarted(async (tx, error) => {
        started.push(error);
        // The hook runs in the transaction that added the row, so it sees it.
        const row = await tx.get("SELECT 1 FROM intern_model_errors WHERE model = ?", error.model);
        calls.push(row === undefined ? "no row" : "row");
        return () => calls.push("committed");
    });
    return { errors, jobStore, started, calls, rowModels, remove };
}

const FAILURE = { kind: "failed", model: "faux/faux-1", message: "no access" } as const;

describe("the pi agent error hook of the component API", () => {
    it("tells a new error in its transaction, then calls back after the commit, ac_013_3", async () => {
        const { errors, started, calls } = await modelErrorsWithHook();

        await errors.record(FAILURE);

        const [error, ...others] = started;
        assert.deepEqual(others, []);
        const { since, ...rest } = error as ModelErrorStart;
        assert.deepEqual(rest, FAILURE);
        assert.equal(new Date(since).toISOString(), since);
        assert.deepEqual(calls, ["row", "committed"]);
    });

    it("tells no later failure of a model, and tells the next one once its error was removed, ac_013_3", async () => {
        const { errors, started } = await modelErrorsWithHook();
        await errors.record(FAILURE);

        await errors.record({ ...FAILURE, message: "again" });
        assert.equal(started.length, 1);

        await errors.remove([FAILURE.model]);
        await errors.record({ ...FAILURE, message: "a third time" });
        assert.deepEqual(
            started.map(({ message }) => message),
            ["no access", "a third time"],
        );
    });

    it("tells the unknown model reconciling finds, once, req_013", async () => {
        const { errors, started, calls } = await modelErrorsWithHook();

        await errors.reconcile();
        await errors.reconcile();

        assert.deepEqual(
            started.map(({ model, kind }) => ({ model, kind })),
            [{ model: UNKNOWN_MODEL, kind: "unknown" }],
        );
        assert.deepEqual(calls, ["row", "committed"]);
    });

    it("tells an error a job write adds, and calls back at the rerun that follows the write, req_013", async () => {
        const { errors, jobStore, started, calls, rowModels } = await modelErrorsWithHook();

        await jobStore.transaction((tx) => errors.addMissing(tx, FAILURE));
        await errors.rerun();

        assert.equal(started.length, 1);
        assert.deepEqual(calls, ["row", "committed"]);
        assert.deepEqual(await rowModels(), [FAILURE.model]);
    });

    it("tells nothing to a hook that was removed, req_013", async () => {
        const { errors, started, rowModels, remove } = await modelErrorsWithHook();

        remove();
        await errors.record(FAILURE);

        assert.deepEqual(await rowModels(), [FAILURE.model]);
        assert.deepEqual(started, []);
    });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AdmissionSnapshot } from "../../src/admission/admission.ts";
import { WORKER_THREAD_COUNT } from "../../src/daemon/constants.ts";
import type { InstanceDirs } from "../../src/daemon/state_layout.ts";
import { createCatalogue, type DaemonPhase } from "../../src/service/operations.ts";
import {
    type DaemonStatus,
    PI_DOCUMENTATION_URL,
    type StatusSources,
    statusOperation,
} from "../../src/service/status_operation.ts";

const DIRS: InstanceDirs = {
    configDir: "/cfg",
    stateDir: "/state",
    dataDir: "/data",
    runtimeDir: "/run",
    configFile: "/cfg/config.json",
    databaseFile: "/state/db.sqlite",
    secretsDir: "/state/secrets",
    piAgentDir: "/state/pi-agent",
    mailDir: "/state/mail",
};
const STARTED_AT = new Date("2026-10-31T08:30:00.000Z");
const CALLER = { actor: { kind: "team_member" } } as const;
const silentLogger = { error: () => {}, info: () => {}, debug: () => {} };

function makeStatus(
    phase: DaemonPhase,
    admission: AdmissionSnapshot,
    noDefaultModel?: StatusSources["noDefaultModel"],
    defaultModel?: StatusSources["defaultModel"],
) {
    const status: StatusSources = {
        ...(noDefaultModel && { noDefaultModel }),
        ...(defaultModel && { defaultModel }),
        phase: () => phase,
        startedAt: STARTED_AT,
        versions: { intern: "1.2.3", pi: "4.5.6" },
        dirs: DIRS,
        admission: () => admission,
    };
    return createCatalogue([statusOperation], {
        context: { status },
        phase: () => phase,
        logger: silentLogger,
    });
}

const IDLE: AdmissionSnapshot = { capacity: WORKER_THREAD_COUNT, active: [], waiting: [] };

describe("daemon.status", () => {
    it("is a read operation named daemon.status", () => {
        assert.deepEqual(makeStatus("ready", IDLE).list(), [{ name: "daemon.status", kind: "read" }]);
    });

    for (const phase of ["starting", "ready", "stopping"] as const) {
        it(`answers while the daemon is ${phase} and reports that phase`, async () => {
            const result = (await makeStatus(phase, IDLE).invoke("daemon.status", {}, CALLER)) as { phase: string };
            assert.equal(result.phase, phase);
        });
    }

    it("reports versions, start time as ISO-8601 and the four instance directories", async () => {
        const result = await makeStatus("ready", IDLE).invoke("daemon.status", {}, CALLER);
        assert.deepEqual(result, {
            phase: "ready",
            startedAt: "2026-10-31T08:30:00.000Z",
            versions: { intern: "1.2.3", pi: "4.5.6" },
            instance: { configDir: "/cfg", stateDir: "/state", dataDir: "/data", runtimeDir: "/run" },
            workerThreads: { count: 32, inUse: 0, waiting: [] },
            noDefaultModel: null,
            defaultModel: null,
            modelErrors: [],
        });
    });

    it("adds the components' fields after the worker threads, and keeps its own over a component's", async () => {
        const status: StatusSources = {
            phase: () => "starting",
            startedAt: STARTED_AT,
            versions: { intern: "1.2.3", pi: "4.5.6" },
            dirs: DIRS,
            admission: () => IDLE,
            components: () => ({ mailAccounts: [{ name: "work", status: "connecting" }], phase: "ready" }),
        };
        const catalogue = createCatalogue([statusOperation], {
            context: { status },
            phase: () => "starting",
            logger: silentLogger,
        });

        const result = (await catalogue.invoke("daemon.status", {}, CALLER)) as DaemonStatus;

        assert.equal(result.phase, "starting");
        assert.deepEqual(result.mailAccounts, [{ name: "work", status: "connecting" }]);
        assert.deepEqual(Object.keys(result), [
            "phase",
            "startedAt",
            "versions",
            "instance",
            "workerThreads",
            "mailAccounts",
            "noDefaultModel",
            "defaultModel",
            "modelErrors",
        ]);
    });

    it("gives the pi agent errors of its source, over a component's field of the same name, ac_003_5", async () => {
        const modelErrors: DaemonStatus["modelErrors"] = [
            {
                model: "faux/faux-1",
                kind: "failed",
                message: "usage limit reached",
                since: "2026-12-30T08:00:00.000Z",
                jobs: ["C-1"],
                conversations: [
                    { conversationId: "2", job: "C-1", role: "bob" },
                    { conversationId: "1", job: null, role: "desk" },
                ],
                whatToDo: "Check the sign-in.",
            },
        ];
        const status: StatusSources = {
            phase: () => "ready",
            startedAt: STARTED_AT,
            versions: { intern: "1.2.3", pi: "4.5.6" },
            dirs: DIRS,
            admission: () => IDLE,
            components: () => ({ modelErrors: "a component's" }),
            modelErrors: async () => modelErrors,
        };
        const catalogue = createCatalogue([statusOperation], {
            context: { status },
            phase: () => "ready",
            logger: silentLogger,
        });

        const result = (await catalogue.invoke("daemon.status", {}, CALLER)) as DaemonStatus;

        assert.deepEqual(result.modelErrors, modelErrors);
    });

    describe("defaultModel", () => {
        const invokeDefault = async (source?: StatusSources["defaultModel"]) =>
            ((await makeStatus("ready", IDLE, undefined, source).invoke("daemon.status", {}, CALLER)) as DaemonStatus)
                .defaultModel;

        it("gives the model and the thinking level the source reports (AC-1)", async () => {
            assert.deepEqual(await invokeDefault(() => ({ model: "faux/faux-1", thinkingLevel: "high" })), {
                model: "faux/faux-1",
                thinkingLevel: "high",
            });
        });

        it("gives the model alone when the source reports no thinking level (AC-1)", async () => {
            assert.deepEqual(await invokeDefault(() => ({ model: "faux/faux-1" })), { model: "faux/faux-1" });
        });

        it("is null while the source reports none, and when the daemon has no such source (AC-2)", async () => {
            assert.equal(await invokeDefault(() => null), null);
            assert.equal(await invokeDefault(), null);
        });

        it("keeps the daemon's own over a component's field of the same name (AC-3)", async () => {
            const status: StatusSources = {
                phase: () => "ready",
                startedAt: STARTED_AT,
                versions: { intern: "1.2.3", pi: "4.5.6" },
                dirs: DIRS,
                admission: () => IDLE,
                components: () => ({ defaultModel: { model: "component/wrong" } }),
                defaultModel: () => ({ model: "faux/faux-1" }),
            };
            const catalogue = createCatalogue([statusOperation], {
                context: { status },
                phase: () => "ready",
                logger: silentLogger,
            });

            const result = (await catalogue.invoke("daemon.status", {}, CALLER)) as DaemonStatus;

            assert.deepEqual(result.defaultModel, { model: "faux/faux-1" });
        });
    });

    it("reports the count in use and each waiting conversation with its position", async () => {
        const admission: AdmissionSnapshot = {
            capacity: 2,
            active: ["c1", "c2"],
            waiting: [
                { conversationId: "c3", position: 1 },
                { conversationId: "c4", position: 2 },
            ],
        };
        const result = (await makeStatus("ready", admission).invoke("daemon.status", {}, CALLER)) as {
            workerThreads: unknown;
        };
        assert.deepEqual(result.workerThreads, { count: 2, inUse: 2, waiting: admission.waiting });
    });

    it("reports 32 worker threads when the capacity is WORKER_THREAD_COUNT", async () => {
        const result = (await makeStatus("ready", IDLE).invoke("daemon.status", {}, CALLER)) as {
            workerThreads: { count: number };
        };
        assert.equal(result.workerThreads.count, 32);
    });

    describe("noDefaultModel", () => {
        const invokeNoDefault = async (source?: StatusSources["noDefaultModel"]) =>
            ((await makeStatus("ready", IDLE, source).invoke("daemon.status", {}, CALLER)) as DaemonStatus)
                .noDefaultModel;

        it("is null while the source reports a default model", async () => {
            assert.equal(await invokeNoDefault(() => null), null);
        });

        it("is null when the daemon has no such source", async () => {
            assert.equal(await invokeNoDefault(), null);
        });

        it("names the own folder, bob models signin and the Models page while there is no default model (AC-003.3)", async () => {
            const result = await invokeNoDefault(() => ({ piAgentDir: "/state/pi-agent", own: true }));
            assert.equal(result?.piAgentDir, "/state/pi-agent");
            assert.equal(result?.own, true);
            for (const part of ["/state/pi-agent", "no default model", "bob models signin <provider>", "Models page"]) {
                assert.ok(result?.message.includes(part), `the message includes ${part}: ${result?.message}`);
            }
        });

        it("says an external folder is managed with pi and gives pi's documentation address (AC-003.3)", async () => {
            const result = await invokeNoDefault(() => ({ piAgentDir: "/home/bob/.pi/agent", own: false }));
            assert.equal(result?.own, false);
            for (const part of ["/home/bob/.pi/agent", "no default model", "external", "managed with pi"]) {
                assert.ok(result?.message.includes(part), `the message includes ${part}: ${result?.message}`);
            }
            assert.ok(result?.message.includes(PI_DOCUMENTATION_URL));
            assert.equal(PI_DOCUMENTATION_URL, "https://docs.pi.dev");
            assert.ok(!result?.message.includes("bob models signin"));
        });

        it("names neither pi's /login nor its /model in either message (AC-4)", async () => {
            for (const own of [true, false]) {
                const result = await invokeNoDefault(() => ({ piAgentDir: "/pi", own }));
                assert.ok(!/\/login|\/model/.test(result?.message ?? ""), `own ${own}: ${result?.message}`);
            }
        });

        it("reads the source on each call, so the answer follows it", async () => {
            let current: { piAgentDir: string; own: boolean } | null = null;
            const catalogue = makeStatus("ready", IDLE, () => current);
            const read = async () =>
                ((await catalogue.invoke("daemon.status", {}, CALLER)) as DaemonStatus).noDefaultModel;
            assert.equal(await read(), null);
            current = { piAgentDir: "/pi", own: true };
            assert.equal((await read())?.piAgentDir, "/pi");
            current = null;
            assert.equal(await read(), null);
        });
    });
});

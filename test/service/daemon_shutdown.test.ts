import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Models } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { Type } from "typebox";
import type {
    DaemonComponent,
    DaemonOptions,
    RunningDaemon,
    ServiceContext,
    StopBoundTimer,
} from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import type { Storage } from "../../src/host/harness_host.ts";
import { ServiceError } from "../../src/service/operations.ts";
import { createFakeModel, type FakeReply } from "../support/fake_model.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { startTimer, until } from "../support/wait.ts";

const TEAM_MEMBER = { actor: { kind: "team_member" } } as const;
const WAIT_TIMEOUT_MS = scaled(10_000);
// A shorter stop bound than the built-in one, so the test that lets it pass needs no long wait.
const SHORT_STOP_BOUND_MS = 250;

type FakeModel = ReturnType<typeof createFakeModel>;

/**
 * Whether `promise` has settled by now. A promise settled earlier runs its reaction before the already resolved
 * marker's, so the race gives its value only if it had settled when this was called.
 */
async function hasSettled(promise: Promise<unknown>): Promise<boolean> {
    const notYet = Symbol("not yet");
    return Promise.race([promise, Promise.resolve(notYet)]).then(
        (value) => value !== notYet,
        () => true,
    );
}

function modelsFor(fake: FakeModel): Models {
    const implementation = getApiProvider(fake.api);
    assert.ok(implementation, "the fake model's api is registered");
    const models = createModels();
    models.setProvider(
        createProvider({
            id: fake.getModel().provider,
            auth: { apiKey: { name: "Fake", resolve: async () => ({ auth: {} }) } },
            models: fake.models,
            api: { stream: implementation.stream, streamSimple: implementation.streamSimple },
        }),
    );
    return models;
}

// The tool holds its call open until the abort reaches it; `runs` counts how often it was entered.
function createWaitExtension(runs: { count: number }) {
    const waitTool = defineTool({
        name: "wait",
        description: "Waits until aborted",
        parameters: Type.Object({}),
        execute: async (_args, _api, toolContext) => {
            runs.count += 1;
            await new Promise<void>((resolve) => {
                if (toolContext.abortSignal?.aborted) resolve();
                toolContext.abortSignal?.addEventListener("abort", () => resolve());
            });
            return { output: [{ type: "text", text: "tool finished on its own" }] };
        },
    });
    return defineExtension({ name: "wait", tools: [waitTool] });
}

type Fixture = {
    env: HermeticEnv;
    lines: string[];
    modelId: string;
    start(overrides?: Partial<DaemonOptions>): RunningDaemon;
};

async function createFixture(reply: FakeReply = "ok"): Promise<Fixture> {
    const env = await createHermeticEnv();
    const fake = createFakeModel((transcript) =>
        typeof reply === "string" || transcript.some((turn) => turn.role === "toolResult") ? "ok" : reply,
    );
    const lines: string[] = [];
    const logger = createLogger({ verbose: true, stream: { write: (chunk) => lines.push(String(chunk)) } });
    return {
        env,
        lines,
        modelId: `${fake.getModel().provider}/${fake.getModel().id}`,
        start(overrides = {}) {
            const daemon = runTestDaemon({
                flags: {
                    configDir: env.configDir,
                    stateDir: env.stateDir,
                    dataDir: env.dataDir,
                    runtimeDir: env.runtimeDir,
                },
                env: env.env,
                homeDir: env.root,
                logger,
                prepareModels: () => modelsFor(fake),
                ...overrides,
            });
            return daemon;
        },
    };
}

async function exists(path: string): Promise<boolean> {
    try {
        await access(path);
        return true;
    } catch {
        return false;
    }
}

function linesMatching(lines: string[], text: string): string[] {
    return lines.filter((line) => line.includes(text));
}

/**
 * The stop bound on the real timer, noting in `events` when the bound passes and when the daemon exits, so a test
 * reads the order of the two instead of measuring a duration.
 */
function observedStopBound(events: string[]): { startStopBound: StopBoundTimer; armedWith: number[] } {
    const armedWith: number[] = [];
    const startStopBound: StopBoundTimer = (onPassed, boundMs) => {
        armedWith.push(boundMs);
        return startTimer(() => {
            events.push("bound passed");
            onPassed();
        }, boundMs);
    };
    return { startStopBound, armedWith };
}

function noteExit(daemon: RunningDaemon, events: string[]): void {
    daemon.exited.then((status) => events.push(`exited ${status}`));
}

function capturingComponent(): { component: DaemonComponent; context: () => ServiceContext } {
    let captured: ServiceContext | undefined;
    return {
        component: {
            name: "capture",
            async start(ctx) {
                captured = ctx;
            },
        },
        context() {
            assert.ok(captured, "the capture component has started");
            return captured;
        },
    };
}

async function startToolCall(daemon: RunningDaemon, context: ServiceContext, modelId: string): Promise<string> {
    const conversationId = await context.host.createConversation({ agent: { model: modelId } });
    await daemon.catalogue.invoke(
        "conversations.submit",
        { conversationId, content: "wait", requestId: "wait-request" },
        TEAM_MEMBER,
    );
    return conversationId;
}

describe("runDaemon shutdown", () => {
    it("reports stopping, rejects calls, stops components in reverse order, closes the harness and settles with 0", async () => {
        const fixture = await createFixture();
        const stopped: string[] = [];
        const components: DaemonComponent[] = ["first", "second", "third"].map((name) => ({
            name,
            async stop() {
                stopped.push(name);
            },
        }));
        const capture = capturingComponent();
        const daemon = fixture.start({ components: [...components, capture.component] });
        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });
        const { host } = capture.context();

        const exitStatus = await daemon.stop();

        assert.equal(exitStatus, 0);
        assert.equal(await daemon.exited, 0);
        assert.equal(daemon.phase(), "stopping");
        assert.deepEqual(stopped, ["third", "second", "first"]);
        assert.deepEqual(await host.closed, { kind: "closed" });
        assert.equal(await exists(join(fixture.env.stateDir, "owner.lock")), false);
        await assert.rejects(
            daemon.catalogue.invoke("conversations.list", {}, TEAM_MEMBER),
            (error: unknown) => error instanceof ServiceError && error.code === "unavailable",
        );
    });

    it("answers unavailable to a call made while the stop hooks are still running", async () => {
        const fixture = await createFixture();
        const hookEntered = Promise.withResolvers<void>();
        const hookRelease = Promise.withResolvers<void>();
        const slow: DaemonComponent = {
            name: "slow",
            async stop() {
                hookEntered.resolve();
                await hookRelease.promise;
            },
        };
        const daemon = fixture.start({ components: [slow] });
        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });

        const stopping = daemon.stop();
        await hookEntered.promise;

        assert.equal(daemon.phase(), "stopping");
        await assert.rejects(
            daemon.catalogue.invoke("conversations.list", {}, TEAM_MEMBER),
            (error: unknown) => error instanceof ServiceError && error.code === "unavailable",
        );
        hookRelease.resolve();
        assert.equal(await stopping, 0);
    });

    it("keeps exited pending when stop is called again while the first shutdown is still running", async () => {
        const fixture = await createFixture();
        const hookEntered = Promise.withResolvers<void>();
        const hookRelease = Promise.withResolvers<void>();
        const capture = capturingComponent();
        const slow: DaemonComponent = {
            name: "slow",
            async stop() {
                hookEntered.resolve();
                await hookRelease.promise;
            },
        };
        const daemon = fixture.start({ components: [slow, capture.component] });
        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });
        const { host } = capture.context();

        const first = daemon.stop();
        await hookEntered.promise;
        // stop() has done all its work when it returns: it joined the running shutdown (RunningDaemon.stop).
        const second = daemon.stop();

        assert.equal(await hasSettled(daemon.exited), false, "exited settled before the first shutdown finished");
        assert.equal(await hasSettled(second), false, "the second stop settled before the first shutdown finished");
        hookRelease.resolve();
        assert.equal(await first, 0);
        assert.equal(await second, 0);
        assert.deepEqual(await host.closed, { kind: "closed" });
        assert.equal(await exists(join(fixture.env.stateDir, "owner.lock")), false);
    });

    it("exits only after every component has stopped when a stop during startup makes a starting component fail (AC-005.1)", async () => {
        const fixture = await createFixture();
        const stopEntered = Promise.withResolvers<void>();
        const stopRelease = Promise.withResolvers<void>();
        const startEntered = Promise.withResolvers<void>();
        const startFail = Promise.withResolvers<void>();
        const slow: DaemonComponent = {
            name: "slow",
            async stop() {
                stopEntered.resolve();
                await stopRelease.promise;
            },
        };
        const starting: DaemonComponent = {
            name: "starting",
            async start() {
                startEntered.resolve();
                await startFail.promise;
                throw new Error("interrupted by the shutdown");
            },
        };
        const daemon = fixture.start({ components: [slow, starting] });
        await startEntered.promise;

        const stopping = daemon.stop();
        await stopEntered.promise;
        startFail.resolve();
        // The failed start's handler logs "startup failed" before it waits for the shutdown: the line shows it ran.
        await until("the startup failure to be handled", () => linesMatching(fixture.lines, "startup failed")[0], {
            timeoutMs: WAIT_TIMEOUT_MS,
        });

        assert.equal(await hasSettled(daemon.exited), false, "exited settled while a component was still stopping");
        assert.equal(await exists(join(fixture.env.stateDir, "owner.lock")), true, "the owner lock was released early");
        stopRelease.resolve();
        assert.equal(await stopping, 0);
        assert.equal(await exists(join(fixture.env.stateDir, "owner.lock")), false);
        const report = JSON.parse(await readFile(join(fixture.env.stateDir, "startup.json"), "utf8"));
        assert.equal(report.failedStep, null, "the stop was recorded as a startup failure");
    });

    it("records no abort during a tool call so the restarted run resumes with an interrupted result", async () => {
        const fixture = await createFixture({ toolCall: { name: "wait", arguments: {} } });
        const firstRuns = { count: 0 };
        const capture = capturingComponent();
        const first = fixture.start({
            components: [{ name: "wait", extensions: [createWaitExtension(firstRuns)] }, capture.component],
        });
        await until("the first daemon to be ready", () => first.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });
        const conversationId = await startToolCall(first, capture.context(), fixture.modelId);
        await until("the tool call to start", () => firstRuns.count === 1, { timeoutMs: WAIT_TIMEOUT_MS });

        assert.equal(await first.stop(), 0);

        const secondRuns = { count: 0 };
        const secondCapture = capturingComponent();
        const second = fixture.start({
            components: [{ name: "wait", extensions: [createWaitExtension(secondRuns)] }, secondCapture.component],
        });
        await until("the second daemon to be ready", () => second.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });
        const { host } = secondCapture.context();
        const resultText = async (): Promise<string | undefined> => {
            const { entries } = await host.readEntries(conversationId, { limit: 50 });
            const result = entries.find((entry) => entry.kind === "pi.tool-result");
            return result === undefined ? undefined : JSON.stringify(result.data);
        };
        await until("the interrupted result", async () => (await resultText()) !== undefined, {
            timeoutMs: WAIT_TIMEOUT_MS,
        });

        const text = await resultText();
        assert.match(text ?? "", /interrupted/);
        assert.doesNotMatch(text ?? "", /tool finished on its own/);
        assert.equal(secondRuns.count, 0);
        assert.equal(linesMatching(fixture.lines, "abort").length, 0);
    });

    it("settles exited with a non-zero status once the stop bound has passed, not before, when a stop hook ignores its abort, and logs an error (AC-005.3)", async () => {
        const fixture = await createFixture();
        const events: string[] = [];
        const stuck: DaemonComponent = {
            name: "stuck",
            stop: () => {
                events.push("stop hook entered");
                return new Promise<void>(() => {});
            },
        };
        const bound = observedStopBound(events);
        const daemon = fixture.start({
            components: [stuck],
            timings: { stopBoundMs: SHORT_STOP_BOUND_MS },
            startStopBound: bound.startStopBound,
        });
        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });
        noteExit(daemon, events);

        const exitStatus = await daemon.stop();

        assert.equal(exitStatus, 1);
        assert.equal(await daemon.exited, exitStatus);
        assert.deepEqual(bound.armedWith, [SHORT_STOP_BOUND_MS], "the bound is the one the daemon was started with");
        assert.deepEqual(events, ["stop hook entered", "bound passed", "exited 1"]);
        assert.equal(linesMatching(fixture.lines, "ERROR").length, 1);
        assert.match(linesMatching(fixture.lines, "ERROR")[0], /shutdown/);
    });
});

describe("runDaemon storage failure", () => {
    it("logs the error, stops accepting calls and settles non-zero within the stop bound without reopening the database", async () => {
        const fixture = await createFixture();
        const events: string[] = [];
        const storageSwitch = { isFailing: false };
        let openCount = 0;
        const stopped: string[] = [];
        const capture = capturingComponent();
        const daemon = fixture.start({
            components: [
                {
                    name: "recorder",
                    async stop() {
                        stopped.push("recorder");
                    },
                },
                capture.component,
            ],
            openStorage: async (database) => {
                openCount += 1;
                return failingOnDemand(await SqliteStorage.open(database), storageSwitch);
            },
            startStopBound: observedStopBound(events).startStopBound,
        });
        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });
        const { host } = capture.context();
        noteExit(daemon, events);

        storageSwitch.isFailing = true;
        await host.createConversation({ agent: { model: fixture.modelId } }).catch(() => undefined);
        const exitStatus = await daemon.exited;

        assert.equal(exitStatus, 1);
        assert.deepEqual(events, ["exited 1"], "the daemon exited before the stop bound passed");
        assert.equal(daemon.phase(), "stopping");
        assert.equal(openCount, 1);
        assert.deepEqual(stopped, ["recorder"]);
        assert.equal(linesMatching(fixture.lines, "storage failed").length, 1);
        assert.match(linesMatching(fixture.lines, "storage failed")[0], /storage commit refused/);
        assert.equal(await exists(join(fixture.env.stateDir, "owner.lock")), false);
        await assert.rejects(
            daemon.catalogue.invoke("conversations.list", {}, TEAM_MEMBER),
            (error: unknown) => error instanceof ServiceError && error.code === "unavailable",
        );
    });
});

describe("runDaemon storage failure during a requested stop", () => {
    it("settles non-zero when stop is called while the storage-failure shutdown is running", async () => {
        const fixture = await createFixture();
        const storageSwitch = { isFailing: false };
        const hookEntered = Promise.withResolvers<void>();
        const hookRelease = Promise.withResolvers<void>();
        const capture = capturingComponent();
        const slow: DaemonComponent = {
            name: "slow",
            async stop() {
                hookEntered.resolve();
                await hookRelease.promise;
            },
        };
        const daemon = fixture.start({
            components: [slow, capture.component],
            openStorage: async (database) => failingOnDemand(await SqliteStorage.open(database), storageSwitch),
        });
        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });
        const { host } = capture.context();

        storageSwitch.isFailing = true;
        await host.createConversation({ agent: { model: fixture.modelId } }).catch(() => undefined);
        await hookEntered.promise;
        // stop() has done all its work when it returns: it joined the failure's shutdown (RunningDaemon.stop).
        const stopping = daemon.stop();
        assert.equal(await hasSettled(stopping), false, "the stop settled before the failure's shutdown finished");
        hookRelease.resolve();

        assert.notEqual(await stopping, 0);
        assert.notEqual(await daemon.exited, 0);
    });
});

describe("runDaemon host closed rejection", () => {
    it("logs the error and settles non-zero when host.closed rejects after ready", async () => {
        const fixture = await createFixture();
        const rejection = Promise.withResolvers<never>();
        const stopped: string[] = [];
        // The daemon watches `host.closed` once the start hooks are done, so a hook can swap in a promise that rejects.
        const swapClosed: DaemonComponent = {
            name: "swap-closed",
            async start(ctx) {
                (ctx.host as { closed: Promise<unknown> }).closed = rejection.promise;
            },
        };
        const daemon = fixture.start({
            components: [
                {
                    name: "recorder",
                    async stop() {
                        stopped.push("recorder");
                    },
                },
                swapClosed,
            ],
        });
        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });

        rejection.reject(new Error("harness session broke"));

        assert.notEqual(await daemon.exited, 0);
        assert.deepEqual(stopped, ["recorder"]);
        assert.match(linesMatching(fixture.lines, "daemon failed after ready")[0] ?? "", /harness session broke/);
    });
});

function failingOnDemand(storage: Storage, storageSwitch: { isFailing: boolean }): Storage {
    return new Proxy(storage, {
        get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver);
            if (typeof value !== "function") return value;
            if (property === "commit" && storageSwitch.isFailing) {
                return () => Promise.reject(new Error("storage commit refused"));
            }
            return value.bind(target);
        },
    });
}

import assert from "node:assert/strict";
import { access, chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { Models } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { createClient } from "../../src/client/client.ts";
import { nodeTransport } from "../../src/client/node_transport.ts";
import { defineConfigSection } from "../../src/config/config_file.ts";
import { WORKER_THREAD_COUNT } from "../../src/daemon/constants.ts";
import type { DaemonComponent, DaemonOptions, RunningDaemon, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { STARTUP_REPORT_FILE } from "../../src/daemon/startup_report.ts";
import { openHarnessHost, openHostDatabase, type Storage } from "../../src/host/harness_host.ts";
import { recordOpenedVersions, runningVersions } from "../../src/host/versions.ts";
import { JOB_SCHEMA_VERSION } from "../../src/jobs/job_store.ts";
import { localSocketPath } from "../../src/listeners/socket_path.ts";
import { ServiceError } from "../../src/service/operations.ts";
import type { DaemonStatus } from "../../src/service/status_operation.ts";
import { createSkillsComponent } from "../../src/skills/skills_component.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createFakeModel } from "../support/fake_model.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { pause, until } from "../support/wait.ts";

const TEAM_MEMBER = { actor: { kind: "team_member" } } as const;
const WAIT_TIMEOUT_MS = scaled(10_000);
const RUN_DELAY_MS = 400;

type FakeModel = ReturnType<typeof createFakeModel>;

const fakes: FakeModel[] = [];
const envs: HermeticEnv[] = [];

afterEach(async () => {
    for (const fake of fakes.splice(0)) fake.unregister();
    for (const env of envs.splice(0)) await env.dispose();
});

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

type Fixture = {
    env: HermeticEnv;
    lines: string[];
    modelId: string;
    start(overrides?: Partial<DaemonOptions>): RunningDaemon;
};

async function createFixture(delayMs = 0): Promise<Fixture> {
    const env = await createHermeticEnv();
    envs.push(env);
    const fake = createFakeModel(() => "ok", { delayMs: () => delayMs });
    fakes.push(fake);
    const lines: string[] = [];
    const logger = createLogger({ verbose: true, stream: { write: (chunk) => lines.push(String(chunk)) } });
    const modelId = `${fake.getModel().provider}/${fake.getModel().id}`;
    return {
        env,
        lines,
        modelId,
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

async function status(daemon: RunningDaemon): Promise<DaemonStatus> {
    return (await daemon.catalogue.invoke("daemon.status", {}, TEAM_MEMBER)) as DaemonStatus;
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

describe("runDaemon startup", () => {
    it("runs the eight startup steps in order and reports starting until the start hooks have finished", async () => {
        const fixture = await createFixture();
        const calls: string[] = [];
        const phasesSeen: string[] = [];
        let daemon: RunningDaemon | undefined;
        const component: DaemonComponent = {
            name: "recorder",
            async checkModels() {
                calls.push("checkModels");
            },
            async ensureWorkspaces() {
                calls.push("ensureWorkspaces");
            },
            async start() {
                calls.push("start");
                if (daemon) phasesSeen.push((await status(daemon)).phase);
                await pause(
                    50,
                    "the fake component's start takes a moment, so the phase is read while the daemon is still starting",
                );
                if (daemon) phasesSeen.push((await status(daemon)).phase);
            },
        };
        daemon = fixture.start({ components: [component] });

        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });

        assert.deepEqual(calls, ["checkModels", "ensureWorkspaces", "start"]);
        assert.deepEqual(phasesSeen, ["starting", "starting"]);
        const stepLines = linesMatching(fixture.lines, "startup step").map((line) => /step=(\d)/.exec(line)?.[1]);
        assert.deepEqual(stepLines, ["1", "2", "3", "4", "5", "6", "7", "8"]);
        assert.equal((await status(daemon)).phase, "ready");
    });

    it("rejects every operation other than daemon.status with unavailable while starting", async () => {
        const fixture = await createFixture();
        let daemon: RunningDaemon | undefined;
        const rejections: unknown[] = [];
        const component: DaemonComponent = {
            name: "probe",
            async start() {
                for (const { name } of daemon?.catalogue.list() ?? []) {
                    if (name === "daemon.status") continue;
                    await daemon?.catalogue.invoke(name, {}, TEAM_MEMBER).catch((error: unknown) => {
                        rejections.push(error);
                    });
                }
            },
        };
        daemon = fixture.start({ components: [component] });

        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });

        assert.ok(rejections.length > 10, "every other operation was probed");
        for (const error of rejections) {
            assert.ok(error instanceof ServiceError);
            assert.equal(error.code, "unavailable");
        }
    });

    it("logs one ready line naming the state directory, the versions and the worker-thread count", async () => {
        const fixture = await createFixture();
        const daemon = fixture.start();

        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });

        const versions = runningVersions();
        const ready = linesMatching(fixture.lines, "INFO ready");
        assert.equal(ready.length, 1);
        assert.match(ready[0], new RegExp(`stateDir=${fixture.env.stateDir}`));
        assert.match(ready[0], new RegExp(`intern=${versions.intern}`));
        assert.match(ready[0], new RegExp(`pi=${versions.pi.replaceAll(".", "\\.")}`));
        assert.match(ready[0], new RegExp(`workerThreads=${WORKER_THREAD_COUNT}`));
        assert.equal((await status(daemon)).workerThreads.count, WORKER_THREAD_COUNT);
    });

    it("gates model requests by the worker-thread count", async () => {
        const fixture = await createFixture(RUN_DELAY_MS);
        let context: ServiceContext | undefined;
        const component: DaemonComponent = {
            name: "capture",
            async start(ctx) {
                context = ctx;
            },
        };
        const daemon = fixture.start({ components: [component], workerThreadCount: 1 });
        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });

        for (const requestId of ["first", "second"]) {
            const conversationId = await context?.host.createConversation({ agent: { model: fixture.modelId } });
            await daemon.catalogue.invoke(
                "conversations.submit",
                { conversationId, content: "hello", requestId },
                TEAM_MEMBER,
            );
        }

        await until("one run to wait", async () => (await status(daemon)).workerThreads.waiting.length === 1, {
            timeoutMs: WAIT_TIMEOUT_MS,
        });
        assert.equal((await status(daemon)).workerThreads.inUse, 1);
    });

    it("logs the change and reaches ready when the recorded versions differ from the running ones", async () => {
        const fixture = await createFixture();
        const seeding = await openHarnessHost({
            databaseFile: join(fixture.env.stateDir, "the-intern.sqlite"),
            models: modelsFor(fakes[0]),
            harnessSettings: {},
            extensions: [],
            defaultCwd: process.cwd(),
            logger: createLogger({ stream: { write: () => true } }),
        });
        await recordOpenedVersions(seeding, { intern: "0.0.0-old", pi: "0.0.0-old" });
        await seeding.close();

        const daemon = fixture.start();
        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });

        const changes = linesMatching(fixture.lines, "INFO versions changed");
        assert.equal(changes.length, 1);
        assert.match(changes[0], /previousIntern=0\.0\.0-old/);
        assert.match(changes[0], new RegExp(`intern=${runningVersions().intern.replaceAll(".", "\\.")}`));
    });

    it("does not log a version change on a first start", async () => {
        const fixture = await createFixture();
        const daemon = fixture.start();

        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });

        assert.equal(linesMatching(fixture.lines, "versions changed").length, 0);
    });
});

describe("runDaemon with an external pi agent folder", () => {
    it("reaches_ready_and_leaves_a_group_readable_folder_as_it_was_ac_021_2", async () => {
        const fixture = await createFixture();
        await chmod(fixture.env.piAgentDir, 0o750);

        const daemon = fixture.start();
        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });

        assert.equal((await stat(fixture.env.piAgentDir)).mode & 0o777, 0o750);
    });
});

describe("runDaemon prepareFiles", () => {
    const flagSection = defineConfigSection<{ value: string }>({
        name: "flag",
        defaults: () => ({ value: "default" }),
        parse: () => ({ value: "parsed" }),
        serialize: (value) => ({ value: value.value }),
    });

    it("builds the configuration store from the configuration a component's prepareFiles returns", async () => {
        const fixture = await createFixture();
        let seen: string | undefined;
        const component: DaemonComponent = {
            name: "preparer",
            async prepareFiles({ config }) {
                return { values: new Map([["flag", { value: "prepared" }]]), fingerprint: config.fingerprint };
            },
            async start(ctx) {
                seen = ctx.config.current(flagSection).value;
            },
        };
        const daemon = fixture.start({ sections: [flagSection], components: [component] });
        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });

        assert.equal(seen, "prepared");
    });

    it("hands each prepareFiles the directories and the loaded configuration, and keeps it when it returns nothing", async () => {
        const fixture = await createFixture();
        const received: string[] = [];
        let seen: string | undefined;
        const component: DaemonComponent = {
            name: "preparer",
            async prepareFiles({ dirs, config }) {
                received.push(dirs.stateDir, String((config.values.get("flag") as { value: string }).value));
                return undefined;
            },
            async start(ctx) {
                seen = ctx.config.current(flagSection).value;
            },
        };
        const daemon = fixture.start({ sections: [flagSection], components: [component] });
        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });

        assert.deepEqual(received, [fixture.env.stateDir, "default"]);
        assert.equal(seen, "default");
    });

    it("runs no prepareFiles while another daemon owns the state directory", async () => {
        const fixture = await createFixture();
        const first = fixture.start();
        await until("the first daemon to be ready", () => first.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });
        fixture.lines.length = 0;
        let isPrepared = false;
        const component: DaemonComponent = {
            name: "preparer",
            async prepareFiles() {
                isPrepared = true;
                return undefined;
            },
        };

        const second = fixture.start({ components: [component] });

        assert.equal(await second.exited, 1);
        assert.match(linesMatching(fixture.lines, "ERROR")[0], /step=3/);
        assert.equal(isPrepared, false);
    });

    it("names step 3, releases ownership and settles with 1 when prepareFiles throws", async () => {
        const fixture = await createFixture();
        const component: DaemonComponent = {
            name: "preparer",
            async prepareFiles() {
                throw new Error("could not seed the files");
            },
        };
        const daemon = fixture.start({ components: [component] });

        assert.equal(await daemon.exited, 1);

        const failure = linesMatching(fixture.lines, "ERROR");
        assert.equal(failure.length, 1);
        assert.match(failure[0], /step=3/);
        assert.match(failure[0], /could not seed the files/);
        assert.equal(await exists(join(fixture.env.stateDir, "owner.lock")), false);
    });

    it("names step 3 and the path when the internal folder cannot be written", async () => {
        const fixture = await createFixture();
        const blocker = join(fixture.env.dataDir, "skills");
        await writeFile(blocker, "a file where the skills folder belongs\n");
        const skills = createSkillsComponent({
            logger: createLogger({ verbose: false, stream: { write: () => true } }),
        });
        const daemon = fixture.start({ sections: skills.sections, components: [skills.component] });

        assert.equal(await daemon.exited, 1);

        const failure = linesMatching(fixture.lines, "ERROR");
        assert.equal(failure.length, 1);
        assert.match(failure[0], /step=3/);
        assert.ok(failure[0].includes(blocker), failure[0]);
        assert.equal(await exists(join(fixture.env.stateDir, "owner.lock")), false);
    });

    it("names step 1 and the path when a skills search path is readable by other accounts", async () => {
        const fixture = await createFixture();
        const searchPath = join(fixture.env.root, "shared-skills");
        await mkdir(searchPath);
        await chmod(searchPath, 0o755);
        await writeFile(join(fixture.env.configDir, "config.toml"), `[skills]\npaths = ["${searchPath}"]\n`);
        const skills = createSkillsComponent({
            logger: createLogger({ verbose: false, stream: { write: () => true } }),
        });
        const daemon = fixture.start({ sections: skills.sections, components: [skills.component] });

        assert.equal(await daemon.exited, 1);

        const failure = linesMatching(fixture.lines, "ERROR");
        assert.equal(failure.length, 1);
        assert.match(failure[0], /step=1/);
        assert.ok(failure[0].includes(searchPath), failure[0]);
        assert.match(failure[0], /accessible only to the service account/);
    });
});

describe("runDaemon startup failures", () => {
    it("names step 1 and creates no database file when the configuration is invalid", async () => {
        const fixture = await createFixture();
        await writeFile(join(fixture.env.configDir, "config.toml"), "unknown = 1\n");
        const daemon = fixture.start();

        assert.equal(await daemon.exited, 1);

        const failure = linesMatching(fixture.lines, "ERROR");
        assert.equal(failure.length, 1);
        assert.match(failure[0], /step=1/);
        assert.match(failure[0], /load configuration/);
        assert.match(failure[0], /no configuration section owns this key/);
        const entries = await readdir(fixture.env.stateDir);
        assert.equal(entries.includes("the-intern.sqlite"), false);
        assert.deepEqual(
            entries.filter((entry) => entry !== STARTUP_REPORT_FILE),
            [],
        );
    });

    it("names step 2 and creates no database file when a directory is unsafe", async () => {
        const fixture = await createFixture();
        await chmod(fixture.env.dataDir, 0o755);
        const daemon = fixture.start();

        assert.equal(await daemon.exited, 1);

        const failure = linesMatching(fixture.lines, "ERROR");
        assert.equal(failure.length, 1);
        assert.match(failure[0], /step=2/);
        assert.match(failure[0], /accessible to the group or others/);
        assert.equal(await exists(join(fixture.env.stateDir, "the-intern.sqlite")), false);
    });

    it("names step 2 when a directory flag is not an absolute path", async () => {
        const fixture = await createFixture();
        const daemon = fixture.start({ flags: { stateDir: "relative/state" } });

        assert.equal(await daemon.exited, 1);

        const failure = linesMatching(fixture.lines, "ERROR");
        assert.equal(failure.length, 1);
        assert.match(failure[0], /step=2/);
        assert.match(failure[0], /must be an absolute path/);
    });

    it("names step 3 and the owner when a live daemon owns the state directory", async () => {
        const fixture = await createFixture();
        const first = fixture.start();
        await until("the first daemon to be ready", () => first.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });
        fixture.lines.length = 0;

        const second = fixture.start();

        assert.equal(await second.exited, 1);
        const failure = linesMatching(fixture.lines, "ERROR");
        assert.equal(failure.length, 1);
        assert.match(failure[0], /step=3/);
        assert.match(failure[0], new RegExp(`pid ${process.pid}`));
    });

    it("names step 3, the role and the path when an older role skill path can't be converted, leaving the file unchanged", async () => {
        const fixture = await createFixture();
        const path = join(fixture.env.root, "not-a-skill");
        await mkdir(path, { mode: 0o700 });
        const configFile = join(fixture.env.configDir, "config.toml");
        const original = `[roles.reviewer]\ntools = ["read"]\nskills = ["${path}"]\n`;
        await writeFile(configFile, original);
        const agents = await createAgentsComponent({
            logger: createLogger({ verbose: false, stream: { write: () => true } }),
        });
        const daemon = fixture.start({
            sections: agents.sections,
            components: [agents.component],
            operations: agents.operations,
        });

        assert.equal(await daemon.exited, 1);

        const failure = linesMatching(fixture.lines, "ERROR");
        assert.equal(failure.length, 1);
        assert.match(failure[0], /step=3/);
        assert.match(failure[0], /reviewer/);
        assert.ok(failure[0].includes(path), failure[0]);
        assert.equal(await readFile(configFile, "utf8"), original);
    });

    it("names step 5, releases ownership and settles with 1 when a model check fails", async () => {
        const fixture = await createFixture();
        const component: DaemonComponent = {
            name: "models",
            async checkModels() {
                throw new Error('Model "x/y" is not in the model registry');
            },
        };
        const daemon = fixture.start({ components: [component] });

        assert.equal(await daemon.exited, 1);

        const failure = linesMatching(fixture.lines, "ERROR");
        assert.equal(failure.length, 1);
        assert.match(failure[0], /step=5/);
        assert.match(failure[0], /check models/);
        assert.match(failure[0], /not in the model registry/);
        assert.equal(await exists(join(fixture.env.stateDir, "owner.lock")), false);
        assert.equal(daemon.phase(), "stopping");
    });

    it("stops the components already started when a later start hook fails", async () => {
        const fixture = await createFixture();
        const stopped: string[] = [];
        const components: DaemonComponent[] = [
            {
                name: "first",
                async start() {},
                async stop() {
                    stopped.push("first");
                },
            },
            {
                name: "second",
                async start() {
                    throw new Error("listener could not bind");
                },
                async stop() {
                    stopped.push("second");
                },
            },
        ];
        const daemon = fixture.start({ components });

        assert.equal(await daemon.exited, 1);

        assert.match(linesMatching(fixture.lines, "ERROR")[0], /step=8/);
        assert.deepEqual(stopped, ["first"]);
        assert.equal(await exists(join(fixture.env.stateDir, "owner.lock")), false);
    });

    it("names step 4, releases ownership and settles with 1 when the database cannot be opened", async () => {
        const fixture = await createFixture();
        const daemon = fixture.start({
            openStorage: async () => {
                throw new Error("storage refused to open");
            },
        });

        assert.equal(await daemon.exited, 1);

        const failure = linesMatching(fixture.lines, "ERROR");
        assert.equal(failure.length, 1);
        assert.match(failure[0], /step=4/);
        assert.match(failure[0], /create model runtime/);
        assert.match(failure[0], /storage refused to open/);
        assert.equal(await exists(join(fixture.env.stateDir, "owner.lock")), false);
        assert.equal(daemon.phase(), "stopping");
    });

    it("names step 6, releases ownership and settles with 1 when ensuring workspaces fails", async () => {
        const fixture = await createFixture();
        const component: DaemonComponent = {
            name: "workspaces",
            async ensureWorkspaces() {
                throw new Error("workspace folder is not writable");
            },
        };
        const daemon = fixture.start({ components: [component] });

        assert.equal(await daemon.exited, 1);

        const failure = linesMatching(fixture.lines, "ERROR");
        assert.equal(failure.length, 1);
        assert.match(failure[0], /step=6/);
        assert.match(failure[0], /ensure workspaces/);
        assert.match(failure[0], /workspace folder is not writable/);
        assert.equal(await exists(join(fixture.env.stateDir, "owner.lock")), false);
    });

    it("calls repair in step 7, after admission is restored and before work resumes", async () => {
        const fixture = await createFixture();
        const seen: string[] = [];
        const component: DaemonComponent = {
            name: "repairer",
            async checkModels(ctx) {
                const resume = ctx.host.resume.bind(ctx.host);
                ctx.host.resume = () => {
                    seen.push("resume");
                    resume();
                };
            },
            async repair(ctx) {
                seen.push(`repair: admission restored ${ctx.admission.state().capacity > 0}`);
                seen.push(`repair: phase ${daemon.phase()}`);
            },
            async start() {
                seen.push("start");
            },
        };
        const daemon = fixture.start({ components: [component] });

        await until("the daemon to become ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });

        assert.deepEqual(seen, ["repair: admission restored true", "repair: phase starting", "resume", "start"]);
        const stepLines = linesMatching(fixture.lines, "startup step").map((line) => /step=(\d)/.exec(line)?.[1]);
        assert.deepEqual(stepLines, ["1", "2", "3", "4", "5", "6", "7", "8"]);
    });

    it("names step 7 and settles with 1 when a component's repair fails", async () => {
        const fixture = await createFixture();
        const component: DaemonComponent = {
            name: "broken-repairer",
            async repair() {
                throw new Error("repair refused");
            },
        };
        const daemon = fixture.start({ components: [component] });

        assert.equal(await daemon.exited, 1);

        const failure = linesMatching(fixture.lines, "startup failed");
        assert.match(failure[0], /step=7/);
        assert.match(failure[0], /repair refused/);
    });

    it("names step 7, releases ownership and settles with 1 when recording the versions fails", async () => {
        const fixture = await createFixture();
        const storageSwitch = { isFailing: false };
        const component: DaemonComponent = {
            name: "storage-breaker",
            async ensureWorkspaces() {
                storageSwitch.isFailing = true;
            },
        };
        const daemon = fixture.start({
            components: [component],
            openStorage: async (database) => failingOnDemand(await SqliteStorage.open(database), storageSwitch),
        });

        assert.equal(await daemon.exited, 1);

        // pi-durable also reports the failed session itself, so only the daemon's own line is selected.
        const failure = linesMatching(fixture.lines, "startup failed");
        assert.equal(failure.length, 1);
        assert.match(failure[0], /step=7/);
        assert.match(failure[0], /restore admission and resume/);
        assert.match(failure[0], /storage commit refused/);
        assert.equal(await exists(join(fixture.env.stateDir, "owner.lock")), false);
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

describe("runDaemon job store", () => {
    const databaseFileOf = (fixture: Fixture) => join(fixture.env.stateDir, "the-intern.sqlite");

    async function readSchemaVersion(file: string): Promise<number | undefined> {
        const database = await openHostDatabase(file, { readOnly: true });
        try {
            const row = await database.get<{ version: number }>("SELECT version FROM intern_schema WHERE id = 1");
            return row?.version;
        } finally {
            await database.close();
        }
    }

    it("creates the job tables on a first start and gives the job store to the context", async () => {
        const fixture = await createFixture();
        let context: ServiceContext | undefined;
        const daemon = fixture.start({
            components: [
                {
                    name: "capture",
                    async start(ctx) {
                        context = ctx;
                    },
                },
            ],
        });
        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });

        assert.deepEqual((await context?.jobStore.listJobs({}))?.jobs, []);
        await daemon.stop();
        assert.equal(await readSchemaVersion(databaseFileOf(fixture)), JOB_SCHEMA_VERSION);
    });

    it("refuses a newer job schema at step 4, naming both versions, and leaves the file unchanged", async () => {
        const fixture = await createFixture();
        const file = databaseFileOf(fixture);
        const database = await openHostDatabase(file);
        await database.exec(
            "CREATE TABLE intern_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
        );
        await database.run("INSERT INTO intern_schema (id, version) VALUES (1, ?)", JOB_SCHEMA_VERSION + 1);
        await database.close();
        const before = await readFile(file);

        const daemon = fixture.start();

        assert.equal(await daemon.exited, 1);
        const failure = linesMatching(fixture.lines, "ERROR");
        assert.equal(failure.length, 1);
        assert.match(failure[0], /step=4/);
        assert.ok(failure[0].includes(`version ${JOB_SCHEMA_VERSION + 1}`));
        assert.ok(failure[0].includes(`version ${JOB_SCHEMA_VERSION} `));
        assert.ok((await readFile(file)).equals(before));
    });

    it("adds the job tables to a database that has only pi-durable's tables and keeps its conversations", async () => {
        const fixture = await createFixture();
        const seeding = await openHarnessHost({
            databaseFile: databaseFileOf(fixture),
            models: modelsFor(fakes[0]),
            harnessSettings: {},
            extensions: [],
            defaultCwd: process.cwd(),
            logger: createLogger({ stream: { write: () => true } }),
        });
        const conversationId = await seeding.createConversation({ agent: { model: fixture.modelId } });
        await seeding.close();
        assert.equal(await readSchemaVersion(databaseFileOf(fixture)).catch(() => undefined), undefined);

        let context: ServiceContext | undefined;
        const daemon = fixture.start({
            components: [
                {
                    name: "capture",
                    async start(ctx) {
                        context = ctx;
                    },
                },
            ],
        });
        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });

        const conversations = await context?.host.listConversations();
        assert.ok(conversations?.some((conversation) => conversation.id === conversationId));
        await daemon.stop();
        assert.equal(await readSchemaVersion(databaseFileOf(fixture)), JOB_SCHEMA_VERSION);
    });
});

describe("runDaemon with no default model", () => {
    const NO_MODEL_CASES = [
        { name: "a missing pi agent folder", prepare: (env: HermeticEnv) => rm(env.piAgentDir, { recursive: true }) },
        {
            name: "a settings.json that names no default model",
            prepare: (env: HermeticEnv) => writeFile(join(env.piAgentDir, "settings.json"), "{}"),
        },
    ];

    async function startWithoutDefault(prepare: (env: HermeticEnv) => Promise<void>): Promise<DaemonProcess> {
        const env = await createHermeticEnv();
        envs.push(env);
        await prepare(env);
        const child = startDaemon({ hermetic: env, realModels: true, networkListener: true });
        await child.ready;
        return child;
    }

    for (const { name, prepare } of NO_MODEL_CASES) {
        it(`reaches ready and answers on both listeners with the front desk seated with no model, given ${name}`, async () => {
            const child = await startWithoutDefault(prepare);
            const hermeticRoot = envs[envs.length - 1] as HermeticEnv;
            const transports = [
                nodeTransport({ socketPath: localSocketPath(hermeticRoot.runtimeDir) }),
                nodeTransport({ baseUrl: `http://127.0.0.1:${await child.networkPort()}` }),
            ];

            for (const transport of transports) {
                const client = createClient(transport);
                const daemonStatus = (await client.invoke("daemon.status", {})) as DaemonStatus;
                const desk = (await client.invoke("desk.get", {})) as { seat: { role: string; model: string | null } };
                assert.equal(daemonStatus.phase, "ready");
                assert.deepEqual([desk.seat.role, desk.seat.model], ["desk", null]);
            }
        });
    }

    it("exits non-zero naming step 5, the role and the value when a configured model does not resolve", async () => {
        const env = await createHermeticEnv();
        envs.push(env);
        await writeFile(join(env.configDir, "config.toml"), '[roles.triage]\nmodel = "nowhere/missing"\n');
        const child = startDaemon({ hermetic: env, realModels: true });

        const { code } = await child.exited;

        assert.notEqual(code, 0);
        assert.match(child.stderr(), /step=5/);
        assert.match(child.stderr(), /triage/);
        assert.match(child.stderr(), /nowhere\/missing/);
    });
});

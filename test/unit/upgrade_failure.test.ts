import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { CommandIo } from "../../src/cli/command_line.ts";
import { acquireOwnership, readOwnerLock } from "../../src/daemon/ownership.ts";
import { type StartupReport, writeStartupReport } from "../../src/daemon/startup_report.ts";
import { type InstanceDirs, resolveInstanceDirs } from "../../src/daemon/state_layout.ts";
import type { PlatformFacts } from "../../src/install/install_model.ts";
import { type OperationJournal, readJournal, type StepIo, writeJournal } from "../../src/install/operation_journal.ts";
import { type ProgramLayout, programLayout, readLink, switchLink } from "../../src/install/program_layout.ts";
import type { ReadyWaitResult } from "../../src/install/ready_wait.ts";
import type { ServiceCommandContext } from "../../src/install/service_commands.ts";
import {
    hold,
    type ServiceManager,
    type ServiceRecord,
    writeServiceRecord,
} from "../../src/install/service_manager.ts";
import { copyFor, readCopyInfo, takeCopy, upgradesDir } from "../../src/install/state_copy.ts";
import {
    resumeFreshStart,
    resumeSwitchBack,
    resumeUpgrade,
    runUpgrade,
    type UpgradeInput,
} from "../../src/install/upgrade.ts";

const LINUX: PlatformFacts = { platform: "linux", arch: "x64", hasGlibc: true, hasSystemd: true, uid: 1000 };
const NOW = new Date("2026-03-04T05:06:07.000Z");

let home: string;
let layout: ProgramLayout;
let dirs: InstanceDirs;
let record: ServiceRecord;

/** A previous version whose `bin/bob import` copies the database file it is given into the state directory. */
const FAKE_BOB = `#!/bin/sh
echo "$BOB_OWNER_LOCK_TOKEN" > "$3/import-token"
cp "$4" "$3/the-intern.sqlite"
`;

async function installFakeVersion(version: string): Promise<void> {
    await mkdir(join(layout.versionDir(version), "bin"), { recursive: true });
    await writeFile(join(layout.versionDir(version), "bin", "bob"), FAKE_BOB);
    await chmod(join(layout.versionDir(version), "bin", "bob"), 0o755);
}

function markerTables(file: string): string[] {
    const database = new DatabaseSync(file);
    try {
        return (
            database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
        ).map((row) => row.name);
    } finally {
        database.close();
    }
}

beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "upgrade-failure-"));
    layout = programLayout(home);
    dirs = resolveInstanceDirs({
        flags: {
            configDir: join(home, "inst", "config"),
            stateDir: join(home, "inst", "state"),
            dataDir: join(home, "inst", "data"),
            runtimeDir: join(home, "inst", "run"),
        },
        env: {},
        homeDir: home,
    });
    for (const dir of [dirs.configDir, dirs.stateDir, dirs.dataDir, dirs.runtimeDir]) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
    }
    const database = new DatabaseSync(dirs.databaseFile);
    database.exec("CREATE TABLE before_upgrade (id INTEGER)");
    database.close();
    await writeFile(dirs.configFile, "setting = 1\n");
    await mkdir(join(dirs.dataDir, "instructions"), { recursive: true });
    await writeFile(join(dirs.dataDir, "instructions", "a.md"), "old instructions");
    await installFakeVersion("1.0.0");
    await switchLink(layout, "current", "1.0.0");
    record = {
        format: 1,
        platform: "linux-x64",
        label: "the-intern.service",
        configDir: dirs.configDir,
        stateDir: dirs.stateDir,
        dataDir: dirs.dataDir,
        runtimeDir: dirs.runtimeDir,
        piAgentDir: join(home, "pi"),
        path: "/usr/bin",
        lingerTurnedOn: true,
    };
    await writeServiceRecord(layout, record);
});

afterEach(async () => {
    await rm(home, { recursive: true, force: true });
});

async function exists(path: string): Promise<boolean> {
    return stat(path).then(
        () => true,
        () => false,
    );
}

function report(overrides: Partial<StartupReport>): StartupReport {
    return {
        format: 1,
        version: "1.1.0",
        pid: 4242,
        serviceLabel: "the-intern.service",
        furthestStep: 2,
        failedStep: 2,
        failedStepName: "config",
        reason: "the web port is taken",
        unreadableDatabase: false,
        ready: false,
        ...overrides,
    };
}

type Outcome = { ready: boolean; report?: StartupReport };

/**
 * The new version starts first and fails as `newVersion` says, changing the configuration file and the internal folder
 * as a starting version may; every later wait finds `previousReady`.
 */
function setup(options: {
    newVersion: Outcome | "throws";
    isStdinTerminal?: boolean;
    previousReady?: boolean;
    /** Runs when the service manager is asked to stop; may throw to make the step fail. */
    onStop?: () => Promise<void>;
    /** Runs when the manager is asked to start the version `current` names; may throw. */
    onStartOld?: () => Promise<void>;
    /** Runs when the manager is asked to start the new version, 1.1.0; may throw, as a refused start does. */
    onStartNew?: () => Promise<void>;
    /** Makes the step hook throw once this step has been journaled, as a failing journal write would. */
    failAfterStep?: string;
}) {
    let err = "";
    const sink = (append: (text: string) => void) =>
        new Writable({
            write(chunk, _encoding, done) {
                append(String(chunk));
                done();
            },
        });
    const io = {
        stdout: sink(() => {}),
        stderr: sink((text) => {
            err += text;
        }),
        stdin: process.stdin,
        env: { PATH: "/usr/bin" },
        cwd: home,
        homeDir: home,
        isStdoutTerminal: false,
        isStdinTerminal: options.isStdinTerminal ?? false,
    } satisfies CommandIo;
    const events: string[] = [];
    /** What the journal and the hold file were when each start came. */
    const startedWith: string[] = [];
    let starts = 0;
    const manager: ServiceManager = {
        async register() {},
        async remove() {},
        async stop() {
            events.push("stop");
            await options.onStop?.();
        },
        async start() {
            starts += 1;
            events.push(`start ${await readLink(layout, "current")}`);
            startedWith.push(`journal ${await journalStep()}, held ${await exists(layout.holdFile)}`);
            if ((await readLink(layout, "current")) === "1.0.0") await options.onStartOld?.();
            if ((await readLink(layout, "current")) === "1.1.0") await options.onStartNew?.();
            if (starts === 1 && (await readLink(layout, "current")) === "1.1.0") {
                if (options.newVersion === "throws") await writeFile(join(dirs.stateDir, "startup.json"), "{broken");
                else if (options.newVersion.report !== undefined) {
                    await writeStartupReport(dirs.stateDir, options.newVersion.report);
                }
                await writeFile(dirs.configFile, "setting = 2\n");
                await writeFile(join(dirs.dataDir, "instructions", "a.md"), "new instructions");
                const database = new DatabaseSync(dirs.databaseFile);
                database.exec("CREATE TABLE after_upgrade (id INTEGER)");
                database.close();
            }
        },
        async state() {
            return { registered: true, startsAtBoot: true };
        },
        logCommand: () => "journalctl",
    };
    let waits = 0;
    const context: ServiceCommandContext = {
        io,
        layout,
        facts: LINUX,
        managerFor: () => manager,
        resumers: {
            upgrade: async (journal) => resumeUpgrade(context, journal, { now: () => NOW, stepIo }),
            "switch-back": async (journal) => resumeSwitchBack(context, journal, { now: () => NOW, stepIo }),
            "fresh-start": async (journal) => resumeFreshStart(context, journal, { now: () => NOW, stepIo }),
            rollback: async () => {},
        },
        waitForReady: async (): Promise<ReadyWaitResult> => {
            waits += 1;
            events.push("wait");
            if (waits > 1 || (await readLink(layout, "current")) === "1.0.0") {
                return options.previousReady === false
                    ? { ready: false, report: undefined }
                    : { ready: true, version: "1.0.0" };
            }
            if (options.newVersion === "throws") throw new Error("startup.json is corrupt");
            return options.newVersion.ready
                ? { ready: true, version: "1.1.0" }
                : { ready: false, report: options.newVersion.report };
        },
        readVersion: async () => null,
        versionTimeoutMs: 1000,
    };
    const recorded: string[] = [];
    const stepIo: StepIo = {
        env: Object.defineProperty({}, "BOB_INSTALL_TEST_STOP_AFTER", {
            get() {
                if (options.failAfterStep !== undefined && journalStepSync() === options.failAfterStep) {
                    throw new Error(`the journal write after ${options.failAfterStep} failed`);
                }
                return undefined;
            },
        }),
        writeError: (text) => recorded.push(text.trim()),
        waitForResume: async () => {},
    };
    const questions: { question: string; defaultYes: boolean }[] = [];
    const input = (answer: boolean | "never", overrides: Partial<UpgradeInput> = {}): UpgradeInput => ({
        context,
        version: undefined,
        yes: true,
        release: {
            latest: async () => "1.1.0",
            fetch: async (version) => {
                await installFakeVersion(version);
                return layout.versionDir(version);
            },
        },
        ask: async (question, defaultYes) => {
            questions.push({ question, defaultYes });
            if (answer === "never") throw new Error(`asked: ${question}`);
            return answer;
        },
        now: () => NOW,
        stepIo,
        ...overrides,
    });
    return { context, events, startedWith, err: () => err, questions, input, stepIo };
}

function journalStepSync(): string | null | undefined {
    try {
        return (JSON.parse(readFileSync(layout.journal, "utf8")) as OperationJournal).lastStep;
    } catch {
        return undefined;
    }
}

async function journalStep(): Promise<string> {
    return String((await readJournal(layout))?.lastStep ?? ((await exists(layout.journal)) ? "null" : "none"));
}

async function folders(): Promise<string[]> {
    return (await readdir(upgradesDir(dirs.stateDir))).sort();
}

async function expectPreviousVersionRestored(): Promise<void> {
    assert.equal(await readLink(layout, "current"), "1.0.0");
    assert.equal(await readFile(dirs.configFile, "utf8"), "setting = 1\n");
    assert.equal(await readFile(join(dirs.dataDir, "instructions", "a.md"), "utf8"), "old instructions");
    assert.equal(await exists(layout.versionDir("1.1.0")), false);
    assert.equal(await exists(layout.journal), false);
    assert.equal(await exists(layout.holdFile), false);
    assert.equal(await readOwnerLock(dirs.stateDir), undefined);
}

describe("bob upgrade when the new version fails for another reason", () => {
    it("switches back without asking, restores the files, removes the failed version and exits 1 naming the reason", async () => {
        const { err, events, questions, input } = setup({
            newVersion: { ready: false, report: report({ furthestStep: 2 }) },
        });

        const status = await runUpgrade(input("never"));

        assert.equal(status, 1);
        assert.match(err(), /the web port is taken/);
        assert.deepEqual(questions, []);
        assert.deepEqual(events, ["stop", "start 1.1.0", "wait", "stop", "start 1.0.0", "wait"]);
        await expectPreviousVersionRestored();
        assert.equal(await readLink(layout, "previous"), null);
    });

    it("leaves the database alone when the new version didn't get as far as opening it", async () => {
        const { input } = setup({ newVersion: { ready: false, report: report({ furthestStep: 3 }) } });

        await runUpgrade(input("never"));

        assert.ok(markerTables(dirs.databaseFile).includes("after_upgrade"));
        assert.equal(await exists(join(dirs.stateDir, "import-token")), false);
        assert.deepEqual(
            (await folders()).filter((name) => name.endsWith("failed-upgrade")),
            [],
        );
    });

    it("treats a missing startup report as a failure before the database", async () => {
        const { err, input } = setup({ newVersion: { ready: false, report: undefined } });

        assert.equal(await runUpgrade(input("never")), 1);
        assert.match(err(), /wrote no startup report/);
        await expectPreviousVersionRestored();
    });
});

describe("bob upgrade when the new version fails after opening the database", () => {
    it("sets the database aside and imports the copy with the previous version's import step", async () => {
        const { input } = setup({ newVersion: { ready: false, report: report({ furthestStep: 4 }) } });

        assert.equal(await runUpgrade(input("never")), 1);

        const aside = (await folders()).filter((name) => name.endsWith("-1.1.0-failed-upgrade"));
        assert.equal(aside.length, 1);
        assert.ok(
            markerTables(join(upgradesDir(dirs.stateDir), aside[0], "the-intern.sqlite")).includes("after_upgrade"),
        );
        const tables = markerTables(dirs.databaseFile);
        assert.ok(tables.includes("before_upgrade"));
        assert.equal(tables.includes("after_upgrade"), false);
        assert.match(await readFile(join(dirs.stateDir, "import-token"), "utf8"), /\S/);
        await expectPreviousVersionRestored();
    });

    it("assumes the database was opened when the startup report can't be read", async () => {
        const { err, input } = setup({ newVersion: "throws" });

        assert.equal(await runUpgrade(input("never")), 1);

        assert.match(err(), /startup\.json is corrupt/);
        assert.equal(markerTables(dirs.databaseFile).includes("after_upgrade"), false);
        await expectPreviousVersionRestored();
    });
});

describe("the links and copies after a switch-back", () => {
    it("names the version previous named before and keeps every copy, the earlier upgrade's among them", async () => {
        await installFakeVersion("0.9.0");
        await switchLink(layout, "previous", "0.9.0");
        const earlier = await takeCopy(dirs, "0.9.0", "1.0.0", new Date("2026-01-01T00:00:00.000Z"));
        const { input } = setup({ newVersion: { ready: false, report: report({ furthestStep: 4 }) } });

        assert.equal(await runUpgrade(input("never")), 1);

        assert.equal(await readLink(layout, "previous"), "0.9.0");
        assert.equal(await readLink(layout, "current"), "1.0.0");
        const names = await folders();
        assert.ok(names.includes(earlier));
        assert.ok(names.some((name) => name.endsWith("-1.0.0-to-1.1.0")));
        assert.equal(await copyFor(dirs, "0.9.0", "1.0.0"), earlier);
    });
});

describe("bob upgrade when the database is unreadable", () => {
    const unreadable = report({ furthestStep: 4, unreadableDatabase: true, reason: "the job schema is newer" });

    it("says so and asks Switch back to 1.0.0 with yes the default, then switches back on yes", async () => {
        const { err, questions, input } = setup({
            newVersion: { ready: false, report: unreadable },
            isStdinTerminal: true,
        });

        assert.equal(await runUpgrade(input(true)), 1);

        assert.deepEqual(questions, [{ question: "Switch back to 1.0.0?", defaultYes: true }]);
        assert.match(err(), /the job schema is newer/);
        await expectPreviousVersionRestored();
    });

    it("switches back without asking when standard input isn't a terminal", async () => {
        const { questions, input } = setup({ newVersion: { ready: false, report: unreadable } });

        assert.equal(await runUpgrade(input("never")), 1);

        assert.deepEqual(questions, []);
        await expectPreviousVersionRestored();
    });

    it("starts the new version on a new database and keeps the copy and the set-aside database on no", async () => {
        const { err, events, input } = setup({
            newVersion: { ready: false, report: unreadable },
            isStdinTerminal: true,
        });

        assert.equal(await runUpgrade(input(false)), 0);

        assert.equal(await readLink(layout, "current"), "1.1.0");
        assert.equal(await readLink(layout, "previous"), "1.0.0");
        assert.equal(await readFile(dirs.configFile, "utf8"), "setting = 2\n");
        assert.equal(await readFile(join(dirs.dataDir, "instructions", "a.md"), "utf8"), "new instructions");
        assert.equal(await exists(dirs.databaseFile), false);
        const names = await folders();
        const aside = names.find((name) => name.endsWith("-1.1.0-unreadable")) as string;
        const copy = names.find((name) => name.endsWith("-1.0.0-to-1.1.0")) as string;
        assert.ok(aside && copy);
        assert.equal((await readCopyInfo(dirs, copy)).kept, true);
        assert.ok(err().includes(join(upgradesDir(dirs.stateDir), aside)));
        assert.ok(err().includes(join(upgradesDir(dirs.stateDir), copy)));
        assert.deepEqual(events, ["stop", "start 1.1.0", "wait", "stop", "start 1.1.0", "wait"]);
        assert.equal(await exists(layout.journal), false);
        assert.equal(await exists(layout.holdFile), false);
    });

    it("exits 1 when the new version isn't ready after the fresh start", async () => {
        const { input } = setup({
            newVersion: { ready: false, report: unreadable },
            isStdinTerminal: true,
            previousReady: false,
        });

        assert.equal(await runUpgrade(input(false)), 1);
        assert.equal((await readJournal(layout))?.operation, "fresh-start");
    });
});

describe("bob upgrade when the previous version isn't ready after the switch-back", () => {
    it("exits 1 and leaves the switch-back's journal for the next command", async () => {
        const { err, input } = setup({
            newVersion: { ready: false, report: report({}) },
            previousReady: false,
        });

        assert.equal(await runUpgrade(input("never")), 1);

        assert.match(err(), /isn't ready/);
        const journal = await readJournal(layout);
        assert.equal(journal?.operation, "switch-back");
        assert.equal(journal?.lastStep, "released");
    });
});

function cutOff(operation: OperationJournal["operation"], lastStep: string, copyName: string): OperationJournal {
    return {
        format: 1,
        operation,
        from: "1.0.0",
        to: "1.1.0",
        copyName,
        setAsideName: null,
        currentBefore: "1.0.0",
        previousBefore: null,
        lastStep,
    };
}

describe("resuming a switch-back or a fresh start", () => {
    it("continues a switch-back from the step after lastStep", async () => {
        const { context, events, stepIo } = setup({ newVersion: { ready: true } });
        const copy = await takeCopy(dirs, "1.0.0", "1.1.0", NOW);
        await installFakeVersion("1.1.0");
        await switchLink(layout, "previous", "1.0.0");
        await switchLink(layout, "current", "1.1.0");
        await hold(layout);
        const journal = cutOff("switch-back", "owned", copy);
        await writeJournal(layout, journal);
        await writeFile(dirs.configFile, "setting = 2\n");

        await assert.rejects(resumeSwitchBack(context, journal, { now: () => NOW, stepIo }), /switched back/i);

        assert.deepEqual(events, ["start 1.0.0", "wait"]);
        assert.equal(await readLink(layout, "current"), "1.0.0");
        assert.equal(await readLink(layout, "previous"), null);
        assert.equal(await readFile(dirs.configFile, "utf8"), "setting = 1\n");
        assert.equal(await exists(layout.versionDir("1.1.0")), false);
        assert.equal(await exists(layout.journal), false);
    });

    it("finishes only the removal when the cut-off came after ready", async () => {
        const { context, events, stepIo } = setup({ newVersion: { ready: true } });
        const copy = await takeCopy(dirs, "1.0.0", "1.1.0", NOW);
        await installFakeVersion("1.1.0");
        const journal = cutOff("switch-back", "ready", copy);
        await writeJournal(layout, journal);

        await assert.rejects(resumeSwitchBack(context, journal, { now: () => NOW, stepIo }), /switched back/i);

        assert.deepEqual(events, []);
        assert.equal(await exists(layout.versionDir("1.1.0")), false);
        assert.equal(await exists(layout.journal), false);
    });

    it("continues a fresh start from the step after lastStep", async () => {
        const { context, err, events, stepIo } = setup({ newVersion: { ready: true } });
        const copy = await takeCopy(dirs, "1.0.0", "1.1.0", NOW);
        await installFakeVersion("1.1.0");
        await switchLink(layout, "previous", "1.0.0");
        await switchLink(layout, "current", "1.1.0");
        await hold(layout);
        const journal = { ...cutOff("fresh-start", "set-aside", copy), setAsideName: "the-aside" };
        await writeJournal(layout, journal);

        await resumeFreshStart(context, journal, { now: () => NOW, stepIo });

        assert.deepEqual(events, ["start 1.1.0", "wait"]);
        assert.equal((await readCopyInfo(dirs, copy)).kept, true);
        assert.ok(err().includes(join(upgradesDir(dirs.stateDir), "the-aside")));
        assert.equal(await exists(layout.journal), false);
    });
});

function cutOffUpgrade(lastStep: string | null): OperationJournal {
    return { ...cutOff("upgrade", "", ""), copyName: null, lastStep };
}

const CAUSE_OF_COPY = /file is not a database/;

/** The database file is not a database, so the copy step fails as it does on a full disk. */
async function breakTheDatabase(): Promise<void> {
    await writeFile(dirs.databaseFile, "this is not a database");
}

async function expectOldVersionRunning(startedWith: string[]): Promise<void> {
    assert.equal(await readLink(layout, "current"), "1.0.0");
    assert.equal(await exists(layout.holdFile), false);
    assert.equal(await exists(layout.journal), false);
    assert.equal(await readOwnerLock(dirs.stateDir), undefined);
    assert.equal(await exists(layout.versionDir("1.1.0")), false);
    assert.deepEqual(startedWith, ["journal null, held false"]);
    const leftovers = (await exists(upgradesDir(dirs.stateDir))) ? await folders() : [];
    assert.deepEqual(
        leftovers.filter((name) => name.startsWith(".")),
        [],
    );
}

describe("bob upgrade when a step fails before the switch (S-010 REQ-006, REQ-007)", () => {
    it("starts the old version again, leaves nothing behind and says what failed when the copy fails", async () => {
        const earlier = await takeCopy(dirs, "0.8.0", "1.0.0", new Date("2026-01-01T00:00:00.000Z"));
        await breakTheDatabase();
        const { err, events, startedWith, input } = setup({ newVersion: { ready: true } });

        assert.equal(await runUpgrade(input("never")), 1);

        assert.match(err(), CAUSE_OF_COPY);
        assert.match(err(), /"copied"/);
        assert.match(err(), /Version 1\.0\.0 is running again/);
        assert.deepEqual(events, ["stop", "start 1.0.0", "wait"]);
        await expectOldVersionRunning(startedWith);
        assert.deepEqual(await folders(), [earlier]);
    });

    it("removes the startup report only when the service was stopped", async () => {
        await writeStartupReport(dirs.stateDir, report({ ready: true }));
        await breakTheDatabase();
        const { input } = setup({ newVersion: { ready: true } });
        await runUpgrade(input("never"));
        assert.equal(await exists(join(dirs.stateDir, "startup.json")), false);

        await writeStartupReport(dirs.stateDir, report({ ready: true }));
        const refused = setup({
            newVersion: { ready: true },
            onStop: async () => {
                throw new Error("the supervisor refused to stop");
            },
        });
        assert.equal(await runUpgrade(refused.input("never")), 1);
        assert.match(refused.err(), /refused to stop/);
        assert.equal(await exists(join(dirs.stateDir, "startup.json")), true);
        assert.deepEqual(refused.events, ["stop", "start 1.0.0", "wait"]);
    });

    it("starts the old version again when the owner lock can't be taken", async () => {
        let foreign: Awaited<ReturnType<typeof acquireOwnership>> | undefined;
        const { err, events, startedWith, input } = setup({
            newVersion: { ready: true },
            onStop: async () => {
                foreign = await acquireOwnership(dirs.stateDir);
            },
        });

        try {
            assert.equal(await runUpgrade(input("never")), 1);
        } finally {
            await foreign?.release();
        }

        assert.match(err(), /"owned"/);
        assert.deepEqual(events, ["stop", "start 1.0.0", "wait"]);
        await expectOldVersionRunning(startedWith);
    });

    it("starts the old version again when the journal write after the hold fails", async () => {
        const { err, events, startedWith, input } = setup({ newVersion: { ready: true }, failAfterStep: "held" });

        assert.equal(await runUpgrade(input("never")), 1);

        assert.match(err(), /"held"/);
        assert.deepEqual(events, ["start 1.0.0", "wait"]);
        await expectOldVersionRunning(startedWith);
    });

    it("sets previous back when the second link change of the switch fails", async () => {
        await installFakeVersion("0.9.0");
        await switchLink(layout, "previous", "0.9.0");
        const { err, startedWith, input } = setup({
            newVersion: { ready: true },
            onStop: async () => {
                const blocker = join(layout.root, `.link-${process.pid}-current`);
                await mkdir(blocker);
                await writeFile(join(blocker, "x"), "");
            },
        });

        assert.equal(await runUpgrade(input("never")), 1);

        assert.match(err(), /"switched"/);
        assert.equal(await readLink(layout, "previous"), "0.9.0");
        await expectOldVersionRunning(startedWith);
    });

    it("exits 1 with the cause, the restart failure and the log command when the old version isn't ready", async () => {
        await breakTheDatabase();
        const { err, events, input } = setup({ newVersion: { ready: true }, previousReady: false });

        assert.equal(await runUpgrade(input("never")), 1);

        assert.match(err(), CAUSE_OF_COPY);
        assert.match(err(), /it wrote no startup report/);
        assert.match(err(), /journalctl/);
        assert.deepEqual(events, ["stop", "start 1.0.0", "wait"]);
        assert.equal(await exists(layout.holdFile), false);
        assert.equal(await exists(layout.journal), false);
    });

    it("still restarts when the journal can't be rewritten", async () => {
        await breakTheDatabase();
        const { events, input } = setup({
            newVersion: { ready: true },
            onStop: async () => {
                await mkdir(`${layout.journal}.${process.pid}.tmp`);
            },
        });

        assert.equal(await runUpgrade(input("never")), 1);

        assert.deepEqual(events, ["stop", "start 1.0.0", "wait"]);
        assert.equal(await exists(layout.holdFile), false);
        assert.equal(await exists(layout.journal), false);
    });

    it("keeps the journal and says the service is stopped when the hold file can't be removed", async () => {
        await breakTheDatabase();
        const { err, events, input } = setup({
            newVersion: { ready: true },
            onStop: async () => {
                await rm(layout.holdFile);
                await mkdir(layout.holdFile);
                await writeFile(join(layout.holdFile, "x"), "");
            },
        });

        assert.equal(await runUpgrade(input("never")), 1);

        assert.match(err(), CAUSE_OF_COPY);
        assert.match(err(), /stopped/);
        assert.match(err(), /next installation command/);
        assert.deepEqual(events, ["stop"]);
        assert.equal((await readJournal(layout))?.lastStep, null);
    });

    it("still restarts, keeping the journal and the new version, when previous can't be set back", async () => {
        await installFakeVersion("0.9.0");
        await switchLink(layout, "previous", "0.9.0");
        const { err, events, input } = setup({
            newVersion: { ready: true },
            onStop: async () => {
                const blocker = join(layout.root, `.link-${process.pid}-previous`);
                await mkdir(blocker);
                await writeFile(join(blocker, "x"), "");
            },
        });

        assert.equal(await runUpgrade(input("never")), 1);

        assert.match(err(), /"switched"/);
        assert.match(err(), /previous/);
        assert.deepEqual(events, ["stop", "start 1.0.0", "wait"]);
        assert.equal(await readLink(layout, "current"), "1.0.0");
        assert.equal((await readJournal(layout))?.operation, "upgrade");
        assert.equal(await exists(layout.versionDir("1.1.0")), true);
    });

    it("recovers a resumed upgrade that fails again when the owner lock can't be taken", async () => {
        await installFakeVersion("1.1.0");
        await hold(layout);
        await writeJournal(layout, cutOffUpgrade("owned"));
        const foreign = await acquireOwnership(dirs.stateDir);
        const { err, events, startedWith, input } = setup({ newVersion: { ready: true } });

        try {
            assert.equal(await runUpgrade(input("never", { version: "1.1.0" })), 1);
        } finally {
            await foreign.release();
        }

        assert.match(err(), /Version 1\.0\.0 is running again/);
        assert.deepEqual(events, ["start 1.0.0", "wait"]);
        await expectOldVersionRunning(startedWith);
    });

    it("stops the daemon the killed run started, then finishes the resume, after a kill between the start and the journal", async () => {
        await installFakeVersion("1.1.0");
        await switchLink(layout, "previous", "1.0.0");
        await switchLink(layout, "current", "1.1.0");
        const copy = await takeCopy(dirs, "1.0.0", "1.1.0", NOW);
        await writeJournal(layout, { ...cutOffUpgrade("switched"), copyName: copy });
        const daemon = await acquireOwnership(dirs.stateDir);
        const { events, input } = setup({ newVersion: { ready: true }, onStop: () => daemon.release() });

        try {
            assert.equal(await runUpgrade(input("never", { version: "1.1.0" })), 0);
        } finally {
            await daemon.release();
        }

        assert.deepEqual(events, ["stop", "start 1.1.0", "wait"]);
        assert.equal(await readLink(layout, "current"), "1.1.0");
        assert.equal(await exists(layout.journal), false);
        assert.equal(await exists(layout.holdFile), false);
        assert.equal(await readOwnerLock(dirs.stateDir), undefined);
    });

    it("still refuses a resume whose owner lock is held while the hold file exists", async () => {
        await installFakeVersion("1.1.0");
        await switchLink(layout, "previous", "1.0.0");
        await switchLink(layout, "current", "1.1.0");
        const copy = await takeCopy(dirs, "1.0.0", "1.1.0", NOW);
        await hold(layout);
        await writeJournal(layout, { ...cutOffUpgrade("switched"), copyName: copy });
        const foreign = await acquireOwnership(dirs.stateDir);
        const { err, events, input } = setup({ newVersion: { ready: true } });

        try {
            assert.equal(await runUpgrade(input("never", { version: "1.1.0" })), 1);
        } finally {
            await foreign.release();
        }

        assert.match(err(), /owned by a running daemon/);
        assert.deepEqual(events, []);
    });

    it("lets the next bob upgrade resume from the hold after a kill that came once the hold file was removed", async () => {
        await installFakeVersion("1.1.0");
        await writeJournal(layout, cutOffUpgrade(null));
        const { events, input } = setup({ newVersion: { ready: true } });

        assert.equal(await runUpgrade(input("never", { version: "1.1.0" })), 0);

        assert.deepEqual(events, ["stop", "start 1.1.0", "wait"]);
        assert.equal(await readLink(layout, "current"), "1.1.0");
        assert.equal(await exists(layout.journal), false);
    });
});

async function refuseToStart(): Promise<void> {
    throw new Error("the supervisor refused to start");
}

describe("bob upgrade when the service can't be started after the switch (S-010 REQ-007)", () => {
    async function expectSwitchedBack(events: string[], err: string, previousBefore: string | null): Promise<void> {
        assert.match(err, /Version 1\.1\.0 didn't become ready: the supervisor refused to start\./);
        assert.match(err, /Switched back to version 1\.0\.0\./);
        assert.deepEqual(events, ["stop", "start 1.1.0", "stop", "start 1.0.0", "wait"]);
        await expectPreviousVersionRestored();
        assert.equal(await readLink(layout, "previous"), previousBefore);
        assert.equal((await folders()).length, 1);
    }

    it("switches back, restores the files and exits 1 naming the refused start (AC-007)", async () => {
        const { err, events, input } = setup({ newVersion: { ready: true }, onStartNew: refuseToStart });

        assert.equal(await runUpgrade(input("never")), 1);

        await expectSwitchedBack(events, err(), null);
    });

    it("switches back a resumed upgrade whose start is refused (AC-007)", async () => {
        await installFakeVersion("1.1.0");
        await switchLink(layout, "previous", "1.0.0");
        await switchLink(layout, "current", "1.1.0");
        const copy = await takeCopy(dirs, "1.0.0", "1.1.0", NOW);
        await hold(layout);
        await writeJournal(layout, { ...cutOffUpgrade("switched"), copyName: copy });
        const { err, events, input } = setup({ newVersion: { ready: true }, onStartNew: refuseToStart });

        assert.equal(await runUpgrade(input("never", { version: "1.1.0" })), 1);

        assert.match(err(), /Switched back to version 1\.0\.0\./);
        assert.deepEqual(events, ["stop", "start 1.1.0", "stop", "start 1.0.0", "wait"]);
        await expectPreviousVersionRestored();
    });

    it("exits 1 and leaves the switch-back's journal when the old version's start is refused too", async () => {
        const { err, events, input } = setup({
            newVersion: { ready: true },
            onStartNew: refuseToStart,
            onStartOld: refuseToStart,
        });

        assert.equal(await runUpgrade(input("never")), 1);

        assert.match(err(), /the supervisor refused to start/);
        assert.deepEqual(events, ["stop", "start 1.1.0", "stop", "start 1.0.0"]);
        const journal = await readJournal(layout);
        assert.equal(journal?.operation, "switch-back");
        assert.equal(journal?.lastStep, "restored");
        assert.equal(await readOwnerLock(dirs.stateDir), undefined);
    });
});

describe("bob upgrade when there is too little free space", () => {
    async function databaseBytes(): Promise<number> {
        return (await stat(dirs.databaseFile)).size;
    }

    it("refuses before the service is stopped, naming the bytes needed and free, and removes what it downloaded", async () => {
        const { err, events, input } = setup({ newVersion: { ready: true } });
        const needed = await databaseBytes();

        assert.equal(await runUpgrade(input("never", { readFreeSpace: async () => needed - 1 })), 1);

        assert.match(err(), new RegExp(`${needed} bytes`));
        assert.match(err(), new RegExp(`${needed - 1} are free`));
        assert.deepEqual(events, []);
        assert.equal(await exists(layout.holdFile), false);
        assert.equal(await exists(layout.journal), false);
        assert.equal(await exists(layout.versionDir("1.1.0")), false);
        assert.equal(await readLink(layout, "current"), "1.0.0");
    });

    it("goes on when exactly the bytes to write are free, with no margin", async () => {
        const { input } = setup({ newVersion: { ready: true } });
        const needed = await databaseBytes();

        assert.equal(await runUpgrade(input("never", { readFreeSpace: async () => needed })), 0);
    });

    it("counts the write-ahead log among the bytes to write", async () => {
        await writeFile(`${dirs.databaseFile}-wal`, "x".repeat(100));
        const { input } = setup({ newVersion: { ready: true } });
        const needed = (await databaseBytes()) + 100;

        assert.equal(await runUpgrade(input("never", { readFreeSpace: async () => needed - 1 })), 1);
    });

    it("goes on when the free space can't be read", async () => {
        const { input } = setup({ newVersion: { ready: true } });
        const unreadable = async (): Promise<number> => {
            throw new Error("statfs is not available");
        };

        assert.equal(await runUpgrade(input("never", { readFreeSpace: unreadable })), 0);
    });
});

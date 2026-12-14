import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { CommandIo } from "../../src/cli/command_line.ts";
import { acquireInstallLock } from "../../src/daemon/ownership.ts";
import type { PlatformFacts } from "../../src/install/install_model.ts";
import { type OperationJournal, type Resumers, writeJournal } from "../../src/install/operation_journal.ts";
import { type ProgramLayout, programLayout, readLink, switchLink } from "../../src/install/program_layout.ts";
import type { ReadyWaitResult } from "../../src/install/ready_wait.ts";
import {
    runServiceInstall,
    runServiceRemove,
    runServiceStatus,
    type ServiceCommandContext,
    serviceManagerFor,
    withInstallLock,
} from "../../src/install/service_commands.ts";
import {
    hold,
    readServiceRecord,
    type ServiceManager,
    type ServiceRecord,
    ServiceRefusedError,
    type ServiceState,
    writeServiceRecord,
} from "../../src/install/service_manager.ts";
import { scaled } from "../support/time_scale.ts";

const LINUX: PlatformFacts = { platform: "linux", arch: "x64", hasGlibc: true, hasSystemd: true, uid: 1000 };
const LOG_COMMAND = "journalctl --user -u the-intern.service";

let home: string;
let layout: ProgramLayout;

beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "service-commands-"));
    layout = programLayout(home);
    await mkdir(layout.root, { recursive: true });
});

afterEach(async () => {
    await rm(home, { recursive: true, force: true });
});

function capture() {
    let out = "";
    let err = "";
    const sink = (append: (text: string) => void) =>
        new Writable({
            write(chunk, _encoding, done) {
                append(String(chunk));
                done();
            },
        });
    const io = {
        stdout: sink((text) => {
            out += text;
        }),
        stderr: sink((text) => {
            err += text;
        }),
        stdin: process.stdin,
        env: { PATH: "/usr/bin:/bin", XDG_STATE_HOME: join(home, "xdg-state"), PI_CODING_AGENT_DIR: join(home, "pi") },
        cwd: home,
        homeDir: home,
        isStdoutTerminal: false,
        isStdinTerminal: false,
    } satisfies CommandIo;
    return { io, out: () => out, err: () => err };
}

type FakeManager = ServiceManager & {
    calls: string[];
    registered: ServiceRecord[];
    setState(state: ServiceState): void;
    failRegister?: string;
};

function fakeManager(): FakeManager {
    let state: ServiceState = { registered: false, startsAtBoot: false };
    const manager: FakeManager = {
        calls: [],
        registered: [],
        setState(next) {
            state = next;
        },
        async register(record) {
            manager.calls.push("register");
            manager.registered.push({ ...record });
            if (manager.failRegister !== undefined) throw new ServiceRefusedError(manager.failRegister);
            record.lingerTurnedOn = true;
            state = { registered: true, startsAtBoot: true };
        },
        async remove() {
            manager.calls.push("remove");
            state = { registered: false, startsAtBoot: false };
        },
        async stop() {
            manager.calls.push("stop");
        },
        async start() {
            manager.calls.push("start");
        },
        async state() {
            return state;
        },
        logCommand: () => LOG_COMMAND,
    };
    return manager;
}

const NO_RESUMERS: Resumers = {
    upgrade: async () => {},
    "switch-back": async () => {},
    "fresh-start": async () => {},
    rollback: async () => {},
};

function setup(overrides: Partial<ServiceCommandContext> = {}) {
    const io = capture();
    const manager = fakeManager();
    const context: ServiceCommandContext = {
        io: io.io,
        layout,
        facts: LINUX,
        managerFor: () => manager,
        resumers: NO_RESUMERS,
        waitForReady: async (): Promise<ReadyWaitResult> => ({ ready: true, version: "1.2.0" }),
        readVersion: async () => "1.2.0",
        versionTimeoutMs: scaled(1000),
        ...overrides,
    };
    return { context, manager, io };
}

function recordOf(overrides: Partial<ServiceRecord> = {}): ServiceRecord {
    return {
        format: 1,
        platform: "linux-x64",
        label: "the-intern.service",
        configDir: "/r/config",
        stateDir: "/r/state",
        dataDir: "/r/data",
        runtimeDir: "/r/run",
        piAgentDir: "/r/pi",
        path: "/usr/bin",
        lingerTurnedOn: true,
        ...overrides,
    };
}

async function exists(path: string): Promise<boolean> {
    return stat(path).then(
        () => true,
        () => false,
    );
}

describe("bob service status", () => {
    it("prints the contract's object with nulls and exit 0 when nothing is registered", async () => {
        const { context, io } = setup();

        const status = await runServiceStatus(context, { json: true });

        assert.equal(status, 0);
        assert.deepEqual(JSON.parse(io.out()), {
            registered: false,
            startsAtBoot: false,
            running: false,
            version: null,
            configDir: null,
            stateDir: null,
            dataDir: null,
            runtimeDir: null,
            piAgentDir: null,
            piAgentDirOwn: null,
        });
    });

    it("prints the running daemon's version and the record's directories when registered", async () => {
        const { context, manager, io } = setup();
        await writeServiceRecord(layout, recordOf());
        manager.setState({ registered: true, startsAtBoot: true });

        const status = await runServiceStatus(context, { json: true });

        assert.equal(status, 0);
        assert.deepEqual(JSON.parse(io.out()), {
            registered: true,
            startsAtBoot: true,
            running: true,
            version: "1.2.0",
            configDir: "/r/config",
            stateDir: "/r/state",
            dataDir: "/r/data",
            runtimeDir: "/r/run",
            piAgentDir: "/r/pi",
            piAgentDirOwn: false,
        });
    });

    it("gives piAgentDirOwn true when the record's pi agent folder is its state directory's pi-agent folder (AC-3)", async () => {
        const { context, manager, io } = setup();
        await writeServiceRecord(layout, recordOf({ piAgentDir: "/r/state/pi-agent" }));
        manager.setState({ registered: true, startsAtBoot: true });

        await runServiceStatus(context, { json: true });

        assert.equal(JSON.parse(io.out()).piAgentDirOwn, true);
    });

    it("says in the text whether the pi agent folder is the own one or an external one (AC-3)", async () => {
        const own = setup();
        await writeServiceRecord(layout, recordOf({ piAgentDir: "/r/state/pi-agent" }));
        own.manager.setState({ registered: true, startsAtBoot: true });
        await runServiceStatus(own.context, { json: false });
        assert.match(own.io.out(), /^Pi agent folder: \/r\/state\/pi-agent \(own\)$/m);

        const external = setup();
        await writeServiceRecord(layout, recordOf());
        external.manager.setState({ registered: true, startsAtBoot: true });
        await runServiceStatus(external.context, { json: false });
        assert.match(external.io.out(), /^Pi agent folder: \/r\/pi \(external\)$/m);
    });

    it("reports a registered service whose daemon doesn't answer as not running", async () => {
        const { context, manager, io } = setup({ readVersion: async () => null });
        await writeServiceRecord(layout, recordOf());
        manager.setState({ registered: true, startsAtBoot: true });

        const status = await runServiceStatus(context, { json: true });

        assert.equal(status, 0);
        const printed = JSON.parse(io.out());
        assert.equal(printed.running, false);
        assert.equal(printed.version, null);
    });

    it("ends with exit 0 and not running when the daemon accepts the call and never answers", async () => {
        const { context, manager, io } = setup({
            readVersion: () => new Promise(() => {}),
            versionTimeoutMs: scaled(50),
        });
        await writeServiceRecord(layout, recordOf());
        manager.setState({ registered: true, startsAtBoot: true });

        const status = await runServiceStatus(context, { json: true });

        assert.equal(status, 0);
        assert.equal(JSON.parse(io.out()).running, false);
    });

    it("names the current and previous versions, a hold and a cut-off operation in the text form", async () => {
        const { context, manager, io } = setup();
        await writeServiceRecord(layout, recordOf());
        manager.setState({ registered: true, startsAtBoot: true });
        await switchLink(layout, "current", "1.2.0");
        await switchLink(layout, "previous", "1.1.0");
        await hold(layout);
        const journal: OperationJournal = {
            format: 1,
            operation: "upgrade",
            from: "1.1.0",
            to: "1.2.0",
            copyName: null,
            setAsideName: null,
            currentBefore: "1.1.0",
            previousBefore: null,
            lastStep: "copied",
        };
        await writeJournal(layout, journal);

        const status = await runServiceStatus(context, { json: false });

        assert.equal(status, 0);
        assert.match(io.out(), /Current version: 1\.2\.0/);
        assert.match(io.out(), /Previous version: 1\.1\.0/);
        assert.match(io.out(), /Held: yes/);
        assert.match(io.out(), /upgrade from 1\.1\.0 to 1\.2\.0 was cut off after copied/);
        assert.match(io.out(), /Running: yes \(version 1\.2\.0\)/);
    });

    it("exits 0 with the unregistered object and the reason on standard error when service.json is unreadable", async () => {
        const { context, io } = setup();
        await writeFile(layout.serviceRecord, "not json");

        const status = await runServiceStatus(context, { json: true });

        assert.equal(status, 0);
        assert.equal(JSON.parse(io.out()).registered, false);
        assert.match(io.err(), /service\.json/);
    });

    it("exits 0 and prints the object when the supervisor refuses the state query", async () => {
        const manager = fakeManager();
        manager.state = async () => {
            throw new ServiceRefusedError("systemctl --user can't reach the user manager");
        };
        const { context, io } = setup({ managerFor: () => manager });
        await writeServiceRecord(layout, recordOf());

        const status = await runServiceStatus(context, { json: true });

        assert.equal(status, 0);
        assert.equal(JSON.parse(io.out()).registered, false);
        assert.match(io.err(), /user manager/);
    });

    it("exits 0 and still prints the text form when operation.json is unreadable", async () => {
        const { context, io } = setup();
        await writeFile(layout.journal, "not json");

        const status = await runServiceStatus(context, { json: false });

        assert.equal(status, 0);
        assert.match(io.out(), /Registered: no/);
        assert.match(io.err(), /operation\.json/);
    });

    it("exits 0 and still prints the text form when the current link names something other than a version folder", async () => {
        const { context, io } = setup();
        await symlink("elsewhere", layout.current);

        const status = await runServiceStatus(context, { json: false });

        assert.equal(status, 0);
        assert.match(io.out(), /Current version: unreadable/);
        assert.match(io.out(), /Held: no/);
        assert.match(io.err(), /the link names elsewhere/);
    });

    it("exits 0 and still prints the text form when the previous link names something other than a version folder", async () => {
        const { context, io } = setup();
        await symlink(join("versions", "not-a-version"), layout.previous);

        const status = await runServiceStatus(context, { json: false });

        assert.equal(status, 0);
        assert.match(io.out(), /Previous version: unreadable/);
        assert.match(io.err(), /not-a-version/);
    });

    it("exits 0 and still prints the text form when current is a plain file, not a link", async () => {
        const { context, io } = setup();
        await writeFile(layout.current, "");

        const status = await runServiceStatus(context, { json: false });

        assert.equal(status, 0);
        assert.match(io.out(), /Current version: unreadable/);
        assert.match(io.err(), /current/);
    });

    /** Ways a file `status` reads can fail other than being absent or not a record: each gives a different errno. */
    const FILE_FAULTS: { kind: string; make: (path: string) => Promise<void> }[] = [
        { kind: "EISDIR (a directory)", make: (path) => mkdir(path) },
        {
            kind: "EACCES (no read permission)",
            make: async (path) => {
                await writeFile(path, "{}");
                await chmod(path, 0o000);
            },
        },
        {
            kind: "ENOTDIR (a link through a plain file)",
            make: async (path) => {
                await writeFile(join(home, "plain"), "");
                await symlink(join(home, "plain", "inside"), path);
            },
        },
        { kind: "ELOOP (a link to itself)", make: (path) => symlink(path, path) },
    ];

    for (const fault of FILE_FAULTS) {
        it(`exits 0 with the contract's object and a warning when service.json fails with ${fault.kind}`, async () => {
            const { context, io } = setup();
            await fault.make(layout.serviceRecord);

            const status = await runServiceStatus(context, { json: true });

            assert.equal(status, 0);
            assert.equal(JSON.parse(io.out()).registered, false);
            assert.match(io.err(), /Warning: .*service\.json/);
        });

        it(`exits 0 with the text form and a warning when service.json fails with ${fault.kind}`, async () => {
            const { context, io } = setup();
            await fault.make(layout.serviceRecord);

            const status = await runServiceStatus(context, { json: false });

            assert.equal(status, 0);
            assert.match(io.out(), /Registered: no/);
            assert.match(io.err(), /Warning: .*service\.json/);
        });

        it(`exits 0 with the text form and a warning when operation.json fails with ${fault.kind}`, async () => {
            const { context, io } = setup();
            await fault.make(layout.journal);

            const status = await runServiceStatus(context, { json: false });

            assert.equal(status, 0);
            assert.match(io.out(), /Held: no/);
            assert.match(io.err(), /Warning: .*operation\.json/);
        });
    }

    for (const which of ["current", "previous"] as const) {
        it(`exits 0 with the text form and a warning when ${which} is a directory`, async () => {
            const { context, io } = setup();
            await mkdir(layout[which]);

            const status = await runServiceStatus(context, { json: false });

            assert.equal(status, 0);
            assert.match(io.out(), new RegExp(`${which === "current" ? "Current" : "Previous"} version: unreadable`));
            assert.match(io.err(), new RegExp(`Warning: .*${which}`));
        });
    }

    for (const [kind, failure] of [
        ["a plain Error", new Error("systemctl crashed")],
        ["an error with an errno code", Object.assign(new Error("spawn EACCES"), { code: "EACCES" })],
        ["a thrown string", "the supervisor went away"],
    ] as const) {
        it(`exits 0 with the contract's object and a warning when the state query throws ${kind}`, async () => {
            const manager = fakeManager();
            manager.state = async () => {
                throw failure;
            };
            const { context, io } = setup({ managerFor: () => manager });
            await writeServiceRecord(layout, recordOf());

            for (const json of [true, false]) {
                const status = await runServiceStatus(context, { json });
                assert.equal(status, 0);
            }

            assert.equal(JSON.parse(io.out().split("\n")[0] ?? "").registered, false);
            assert.match(io.out(), /Registered: no/);
            assert.match(io.err(), /Warning: .*(systemctl crashed|spawn EACCES|the supervisor went away)/);
        });
    }

    it("exits 0 with the contract's object and warnings when every read in the program folder fails", async () => {
        const looped = join(home, "looped");
        await symlink(looped, looped);
        const { context, io } = setup({ layout: programLayout(looped) });

        const jsonStatus = await runServiceStatus(context, { json: true });
        const textStatus = await runServiceStatus(context, { json: false });

        assert.equal(jsonStatus, 0);
        assert.equal(textStatus, 0);
        assert.equal(JSON.parse(io.out().split("\n")[0] ?? "").registered, false);
        assert.match(io.out(), /Current version: unreadable/);
        assert.match(io.out(), /Previous version: unreadable/);
        assert.match(io.err(), /ELOOP/);
    });

    it("takes no lock and changes nothing, even while another command holds the lock", async () => {
        const { context, io } = setup();
        const handle = await acquireInstallLock(layout.root, "upgrade");

        const status = await runServiceStatus(context, { json: true });
        await handle.release();

        assert.equal(status, 0);
        assert.equal(JSON.parse(io.out()).registered, false);
    });
});

describe("bob service install", () => {
    it("registers, writes the record from the environment and exits 0 once the daemon is ready", async () => {
        const { context, manager, io } = setup();

        const status = await runServiceInstall(context);

        assert.equal(status, 0);
        assert.deepEqual(manager.calls, ["register"]);
        const record = await readServiceRecord(layout);
        assert.equal(record?.stateDir, join(home, "xdg-state", "the-intern"));
        assert.equal(record?.piAgentDir, join(home, "pi"));
        assert.equal(record?.path, "/usr/bin:/bin");
        assert.equal(record?.platform, "linux-x64");
        assert.equal(record?.lingerTurnedOn, true, "the record keeps what register changed");
        assert.equal(io.out(), "");
    });

    it("records the state directory's pi-agent folder when PI_CODING_AGENT_DIR is unset (AC-1)", async () => {
        const { context } = setup();
        delete context.io.env.PI_CODING_AGENT_DIR;

        await runServiceInstall(context);

        const record = await readServiceRecord(layout);
        assert.equal(record?.piAgentDir, join(home, "xdg-state", "the-intern", "pi-agent"));
    });

    it("records the state directory's pi-agent folder when PI_CODING_AGENT_DIR is empty (AC-1)", async () => {
        const { context } = setup();
        context.io.env.PI_CODING_AGENT_DIR = "";

        await runServiceInstall(context);

        const record = await readServiceRecord(layout);
        assert.equal(record?.piAgentDir, join(home, "xdg-state", "the-intern", "pi-agent"));
    });

    it("exits 0 and prints the own folder's notice pointing at The Intern's sign-in when there is no default model (AC-4)", async () => {
        const { context, io } = setup({
            waitForReady: async () => ({ ready: true, version: "1.2.0", noDefaultModel: true }),
        });
        delete context.io.env.PI_CODING_AGENT_DIR;

        const status = await runServiceInstall(context);

        assert.equal(status, 0);
        assert.ok(
            io
                .err()
                .includes(
                    "The service is running, but there is no default model. Sign in to a model provider with " +
                        "`bob models signin <provider>` or on the Models page of the web interface.",
                ),
        );
        assert.doesNotMatch(io.err(), /\/login|\/model/);
        assert.equal(io.out(), "");
    });

    it("prints the notice that an external folder is managed with pi, naming the folder, when there is no default model (AC-4)", async () => {
        const { context, io } = setup({
            waitForReady: async () => ({ ready: true, version: "1.2.0", noDefaultModel: true }),
        });

        const status = await runServiceInstall(context);

        assert.equal(status, 0);
        assert.ok(
            io
                .err()
                .includes(
                    `The service is running, but there is no default model in the pi agent folder ${join(home, "pi")}, ` +
                        "which is managed with pi: see pi's documentation at https://docs.pi.dev.",
                ),
        );
        assert.doesNotMatch(io.err(), /\/login|\/model/);
    });

    it("decides the notice from the earlier record, not the environment, when run again (AC-2, AC-4)", async () => {
        const { context, io } = setup({
            waitForReady: async () => ({ ready: true, version: "1.2.0", noDefaultModel: true }),
        });
        delete context.io.env.PI_CODING_AGENT_DIR;
        await writeServiceRecord(layout, recordOf());

        await runServiceInstall(context);

        assert.equal((await readServiceRecord(layout))?.piAgentDir, "/r/pi");
        assert.match(io.err(), /no default model in the pi agent folder \/r\/pi, which is managed with pi/);
    });

    it("prints no no-default-model notice when the ready report has noDefaultModel false", async () => {
        const { context, io } = setup({
            waitForReady: async () => ({ ready: true, version: "1.2.0", noDefaultModel: false }),
        });

        const status = await runServiceInstall(context);

        assert.equal(status, 0);
        assert.doesNotMatch(io.err(), /no default model/i);
    });

    it("prints no no-default-model notice when the ready result carries no noDefaultModel", async () => {
        const { context, io } = setup();

        await runServiceInstall(context);

        assert.doesNotMatch(io.err(), /no default model/i);
    });

    it("exits 1 naming the startup report's reason and the log command when the daemon isn't ready", async () => {
        const report = {
            format: 1 as const,
            version: "1.2.0",
            pid: 1,
            serviceLabel: null,
            furthestStep: 2,
            failedStep: 3,
            failedStepName: "web",
            reason: "port 8080 is in use",
            unreadableDatabase: false,
            ready: false,
        };
        const { context, io } = setup({ waitForReady: async () => ({ ready: false, report }) });

        const status = await runServiceInstall(context);

        assert.equal(status, 1);
        assert.match(io.err(), /port 8080 is in use/);
        assert.ok(io.err().includes(LOG_COMMAND));
    });

    it("exits 1 naming that no startup report was written when the daemon never reported", async () => {
        const { context, io } = setup({ waitForReady: async () => ({ ready: false, report: undefined }) });

        const status = await runServiceInstall(context);

        assert.equal(status, 1);
        assert.match(io.err(), /no startup report/);
        assert.ok(io.err().includes(LOG_COMMAND));
    });

    it("exits 1 naming the reason and leaves no record when the registration is refused", async () => {
        const { context, manager, io } = setup();
        manager.failRegister = "admin rights were refused";

        const status = await runServiceInstall(context);

        assert.equal(status, 1);
        assert.match(io.err(), /admin rights were refused/);
        assert.equal(await readServiceRecord(layout), null);
    });

    it("keeps the earlier record when a repeated registration is refused", async () => {
        const { context, manager } = setup();
        await writeServiceRecord(layout, recordOf());
        manager.failRegister = "admin rights were refused";

        await runServiceInstall(context);

        assert.deepEqual(await readServiceRecord(layout), recordOf());
    });

    it("keeps the record's directories and pi agent folder when run again", async () => {
        const { context, manager } = setup();
        await writeServiceRecord(layout, recordOf({ lingerTurnedOn: true }));

        const status = await runServiceInstall(context);

        assert.equal(status, 0);
        assert.deepEqual(manager.calls, ["register"]);
        const record = await readServiceRecord(layout);
        assert.equal(record?.configDir, "/r/config");
        assert.equal(record?.stateDir, "/r/state");
        assert.equal(record?.dataDir, "/r/data");
        assert.equal(record?.runtimeDir, "/r/run");
        assert.equal(record?.piAgentDir, "/r/pi");
    });

    it("keeps the first install's PATH in the record and the registration when run again from another PATH", async () => {
        const { context, manager } = setup();
        context.io.env.PATH = "/second/shell/bin";
        await writeServiceRecord(layout, recordOf({ path: "/first/shell/bin" }));

        const status = await runServiceInstall(context);

        assert.equal(status, 0);
        assert.equal((await readServiceRecord(layout))?.path, "/first/shell/bin");
        assert.equal(manager.registered[0]?.path, "/first/shell/bin");
    });

    it("keeps that it turned lingering on when a repeated registration finds it already on", async () => {
        const manager = fakeManager();
        manager.register = async () => {};
        const { context } = setup({ managerFor: () => manager });
        await writeServiceRecord(layout, recordOf({ lingerTurnedOn: true }));

        await runServiceInstall(context);

        assert.equal((await readServiceRecord(layout))?.lingerTurnedOn, true);
    });

    it("refuses on a platform the product doesn't support, registering nothing", async () => {
        const { context, manager, io } = setup({ facts: { ...LINUX, uid: 0 } });

        const status = await runServiceInstall(context);

        assert.equal(status, 1);
        assert.match(io.err(), /not root/);
        assert.deepEqual(manager.calls, []);
    });

    it("refuses a program folder that lies inside an instance directory", async () => {
        const { context, manager, io } = setup();
        context.io.env.XDG_STATE_HOME = join(home, ".local", "lib");
        context.io.env.XDG_DATA_HOME = join(home, ".local", "lib", "the-intern");

        const status = await runServiceInstall(context);

        assert.equal(status, 1);
        assert.match(io.err(), /instance directory/);
        assert.deepEqual(manager.calls, []);
    });

    it("exits 1 naming the command that holds install.lock", async () => {
        const { context, manager, io } = setup();
        const handle = await acquireInstallLock(layout.root, "upgrade");

        const status = await runServiceInstall(context);
        await handle.release();

        assert.equal(status, 1);
        assert.match(io.err(), /upgrade/);
        assert.deepEqual(manager.calls, []);
    });

    it("finishes a cut-off operation with its resumer before it does its own work", async () => {
        const order: string[] = [];
        const manager = fakeManager();
        manager.register = async () => {
            order.push("register");
        };
        const { context } = setup({
            managerFor: () => manager,
            resumers: {
                ...NO_RESUMERS,
                upgrade: async () => {
                    order.push("resume upgrade");
                },
            },
        });
        await writeJournal(layout, {
            format: 1,
            operation: "upgrade",
            from: "1.1.0",
            to: "1.2.0",
            copyName: null,
            setAsideName: null,
            currentBefore: null,
            previousBefore: null,
            lastStep: "held",
        });

        await runServiceInstall(context);

        assert.deepEqual(order, ["resume upgrade", "register"]);
    });

    it("releases the lock when it ends", async () => {
        const { context } = setup();

        await runServiceInstall(context);

        assert.equal(await exists(layout.installLock), false);
    });
});

describe("bob service remove", () => {
    it("removes the registration, the record and the hold file, and leaves the program and data", async () => {
        const { context, manager } = setup();
        await writeServiceRecord(layout, recordOf());
        await hold(layout);
        await switchLink(layout, "current", "1.2.0");
        const dataDir = join(home, "data");
        await mkdir(dataDir);

        const status = await runServiceRemove(context);

        assert.equal(status, 0);
        assert.deepEqual(manager.calls, ["stop", "remove"]);
        assert.equal(await exists(layout.serviceRecord), false);
        assert.equal(await exists(layout.holdFile), false);
        assert.equal(await readLink(layout, "current"), "1.2.0");
        assert.equal(await exists(dataDir), true);
    });

    it("exits 0 and removes a leftover hold file when nothing is registered", async () => {
        const { context, manager } = setup();
        await hold(layout);

        const status = await runServiceRemove(context);

        assert.equal(status, 0);
        assert.deepEqual(manager.calls, []);
        assert.equal(await exists(layout.holdFile), false);
    });

    it("exits 0 saying no service is registered, and leaves no program folder, when it doesn't exist", async () => {
        const { context, manager, io } = setup();
        await rm(layout.root, { recursive: true });

        const status = await runServiceRemove(context);

        assert.equal(status, 0);
        assert.match(io.err(), /No service is registered/);
        assert.deepEqual(manager.calls, []);
        assert.equal(await exists(layout.root), false);
    });

    it("exits 1 naming the reason and keeps the record when the service can't be stopped", async () => {
        const manager = fakeManager();
        manager.stop = async () => {
            throw new ServiceRefusedError("systemctl --user stop was refused: busy");
        };
        const { context, io } = setup({ managerFor: () => manager });
        await writeServiceRecord(layout, recordOf());

        const status = await runServiceRemove(context);

        assert.equal(status, 1);
        assert.match(io.err(), /busy/);
        assert.deepEqual(await readServiceRecord(layout), recordOf());
    });

    it("exits 1 naming the command that holds install.lock", async () => {
        const { context, manager, io } = setup();
        await writeServiceRecord(layout, recordOf());
        const handle = await acquireInstallLock(layout.root, "rollback");

        const status = await runServiceRemove(context);
        await handle.release();

        assert.equal(status, 1);
        assert.match(io.err(), /rollback/);
        assert.deepEqual(manager.calls, []);
        assert.notEqual(await readServiceRecord(layout), null);
    });
});

describe("withInstallLock", () => {
    it("runs the work under the lock and releases it afterwards, even when the work throws", async () => {
        await assert.rejects(
            withInstallLock(layout, "service install", NO_RESUMERS, async () => {
                assert.equal(await exists(layout.installLock), true);
                throw new Error("boom");
            }),
            /boom/,
        );

        assert.equal(await exists(layout.installLock), false);
    });
});

describe("withInstallLock without a program folder", () => {
    it("creates the folder so the lock can be taken, and runs the work", async () => {
        await rm(layout.root, { recursive: true });

        const ran = await withInstallLock(layout, "service install", NO_RESUMERS, async () => true);

        assert.equal(ran, true);
        assert.equal(await exists(layout.installLock), false);
    });
});

describe("serviceManagerFor", () => {
    it("picks the manager whose log command belongs to the platform", () => {
        const runner = async () => ({ code: 0, stdout: "", stderr: "" });

        const systemd = serviceManagerFor("linux-x64", runner, layout);
        const launchd = serviceManagerFor("darwin-arm64", runner, layout);

        assert.equal(systemd.logCommand(recordOf()), LOG_COMMAND);
        assert.match(launchd.logCommand(recordOf({ platform: "darwin-arm64" })), /^tail -n 100 /);
    });
});

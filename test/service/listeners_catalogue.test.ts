/**
 * The catalogue through both listeners of a real daemon (S-003 REQ-003, REQ-004, REQ-005, REQ-014): every operation
 * answers over the local socket and the network listener as it answers in-process.
 */
import assert from "node:assert/strict";
import { appendFile, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { type IncomingHttpHeaders, type OutgoingHttpHeaders, request } from "node:http";
import { join } from "node:path";
import { describe, it } from "node:test";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { createAccounts } from "../../src/accounts/accounts.ts";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { DaemonComponent, RunningDaemon, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import type { Storage } from "../../src/host/harness_host.ts";
import { blockJob, startJob } from "../../src/jobs/job_actions.ts";
import type { JobAuthor } from "../../src/jobs/job_model.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createLocalSocketComponent } from "../../src/listeners/local_socket.ts";
import { createNetworkListenerComponent } from "../../src/listeners/network_listener.ts";
import { localSocketPath } from "../../src/listeners/socket_path.ts";
import type { ReminderMailSettings } from "../../src/reminders/reminder_model.ts";
import { createReminderStore } from "../../src/reminders/reminder_store.ts";
import { createRemindersComponent } from "../../src/reminders/reminders_component.ts";
import { createSchedulesComponent } from "../../src/schedules/schedules_component.ts";
import { type Caller, ServiceError, type ServiceErrorCode } from "../../src/service/operations.ts";
import { createFakeModel, type FakeTranscript } from "../support/fake_model.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { createTestOperations, type StorageSwitch } from "../support/test_operations.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_TIMEOUT_MS = scaled(20_000);
const HOLD_DELAY_MS = scaled(60_000);
const SETTLE_WAIT_MS = scaled(20_000);
const TEST_TIMEOUT_MS = scaled(120_000);
const LOOPBACK = "127.0.0.1";
/** Input starting with this word holds the fake model's answer until the run is aborted. */
const HOLD_WORD = "hold";
const OWNER_ONLY_MODE = 0o700;
/** `jobs.create` refuses the in-process way in, so in-process calls are made as a team member at the command line. */
const IN_PROCESS: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
/** The entry every way reads, and the one a run on demand starts. */
const SEEDED_SCHEDULE = "nightly";
const SEEDED_SCHEDULE_TOML = `[[schedule]]\nname = "${SEEDED_SCHEDULE}"\ncron = "0 2 * * *"\nrequest = "Check the backups."\n`;
/** The mail settings the reminder reads work an address out from; this fixture has no mail component. */
const REMINDER_MAIL_SETTINGS: ReminderMailSettings = {
    accounts: [{ name: "intern", address: "intern@example.com", kind: "owned", canSend: true }],
    notice: { from: "intern", to: "ops@example.com" },
    allows: () => true,
};
/** The reminder every way reads. */
const SEEDED_REMINDER = {
    text: "Renew the certificate.",
    date: { cron: "0 9 * * 1" },
    dueAt: new Date("2126-11-18T09:00:00.000Z"),
    recipient: { kind: "notice" },
    origin: { kind: "front_desk", wayIn: "command line" },
    createdAt: new Date("2026-11-12T09:00:00.000Z"),
} as const;
const quietLogger = createLogger({ stream: { write: () => true } });

/** The HTTP status S-003's Interfaces table gives each code, written out so a changed mapping is caught. */
const STATUS_OF: Record<ServiceErrorCode, number> = {
    invalid_input: 400,
    not_found: 404,
    busy: 409,
    conflict: 409,
    unavailable: 503,
    internal: 500,
};
/** Values that differ between calls by nature: the keys holding ids, times, and the recorded way in. */
const ID_KEYS = new Set(["id", "conversationId", "submissionId", "jobId", "leadConversation"]);
/** Short numbers differ by way (each way creates its own jobs), and so do the observed details and the export. */
const SHORT_NUMBER = /\b[CWESTA]-\d+\b/g;
/** A listener records the observed caller details of a job's origin; the in-process call has none. */
const OBSERVED_KEY = "observed";
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g;
const WAY_IN = /"(in-process|command line|web interface)"/g;
/** Served as a stream, so it has no operation route (S-003 REQ-003, REQ-006). */
const STREAM_OPERATIONS: ReadonlyMap<string, RegExp> = new Map([
    ["feed.subscribe", /GET \/feed/],
    ["jobs.answer.read", /GET \/jobs\/<job>\/answer\/<n>/],
]);
/**
 * Not an operation any more: `jobs.create` starts the lead in-process (S-004 AC-012.1). Written in parts, so a search
 * for the name finds only the code that still calls it.
 */
const REMOVED_OPERATION = ["jobs", "startLead"].join(".");
/** The test operations are not product operations; `test.failStorage` would break storage for the rest of the run. */
const TEST_OPERATION_PREFIX = "test.";
/**
 * The sign-in, sign-out and default-model operations: they need the own pi agent folder, which this fixture's
 * external folder refuses. `model_signin.test.ts` runs them on a daemon with an own folder.
 */
const SIGN_IN_SESSION_OPERATIONS = new Set([
    "models.signin.start",
    "models.signin.wait",
    "models.signin.answer",
    "models.signin.cancel",
    "models.signout",
    "models.default.set",
]);

const JSON_HEADERS: OutgoingHttpHeaders = { "content-type": "application/json" };

type Way = "in-process" | "local socket" | "network listener";
const WAYS: readonly Way[] = ["in-process", "local socket", "network listener"];
type HttpTarget = { socketPath: string } | { host: string; port: number };
type Answer = { status: number; headers: IncomingHttpHeaders; body: unknown };
type Outcome = { status: number; body: unknown };
/** `names` and `maskedKeys` are what this operation's answer holds for one way only. */
type Built = { input: unknown; names?: string[]; maskedKeys?: string[] };
type CreatedJob = { id: string; number: string; leadConversation: string };
const AUTHOR: JobAuthor = { kind: "team_member", wayIn: "command line" };
const BLOCKED_REASON = "which build is failing?";
const DONE_WHEN = "the build is green";

function lastUserText(transcript: FakeTranscript): string {
    return transcript.findLast((turn) => turn.role === "user")?.text ?? "";
}

/** A submitted input starting with the hold word, or a job whose request text is the hold word. */
function isHeld(text: string): boolean {
    return text.startsWith(HOLD_WORD) || text.split("\n\n")[1] === HOLD_WORD;
}

function failingOnDemand(storage: Storage, storageSwitch: StorageSwitch): Storage {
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

function send(target: HttpTarget, method: string, path: string, headers: OutgoingHttpHeaders, body?: string) {
    return new Promise<Answer>((resolve, reject) => {
        const call = request({ ...target, method, path, headers }, (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk: Buffer) => chunks.push(chunk));
            response.once("end", () => {
                const text = Buffer.concat(chunks).toString("utf8");
                resolve({ status: response.statusCode ?? 0, headers: response.headers, body: JSON.parse(text) });
            });
            response.once("error", reject);
        });
        call.once("error", reject);
        call.end(body);
    });
}

/** Replaces the values that differ by nature, and the names a builder made for one way only. */
function comparable(value: unknown, names: readonly string[] = [], maskedKeys: readonly string[] = []): unknown {
    const masked = new Set(maskedKeys);
    let text = JSON.stringify(value, (key, field) => {
        if (key === OBSERVED_KEY) return undefined;
        if (masked.has(key)) return "<masked>";
        return ID_KEYS.has(key) && typeof field === "string" ? "<id>" : field;
    });
    for (const name of [...names].sort((a, b) => b.length - a.length)) text = text.split(name).join("<name>");
    return JSON.parse(text.replace(ISO_TIME, "<time>").replace(WAY_IN, '"<way in>"').replace(SHORT_NUMBER, "<number>"));
}

type Fixture = {
    env: HermeticEnv;
    daemon: RunningDaemon;
    ctx: ServiceContext;
    targetOf(way: Exclude<Way, "in-process">): HttpTarget;
    invoke(name: string, input: unknown): Promise<unknown>;
    call(way: Way, name: string, input: unknown): Promise<Outcome>;
    folder(name: string): Promise<string>;
    settledConversation(jobId: string): Promise<string>;
    /** Creates a job as `jobs.create` does for a team member, and waits until its lead conversation is idle. */
    createJob(): Promise<CreatedJob>;
    /** A job with a definition of done, started and then blocked. */
    blockedJob(): Promise<CreatedJob>;
    runningConversation(jobId: string): Promise<string>;
    stateSnapshot(): Promise<unknown>;
};

type FixtureOptions = { lastComponents?: readonly DaemonComponent[] };

async function startFixture(options: FixtureOptions = {}): Promise<Fixture> {
    const env = await createHermeticEnv({ helperRole: true });
    const fake = createFakeModel(() => "ok", {
        delayMs: (transcript) => (isHeld(lastUserText(transcript)) ? HOLD_DELAY_MS : 0),
    });
    const provider = fake.getModel().provider;
    const modelId = `${provider}/${fake.getModel().id}`;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: fake.getModel().id }),
    );
    await appendFile(
        join(env.configDir, "config.toml"),
        `[network]\naddress = "${LOOPBACK}"\nport = 8080\n\n${SEEDED_SCHEDULE_TOML}`,
    );
    const agents = await createAgentsComponent({ logger: quietLogger });
    const jobs = await createJobsComponent({ agents, logger: quietLogger, turnEndRule: false });
    const schedules = await createSchedulesComponent({ logger: quietLogger });
    const accounts = createAccounts();
    const reminders = createRemindersComponent({
        logger: quietLogger,
        clock: accounts.clock,
        reminderMail: {
            settings: () => REMINDER_MAIL_SETTINGS,
            readOriginal: async () => assert.fail("no test of this file sets a reminder from an email"),
            outcomeOf: async () => undefined,
            send: async () => assert.fail("no reminder of this file comes due"),
        },
    });
    const storageSwitch: StorageSwitch = { isFailing: false };
    let captured: ServiceContext | undefined;
    const probe: DaemonComponent = {
        name: "probe",
        async start(ctx) {
            captured = ctx;
        },
    };
    const network = createNetworkListenerComponent({ freePort: true });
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
            schedules.component,
            reminders.component,
            probe,
            createLocalSocketComponent(),
            network,
            ...(options.lastComponents ?? []),
        ],
        operations: [
            ...agents.operations,
            ...jobs.operations,
            ...createTestOperations({ storageSwitch, modelFor: () => modelId }),
        ],
        prepareModels: (runtime) => {
            const implementation = getApiProvider(fake.api);
            assert.ok(implementation, "the fake model's api is registered");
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
        openStorage: async (database) => failingOnDemand(await SqliteStorage.open(database), storageSwitch),
    });
    await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_TIMEOUT_MS });
    assert.ok(captured, "the probe component has started");
    const ctx = captured;
    await createReminderStore(ctx.jobStore).insertOnce("seeded", SEEDED_REMINDER);
    const socketPath = localSocketPath(env.runtimeDir);

    const invoke = (name: string, input: unknown) => daemon.catalogue.invoke(name, input, IN_PROCESS);

    function targetOf(way: Exclude<Way, "in-process">): HttpTarget {
        if (way === "local socket") return { socketPath };
        const address = network.address();
        assert.ok(address, "the network listener is running");
        return address;
    }

    async function callInProcess(name: string, input: unknown): Promise<Outcome> {
        try {
            const result = await invoke(name, input);
            return { status: 200, body: { result: JSON.parse(JSON.stringify(result)) } };
        } catch (error) {
            if (!(error instanceof ServiceError)) throw error;
            return { status: STATUS_OF[error.code], body: { error: { code: error.code, message: error.message } } };
        }
    }

    async function call(way: Way, name: string, input: unknown): Promise<Outcome> {
        if (way === "in-process") return callInProcess(name, input);
        const path = `/operations/${name}`;
        const { status, body } = await send(targetOf(way), "POST", path, JSON_HEADERS, JSON.stringify(input));
        return { status, body };
    }

    async function statusOf(conversationId: string): Promise<string> {
        return ((await invoke("conversations.get", { conversationId })) as { status: string }).status;
    }

    async function createJob(): Promise<CreatedJob> {
        const job = (await invoke("jobs.create", { text: "hello" })) as CreatedJob;
        await until("the job's lead to be idle", async () => (await statusOf(job.leadConversation)) === "idle", {
            timeoutMs: WAIT_TIMEOUT_MS,
        });
        return job;
    }

    async function blockedJob(): Promise<CreatedJob> {
        const job = await createJob();
        const deps = { ctx, options: jobs.options };
        await ctx.jobStore.updateFields(job.id, { definitionOfDone: DONE_WHEN }, AUTHOR);
        await startJob(deps, job.id);
        await blockJob(deps, job.id, BLOCKED_REASON, AUTHOR);
        return job;
    }

    async function settledConversation(jobId: string): Promise<string> {
        const { leadConversation: conversationId } = await createJob();
        const settle = { conversationId, content: "settle", requestId: `settle-${jobId}` };
        const { submissionId } = (await invoke("conversations.submit", settle)) as { submissionId: string };
        const waited = (await invoke("submissions.wait", { submissionId, timeoutMs: SETTLE_WAIT_MS })) as {
            state: string;
        };
        assert.equal(waited.state, "done", `the settle input of ${jobId} is done`);
        await until(`${jobId} to be idle`, async () => (await statusOf(conversationId)) === "idle", {
            timeoutMs: WAIT_TIMEOUT_MS,
        });
        return conversationId;
    }

    async function runningConversation(jobId: string): Promise<string> {
        const { leadConversation: conversationId } = (await invoke("jobs.create", { text: HOLD_WORD })) as CreatedJob;
        await until(`${jobId} to be running`, async () => (await statusOf(conversationId)) === "running", {
            timeoutMs: WAIT_TIMEOUT_MS,
        });
        return conversationId;
    }

    async function folder(name: string): Promise<string> {
        const path = join(env.root, name);
        await mkdir(path, { mode: OWNER_ONLY_MODE });
        await chmod(path, OWNER_ONLY_MODE);
        return path;
    }

    /** Every conversation with all its entries, and the configuration file: what a read must not change. */
    async function stateSnapshot(): Promise<unknown> {
        const conversations = [];
        for (const info of await ctx.host.listConversations()) {
            const entries = [];
            let after: string | undefined;
            do {
                const page = await ctx.host.readEntries(
                    info.id,
                    after === undefined ? { limit: 500 } : { after, limit: 500 },
                );
                entries.push(...page.entries);
                after = page.next;
            } while (after !== undefined);
            conversations.push({ info, entries });
        }
        return { conversations, config: await readFile(join(env.configDir, "config.toml"), "utf8") };
    }

    return {
        env,
        daemon,
        ctx,
        targetOf,
        invoke,
        call,
        folder,
        settledConversation,
        createJob,
        blockedJob,
        runningConversation,
        stateSnapshot,
    };
}

type Seed = { conversationId: string; submissionId: string; jobNumber: string };
type InputBuilder = (fixture: Fixture, seed: Seed, way: Way) => Promise<Built>;

const label = (way: Way) => way.replace(" ", "-");

/** A valid input for each operation called; a control operation builds a fresh, equal target for each way. */
const INPUT_BUILDERS: Record<string, InputBuilder> = {
    "daemon.status": async () => ({ input: {} }),
    "conversations.list": async () => ({ input: {} }),
    "conversations.get": async (_f, seed) => ({ input: { conversationId: seed.conversationId } }),
    "conversations.invocations": async (_f, seed) => ({ input: { conversationId: seed.conversationId } }),
    "conversations.entries": async (_f, seed) => ({ input: { conversationId: seed.conversationId, limit: 50 } }),
    "conversations.context": async (_f, seed) => ({ input: { conversationId: seed.conversationId } }),
    "submissions.get": async (_f, seed) => ({ input: { submissionId: seed.submissionId } }),
    "submissions.wait": async (_f, seed) => ({ input: { submissionId: seed.submissionId, timeoutMs: 0 } }),
    "usage.get": async (_f, seed) => ({ input: { conversationId: seed.conversationId } }),
    "usage.list": async () => ({ input: { limit: 5 } }),
    "tasks.live": async (_f, seed) => ({ input: { conversationId: seed.conversationId } }),
    "models.list": async () => ({ input: {} }),
    "models.providers.list": async () => ({ input: {} }),
    "models.check": async () => ({ input: {} }),
    "roles.list": async () => ({ input: {} }),
    "workspaces.list": async () => ({ input: {} }),
    "skills.list": async () => ({ input: { role: "bob" } }),
    "instructions.list": async () => ({ input: { role: "bob" } }),
    "skills.enable": async (fixture, _seed, way) => {
        const name = `enabling-${label(way)}`;
        await fixture.invoke("roles.create", { name, instructions: "Before.", tools: ["read"], skills: [] });
        return { input: { name: "bob-command-line", role: name }, names: [name] };
    },
    "skills.disable": async (fixture, _seed, way) => {
        const name = `disabling-${label(way)}`;
        const skills = ["bob-command-line"];
        await fixture.invoke("roles.create", { name, instructions: "Before.", tools: ["read"], skills });
        return { input: { name: "bob-command-line", role: name }, names: [name] };
    },
    "skills.paths.list": async (fixture) => {
        await clearSearchPaths(fixture);
        return { input: {} };
    },
    "skills.paths.add": async (fixture, _seed, way) => {
        await clearSearchPaths(fixture);
        const path = await fixture.folder(`skill-path-add-${label(way)}`);
        return { input: { path }, names: [path] };
    },
    "skills.paths.remove": async (fixture, _seed, way) => {
        await clearSearchPaths(fixture);
        const path = await fixture.folder(`skill-path-remove-${label(way)}`);
        await fixture.invoke("skills.paths.add", { path });
        return { input: { path } };
    },
    "skills.restore": async (fixture) => {
        await writeFile(join(fixture.env.dataDir, "skills/bob-command-line/SKILL.md"), "Edited for the test.\n");
        return { input: { name: "bob-command-line" } };
    },
    "instructions.restore": async (fixture) => {
        await writeFile(join(fixture.env.dataDir, "instructions/roles/desk.md"), "Edited for the test.\n");
        return { input: { name: "desk" } };
    },
    "files.read": async (fixture) => ({ input: { path: join(fixture.env.dataDir, "instructions/common.md") } }),
    "files.write": async (fixture, _seed, way) => {
        const path = join(fixture.env.dataDir, `instructions/catalogue-${label(way)}.md`);
        await writeFile(path, "Before.\n");
        const { version } = (await fixture.invoke("files.read", { path })) as { version: string };
        return { input: { path, text: "After.\n", version } };
    },
    "conversations.submit": async (fixture, _seed, way) => {
        const conversationId = await fixture.settledConversation(`submit-${label(way)}`);
        return { input: { conversationId, content: "more", requestId: "more" } };
    },
    "conversations.abort": async (fixture, _seed, way) => ({
        input: { conversationId: await fixture.settledConversation(`abort-${label(way)}`) },
    }),
    "conversations.reset": async (fixture, _seed, way) => ({
        input: { conversationId: await fixture.settledConversation(`reset-${label(way)}`), note: "fresh start" },
    }),
    "conversations.compact": async (fixture, _seed, way) => ({
        input: { conversationId: await fixture.settledConversation(`compact-${label(way)}`) },
    }),
    "conversations.seat": async (fixture, _seed, way) => ({
        input: { conversationId: await fixture.settledConversation(`seat-${label(way)}`), role: "helper" },
    }),
    "jobs.create": async () => ({ input: { text: "make the report" } }),
    "jobs.get": async (_f, seed) => ({ input: { job: seed.jobNumber } }),
    "jobs.list": async () => ({ input: { limit: 50 } }),
    "jobs.counts": async () => ({ input: {} }),
    "jobs.changes.list": async () => ({ input: { limit: 50 } }),
    "jobs.worklog.list": async (_f, seed) => ({ input: { job: seed.jobNumber } }),
    "jobs.history.list": async (_f, seed) => ({ input: { job: seed.jobNumber } }),
    "jobs.update": async (fixture) => ({
        input: { job: (await fixture.createJob()).number, definitionOfDone: DONE_WHEN },
    }),
    "jobs.worklog.add": async (fixture) => ({
        input: { job: (await fixture.createJob()).number, text: "found the cause" },
    }),
    "jobs.relate": async (fixture) => ({
        input: { job: (await fixture.createJob()).number, other: (await fixture.createJob()).number },
    }),
    "jobs.unrelate": async (fixture) => {
        const job = (await fixture.createJob()).number;
        const other = (await fixture.createJob()).number;
        await fixture.invoke("jobs.relate", { job, other });
        return { input: { job, other } };
    },
    "jobs.resume": async (fixture) => ({
        input: { job: (await fixture.blockedJob()).number, text: "the nightly build" },
    }),
    "jobs.complete": async (fixture) => {
        const job = await fixture.createJob();
        await fixture.invoke("jobs.update", { job: job.number, definitionOfDone: DONE_WHEN });
        return { input: { job: job.number, justification: "the build is green" } };
    },
    "jobs.cancel": async (fixture) => ({
        input: { job: (await fixture.createJob()).number, justification: "no longer needed" },
    }),
    "jobs.export": async (fixture, _seed, way) => {
        const path = join(fixture.env.root, `export-${label(way)}.sqlite`);
        return { input: { path }, names: [path], maskedKeys: ["path", "size"] };
    },
    "schedules.list": async () => ({ input: {} }),
    "schedules.get": async () => ({ input: { name: SEEDED_SCHEDULE } }),
    "schedules.runs": async () => ({ input: { name: SEEDED_SCHEDULE } }),
    "schedules.create": async (_f, _seed, way) => {
        const name = `scheduled-${label(way)}`;
        return { input: { name, cron: "30 3 * * *", request: "Rotate the logs." }, names: [name] };
    },
    "schedules.change": async (fixture, _seed, way) => {
        const name = `changed-schedule-${label(way)}`;
        await fixture.invoke("schedules.create", { name, cron: "30 3 * * *", request: "Before." });
        return { input: { name, request: "After." }, names: [name] };
    },
    "schedules.remove": async (fixture, _seed, way) => {
        const name = `removed-schedule-${label(way)}`;
        await fixture.invoke("schedules.create", { name, cron: "30 3 * * *", request: "Soon gone." });
        return { input: { name } };
    },
    // The fire time is the clock at the call, to the millisecond, so it differs by way.
    "schedules.run": async (fixture, _seed, way) => {
        const name = `run-schedule-${label(way)}`;
        await fixture.invoke("schedules.create", { name, cron: "30 3 * * *", request: "Run on demand." });
        return { input: { name }, names: [name], maskedKeys: ["fireTime"] };
    },
    "reminders.list": async () => ({ input: {} }),
    "reminders.get": async () => ({ input: { number: 1 } }),
    "reminders.cancel": async (fixture, _seed, way) => {
        const key = `cancelled-${label(way)}`;
        const { reminder } = await createReminderStore(fixture.ctx.jobStore).insertOnce(key, SEEDED_REMINDER);
        return { input: { number: reminder.number }, maskedKeys: ["number"] };
    },
    "submissions.withdraw": async (fixture, _seed, way) => {
        const conversationId = await fixture.runningConversation(`withdraw-${label(way)}`);
        const queued = { conversationId, content: "queued", requestId: "queued" };
        const { submissionId } = (await fixture.invoke("conversations.submit", queued)) as { submissionId: string };
        return { input: { submissionId } };
    },
    "roles.create": async (_f, _seed, way) => {
        const name = `made-${label(way)}`;
        return { input: { name, instructions: "Make things.", tools: ["read"], skills: [] }, names: [name] };
    },
    "roles.change": async (fixture, _seed, way) => {
        const name = `changed-${label(way)}`;
        await fixture.invoke("roles.create", { name, instructions: "Before.", tools: ["read"], skills: [] });
        const { roles } = (await fixture.invoke("roles.list", {})) as {
            roles: { name: string; instructionsVersion?: string }[];
        };
        const instructionsVersion = roles.find((role) => role.name === name)?.instructionsVersion;
        return { input: { name, instructions: "After.", instructionsVersion }, names: [name] };
    },
    "roles.restore": async (fixture) => {
        const { roles } = (await fixture.invoke("roles.list", {})) as {
            roles: { name: string; instructionsVersion?: string }[];
        };
        const instructionsVersion = roles.find((role) => role.name === "desk")?.instructionsVersion;
        await fixture.invoke("roles.change", {
            name: "desk",
            instructions: "Changed for the test.",
            instructionsVersion,
        });
        return { input: { name: "desk" } };
    },
    "roles.remove": async (fixture, _seed, way) => {
        const name = `removed-${label(way)}`;
        await fixture.invoke("roles.create", { name, instructions: "Soon gone.", tools: ["read"], skills: [] });
        return { input: { name } };
    },
    "workspaces.register": async (fixture, _seed, way) => {
        const path = await fixture.folder(`register-${label(way)}`);
        return { input: { path }, names: [path] };
    },
    "workspaces.unregister": async (fixture, _seed, way) => {
        const path = await fixture.folder(`unregister-${label(way)}`);
        await fixture.invoke("workspaces.register", { path });
        return { input: { path } };
    },
};

/** Leaves no skill search path listed, so each way starts from the same list. */
async function clearSearchPaths(fixture: Fixture): Promise<void> {
    for (const { path } of (await fixture.invoke("skills.paths.list", {})) as { path: string }[]) {
        await fixture.invoke("skills.paths.remove", { path });
    }
}

async function seedConversation(fixture: Fixture): Promise<Seed> {
    const job = await fixture.createJob();
    const conversationId = job.leadConversation;
    const submitted = { conversationId, content: "seeded", requestId: "seeded" };
    const { submissionId } = (await fixture.invoke("conversations.submit", submitted)) as { submissionId: string };
    await fixture.invoke("submissions.wait", { submissionId, timeoutMs: SETTLE_WAIT_MS });
    await until(
        "the seed conversation to be idle",
        async () =>
            ((await fixture.invoke("conversations.get", { conversationId })) as { status: string }).status === "idle",
        { timeoutMs: WAIT_TIMEOUT_MS },
    );
    return { conversationId, submissionId, jobNumber: job.number };
}

/** S-007's Interfaces: the kind of each schedule operation. */
const SCHEDULE_OPERATION_KINDS: Record<string, "read" | "control"> = {
    "schedules.list": "read",
    "schedules.get": "read",
    "schedules.runs": "read",
    "schedules.create": "control",
    "schedules.change": "control",
    "schedules.remove": "control",
    "schedules.run": "control",
};

/** S-011's Interfaces: the kind of each reminder operation. */
const REMINDER_OPERATION_KINDS: Record<string, "read" | "control"> = {
    "reminders.list": "read",
    "reminders.get": "read",
    "reminders.cancel": "control",
};

/** S-004's Interfaces: the kind of each job operation. */
const JOB_OPERATION_KINDS: Record<string, "read" | "control"> = {
    "jobs.create": "control",
    "jobs.get": "read",
    "jobs.list": "read",
    "jobs.counts": "read",
    "jobs.changes.list": "read",
    "jobs.update": "control",
    "jobs.worklog.add": "control",
    "jobs.worklog.list": "read",
    "jobs.history.list": "read",
    "jobs.relate": "control",
    "jobs.unrelate": "control",
    "jobs.resume": "control",
    "jobs.complete": "control",
    "jobs.cancel": "control",
    "jobs.export": "control",
};

describe("catalogue through both listeners", () => {
    it("lists every job operation with its kind", async () => {
        const fixture = await startFixture();
        const listed = new Map(fixture.daemon.catalogue.list().map(({ name, kind }) => [name, kind]));

        for (const [name, kind] of Object.entries(JOB_OPERATION_KINDS)) {
            assert.equal(listed.get(name), kind, `${name} is listed as ${kind}`);
        }
    });

    it("lists every schedule operation with its kind", async () => {
        const fixture = await startFixture();
        const listed = new Map(fixture.daemon.catalogue.list().map(({ name, kind }) => [name, kind]));

        for (const [name, kind] of Object.entries(SCHEDULE_OPERATION_KINDS)) {
            assert.equal(listed.get(name), kind, `${name} is listed as ${kind}`);
        }
    });

    it("lists every reminder operation with its kind", async () => {
        const fixture = await startFixture();
        const listed = new Map(fixture.daemon.catalogue.list().map(({ name, kind }) => [name, kind]));

        for (const [name, kind] of Object.entries(REMINDER_OPERATION_KINDS)) {
            assert.equal(listed.get(name), kind, `${name} is listed as ${kind}`);
        }
    });

    it("lists no lead-start operation and refuses a call to it not_found through every way", async () => {
        const fixture = await startFixture();
        const input = { jobId: "job-1", firstInput: "go", origin: { kind: "request", wayIn: "cli" } };

        const listed = fixture.daemon.catalogue.list().map(({ name }) => name);

        assert.ok(!listed.includes(REMOVED_OPERATION), `${REMOVED_OPERATION} is not listed`);
        await assertErrorThroughListeners((way) => fixture.call(way, REMOVED_OPERATION, input), "not_found");
        assert.equal((await fixture.ctx.host.listConversations()).length, 0);
    });

    it("answers every product operation through both listeners as in-process", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const fixture = await startFixture();
        const seed = await seedConversation(fixture);
        const run = (await fixture.invoke("schedules.run", { name: SEEDED_SCHEDULE })) as CreatedJob;
        await until(
            "the scheduled run's lead to be idle",
            async () =>
                (
                    (await fixture.invoke("conversations.get", { conversationId: run.leadConversation })) as {
                        status: string;
                    }
                ).status === "idle",
            { timeoutMs: WAIT_TIMEOUT_MS },
        );
        const called = fixture.daemon.catalogue
            .list()
            .filter(
                ({ name }) =>
                    !STREAM_OPERATIONS.has(name) &&
                    !SIGN_IN_SESSION_OPERATIONS.has(name) &&
                    !name.startsWith(TEST_OPERATION_PREFIX),
            );
        const ordered = [...called.filter((op) => op.kind === "read"), ...called.filter((op) => op.kind === "control")];

        for (const { name, kind } of ordered) {
            const build = INPUT_BUILDERS[name];
            assert.ok(build, `operation ${name} has an input builder`);
            const outcomes: unknown[] = [];
            for (const way of WAYS) {
                const { input, names, maskedKeys } = await build(fixture, seed, way);
                const before = kind === "read" ? await fixture.stateSnapshot() : undefined;
                const outcome = await fixture.call(way, name, input);
                assert.equal(outcome.status, 200, `${name} ${way}: ${JSON.stringify(outcome.body)}`);
                if (kind === "read")
                    assert.deepEqual(await fixture.stateSnapshot(), before, `${name} ${way} reads only`);
                outcomes.push(comparable(outcome.body, names, maskedKeys));
            }
            assert.deepEqual(outcomes[1], outcomes[0], `${name} over the local socket answers as in-process`);
            assert.deepEqual(outcomes[2], outcomes[0], `${name} over the network listener answers as in-process`);
        }
    });

    it("answers test.createConversation, an operation with no listener code, through both listeners", async () => {
        const fixture = await startFixture();
        const outcomes: unknown[] = [];

        for (const way of WAYS) {
            const input = { key: `key-${label(way)}`, cwd: fixture.env.dataDir };
            const outcome = await fixture.call(way, "test.createConversation", input);
            assert.equal(outcome.status, 200, `${way}: ${JSON.stringify(outcome.body)}`);
            outcomes.push(comparable(outcome.body));
        }

        assert.deepEqual(outcomes[0], { result: { conversationId: "<id>", created: true } });
        assert.deepEqual(outcomes[1], outcomes[0]);
        assert.deepEqual(outcomes[2], outcomes[0]);
        assert.equal((await fixture.ctx.host.listConversations()).length, WAYS.length);
    });
});

describe("attribution of S-008 control operations through both listeners", () => {
    it("records skills.enable and skills.disable of a conversation with the team member and the way in of each listener", async () => {
        const fixture = await startFixture();
        const wayIns = { "local socket": "command line", "network listener": "web interface" } as const;

        for (const way of LISTENERS) {
            const conversationId = await fixture.settledConversation(`attribution-${label(way)}`);
            const change = { name: "bob-command-line", conversation: conversationId };
            // `bob`'s defaults hold `bob-command-line`, so it is disabled first and enabled again.
            for (const name of ["skills.disable", "skills.enable"]) {
                const outcome = await fixture.call(way, name, change);
                assert.equal(outcome.status, 200, `${name} over the ${way}: ${JSON.stringify(outcome.body)}`);
            }

            const { entries } = (await fixture.invoke("conversations.entries", { conversationId, limit: 500 })) as {
                entries: { kind: string; data: { actor: { kind: string; wayIn: string }; change: string } }[];
            };
            const recorded = entries.filter((entry) => entry.kind === "intern.skills");
            assert.deepEqual(
                recorded.map((entry) => entry.data.change),
                ["disabled", "enabled"],
                `the changes over the ${way}`,
            );
            for (const { data } of recorded) {
                assert.equal(data.actor.kind, "team_member", `the actor over the ${way}`);
                assert.equal(data.actor.wayIn, wayIns[way], `the way in over the ${way}`);
            }
        }
    });
});

type HeldStop = { component: DaemonComponent; entered: Promise<void>; release(): void };

/** A component placed after the listeners: components stop in reverse, so the listeners stay open while it is held. */
function heldStop(): HeldStop {
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    return {
        component: {
            name: "held stop",
            async stop() {
                entered.resolve();
                await released.promise;
            },
        },
        entered: entered.promise,
        release: () => released.resolve(),
    };
}

/** Calls in-process and through each listener; each listener answers with the in-process status, code and message. */
async function assertErrorThroughListeners(
    call: (way: Way) => Promise<Outcome>,
    code: ServiceErrorCode,
): Promise<void> {
    const inProcess = await call("in-process");
    const throughListeners = [await call("local socket"), await call("network listener")];
    assert.equal(inProcess.status, STATUS_OF[code], JSON.stringify(inProcess.body));
    assert.equal((inProcess.body as { error: { code: string } }).error.code, code);
    for (const outcome of throughListeners) assert.deepEqual(outcome, inProcess);
}

describe("error outcomes through both listeners", () => {
    it("answers invalid input, an unknown conversation, a busy submit and a conflicting create as in-process", async () => {
        const fixture = await startFixture();
        const busyConversation = await fixture.runningConversation("busy");
        const callEach = (name: string, input: (way: Way) => unknown) => (way: Way) =>
            fixture.call(way, name, input(way));

        await assertErrorThroughListeners(
            callEach("conversations.get", () => ({})),
            "invalid_input",
        );
        await assertErrorThroughListeners(
            callEach("conversations.get", () => ({ conversationId: "9999" })),
            "not_found",
        );
        const rejectIfBusy = (way: Way) => ({
            conversationId: busyConversation,
            content: "later",
            requestId: `reject-${label(way)}`,
            busyMode: "reject",
        });
        await assertErrorThroughListeners(callEach("conversations.submit", rejectIfBusy), "busy");
        const sameName = () => ({ name: "bob", instructions: "Another bob.", tools: [], skills: [] });
        await assertErrorThroughListeners(callEach("roles.create", sameName), "conflict");
    });

    it("refuses invalid input to each S-008 operation the same way through both listeners", async () => {
        const fixture = await startFixture();
        const invalidInputs: [string, unknown][] = [
            ["skills.list", {}],
            ["skills.list", { role: "bob", conversation: "1" }],
            ["instructions.list", {}],
            ["skills.enable", {}],
            ["skills.enable", { name: "bob-command-line" }],
            ["skills.disable", { role: "bob" }],
            ["skills.disable", { name: "bob-command-line", role: "bob", conversation: "1" }],
            ["skills.paths.add", {}],
            ["skills.paths.remove", { path: "" }],
            ["skills.restore", {}],
            ["instructions.restore", { name: 7 }],
            ["files.read", {}],
            ["files.read", { path: "relative/common.md" }],
            ["files.write", { path: join(fixture.env.dataDir, "instructions/common.md") }],
            ["files.write", { path: "relative/common.md", text: "x", version: "v" }],
        ];

        for (const [name, input] of invalidInputs) {
            await assertErrorThroughListeners((way) => fixture.call(way, name, input), "invalid_input");
        }
    });

    it("answers 503 unavailable while the daemon is stopping", async () => {
        const held = heldStop();
        const fixture = await startFixture({ lastComponents: [held.component] });
        const stopped = fixture.daemon.stop();
        await held.entered;
        try {
            await assertErrorThroughListeners((way) => fixture.call(way, "conversations.list", {}), "unavailable");
        } finally {
            held.release();
        }
        assert.equal(await stopped, 0);
    });

    it("answers 500 internal for a run that fails on storage", { timeout: TEST_TIMEOUT_MS }, async () => {
        async function failingCall(way: Way): Promise<Outcome> {
            const held = heldStop();
            const fixture = await startFixture({ lastComponents: [held.component] });
            try {
                await fixture.invoke("test.failStorage", {});
                return await fixture.call(way, "test.createConversation", { key: "doomed", cwd: fixture.env.dataDir });
            } finally {
                held.release();
            }
        }

        await assertErrorThroughListeners(failingCall, "internal");
    });
});

const FOREIGN_HEADERS: OutgoingHttpHeaders = {
    origin: "https://elsewhere.example",
    host: "attacker.example:9999",
    referer: "https://elsewhere.example/page",
};
const LISTENERS = ["local socket", "network listener"] as const;

function corsHeaderNames(headers: IncomingHttpHeaders): string[] {
    return Object.keys(headers).filter((name) => name.startsWith("access-control-"));
}

describe("no access checks through both listeners", () => {
    it("answers calls with foreign Origin and Host headers and no credentials as without them, with no CORS header", async () => {
        const fixture = await startFixture();
        const requests = [
            { method: "POST", path: "/operations/daemon.status", body: "{}" },
            { method: "POST", path: "/operations/conversations.list", body: "{}" },
            { method: "POST", path: "/operations/conversations.get", body: '{"conversationId":"9999"}' },
            { method: "POST", path: "/operations/no.such", body: "{}" },
            { method: "OPTIONS", path: "/operations/daemon.status" },
        ];

        for (const way of LISTENERS) {
            for (const { method, path, body } of requests) {
                const target = fixture.targetOf(way);
                const plain = await send(target, method, path, JSON_HEADERS, body);
                const foreign = await send(target, method, path, { ...JSON_HEADERS, ...FOREIGN_HEADERS }, body);

                const what = `${method} ${path} over the ${way}`;
                assert.deepEqual([foreign.status, foreign.body], [plain.status, plain.body], what);
                assert.deepEqual(corsHeaderNames(foreign.headers), [], `${what} sends no CORS header`);
                assert.deepEqual(corsHeaderNames(plain.headers), [], `${what} sends no CORS header`);
            }
        }
    });
});

/** S-003 REQ-004's body limit, written out so a changed limit is caught. */
const BODY_LIMIT_BYTES = 10 * 1024 * 1024;

/** A `conversations.submit` input whose JSON encoding is exactly `bytes` long. */
function submitBodyOfBytes(conversationId: string, requestId: string, bytes: number): string {
    const empty = JSON.stringify({ conversationId, requestId, content: "" });
    const body = JSON.stringify({ conversationId, requestId, content: "a".repeat(bytes - Buffer.byteLength(empty)) });
    assert.equal(Buffer.byteLength(body), bytes);
    return body;
}

function errorOf(answer: Answer): { code: string; message: string } {
    return (answer.body as { error: { code: string; message: string } }).error;
}

describe("routes and request validation through both listeners", () => {
    it("answers unknown routes 404 and each stream operation at the operation route 400 naming its route", async () => {
        const fixture = await startFixture();

        for (const way of LISTENERS) {
            const target = fixture.targetOf(way);
            const unknownName = await send(target, "POST", "/operations/no.such", JSON_HEADERS, "{}");
            const wrongMethod = await send(target, "GET", "/operations/daemon.status", {});
            const unknownPath = await send(target, "GET", "/nothing", {});

            for (const [answer, named] of [
                [unknownName, "no.such"],
                [wrongMethod, "/operations/daemon.status"],
                [unknownPath, "/nothing"],
            ] as const) {
                assert.equal(answer.status, 404, `${named} over the ${way}`);
                assert.equal(errorOf(answer).code, "not_found");
                assert.ok(errorOf(answer).message.includes(named), `${errorOf(answer).message} names ${named}`);
            }
            for (const [name, route] of STREAM_OPERATIONS) {
                const stream = await send(target, "POST", `/operations/${name}`, JSON_HEADERS, "{}");
                assert.equal(stream.status, 400, `${name} over the ${way}`);
                assert.equal(errorOf(stream).code, "invalid_input");
                assert.match(errorOf(stream).message, route);
            }
        }
    });

    it("refuses non-JSON, malformed and oversized bodies without running the operation", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const fixture = await startFixture();
        const conversationId = await fixture.settledConversation("validated");
        const validBody = JSON.stringify({ conversationId, content: "never run", requestId: "refused" });
        const refused = [
            { what: "a text/plain body", headers: { "content-type": "text/plain" }, body: validBody },
            {
                what: "a form body",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body: `conversationId=${conversationId}&content=never&requestId=refused`,
            },
            { what: "an empty body with no content type", headers: {}, body: undefined },
            { what: "malformed JSON", headers: JSON_HEADERS, body: '{"conversationId":' },
            {
                what: "a body of 10 MiB plus one byte",
                headers: JSON_HEADERS,
                body: submitBodyOfBytes(conversationId, "refused", BODY_LIMIT_BYTES + 1),
            },
        ];
        const before = await fixture.stateSnapshot();

        for (const way of LISTENERS) {
            for (const { what, headers, body } of refused) {
                const answer = await send(
                    fixture.targetOf(way),
                    "POST",
                    "/operations/conversations.submit",
                    headers,
                    body,
                );
                assert.equal(answer.status, 400, `${what} over the ${way}`);
                assert.equal(errorOf(answer).code, "invalid_input", `${what} over the ${way}`);
            }
        }

        assert.deepEqual(await fixture.stateSnapshot(), before);
    });

    it("accepts exactly 10 MiB of JSON for conversations.submit and an empty daemon.status with a charset", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const fixture = await startFixture();
        const conversationId = await fixture.settledConversation("boundary");
        const charsetHeaders = { "content-type": "application/json; charset=utf-8" };
        const expectedStatus = comparable({ result: await fixture.invoke("daemon.status", undefined) });

        // daemon.status first: a run started by a submit would change its count of worker threads in use.
        for (const way of LISTENERS) {
            const status = await send(fixture.targetOf(way), "POST", "/operations/daemon.status", charsetHeaders);
            assert.equal(status.status, 200, `the empty daemon.status over the ${way}`);
            assert.deepEqual(comparable(status.body), expectedStatus);
        }
        const inProcessSubmit = submitBodyOfBytes(conversationId, "in-process", BODY_LIMIT_BYTES);
        const expectedSubmit = comparable({
            result: await fixture.invoke("conversations.submit", JSON.parse(inProcessSubmit)),
        });
        for (const way of LISTENERS) {
            const body = submitBodyOfBytes(conversationId, label(way), BODY_LIMIT_BYTES);
            const submitted = await send(
                fixture.targetOf(way),
                "POST",
                "/operations/conversations.submit",
                JSON_HEADERS,
                body,
            );
            assert.equal(submitted.status, 200, `the 10 MiB submit over the ${way}: ${JSON.stringify(submitted.body)}`);
            assert.deepEqual(comparable(submitted.body), expectedSubmit);
        }
    });
});

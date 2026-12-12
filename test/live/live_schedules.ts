/**
 * Live test 1 of S-001, moved to S-007 Success Criterion 5: a scheduled run over the pi agent login of the account
 * running this script, with one real model. An entry for the `bob` role with the cron `* * * * *` asks for a file in
 * the workspace of `helper`, a team role the test declares; the fire at the next whole minute must start a job with
 * letter `S`, the file must appear, and the lead's transcript must show a seat change to `helper` or an invocation of
 * a `helper` agent. The entry is removed when the first job has started, so a second minute adds nothing. It makes
 * real model requests, so `npm test` never runs it; run `npm run test:live:schedules -- --model <provider/id>` by
 * hand. The pi agent folder is the account's own: nothing here writes to it.
 */
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { SEAT_RECORD_KIND } from "../../src/host/seating.ts";
import { resolvePiAgentDir } from "../../src/models/model_runtime.ts";
import type { ScheduleRunItem } from "../../src/schedules/schedule_history.ts";
import type { JobView } from "../../src/service/job_operations.ts";
import { roleWorkspacePath } from "../../src/workspaces/workspace_folder.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { declareHelperRole, HELPER_ROLE } from "../support/helper_role.ts";
import type { HermeticEnv } from "../support/hermetic_env.ts";
import { until, within } from "../support/wait.ts";

const OWNER_ONLY_MODE = 0o700;
const POLL_INTERVAL_MS = 500;
const FIRE_WAIT_BOUND_MS = 120_000;
const WAIT_BOUND_MS = 300_000;
const STOP_BOUND_MS = 30_000;
const ENTRIES_LIMIT = 200;
const ENTRY_NAME = "live-schedule";
const CRON_EVERY_MINUTE = "* * * * *";
const FILE_NAME = "scheduled.txt";
const FILE_CONTENT = "hello from a scheduled run";
const REQUEST =
    `Create the file ${FILE_NAME} containing exactly: ${FILE_CONTENT}. The file must be in the workspace of the ` +
    "helper role, not in your own. Get it there by changing your seat to helper, or by invoking a helper agent to " +
    "write it.";

type Entry = { id: string; kind: string; data: unknown; seat?: { role: string } };
type Invocations = { invoked: { role: string | null }[] };
type SeatRecordData = { next: { role: string } };

async function createLiveEnv(): Promise<HermeticEnv> {
    // A short path under the system temp folder: a socket path over 107 bytes fails in a deep worktree.
    const root = join(tmpdir(), `bob-live-${new Date().toISOString().replaceAll(/[:.]/g, "-")}`);
    const directories = ["config", "state", "data", "runtime"].map((name) => join(root, name));
    await mkdir(root, { recursive: true, mode: OWNER_ONLY_MODE });
    await chmod(root, OWNER_ONLY_MODE);
    for (const directory of directories) {
        await mkdir(directory, { mode: OWNER_ONLY_MODE });
        await chmod(directory, OWNER_ONLY_MODE);
    }
    const piAgentDir = resolvePiAgentDir(process.env);
    const [configDir, stateDir, dataDir, runtimeDir] = directories;
    return {
        root,
        configDir,
        stateDir,
        dataDir,
        runtimeDir,
        piAgentDir,
        env: { ...process.env, HOME: process.env.HOME, PI_CODING_AGENT_DIR: piAgentDir },
        dispose: () => rm(root, { recursive: true, force: true }),
    };
}

async function untilValue<T>(description: string, bound: number, read: () => Promise<T | undefined>): Promise<T> {
    return until(
        `${description}`,
        async () => {
            const value = await read();
            if (value !== undefined) return value;
            return undefined;
        },
        { timeoutMs: bound, pollMs: POLL_INTERVAL_MS },
    );
}

/** The newest job a fire of the entry started, found by kind: the history's order across offsets is B-034. */
async function firedJob(daemon: DaemonProcess): Promise<JobView | undefined> {
    const page = (await daemon.invoke("schedules.runs", { name: ENTRY_NAME })) as { items: ScheduleRunItem[] };
    const run = page.items.find((item) => item.kind === "run");
    if (run?.kind !== "run") return undefined;
    return (await daemon.invoke("jobs.get", { job: run.job.number })) as JobView;
}

async function entriesOf(daemon: DaemonProcess, conversationId: string): Promise<Entry[]> {
    const { entries } = (await daemon.invoke("conversations.entries", { conversationId, limit: ENTRIES_LIMIT })) as {
        entries: Entry[];
    };
    return entries;
}

async function seatChangeToHelper(daemon: DaemonProcess, conversationId: string): Promise<boolean> {
    const entries = await entriesOf(daemon, conversationId);
    return entries.some(
        (entry) => entry.kind === SEAT_RECORD_KIND && (entry.data as SeatRecordData).next.role === HELPER_ROLE,
    );
}

async function invokedHelperAgents(daemon: DaemonProcess, conversationId: string): Promise<number> {
    const tree = (await daemon.invoke("conversations.invocations", { conversationId })) as Invocations;
    return tree.invoked.filter((agent) => agent.role === HELPER_ROLE).length;
}

async function liveScheduledRunWritesFileForHelper(
    daemon: DaemonProcess,
    model: string,
    env: HermeticEnv,
): Promise<void> {
    await daemon.invoke("schedules.create", {
        name: ENTRY_NAME,
        cron: CRON_EVERY_MINUTE,
        request: REQUEST,
        role: "bob",
        model,
    });
    const started = await untilValue("the fire at the next whole minute", FIRE_WAIT_BOUND_MS, () => firedJob(daemon));
    await daemon.invoke("schedules.remove", { name: ENTRY_NAME });
    console.log(`  fired: job ${started.number}, status ${started.status}`);
    assert.match(started.number, /^S-\d+$/, `the scheduled job's number is ${started.number}, not S-n`);
    const conversationId = started.leadConversation;
    assert.ok(conversationId, `job ${started.number} has no lead conversation`);
    await untilValue(`job ${started.number} to end`, WAIT_BOUND_MS, async () => {
        const job = (await daemon.invoke("jobs.get", { job: started.number })) as JobView;
        return job.status === "done" || job.status === "blocked" ? job : undefined;
    });
    const job = (await daemon.invoke("jobs.get", { job: started.number })) as JobView;
    console.log(
        `  ended: job ${job.number}, status ${job.status}, blocked reason ${JSON.stringify(job.blockedReason)}`,
    );
    assert.equal(job.status, "done", `job ${job.number} ended ${job.status}, not done`);

    const path = join(roleWorkspacePath(env.dataDir, HELPER_ROLE), FILE_NAME);
    const written = await readFile(path, "utf8");
    console.log(`  file ${path}: ${JSON.stringify(written)}`);
    assert.ok(written.includes(FILE_CONTENT), `${path} holds: ${written}`);

    const isSeatChange = await seatChangeToHelper(daemon, conversationId);
    const invoked = await invokedHelperAgents(daemon, conversationId);
    console.log(`  transcript: seat change to helper ${isSeatChange}, helper agents invoked ${invoked}`);
    assert.ok(
        isSeatChange || invoked > 0,
        "the transcript shows neither a seat change to helper nor a helper invocation",
    );
}

/** Waits for the daemon to exit after SIGTERM; a daemon that does not exit in time fails the run, never hangs it. */
async function expectCleanExit(daemon: DaemonProcess): Promise<void> {
    const outcome = await within(
        daemon.exited,
        STOP_BOUND_MS,
        () => `the daemon to exit within ${STOP_BOUND_MS} ms of SIGTERM: ${daemon.stderr()}`,
    ).catch((error) => {
        daemon.kill9();
        throw error;
    });
    assert.equal(outcome.code, 0, `the daemon did not stop cleanly: ${daemon.stderr()}`);
}

async function runLive(model: string): Promise<void> {
    const env = await createLiveEnv();
    await declareHelperRole(env);
    const daemon = startDaemon({ hermetic: env, realModels: true, model, turnEndRule: true });
    try {
        await daemon.ready;
        await liveScheduledRunWritesFileForHelper(daemon, model, env);
        daemon.signal("SIGTERM");
        await expectCleanExit(daemon);
    } finally {
        daemon.kill9();
        await daemon.exited;
        await env.dispose();
    }
}

async function main(): Promise<void> {
    const { values } = parseArgs({ options: { model: { type: "string" } } });
    if (!values.model) throw new Error("Pass the model as --model <provider/id>");
    const name = "live 1: a scheduled run writes a file in helper's workspace";
    try {
        await runLive(values.model);
        console.log(`PASS ${name}`);
    } catch (error) {
        console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    }
    process.exit(0);
}

await main();

/**
 * The usability review's runner (S-006 REQ-026), run by `npm run usability:review`. It starts a daemon on the fake
 * model with a network listener, its instance under `.tmp/usability/<run>/`, seeds the work the pages show, walks
 * S-006's journeys in Chrome and saves one screenshot per step as `.tmp/usability/<run>/NN-<step>.png`. It judges
 * nothing: the agent running the usability-review skill reads the screenshots. It is a development tool, never shipped.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser } from "../support/browser.ts";
import { type DaemonProcess, freeLoopbackPort, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { type SeededJobs, type World, walkJourneys } from "./journeys.ts";

const USABILITY_FOLDER = resolve(import.meta.dirname, "../../.tmp/usability");
const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const WORKER_THREADS = 2;
const SCHEDULES = `[[schedule]]
name = "nightly-backup-check"
cron = "0 2 * * *"
request = "Check that last night's backup finished."

[[schedule]]
name = "monday-summary"
cron = "30 8 * * 1"
request = "Write the summary of last week's jobs."
`;

type Job = { id: string; number: string };
type Cleanup = () => Promise<void> | void;

/** A hermetic instance whose root is a new folder inside `parent`, so the run's files are all under `.tmp/usability`. */
async function hermeticEnvIn(parent: string): Promise<HermeticEnv> {
    await mkdir(parent, { recursive: true });
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = parent;
    try {
        return await createHermeticEnv();
    } finally {
        if (previous === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previous;
    }
}

async function waitUntil(description: string, check: () => Promise<boolean>): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (!(await check())) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
}

async function statusesOf(daemon: DaemonProcess): Promise<Map<string, string>> {
    const { jobs } = (await daemon.invoke("jobs.list", {})) as { jobs: { id: string; status: string }[] };
    return new Map(jobs.map((job) => [job.id, job.status]));
}

const waitForStatus = (daemon: DaemonProcess, job: Job, status: string) =>
    waitUntil(`${job.number} to be ${status}`, async () => (await statusesOf(daemon)).get(job.id) === status);

/**
 * Seeds jobs in every status. Two worker threads: the first two jobs run and their runs are held, the others wait To
 * do. Completing the second frees its thread, and the next job takes it and is then blocked; the jobs created after
 * that have no thread to wait for.
 */
async function seedJobs(daemon: DaemonProcess): Promise<SeededJobs> {
    const create = async (text: string, title: string, description: string) => {
        const job = (await daemon.invoke("jobs.create", { text, title })) as Job;
        await daemon.invoke("jobs.update", { job: job.id, description });
        return job;
    };
    const running = await create(
        "Paint the fence along the garden path.",
        "Paint the fence",
        "Paint the fence along the garden path.\nTwo coats of white, and let the first coat dry before the second.",
    );
    const finished = await create(
        "Update the price list for the spring season.",
        "Update the price list",
        "Update the price list for the spring season.",
    );
    await waitForStatus(daemon, running, "in_progress");
    await waitForStatus(daemon, finished, "in_progress");
    await daemon.invoke("jobs.update", { job: finished.id, definitionOfDone: "The price list is updated." });
    await daemon.invoke("jobs.complete", { job: finished.id, justification: "The price list is updated." });
    const blocked = await create(
        "Choose the colour for the office door.",
        "Choose the door colour",
        "Choose the colour for the office door.",
    );
    await waitForStatus(daemon, blocked, "in_progress");
    await daemon.invoke("test.blockJob", { job: blocked.id, reason: "Which colour: blue or green?" });
    await waitForStatus(daemon, blocked, "blocked");
    const cancelled = await create(
        "Cancel the booking of the old meeting room.",
        "Cancel the old room booking",
        "Cancel the booking of the old meeting room.",
    );
    await create(
        "Order new chairs for the meeting room.",
        "Order new chairs",
        "Order new chairs for the meeting room.",
    );
    await daemon.invoke("jobs.cancel", { job: cancelled.id, justification: "The room is no longer rented." });
    return { running, blocked };
}

/** A stand-in for the test context `launchBrowser` takes: what it registers to run at the end runs in `cleanup`. */
function runContext(cleanups: Cleanup[]): TestContext {
    const context = {
        after: (fn: Cleanup) => cleanups.push(fn),
        skip: (message: string) => {
            throw new Error(message);
        },
    };
    return context as unknown as TestContext;
}

function numberedShooter(folder: string): (page: Page, step: string) => Promise<void> {
    let count = 0;
    return async (page, step) => {
        count += 1;
        const file = join(folder, `${String(count).padStart(2, "0")}-${step}.png`);
        await page.screenshot({ path: file, fullPage: true });
        console.log(`${String(count).padStart(2, "0")} ${step}  ${file}`);
    };
}

async function run(cleanups: Cleanup[]): Promise<void> {
    const env = await hermeticEnvIn(USABILITY_FOLDER);
    console.log(`Run folder: ${env.root}`);
    await writeFile(join(env.configDir, "config.toml"), SCHEDULES);
    const port = await freeLoopbackPort();
    const options = {
        hermetic: env,
        script: "gated",
        workerThreads: WORKER_THREADS,
        turnEndRule: true,
        networkListener: true,
        fixedPort: port,
    } as const;
    let daemon = startDaemon(options);
    cleanups.push(async () => {
        daemon.releaseRuns();
        daemon.kill9();
        await daemon.exited;
    });
    await daemon.ready;
    const jobs = await seedJobs(daemon);

    const noModelEnv = await hermeticEnvIn(env.root);
    await writeFile(join(noModelEnv.piAgentDir, "settings.json"), "{}");
    const noModelDaemon = startDaemon({
        hermetic: noModelEnv,
        realModels: true,
        turnEndRule: false,
        networkListener: true,
    });
    cleanups.push(async () => {
        noModelDaemon.kill9();
        await noModelDaemon.exited;
    });

    const browser = await launchBrowser(runContext(cleanups), "chrome");
    if (browser === undefined) throw new Error("Chrome did not start");
    const world: World = {
        browser,
        port,
        jobs,
        runFolder: env.root,
        async restart() {
            daemon.signal("SIGTERM");
            await daemon.exited;
            daemon = startDaemon(options);
            await daemon.ready;
        },
        async startWithoutModel() {
            await noModelDaemon.ready;
            return noModelDaemon.networkPort();
        },
    };
    await walkJourneys(world, numberedShooter(env.root));
}

async function main(): Promise<void> {
    const cleanups: Cleanup[] = [];
    let exitCode = 0;
    try {
        await run(cleanups);
    } catch (error) {
        console.error(error);
        exitCode = 1;
    } finally {
        for (const cleanup of cleanups.reverse()) {
            try {
                await cleanup();
            } catch (error) {
                console.error(error);
                exitCode = 1;
            }
        }
    }
    process.exit(exitCode);
}

await main();

/** The overview on the Board follows the counts, the recent changes and the next schedule fires (S-006 AC-025.1, AC-025.2). */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { trackOperations } from "../support/hold_read.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const TEST_TIMEOUT_MS = scaled(120_000);
const FIRST_CHANGES_SHOWN = 5;
const FINISHED_JOBS = 3;
const CLOCK = new Date(2026, 10, 8, 1, 59, 0).toISOString();
const ISO_8601 = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const FAKE_STEPS = 8;
const FAKE_STEP_MS = 100;
const MOST_READS_IN_A_SECOND = 2;
const TIME = /\d{1,2}:\d{2}/;

type Job = { id: string; number: string };
type Counts = Record<string, number>;

const envs: HermeticEnv[] = [];
const daemons: DaemonProcess[] = [];

afterEach(async () => {
    for (const daemon of daemons.splice(0)) {
        daemon.kill9();
        await daemon.exited;
    }
    for (const env of envs.splice(0)) await env.dispose();
});

async function until(describeWait: string, check: () => Promise<boolean>): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (!(await check())) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${describeWait}`);
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
}

const statusOf = async (daemon: DaemonProcess, job: Job): Promise<string> =>
    ((await daemon.invoke("jobs.get", { job: job.id })) as { status: string }).status;

const changesRegion = (page: Page) => page.getByRole("region", { name: "Recent changes" });
const firesRegion = (page: Page) => page.getByRole("region", { name: "Next fires" });
const countsList = (page: Page) => page.getByRole("list", { name: "Jobs by status" });

/** Waits until the overview's counts read as `counts`, the four statuses in the order the Board shows them. */
const waitForCounts = (page: Page, counts: Counts) => {
    const wanted = [
        `To do: ${counts.to_do}`,
        `In progress: ${counts.in_progress}`,
        `Blocked: ${counts.blocked}`,
        `Done: ${counts.done}`,
    ];
    return until(`the counts ${wanted.join(", ")}`, async () => {
        const shown = await countsList(page).getByRole("listitem").allTextContents();
        return shown.join("|") === wanted.join("|");
    });
};

const changeKinds = async (page: Page): Promise<string[]> =>
    (await changesRegion(page).getByRole("listitem").allTextContents()).map((text) => text.split(" ")[0] ?? "");

/** One worker thread: the run of the answered job holds it, so a second job's lead waits and the job stays To do. */
async function startBoardDaemon(): Promise<{ daemon: DaemonProcess; port: number }> {
    const env = await createHermeticEnv();
    envs.push(env);
    const daemon = startDaemon({
        hermetic: env,
        script: "block-with-reason",
        workerThreads: 1,
        turnEndRule: true,
        networkListener: true,
    });
    daemons.push(daemon);
    await daemon.ready;
    return { daemon, port: await daemon.networkPort() };
}

/** A daemon whose schedule clock is in the past, with the entries `late` (04:00) and `middle` (03:00). */
async function startScheduleDaemon(): Promise<DaemonProcess> {
    const env = await createHermeticEnv();
    envs.push(env);
    await writeFile(
        join(env.configDir, "config.toml"),
        `[[schedule]]\nname = "late"\ncron = "0 4 * * *"\nrequest = "Late."\n\n` +
            `[[schedule]]\nname = "middle"\ncron = "0 3 * * *"\nrequest = "Middle."\n`,
    );
    const daemon = startDaemon({
        hermetic: env,
        script: "echo",
        turnEndRule: false,
        networkListener: true,
        scheduleClock: CLOCK,
    });
    daemons.push(daemon);
    await daemon.ready;
    return daemon;
}

describe("the overview on the Board in chrome", () => {
    it("follows the counts and the recent changes with no reload, shows older changes on request and opens a job", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startBoardDaemon();
        for (let index = 0; index < FINISHED_JOBS; index++) {
            const finished = (await daemon.invoke("jobs.create", { text: `finished ${index}` })) as Job;
            await daemon.invoke("jobs.cancel", { job: finished.id, justification: "not needed" });
        }
        const first = (await daemon.invoke("jobs.create", { text: "which colour" })) as Job;
        await until("the first job to be blocked", async () => (await statusOf(daemon, first)) === "blocked");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/"));
        await waitForCounts(page, { to_do: 0, in_progress: 0, blocked: 1, done: FINISHED_JOBS });
        await page.evaluate(() => Object.assign(globalThis, { notReloaded: true }));

        await daemon.invoke("jobs.resume", { job: first.id, text: "blue" });
        await waitForCounts(page, { to_do: 0, in_progress: 1, blocked: 0, done: FINISHED_JOBS });
        const second = (await daemon.invoke("jobs.create", { text: "the second job" })) as Job;
        await waitForCounts(page, { to_do: 1, in_progress: 1, blocked: 0, done: FINISHED_JOBS });
        await daemon.invoke("jobs.update", { job: first.id, definitionOfDone: "The wall is blue" });
        await daemon.invoke("jobs.cancel", { job: second.id, justification: "not needed" });
        await waitForCounts(page, { to_do: 0, in_progress: 1, blocked: 0, done: FINISHED_JOBS + 1 });
        daemon.releaseRuns();
        await waitForCounts(page, { to_do: 0, in_progress: 0, blocked: 0, done: FINISHED_JOBS + 2 });

        await until("the five newest changes", async () => (await changeKinds(page)).length === FIRST_CHANGES_SHOWN);
        t.assert.deepEqual(await changeKinds(page), ["Completed", "Cancelled", "Created", "Answered", "Blocked"]);
        const newest = changesRegion(page).getByRole("listitem").first();
        t.assert.match((await newest.textContent()) ?? "", new RegExp(`${first.number}( |$)`));
        t.assert.match((await newest.textContent()) ?? "", TIME);
        t.assert.doesNotMatch((await page.locator("main").textContent()) ?? "", ISO_8601);

        await changesRegion(page).getByRole("button", { name: "More changes" }).click();
        await until("older changes", async () => (await changeKinds(page)).length > FIRST_CHANGES_SHOWN);
        t.assert.equal((await changeKinds(page))[FIRST_CHANGES_SHOWN], "Created");
        t.assert.equal(await page.evaluate(() => "notReloaded" in globalThis), true);

        await changesRegion(page)
            .getByRole("link", { name: new RegExp(`^${first.number}( |$)`) })
            .first()
            .click();
        await page.waitForFunction(() => location.hash.startsWith("#/jobs/"), undefined, { timeout: WAIT_MS });
        t.assert.equal(new URL(page.url()).hash, `#/jobs/${first.number}`);
    });

    it("shows the next fires soonest first, adds an entry created before them with no reload and opens Schedules", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const daemon = await startScheduleDaemon();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await page.goto(pageUrl(await daemon.networkPort(), "/ui/#/"));
        await firesRegion(page).getByRole("link", { name: "middle" }).waitFor({ timeout: WAIT_MS });
        await page.evaluate(() => Object.assign(globalThis, { notReloaded: true }));
        const names = async () =>
            (await firesRegion(page).getByRole("listitem").allTextContents()).map((text) => text.split(" ")[0]);
        t.assert.deepEqual(await names(), ["middle", "late"]);
        t.assert.match((await firesRegion(page).getByRole("listitem").first().textContent()) ?? "", TIME);

        await daemon.invoke("schedules.create", { name: "early", cron: "0 2 * * *", request: "Early." });

        await until("the new entry first", async () => (await names())[0] === "early");
        t.assert.deepEqual(await names(), ["early", "middle", "late"]);
        t.assert.equal(await page.evaluate(() => "notReloaded" in globalThis), true);

        await firesRegion(page).getByRole("link", { name: "early" }).click();
        await page.waitForFunction(() => location.hash === "#/schedules", undefined, { timeout: WAIT_MS });
    });

    it("reads schedules.list at most once a second while the soonest due time stays in the past", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const daemon = await startScheduleDaemon();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.clock.install({ time: new Date() });
        let reads = 0;
        page.on("request", (request) => {
            if (request.url().endsWith("/operations/schedules.list")) reads++;
        });
        const calls = trackOperations(page);

        await page.goto(pageUrl(await daemon.networkPort(), "/ui/#/"));
        await firesRegion(page).getByRole("link", { name: "middle" }).waitFor({ timeout: WAIT_MS });
        await calls.settled();
        const before = reads;
        for (let step = 0; step < FAKE_STEPS; step++) {
            await page.clock.runFor(FAKE_STEP_MS);
            await calls.settled();
        }

        const extra = reads - before;
        t.assert.equal(extra <= MOST_READS_IN_A_SECOND, true, `${extra} reads in ${FAKE_STEPS * FAKE_STEP_MS} ms`);
    });
});

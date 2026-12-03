/**
 * S-006 AC-018.1 and AC-019.1: what the Board and the Job page do with a change and with 500 jobs. The times of
 * REQ-018 and REQ-019 are speed budgets that `npm run test:perf` shows (`test/perf/web_speed.test.ts`); these tests
 * measure no time.
 */
import { afterEach, describe, it } from "node:test";
import { type BrowserName, launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { type FeedWatch, watchFeed } from "../support/feed_watch.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { createJobs, type ScaleJob } from "../support/scale_rig.ts";
import { scaled } from "../support/time_scale.ts";

const BROWSERS: BrowserName[] = ["chrome", "msedge", "firefox"];
const WAIT_MS = scaled(20_000);
const TEST_TIMEOUT_MS = scaled(180_000);
const JOB_COUNT = 500;
const BOARD_CARD = "main .board-card";
const BOARD_DONE = "main .board-column[data-status='done']";
const JOB_STATUS = "main .job-field[data-field='status'] .job-value";
// A mark the test leaves in each page's window: a reload would remove it.
const NO_RELOAD_MARK = "boardScaleMark";

const envs: HermeticEnv[] = [];
const daemons: DaemonProcess[] = [];
const watches: FeedWatch[] = [];

afterEach(async () => {
    for (const watch of watches.splice(0)) watch.close();
    for (const daemon of daemons.splice(0)) {
        daemon.kill9();
        await daemon.exited;
    }
    for (const env of envs.splice(0)) await env.dispose();
});

async function startRig(jobCount: number): Promise<{ daemon: DaemonProcess; port: number; jobs: ScaleJob[] }> {
    const env = await createHermeticEnv();
    envs.push(env);
    const daemon = startDaemon({ hermetic: env, script: "echo", turnEndRule: false, networkListener: true });
    daemons.push(daemon);
    await daemon.ready;
    const jobs = await createJobs(daemon, jobCount);
    return { daemon, port: await daemon.networkPort(), jobs };
}

const cardCount = () => document.querySelectorAll("main .board-card").length;

for (const name of BROWSERS) {
    describe(`a change and a full board in ${name}`, () => {
        it("shows a status change on the Board and the Job page from the feed event, with no reload", {
            timeout: TEST_TIMEOUT_MS,
        }, async (t) => {
            const browser = await launchBrowser(t, name);
            if (browser === undefined) return;
            const { daemon, port, jobs } = await startRig(1);
            const job = jobs[0] as ScaleJob;
            const context = await browser.newContext();
            const board = await context.newPage();
            await board.goto(pageUrl(port, "/ui/#/"));
            await board.waitForSelector(`${BOARD_CARD} a[href='#/jobs/${job.number}']`, { timeout: WAIT_MS });
            const jobPage = await context.newPage();
            await jobPage.goto(pageUrl(port, `/ui/#/jobs/${job.number}`));
            await jobPage.waitForSelector(JOB_STATUS, { timeout: WAIT_MS });
            t.assert.notEqual(await jobPage.locator(JOB_STATUS).textContent(), "Done");
            for (const page of [board, jobPage]) {
                await page.evaluate((mark) => Object.assign(window, { [mark]: true }), NO_RELOAD_MARK);
            }
            const feed = await watchFeed(port);
            watches.push(feed);

            const event = feed.nextDelta((delta) => delta.type === "job_done" && delta.number === job.number);
            await daemon.invoke("jobs.cancel", { job: job.id, justification: "not needed" });
            await event;
            await board.waitForFunction(
                (css) => document.querySelector(css) !== null,
                `${BOARD_DONE} a[href='#/jobs/${job.number}']`,
                {
                    timeout: WAIT_MS,
                },
            );
            await jobPage.waitForFunction((css) => document.querySelector(css)?.textContent === "Done", JOB_STATUS, {
                timeout: WAIT_MS,
            });

            for (const page of [board, jobPage]) {
                const isMarked = await page.evaluate(
                    (mark) => (window as unknown as Record<string, unknown>)[mark],
                    NO_RELOAD_MARK,
                );
                t.assert.equal(isMarked, true, `${page.url()} was reloaded`);
            }
        });

        it("shows all 500 jobs on the Board, and a click opens that job's page", {
            timeout: TEST_TIMEOUT_MS,
        }, async (t) => {
            const browser = await launchBrowser(t, name);
            if (browser === undefined) return;
            const { port, jobs } = await startRig(JOB_COUNT);
            const job = jobs[JOB_COUNT - 1] as ScaleJob;
            const page = await browser.newPage();
            await page.goto(pageUrl(port, "/ui/#/"));
            await page.waitForFunction(
                (count) => document.querySelectorAll("main .board-card").length >= count,
                JOB_COUNT,
                {
                    timeout: WAIT_MS,
                },
            );
            t.assert.equal(await page.evaluate(cardCount), JOB_COUNT);
            const shownNumbers = await page
                .locator(`${BOARD_CARD} a[href^='#/jobs/']`)
                .evaluateAll((links) => links.map((link) => link.getAttribute("href")));
            t.assert.deepEqual(
                new Set(shownNumbers),
                new Set(jobs.map((each) => `#/jobs/${each.number}`)),
                "The Board does not show each job once",
            );

            await page.locator(`${BOARD_CARD} a[href='#/jobs/${job.number}']`).click();
            await page.waitForSelector(JOB_STATUS, { timeout: WAIT_MS });
            t.assert.equal(await page.locator("main .job-number").textContent(), job.number);
        });
    });
}

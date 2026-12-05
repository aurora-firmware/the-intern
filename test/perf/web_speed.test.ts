/**
 * The speed budgets of S-006 REQ-018 and REQ-019, timed in Chrome: AC-018.2 (a change shows within 2 seconds of its
 * feed event) and AC-019.4 (a page opens within 3 seconds, a click and an expanding answer within 500 milliseconds).
 *
 * This is the demonstration `npm run test:perf` runs before a release, on a machine doing no other work
 * (`docs/development/releasing.md`). It is not part of `npm test`: a stopwatch on a shared machine measures the
 * machine's load as much as the page. Each test prints every value it measured against its budget, then fails when one
 * is over. Each value is the best of up to three attempts, so one sample delayed by scheduling does not decide it.
 */
import { afterEach, describe, it, type TestContext } from "node:test";
import type { Browser, Page } from "playwright-core";
import { bestOf } from "../support/best_of.ts";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { withColdContext } from "../support/cold_context.ts";
import { type DaemonProcess, type FakeScript, startDaemon } from "../support/daemon_process.ts";
import { type FeedWatch, watchFeed } from "../support/feed_watch.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { buildLongJob, createJobs, LONG_RESULT_BYTES, type ScaleJob } from "../support/scale_rig.ts";
import { scaled } from "../support/time_scale.ts";

const BROWSER = "chrome";
const WAIT_MS = scaled(60_000);
const TEST_TIMEOUT_MS = scaled(600_000);
const CHANGE_BUDGET_MS = 2000;
const PAGE_OPEN_BUDGET_MS = 3000;
const INTERACTION_BUDGET_MS = 500;
const ATTEMPTS = 3;
const JOB_COUNT = 500;
const LONG_ENTRIES = 2000;
const BOARD_CARD = "main .board-card";
const BOARD_DONE = "main .board-column[data-status='done']";
const JOB_STATUS = "main .job-field[data-field='status'] .job-value";
// A tool call is one line until it is opened; its long result then shows collapsed, with a button for the rest.
const LONG_CALL = "main details.activity .activity-tool-call";
const LONG_ENTRY = "main details.activity .activity-tool-result:has(button.output-more)";

type Measurement = { what: string; ms: number; budgetMs: number };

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

async function startRig(script: FakeScript): Promise<{ daemon: DaemonProcess; port: number }> {
    const env = await createHermeticEnv();
    envs.push(env);
    const daemon = startDaemon({ hermetic: env, script, turnEndRule: false, networkListener: true });
    daemons.push(daemon);
    await daemon.ready;
    return { daemon, port: await daemon.networkPort() };
}

/** The milliseconds from `startedAt` until the selector matches in the page, checked on every frame. */
async function msUntilShown(page: Page, startedAt: number, selector: string): Promise<number> {
    await page.waitForFunction((css) => document.querySelector(css) !== null, selector, {
        timeout: WAIT_MS,
        polling: "raf",
    });
    return Date.now() - startedAt;
}

/** Prints every measurement against its budget, then fails the test if one is over. */
function report(t: TestContext, measurements: Measurement[]): void {
    for (const { what, ms, budgetMs } of measurements) {
        const verdict = ms <= budgetMs ? "within" : "OVER";
        t.diagnostic(`${what}: ${Math.round(ms)} ms, ${verdict} the budget of ${budgetMs} ms`);
    }
    const over = measurements.filter(({ ms, budgetMs }) => ms > budgetMs).map(({ what }) => what);
    t.assert.deepEqual(over, [], `over the budget: ${over.join(", ")}`);
}

async function openBoard(browser: Browser, port: number): Promise<number> {
    return withColdContext(browser, async (context) => {
        const page = await context.newPage();
        const started = Date.now();
        await page.goto(pageUrl(port, "/ui/#/"));
        await page.waitForFunction(
            (count) => document.querySelectorAll("main .board-card").length === count,
            JOB_COUNT,
            {
                timeout: WAIT_MS,
                polling: "raf",
            },
        );
        return Date.now() - started;
    });
}

async function openJobFromBoard(t: TestContext, browser: Browser, port: number, job: ScaleJob): Promise<number> {
    return withColdContext(browser, async (context) => {
        const page = await context.newPage();
        await page.goto(pageUrl(port, "/ui/#/"));
        await page.waitForFunction(
            (count) => document.querySelectorAll("main .board-card").length === count,
            JOB_COUNT,
            {
                timeout: WAIT_MS,
            },
        );
        const clicked = Date.now();
        await page.locator(`${BOARD_CARD} a[href='#/jobs/${job.number}']`).click();
        const elapsed = await msUntilShown(page, clicked, JOB_STATUS);
        t.assert.equal(await page.locator("main .job-number").textContent(), job.number);
        return elapsed;
    });
}

describe(`speed budgets in ${BROWSER}`, () => {
    it("AC-018.2: a status change shows on the Board and the Job page within 2 seconds of the feed event", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const browser = await launchBrowser(t, BROWSER);
        if (browser === undefined) return;
        const { daemon, port } = await startRig("echo");
        const jobs = await createJobs(daemon, ATTEMPTS);
        const context = await browser.newContext();
        const board = await context.newPage();
        await board.goto(pageUrl(port, "/ui/#/"));
        await board.waitForSelector(BOARD_CARD, { timeout: WAIT_MS });
        const feed = await watchFeed(port);
        watches.push(feed);

        // The pages are open when a change comes, so each attempt changes another job.
        let next = 0;
        const changeShown = await bestOf(
            ATTEMPTS,
            async () => {
                const job = jobs[next++] as ScaleJob;
                const jobPage = await context.newPage();
                await jobPage.goto(pageUrl(port, `/ui/#/jobs/${job.number}`));
                await jobPage.waitForSelector(JOB_STATUS, { timeout: WAIT_MS });
                const event = feed.nextDelta((delta) => delta.type === "job_done" && delta.number === job.number);
                await daemon.invoke("jobs.cancel", { job: job.id, justification: "not needed" });
                const { readAt } = await event;
                const onBoard = await msUntilShown(board, readAt, `${BOARD_DONE} a[href='#/jobs/${job.number}']`);
                await jobPage.waitForFunction(
                    (css) => document.querySelector(css)?.textContent === "Done",
                    JOB_STATUS,
                    { timeout: WAIT_MS, polling: "raf" },
                );
                const onJobPage = Date.now() - readAt;
                await jobPage.close();
                return Math.max(onBoard, onJobPage);
            },
            CHANGE_BUDGET_MS,
        );

        report(t, [{ what: "The change on the Board and the Job page", ms: changeShown, budgetMs: CHANGE_BUDGET_MS }]);
    });

    it("AC-019.4: a Board of 500 jobs and a job of 2,000 entries open within 3 seconds, a click and an expanding answer within 500 ms", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const browser = await launchBrowser(t, BROWSER);
        if (browser === undefined) return;
        const board = await startRig("echo");
        const jobs = await createJobs(board.daemon, JOB_COUNT);
        const long = await startRig("long-output");
        const longJob = await buildLongJob(long.daemon, "long", LONG_ENTRIES);
        const longJobUrl = pageUrl(long.port, `/ui/#/jobs/${longJob.number}`);

        const boardOpened = await bestOf(ATTEMPTS, () => openBoard(browser, board.port), PAGE_OPEN_BUDGET_MS);
        const jobOpened = await bestOf(
            ATTEMPTS,
            () => openJobFromBoard(t, browser, board.port, jobs[JOB_COUNT - 1] as ScaleJob),
            INTERACTION_BUDGET_MS,
        );
        const longOpened = await bestOf(
            ATTEMPTS,
            () =>
                withColdContext(browser, async (context) => {
                    const page = await context.newPage();
                    const started = Date.now();
                    await page.goto(longJobUrl);
                    return msUntilShown(page, started, LONG_CALL);
                }),
            PAGE_OPEN_BUDGET_MS,
        );
        // Expanding is one-way, so each attempt expands on a page it opened itself, in a context of its own.
        const expanded = await bestOf(
            ATTEMPTS,
            () =>
                withColdContext(browser, async (context) => {
                    const page = await context.newPage();
                    await page.goto(longJobUrl);
                    await page.click(`${LONG_CALL} > summary`, { timeout: WAIT_MS });
                    await page.waitForSelector(LONG_ENTRY, { timeout: WAIT_MS });
                    return page.evaluate(
                        ([selector, size]) =>
                            new Promise<number>((resolve) => {
                                // The selector stops matching once the button is gone, so the output is taken first.
                                const output = document.querySelector(`${selector} .output`) as HTMLElement;
                                const clickedAt = performance.now();
                                (document.querySelector(`${selector} button.output-more`) as HTMLElement).click();
                                const check = () => {
                                    if ((output.textContent ?? "").length >= size)
                                        resolve(performance.now() - clickedAt);
                                    else requestAnimationFrame(check);
                                };
                                check();
                            }),
                        [LONG_ENTRY, LONG_RESULT_BYTES] as [string, number],
                    );
                }),
            INTERACTION_BUDGET_MS,
        );

        report(t, [
            { what: `Opening the Board of ${JOB_COUNT} jobs`, ms: boardOpened, budgetMs: PAGE_OPEN_BUDGET_MS },
            { what: "The click on a job, until its page shows", ms: jobOpened, budgetMs: INTERACTION_BUDGET_MS },
            { what: `Opening the job of ${LONG_ENTRIES} entries`, ms: longOpened, budgetMs: PAGE_OPEN_BUDGET_MS },
            { what: "Expanding a 1 MiB output", ms: expanded, budgetMs: INTERACTION_BUDGET_MS },
        ]);
    });
});

/**
 * S-006 AC-019.2 and AC-019.3: what a Job page reads, holds and is sent for a job of 2,000 activity entries. The times
 * of REQ-019 are speed budgets that `npm run test:perf` shows (`test/perf/web_speed.test.ts`); these tests measure no
 * time.
 *
 * Building the long job is most of the cost, so the file builds one daemon with a long and a short job once, when the
 * first test that has a browser needs them, and every test of every browser uses them. Only the test of AC-019.3
 * changes them, by one short input to each job per browser, and no test depends on what an earlier one left: each
 * reads the entries it expects from the daemon when it starts.
 */
import { describe, it, type TestContext } from "node:test";
import type { Browser, Page } from "playwright-core";
import { type BrowserName, launchBrowser, pageUrl } from "../support/browser.ts";
import { keepForFile } from "../support/cleanup.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import {
    buildLongJob,
    ENTRIES_PER_READ,
    LONG_RESULT_BYTES,
    type LongJob,
    newestEntryIds,
    submit,
    TEXT_ONLY,
} from "../support/scale_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { startWebProxy, type WebProxy } from "../support/web_proxy.ts";

const BROWSERS: BrowserName[] = ["chrome", "msedge", "firefox"];
const WAIT_MS = scaled(60_000);
const TEST_TIMEOUT_MS = scaled(600_000);
const LONG_ENTRIES = 2000;
const SHORT_ENTRIES = 20;
// What a collapsed output may hold at most: `COLLAPSE_BYTES` of `web/ui/model/activity.ts`.
const COLLAPSED_OUTPUT_MAX = 2048;
const SHORT_ENTRY_TEXT = `${TEXT_ONLY}one more`;
const ENTRIES_OPERATION = "/operations/conversations.entries";
const SECTION = "main details.activity";
const ENTRY = `${SECTION} .activity-entry`;
// The one tool call among the newest entries: a line that opens to its long result, collapsed.
const LONG_CALL = `${SECTION} .activity-tool-call`;
const LONG_ENTRY = `${SECTION} .activity-tool-result:has(button.output-more)`;

type Rig = { daemon: DaemonProcess; port: number; long: LongJob; short: LongJob };

let rig: Promise<Rig> | undefined;

async function buildRig(): Promise<Rig> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({ hermetic: env, script: "long-output", turnEndRule: false, networkListener: true });
    await daemon.ready;
    const long = await buildLongJob(daemon, "long", LONG_ENTRIES);
    const short = await buildLongJob(daemon, "short", SHORT_ENTRIES);
    return { daemon, port: await daemon.networkPort(), long, short };
}

/** The file's daemon and jobs, built by the first caller and kept until the file ends. */
const sharedRig = (): Promise<Rig> => {
    rig ??= keepForFile(buildRig);
    return rig;
};

const jobUrl = (port: number, job: LongJob) => pageUrl(port, `/ui/#/jobs/${job.number}`);

/** Whether a feed event is a delta of the conversation's own stream. */
const isDeltaOf = (event: string, conversationId: string) =>
    event.startsWith("event: delta\n") && event.includes(`"conversationId":${JSON.stringify(conversationId)}`);

/** A proxy and a browser that sends every request through it; `undefined` when the browser is not installed. */
async function proxiedBrowser(t: TestContext, name: BrowserName) {
    const proxy = await startWebProxy();
    const browser = await launchBrowser(t, name, { proxyPort: proxy.port });
    return browser === undefined ? undefined : { browser, proxy };
}

/**
 * Opens the job's page and resolves once the page shows entries and the proxy has carried the snapshots of the
 * instance feed and of the lead's feed. The conversation is idle, so nothing follows them until the test submits.
 */
async function openedPage(browser: Browser, proxy: WebProxy, port: number, job: LongJob): Promise<Page> {
    const instanceSnapshot = proxy.nextFeedEvent(
        (event) => event.startsWith("event: snapshot\n") && event.includes('data: {"conversations":'),
    );
    const leadSnapshot = proxy.nextFeedEvent(
        (event) =>
            event.startsWith("event: snapshot\n") && event.includes(`"conversationId":${JSON.stringify(job.lead)}`),
    );
    const page = await browser.newPage();
    await page.goto(jobUrl(port, job));
    await page.waitForSelector(ENTRY, { timeout: WAIT_MS });
    await Promise.all([instanceSnapshot, leadSnapshot]);
    return page;
}

/**
 * The bytes the feed connections carry from the submit of one short input until the run has ended on both: the
 * lead's stream has sent the answer and then the end of the run (`busy` false), and the instance stream has sent
 * `run_finished`. Those are the last events of a run, so nothing of this input comes after them.
 */
async function bytesForOneShortEntry(
    daemon: DaemonProcess,
    proxy: WebProxy,
    page: Page,
    lead: string,
    requestId: string,
): Promise<number> {
    const answerSelector = `${ENTRY}[data-kind='pi.assistant']`;
    const shown = await page.locator(answerSelector).count();
    let hasAnswer = false;
    const leadRunEnded = proxy.nextFeedEvent((event) => {
        if (!isDeltaOf(event, lead)) return false;
        hasAnswer ||= event.includes('"kind":"pi.assistant"');
        return hasAnswer && event.includes('"busy":false');
    });
    const runFinished = proxy.nextFeedEvent(
        (event) =>
            event.startsWith("event: delta\n") &&
            event.includes('"type":"run_finished"') &&
            event.includes(`"conversationId":${JSON.stringify(lead)}`),
    );
    const before = proxy.feedBytes();
    await submit(daemon, lead, requestId, SHORT_ENTRY_TEXT);
    await page.waitForFunction(
        ([css, count]) => document.querySelectorAll(css).length > count,
        [answerSelector, shown] as [string, number],
        { timeout: WAIT_MS },
    );
    await Promise.all([leadRunEnded, runFinished]);
    return proxy.feedBytes() - before;
}

/** Counts the entries the page's `conversations.entries` reads return, from the moment it is called. */
function countEntryReads(page: Page) {
    const requests: Promise<number>[] = [];
    page.on("request", (request) => {
        if (new URL(request.url()).pathname !== ENTRIES_OPERATION) return;
        requests.push(
            request.response().then(async (response) => {
                if (response === null) throw new Error("a conversations.entries read got no answer");
                return ((await response.json()) as { result: { entries: unknown[] } }).result.entries.length;
            }),
        );
    });
    return {
        /** The number of reads started so far. */
        started: () => requests.length,
        /** The entries of every read started so far, once they have all been answered. */
        entries: async () => (await Promise.all(requests)).reduce((sum, count) => sum + count, 0),
    };
}

describe("a job of 2,000 entries", () => {
    for (const name of BROWSERS) {
        it(`shows the newest entries in ${name} after reading no more than 500, with a long output collapsed until expanded`, {
            timeout: TEST_TIMEOUT_MS,
        }, async (t) => {
            const browser = await launchBrowser(t, name);
            if (browser === undefined) return;
            const { daemon, port, long } = await sharedRig();
            const newest = await newestEntryIds(daemon, long.lead);
            const page = await browser.newPage();
            const reads = countEntryReads(page);

            await page.goto(jobUrl(port, long));
            await page.waitForSelector(`${ENTRY}[data-entry-id='${newest[0]}']`, { timeout: WAIT_MS });
            const readBeforeShown = await reads.entries();
            t.assert.equal(reads.started() > 0, true, "The page showed entries without reading any");
            t.assert.equal(
                readBeforeShown <= ENTRIES_PER_READ,
                true,
                `The page read ${readBeforeShown} entries before it showed the newest, over ${ENTRIES_PER_READ}`,
            );
            const shownIds = await page
                .locator(ENTRY)
                .evaluateAll((entries) => entries.map((entry) => entry.getAttribute("data-entry-id")));
            const newestIds = new Set(newest);
            t.assert.deepEqual(
                shownIds.filter((id) => id === null || !newestIds.has(id)),
                [],
                `The page shows entries older than the newest ${ENTRIES_PER_READ}`,
            );

            t.assert.equal(await page.locator(LONG_CALL).count(), 1, "The newest entries hold one tool call");
            await page.click(`${LONG_CALL} > summary`);
            await page.waitForSelector(LONG_ENTRY, { timeout: WAIT_MS });
            const longEntry = page.locator(LONG_ENTRY);
            t.assert.equal(await longEntry.count(), 1, "The newest entries hold no collapsed long output");
            const longEntryId = await longEntry.getAttribute("data-entry-id");
            const collapsed = (await longEntry.locator(".output").textContent()) ?? "";
            t.assert.equal(
                collapsed.length > 0 && collapsed.length <= COLLAPSED_OUTPUT_MAX,
                true,
                `The collapsed output holds ${collapsed.length} characters`,
            );
            const pageText = await page.evaluate(() => document.body.textContent?.length ?? 0);
            t.assert.equal(
                pageText < LONG_RESULT_BYTES / 10,
                true,
                `The page holds ${pageText} characters, a large part of the ${LONG_RESULT_BYTES}-byte output`,
            );

            await longEntry.locator("button.output-more").click();
            const expanded = `${SECTION} .activity-tool-result[data-entry-id='${longEntryId}'] .output`;
            await page.waitForFunction(
                ([css, size]) => document.querySelector(css)?.textContent?.length === size,
                [expanded, LONG_RESULT_BYTES] as [string, number],
                { timeout: WAIT_MS },
            );
            t.assert.equal(await page.locator(`${expanded}.output-collapsed`).count(), 0);
            const readInAll = await reads.entries();
            t.diagnostic(`entries read: ${readBeforeShown} before the newest showed, ${readInAll} in all`);
            t.assert.equal(readInAll <= ENTRIES_PER_READ, true, `The page read ${readInAll} entries in all`);
        });
    }
});

describe("one more entry on a job of 2,000 entries", () => {
    for (const name of BROWSERS) {
        it(`sends ${name} no more data for a new short entry with 2,000 entries than with 20`, {
            timeout: TEST_TIMEOUT_MS,
        }, async (t) => {
            const onLong = await proxiedBrowser(t, name);
            if (onLong === undefined) return;
            const { daemon, port, long, short } = await sharedRig();
            const longPage = await openedPage(onLong.browser, onLong.proxy, port, long);
            const longBytes = await bytesForOneShortEntry(
                daemon,
                onLong.proxy,
                longPage,
                long.lead,
                `one-more-${name}-${long.lead}`,
            );
            const onShort = await proxiedBrowser(t, name);
            if (onShort === undefined) return;
            const shortPage = await openedPage(onShort.browser, onShort.proxy, port, short);
            const shortBytes = await bytesForOneShortEntry(
                daemon,
                onShort.proxy,
                shortPage,
                short.lead,
                `one-more-${name}-${short.lead}`,
            );

            t.diagnostic(
                `feed bytes for one entry: ${longBytes} with ${LONG_ENTRIES} entries, ${shortBytes} with ${SHORT_ENTRIES}`,
            );
            t.assert.equal(longBytes > 0, true, "The feed carried nothing for the new entry");
            t.assert.equal(
                longBytes <= shortBytes,
                true,
                `One short entry with ${LONG_ENTRIES} entries took ${longBytes} bytes, over the ${shortBytes} with ${SHORT_ENTRIES}`,
            );
        });
    }
});

import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, type FakeScript, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { holdNextRead } from "../support/hold_read.ts";
import { waitForJobStatus } from "../support/job_status.ts";
import { themeColor } from "../support/theme.ts";
import { scaled } from "../support/time_scale.ts";
import { startWebProxy } from "../support/web_proxy.ts";

const WAIT_MS = scaled(20_000);
const TEST_TIMEOUT_MS = scaled(120_000);

type Job = { id: string; number: string; title: string };

async function startNetworkDaemon(script: FakeScript): Promise<{ daemon: DaemonProcess; port: number }> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({ hermetic: env, script, turnEndRule: script !== "echo", networkListener: true });
    await daemon.ready;
    return { daemon, port: await daemon.networkPort() };
}

const fieldText = (page: Page, name: string) => page.locator(`main .job-field[data-field="${name}"] .job-value`);
const worklogTexts = (page: Page) => page.locator("main [data-section='worklog'] .job-entry p").allTextContents();
const historyCaptions = (page: Page) =>
    page
        .locator("main [data-section='history'] .job-entry .caption, main [data-section='worklog'] .job-entry .caption")
        .allTextContents();
const historyTexts = (page: Page) => page.locator("main [data-section='history'] .job-entry p").allTextContents();

async function openJob(page: Page, port: number, number: string): Promise<void> {
    await page.goto(pageUrl(port, `/ui/#/jobs/${number}`));
    await page.waitForSelector("main .job-field, main .job-missing");
}

const waitForText = (page: Page, selector: string, text: string) =>
    page.waitForFunction(
        ([css, wanted]) => document.querySelector(css)?.textContent === wanted,
        [selector, text] as [string, string],
        { timeout: WAIT_MS },
    );

/** The snapshot of the instance feed, not that of a conversation. */
const isInstanceSnapshot = (event: string): boolean =>
    event.includes("event: snapshot") && !event.includes('"conversationId"');

describe("the Job page's record in chrome", () => {
    it("shows every field, the resolution, the justification, the worklog and the history of a completed job", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startNetworkDaemon("echo");
        const job = (await daemon.invoke("jobs.create", { text: "paint the shed" })) as Job;
        await daemon.invoke("jobs.update", {
            job: job.id,
            title: "Paint the shed",
            description: "Two coats of green",
            definitionOfDone: "The shed is green",
        });
        await daemon.invoke("jobs.worklog.add", { job: job.id, text: "bought the paint" });
        await daemon.invoke("jobs.worklog.add", { job: job.id, text: "first coat done" });
        // The job starts on its lead's admission grant, after the lead's prompt is read.
        await waitForJobStatus(
            async () => ((await daemon.invoke("jobs.get", { job: job.id })) as { status: string }).status,
            "in_progress",
        );
        await daemon.invoke("jobs.complete", { job: job.id, justification: "both coats dry" });
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await openJob(page, port, job.number);

        await waitForText(page, "main .job-field[data-field='status'] .job-value", "Done");
        t.assert.equal(await page.locator("main .job-number").textContent(), job.number);
        t.assert.equal(await fieldText(page, "title").textContent(), "Paint the shed");
        t.assert.equal(await fieldText(page, "description").textContent(), "Two coats of green");
        t.assert.equal(await fieldText(page, "definition-of-done").textContent(), "The shed is green");
        t.assert.match((await fieldText(page, "origin").textContent()) ?? "", /^Request by /);
        t.assert.equal(await fieldText(page, "resolution").textContent(), "completed");
        t.assert.equal(await fieldText(page, "justification").textContent(), "both coats dry");
        t.assert.equal(await page.locator("main .job-field[data-field='blocked-reason']").count(), 0);
        t.assert.deepEqual(await worklogTexts(page), ["bought the paint", "first coat done"]);
        t.assert.equal(
            (await historyTexts(page)).some((text) => text.startsWith("Title: ")),
            true,
        );
    });

    it("says the job doesn't exist and links back to the Board for an unknown short number", async (t) => {
        const { port } = await startNetworkDaemon("echo");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await openJob(page, port, "W-999");

        t.assert.match((await page.locator("main .job-missing").textContent()) ?? "", /W-999 doesn't exist/);
        t.assert.equal(await page.locator("main .job-missing a[href='#/']").count(), 1);
        t.assert.equal(await page.locator("main .error").count(), 0);
        t.assert.equal(await page.locator(".connection-banner").count(), 0);
    });

    it("shows a changed title, a new worklog entry and the justification of a finished job with no reload", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startNetworkDaemon("echo");
        const job = (await daemon.invoke("jobs.create", { text: "tidy up" })) as Job;
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openJob(page, port, job.number);
        await page.evaluate(() => Object.assign(globalThis, { notReloaded: true }));

        await daemon.invoke("jobs.update", { job: job.id, title: "Tidy the yard" });
        await waitForText(page, "main .job-field[data-field='title'] .job-value", "Tidy the yard");
        await daemon.invoke("jobs.worklog.add", { job: job.id, text: "raked the leaves" });
        await page.waitForFunction(
            () => document.querySelectorAll("main [data-section='worklog'] .job-entry").length === 1,
            {
                timeout: WAIT_MS,
            },
        );
        await daemon.invoke("jobs.cancel", { job: job.id, justification: "the yard is gone" });
        await waitForText(page, "main .job-field[data-field='justification'] .job-value", "the yard is gone");

        t.assert.equal(await fieldText(page, "status").textContent(), "Done");
        t.assert.equal(await fieldText(page, "resolution").textContent(), "cancelled");
        t.assert.deepEqual(await worklogTexts(page), ["raked the leaves"]);
        t.assert.equal(
            (await historyTexts(page)).some((text) => text.startsWith("Title: ")),
            true,
        );
        t.assert.equal(await page.evaluate(() => "notReloaded" in globalThis), true);
    });

    it("shows the history in the page's own words and every entry's time in local time, not ISO 8601 (B-088)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startNetworkDaemon("echo");
        const job = (await daemon.invoke("jobs.create", { text: "tidy up" })) as Job;
        await daemon.invoke("jobs.update", { job: job.id, title: "Tidy the yard" });
        await daemon.invoke("jobs.worklog.add", { job: job.id, text: "raked the leaves" });
        await daemon.invoke("jobs.cancel", { job: job.id, justification: "the yard is gone" });
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await (await browser.newContext({ timezoneId: "Asia/Kolkata", locale: "en-US" })).newPage();

        await openJob(page, port, job.number);
        await waitForText(page, "main .job-field[data-field='justification'] .job-value", "the yard is gone");
        // The history sits in a tab not shown at first, so its rows are there but hidden.
        await page.waitForSelector("main [data-section='history'] .job-entry", { state: "attached" });

        const history = await historyTexts(page);
        t.assert.equal(history.includes("Resolution: none → cancelled: the yard is gone"), true, history.join("|"));
        t.assert.equal(
            history.some((text) => text.startsWith("Status: ") && text.endsWith("→ Done")),
            true,
            history.join("|"),
        );
        t.assert.equal(
            history.some((text) => /\b(to_do|in_progress|null)\b|\{/.test(text)),
            false,
            history.join("|"),
        );
        const captions = await historyCaptions(page);
        t.assert.equal(captions.length > 2, true);
        for (const caption of captions) t.assert.match(caption, /^\d{1,2}:\d{2}\s[AP]M /, caption);
    });

    it("shows a worklog entry it missed when the feed ends lagging", async (t) => {
        const { daemon, port } = await startNetworkDaemon("echo");
        const job = (await daemon.invoke("jobs.create", { text: "water the plants" })) as Job;
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();
        const snapshot = proxy.nextFeedEvent(isInstanceSnapshot);
        await openJob(page, port, job.number);
        // The feed is live once its snapshot has passed. The first entry shown ends the page's first read, and the
        // second, written after it, comes after the snapshot in the feed: the page has applied the snapshot and no read
        // of it is still under way.
        await snapshot;
        for (const [index, text] of ["written while listening", "written while listening, too"].entries()) {
            await daemon.invoke("jobs.worklog.add", { job: job.id, text });
            await page.waitForFunction(
                (wanted) => document.querySelectorAll("main [data-section='worklog'] .job-entry").length === wanted,
                index + 1,
                { timeout: WAIT_MS },
            );
        }

        proxy.dropFeedEvents();
        const held = await holdNextRead(page, port, "jobs.get");
        const dropped = proxy.nextFeedEvent((event) => event.includes('"type":"job_worklog_added"'));
        await daemon.invoke("jobs.worklog.add", { job: job.id, text: "written while deaf" });
        await dropped;
        proxy.forceFeedEnd("lagging");

        // The page's first read after the feed ended is the one held, so nothing it showed before can have read the entry.
        await held.isRead;
        t.assert.deepEqual(await worklogTexts(page), ["written while listening", "written while listening, too"]);
        held.release();

        await page.waitForFunction(
            () => document.querySelectorAll("main [data-section='worklog'] .job-entry").length === 3,
            {
                timeout: WAIT_MS,
            },
        );
        t.assert.deepEqual(await worklogTexts(page), [
            "written while listening",
            "written while listening, too",
            "written while deaf",
        ]);
    });

    it("puts a Blocked job's reason in the red Blocked box, its texts in a white card and its facts in the details", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startNetworkDaemon("block-with-reason");
        const job = (await daemon.invoke("jobs.create", { text: "which colour" })) as Job;
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, `/ui/#/jobs/${job.number}`));
        await page.waitForSelector("main .job-field[data-field='blocked-reason']", { timeout: WAIT_MS });

        t.assert.equal(await page.locator("main .job-heading .job-number").textContent(), job.number);
        const blocked = page.locator("main .job-blocked");
        t.assert.match(
            (await blocked.locator(".job-field[data-field='blocked-reason']").textContent()) ?? "",
            /which colour/,
        );
        t.assert.equal(
            await blocked.evaluate((el) => getComputedStyle(el).backgroundColor),
            await themeColor(page, "--color-danger-tint"),
        );
        const text = page.locator("main .job-text.card");
        for (const name of ["description", "definition-of-done"]) {
            t.assert.equal(await text.locator(`.job-field[data-field="${name}"]`).count(), 1, name);
        }
        t.assert.equal(
            await text.evaluate((el) => getComputedStyle(el).backgroundColor),
            await themeColor(page, "--color-light"),
        );
        const details = page.locator("main .job-details");
        for (const name of ["status", "origin"]) {
            t.assert.equal(await details.locator(`.job-field[data-field="${name}"]`).count(), 1, name);
        }
        t.assert.equal(await details.locator(".job-field[data-field='status'] .job-value").textContent(), "Blocked");
    });

    it("shows Activity first, and moves to Worklog and History with the arrow keys alone (S-006 REQ-020)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startNetworkDaemon("echo");
        const job = (await daemon.invoke("jobs.create", { text: "tidy up" })) as Job;
        await daemon.invoke("jobs.worklog.add", { job: job.id, text: "raked the leaves" });
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openJob(page, port, job.number);
        const tab = (name: string) => page.getByRole("tab", { name, exact: true });
        /** Waits until the panel `id` is the one shown and its tab is the one focused and selected. */
        const waitForPanel = (id: string) =>
            page.waitForFunction(
                (wanted) =>
                    document.querySelector("main [role='tabpanel']:not([hidden])")?.id === `tabpanel-${wanted}` &&
                    document.activeElement?.id === `tab-${wanted}` &&
                    document.activeElement?.getAttribute("aria-selected") === "true",
                id,
                { timeout: WAIT_MS },
            );
        await tab("Activity").waitFor({ timeout: WAIT_MS });
        t.assert.equal(await tab("Activity").getAttribute("aria-selected"), "true");

        await tab("Activity").focus();
        await waitForPanel("activity");
        await page.keyboard.press("ArrowRight");
        await waitForPanel("worklog");
        t.assert.equal(await page.getByText("raked the leaves", { exact: true }).isVisible(), true);
        await page.keyboard.press("ArrowRight");
        await waitForPanel("history");
        await page.keyboard.press("ArrowRight");
        await waitForPanel("activity");
        await page.keyboard.press("End");
        await waitForPanel("history");
        await page.keyboard.press("Home");
        await waitForPanel("activity");
    });

    it("shows the job once the service answers again after the first read was unavailable (B-086, S-006 REQ-014)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startNetworkDaemon("echo");
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();

        proxy.forceUnavailable("jobs.get");
        await page.goto(pageUrl(port, "/ui/#/jobs/1"));

        await page.waitForSelector("main .job-field, main .job-missing", { timeout: WAIT_MS });
    });
});

import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, type FakeScript, startDaemon } from "../support/daemon_process.ts";
import { HELPER_ROLE } from "../support/helper_role.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { holdNextRead } from "../support/hold_read.ts";
import { themeColor } from "../support/theme.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";
import { startWebProxy } from "../support/web_proxy.ts";

const WAIT_MS = scaled(20_000);
const REFUSAL = "The board could not be read for this test";
const TEST_TIMEOUT_MS = scaled(180_000);
const FIRST_DONE_COUNT = 50;
const OLDER_DONE_COUNT = 2;
const COLUMN_TITLES = ["To do", "In progress", "Blocked", "Done"];
/** A shipped role no other lead is seated in. */
const SEARCH_ROLE = HELPER_ROLE;

type Job = { id: string; number: string; title: string };

async function startNetworkDaemon(script: FakeScript): Promise<{ daemon: DaemonProcess; port: number }> {
    const env = await createHermeticEnv({ helperRole: true });
    const daemon = startDaemon({ hermetic: env, script, turnEndRule: script !== "echo", networkListener: true });
    await daemon.ready;
    return { daemon, port: await daemon.networkPort() };
}

const column = (page: Page, title: string) => page.locator(`main .board-column:has(h3:text-is("${title}"))`);
const cardsIn = (page: Page, title: string) => column(page, title).locator(".board-card");
const waitForCount = (page: Page, title: string, count: number) =>
    page.waitForFunction(
        ([heading, wanted]) =>
            [...document.querySelectorAll("main .board-column")]
                .find((section) => section.querySelector("h3")?.textContent === heading)
                ?.querySelectorAll(".board-card").length === wanted,
        [title, count] as [string, number],
        { timeout: WAIT_MS },
    );

/** Waits until every card in the columns shows its lead's role, which arrives apart from the jobs. */
const waitForLeadRoles = (page: Page, titles: string[]) =>
    page.waitForFunction(
        (headings) =>
            [...document.querySelectorAll("main .board-column")]
                .filter((section) => headings.includes(section.querySelector("h3")?.textContent ?? ""))
                .flatMap((section) => [...section.querySelectorAll(".board-card")])
                .every((card) => card.textContent?.includes("Lead: ")),
        titles,
        { timeout: WAIT_MS },
    );

/** Switches the Done column from today's jobs to all of them, where Load more is. */
async function showAllDone(page: Page): Promise<void> {
    const all = column(page, "Done").getByRole("button", { name: "All", exact: true });
    await all.click();
    await page.waitForFunction(
        () =>
            document.querySelector("main .board-column[data-status='done'] .board-range button[aria-pressed='true']")
                ?.textContent === "All",
        undefined,
        { timeout: WAIT_MS },
    );
}

async function openBoard(page: Page, port: number): Promise<void> {
    await page.goto(pageUrl(port, "/ui/#/"));
    await page.waitForSelector("main .board-column");
}

/** The snapshot of the instance feed, not that of a conversation. */
const isInstanceSnapshot = (event: string): boolean =>
    event.includes("event: snapshot") && !event.includes('"conversationId"');

const waitForCardCount = (page: Page, count: number) =>
    page.waitForFunction(
        (wanted) => document.querySelectorAll("main .board-column .board-card").length === wanted,
        count,
        {
            timeout: WAIT_MS,
        },
    );

async function createFinishedJobs(daemon: DaemonProcess, count: number): Promise<Job[]> {
    const jobs: Job[] = [];
    for (let index = 0; index < count; index++) {
        const job = (await daemon.invoke("jobs.create", { text: `finished job ${index}` })) as Job & { id: string };
        await daemon.invoke("jobs.cancel", { job: job.id, justification: "not needed" });
        jobs.push(job);
    }
    return jobs;
}

/** The short numbers of the jobs the Board shows, in every column. */
const shownNumbers = (page: Page) =>
    page
        .locator("main .board-column .board-card a[href^='#/jobs/']")
        .evaluateAll((links) => links.map((link) => link.getAttribute("href")?.slice("#/jobs/".length) ?? ""));

/** Waits until the Board shows exactly the jobs `numbers` names, in any column and order. */
const waitForShown = (page: Page, numbers: string[]) =>
    until(
        `the Board to show ${numbers.join(", ")}`,
        async () => JSON.stringify((await shownNumbers(page)).sort()) === JSON.stringify([...numbers].sort()),
        { timeoutMs: WAIT_MS, pollMs: 100 },
    );

/** Waits until the lead of `job` is idle, its first answer given, so it can be seated in another role. */
async function idleLead(daemon: DaemonProcess, job: Job): Promise<string> {
    let lead: string | undefined;
    await until(
        `the lead of ${job.number} to be idle`,
        async () => {
            lead = ((await daemon.invoke("jobs.get", { job: job.id })) as { leadConversation?: string })
                .leadConversation;
            if (lead === undefined) return false;
            const answer = (await daemon.invoke("conversations.get", { conversationId: lead })) as { status: string };
            return answer.status === "idle";
        },
        { timeoutMs: WAIT_MS, pollMs: 100 },
    );
    return lead as string;
}

describe("the Board in chrome", () => {
    it("moves a job to Blocked with its reason and a Red-bordered card when its lead blocks it, with no reload", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startNetworkDaemon("block-with-reason");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openBoard(page, port);
        await page.evaluate(() => Object.assign(globalThis, { notReloaded: true }));

        await daemon.invoke("jobs.create", { text: "which colour" });

        await waitForCount(page, "Blocked", 1);
        const card = cardsIn(page, "Blocked").first();
        t.assert.match((await card.locator(".reason").textContent()) ?? "", /which colour/);
        t.assert.equal(await card.locator(".badge").textContent(), "Blocked");
        t.assert.equal(
            await card.evaluate((element) => getComputedStyle(element).borderLeftColor),
            await themeColor(page, "--color-danger"),
        );
        t.assert.equal(await page.evaluate(() => "notReloaded" in globalThis), true);
    });

    it("shows the four empty columns and a link to the Front desk when there are no jobs", async (t) => {
        const { port } = await startNetworkDaemon("echo");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openBoard(page, port);

        t.assert.deepEqual(await page.locator("main .board-column h3").allInnerTexts(), COLUMN_TITLES);
        t.assert.equal(await page.locator("main .board-column .board-card").count(), 0);
        t.assert.equal(await page.locator("main a[href='#/desk']").count(), 1);
    });

    it("adds older Done jobs, newest first, and leaves the other columns as they were when asked for more", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startNetworkDaemon("echo");
        const finished = await createFinishedJobs(daemon, FIRST_DONE_COUNT + OLDER_DONE_COUNT);
        const open = (await daemon.invoke("jobs.create", { text: "still open" })) as Job;
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openBoard(page, port);
        await waitForCount(page, "Done", FIRST_DONE_COUNT);
        await waitForLeadRoles(page, ["To do", "In progress", "Blocked"]);
        const othersBefore = await Promise.all(
            ["To do", "In progress", "Blocked"].map((title) => cardsIn(page, title).allTextContents()),
        );

        await showAllDone(page);
        await column(page, "Done").getByRole("button", { name: "Load more" }).click();

        await waitForCount(page, "Done", FIRST_DONE_COUNT + OLDER_DONE_COUNT);
        const hrefs = await cardsIn(page, "Done")
            .locator("a")
            .evaluateAll((links) => links.map((link) => link.getAttribute("href")));
        t.assert.deepEqual(hrefs, finished.map((job) => `#/jobs/${job.number}`).reverse());
        const othersAfter = await Promise.all(
            ["To do", "In progress", "Blocked"].map((title) => cardsIn(page, title).allTextContents()),
        );
        t.assert.deepEqual(othersAfter, othersBefore);
        t.assert.equal(await page.locator(`main .board-columns a[href='#/jobs/${open.number}']`).count(), 1);
        t.assert.equal(await column(page, "Done").getByRole("button", { name: "Load more" }).count(), 0);
    });

    it("reads jobs.list again and shows a job it missed when the feed ends lagging", async (t) => {
        const { daemon, port } = await startNetworkDaemon("echo");
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();
        const snapshot = proxy.nextFeedEvent(isInstanceSnapshot);
        await openBoard(page, port);
        // The feed is live once its snapshot has passed. The first job shown ends the page's first read, and the second,
        // created after it, comes after the snapshot in the feed: the page has applied the snapshot and no read of it
        // is still under way.
        await snapshot;
        for (const [index, text] of ["created while listening", "created while listening, too"].entries()) {
            await daemon.invoke("jobs.create", { text });
            await waitForCardCount(page, index + 1);
        }

        proxy.dropFeedEvents();
        const held = await holdNextRead(page, port, "jobs.list");
        const dropped = proxy.nextFeedEvent((event) => event.includes('"type":"job_created"'));
        const missed = (await daemon.invoke("jobs.create", { text: "created while deaf" })) as Job;
        await dropped;
        proxy.forceFeedEnd("lagging");

        // The page's first read after the feed ended is the one held, so nothing it showed before can have read the job.
        await held.isRead;
        t.assert.equal(await page.locator(`main .card a[href='#/jobs/${missed.number}']`).count(), 0);
        held.release();

        await page.waitForSelector(`main .card a[href='#/jobs/${missed.number}']`, { timeout: WAIT_MS });
    });

    it("shows the refusal of a failed read and no banner when jobs.list is refused", async (t) => {
        const { port } = await startNetworkDaemon("echo");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.route("**/operations/jobs.list", (route) =>
            route.fulfill({ status: 400, json: { error: { code: "invalid_input", message: REFUSAL } } }),
        );

        await page.goto(pageUrl(port, "/ui/#/"));

        await page.waitForSelector("main .board .error");
        t.assert.equal(await page.locator("main .board .error").textContent(), REFUSAL);
        t.assert.equal(await page.locator(".connection-banner").count(), 0);
    });

    it("shows the connection banner and no refusal message when jobs.list is unavailable", async (t) => {
        const { port } = await startNetworkDaemon("echo");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.route("**/operations/jobs.list", (route) =>
            route.fulfill({ status: 503, json: { error: { code: "unavailable", message: "not now" } } }),
        );

        await page.goto(pageUrl(port, "/ui/#/"));

        await page.waitForSelector(".connection-banner");
        t.assert.equal(await page.locator("main .board .error").count(), 0);
    });

    it("keeps the columns, shows the refusal and keeps Load more when asking for more Done jobs fails", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startNetworkDaemon("echo");
        await createFinishedJobs(daemon, FIRST_DONE_COUNT + 1);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openBoard(page, port);
        await waitForCount(page, "Done", FIRST_DONE_COUNT);
        await page.route("**/operations/jobs.list", (route) =>
            route.request().postDataJSON()?.cursor === undefined
                ? route.fallback()
                : route.fulfill({ status: 400, json: { error: { code: "invalid_input", message: REFUSAL } } }),
        );

        await showAllDone(page);
        const more = column(page, "Done").getByRole("button", { name: "Load more" });
        await more.click();

        await page.waitForSelector("main .board .error");
        t.assert.equal(await page.locator("main .board .error").textContent(), REFUSAL);
        t.assert.equal(await cardsIn(page, "Done").count(), FIRST_DONE_COUNT);
        t.assert.equal(await more.count(), 1);
    });

    it("shows the jobs once the service answers again after the first read was unavailable (B-086, S-006 REQ-014)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startNetworkDaemon("echo");
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();

        await daemon.invoke("jobs.create", { text: "a job to show" });
        proxy.forceUnavailable("jobs.list");
        await page.goto(pageUrl(port, "/ui/#/"));

        await page.waitForSelector("main .board-cards li", { timeout: WAIT_MS });
    });
    it("narrows the jobs to those whose short number, title or lead's role holds the typed text, and shows every job again when it is cleared, AC-002.5", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startNetworkDaemon("echo");
        const create = async (title: string) => {
            const job = (await daemon.invoke("jobs.create", { text: title.toLowerCase() })) as Job;
            await daemon.invoke("jobs.update", { job: job.id, title });
            return job;
        };
        const shed = await create("Paint the shed");
        const plants = await create("Water the plants");
        const toner = await create("Order the toner");
        await daemon.invoke("jobs.cancel", { job: toner.id, justification: "not needed" });
        const lead = await idleLead(daemon, plants);
        await daemon.invoke("conversations.seat", { conversationId: lead, role: SEARCH_ROLE });
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openBoard(page, port);
        const everyJob = [shed.number, plants.number, toner.number];
        await waitForShown(page, everyJob);
        await column(page, "In progress")
            .or(column(page, "To do"))
            .getByText(SEARCH_ROLE, { exact: true })
            .first()
            .waitFor({ timeout: WAIT_MS });
        const find = page.getByRole("searchbox", { name: "Find a job" });

        await find.fill("shed");
        await waitForShown(page, [shed.number]);
        await find.fill(SEARCH_ROLE);
        await waitForShown(page, [plants.number]);
        await find.fill(toner.number);
        await waitForShown(page, [toner.number]);
        await find.fill("");
        await waitForShown(page, everyJob);
        t.assert.deepEqual((await shownNumbers(page)).sort(), [...everyJob].sort());
    });
});

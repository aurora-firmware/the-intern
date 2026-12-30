import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { Locator, Page } from "playwright-core";
import { costText, tokenText } from "../../web/ui/model/number_text.ts";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { holdNextRead } from "../support/hold_read.ts";
import { DEFAULT_PAGE_POLL_MS } from "../support/page_wait.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const TEST_TIMEOUT_MS = scaled(120_000);
const ROWS = "main .usage-report .usage-row";
const MAIN = "main";

type Figures = { input: number; output: number; totalTokens: number; cost: { total: number } };
type Usage = { models: Record<string, Figures>; tools: Record<string, Figures> };
type UsageList = { conversations: ({ conversationId: string } & Usage)[]; count: number };
type Listing = {
    id: string;
    isFrontDesk: boolean;
    isLead: boolean;
    jobId: string | null;
    seat: { role: string } | null;
};
type Job = { id: string; number: string; status: string };
type World = { daemon: DaemonProcess; port: number; desk: string; job: Job };

/**
 * A daemon on the `invoke-and-complete` script, with one job done: its lead invoked one agent. With `isDeskUsed` the
 * front desk has answered an input too, so it holds usage; without it, the front desk holds none.
 */
async function startWorld(isDeskUsed: boolean): Promise<World> {
    const env = await createHermeticEnv({ helperRole: true });
    const daemon = startDaemon({ hermetic: env, script: "invoke-and-complete", networkListener: true });
    await daemon.ready;
    const { conversationId: desk } = (await daemon.invoke("desk.get", {})) as { conversationId: string };
    if (isDeskUsed) {
        await daemon.invoke("conversations.submit", {
            conversationId: desk,
            content: "job hello",
            requestId: "usage-report-1",
            busyMode: "followUp",
        });
    }
    const created = (await daemon.invoke("jobs.create", { text: "invoke and complete" })) as Job;
    const job = await until(
        "the job to be done",
        async () => {
            const read = (await daemon.invoke("jobs.get", { job: created.id })) as Job;
            return read.status === "done" ? read : undefined;
        },
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
    const wanted = isDeskUsed ? 3 : 2;
    await until(
        "usage in each conversation that answered",
        async () => ((await daemon.invoke("usage.list", {})) as UsageList).count >= wanted,
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
    return { daemon, port: await daemon.networkPort(), desk, job };
}

const usageList = async (daemon: DaemonProcess, limit?: number) =>
    (await daemon.invoke("usage.list", limit === undefined ? {} : { limit })) as UsageList;
const listing = async (daemon: DaemonProcess, conversationId: string) =>
    (await daemon.invoke("conversations.get", { conversationId })) as Listing;

/** What the Usage report calls a conversation of this world, worked out from the service's own answers. */
const nameOf = (facts: Listing, job: Job): string =>
    facts.isFrontDesk ? "Front desk" : `${job.number} ${facts.isLead ? "lead" : "invoked"} · ${facts.seat?.role}`;

const usageOf = async (daemon: DaemonProcess, conversationId: string) =>
    (await daemon.invoke("usage.get", { conversationId })) as Usage;

const totalsOf = (usage: Usage) => {
    const figures = Object.values(usage.models);
    return {
        input: figures.reduce((total, each) => total + each.input, 0),
        output: figures.reduce((total, each) => total + each.output, 0),
    };
};

const submitToDesk = (daemon: DaemonProcess, conversationId: string, requestId: string) =>
    daemon.invoke("conversations.submit", { conversationId, content: "job hello", requestId, busyMode: "followUp" });

const MANY_JOBS = 45;
const PAGE_ROWS = 20;

/**
 * A daemon on the `echo` script with 45 jobs whose texts differ in length, so their conversations differ in cost: the
 * fake model costs each token, and a longer text is more tokens. Returns once `usage.list` counts every one of them.
 */
async function startManyConversations(): Promise<{ daemon: DaemonProcess; port: number }> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({
        hermetic: { ...env, env: { ...env.env, BOB_TEST_PRICED_MODEL: "1" } },
        script: "echo",
        networkListener: true,
    });
    await daemon.ready;
    for (let index = 1; index <= MANY_JOBS; index++) {
        await daemon.invoke("jobs.create", { text: `job ${index} ${"word ".repeat(index * 40)}` });
    }
    await until("usage in every job's conversation", async () => (await usageList(daemon)).count >= MANY_JOBS, {
        timeoutMs: WAIT_MS,
        pollMs: POLL_MS,
    });
    return { daemon, port: await daemon.networkPort() };
}

const shownIds = (page: Page) =>
    page.locator(ROWS).evaluateAll((rows) => rows.map((row) => row.getAttribute("data-conversation") ?? ""));

async function openReport(t: TestContext): Promise<Page | undefined> {
    const browser = await launchBrowser(t, "chrome");
    if (browser === undefined) return undefined;
    return browser.newPage();
}

const textOf = async (locator: Locator) => (await locator.textContent()) ?? "";

const reportText = (page: Page) => textOf(page.locator(MAIN));

/** Waits in the page until its text holds every one of `wanted`. */
const waitForText = (page: Page, wanted: string[]) =>
    page.waitForFunction((words) => words.every((word) => (document.body.textContent ?? "").includes(word)), wanted, {
        timeout: WAIT_MS,
        polling: DEFAULT_PAGE_POLL_MS,
    });

const waitForRows = (page: Page, count: number) =>
    page.waitForFunction(
        ({ selector, expected }) => document.querySelectorAll(selector).length === expected,
        { selector: ROWS, expected: count },
        { timeout: WAIT_MS, polling: DEFAULT_PAGE_POLL_MS },
    );

describe("the Usage report in chrome", () => {
    it("opens at its address with its heading and no link in the sidebar, AC-1", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startWorld(false);
        const page = await openReport(t);
        if (page === undefined) return;

        await page.goto(pageUrl(port, "/ui/#/usage"));

        await page.getByRole("heading", { name: "Usage report" }).waitFor({ timeout: WAIT_MS });
        const links = await page.locator("nav a").evaluateAll((all) => all.map((each) => each.textContent ?? ""));
        t.assert.equal(
            links.some((text) => /usage/i.test(text)),
            false,
            `the sidebar links are ${links.join(", ")}`,
        );
    });

    it("names the front desk, the lead and the invoked agent, and follows the job's way to its Job page, AC-027.1", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, job } = await startWorld(true);
        const page = await openReport(t);
        if (page === undefined) return;
        const listed = await usageList(daemon);
        const names = await Promise.all(
            listed.conversations.map(async ({ conversationId }) => nameOf(await listing(daemon, conversationId), job)),
        );
        t.assert.equal(names.filter((name) => name === "Front desk").length, 1);
        t.assert.equal(names.filter((name) => name.includes(" lead · ")).length, 1);
        t.assert.equal(names.filter((name) => name.includes(" invoked · ")).length, 1);

        await page.goto(pageUrl(port, "/ui/#/usage"));
        await waitForRows(page, listed.conversations.length);
        await waitForText(page, names);

        const rows = await page.locator(ROWS).evaluateAll((rows) => rows.map((row) => row.textContent ?? ""));
        const rowOf = (name: string) => rows.filter((text) => text.includes(name));
        for (const name of names) t.assert.equal(rowOf(name).length, 1, `one row names ${name}`);

        await page.locator(ROWS).filter({ hasText: " lead · " }).getByRole("link", { name: job.number }).click();
        await page.getByRole("heading", { name: job.number }).waitFor({ timeout: WAIT_MS });
        t.assert.equal(new URL(page.url()).hash, `#/jobs/${job.number}`);
    });

    it("gives each conversation's figures and its usage by model and tool as usage.get does, and lists none without usage, AC-027.2", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, desk, job } = await startWorld(false);
        const page = await openReport(t);
        if (page === undefined) return;
        const noUsage = (await daemon.invoke("usage.get", { conversationId: desk })) as Usage;
        t.assert.deepEqual(noUsage.models, {}, "the front desk holds no usage");
        const listed = await usageList(daemon);

        await page.goto(pageUrl(port, "/ui/#/usage"));
        await waitForRows(page, listed.conversations.length);
        const locale = await page.evaluate(() => navigator.language);

        t.assert.equal(listed.conversations.length, 2);
        t.assert.equal((await reportText(page)).includes("Front desk"), false);
        for (const { conversationId } of listed.conversations) {
            const usage = (await daemon.invoke("usage.get", { conversationId })) as Usage;
            const name = nameOf(await listing(daemon, conversationId), job);
            const row = page.locator(ROWS).filter({ hasText: name });
            await row.locator("summary").click();
            const text = await textOf(row);
            const all = [...Object.entries(usage.models), ...Object.entries(usage.tools)];
            assert.ok(all.length > 0);
            for (const [figureName, figures] of all) {
                assert.ok(text.includes(figureName), `${name} shows ${figureName}`);
                assert.ok(text.includes(tokenText(figures.input, locale)), `${name} shows ${figureName}'s tokens in`);
                assert.ok(text.includes(tokenText(figures.output, locale)), `${name} shows ${figureName}'s tokens out`);
                assert.ok(text.includes(costText(figures.cost.total, locale)), `${name} shows ${figureName}'s cost`);
            }
            const sum = (pick: (figures: Figures) => number) => all.reduce((total, [, each]) => total + pick(each), 0);
            const summary = await textOf(row.locator("summary"));
            assert.ok(
                summary.includes(
                    tokenText(
                        sum((each) => each.input),
                        locale,
                    ),
                ),
                `${name}: tokens in`,
            );
            assert.ok(
                summary.includes(
                    tokenText(
                        sum((each) => each.output),
                        locale,
                    ),
                ),
                `${name}: tokens out`,
            );
            assert.ok(
                summary.includes(
                    costText(
                        sum((each) => each.cost.total),
                        locale,
                    ),
                ),
                `${name}: cost`,
            );
        }
    });

    it("says the report is being read while usage.list is held back, AC-4", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startWorld(false);
        const page = await openReport(t);
        if (page === undefined) return;
        const held = await holdNextRead(page, port, "usage.list");

        await page.goto(pageUrl(port, "/ui/#/usage"));
        await held.isRead;

        t.assert.equal(await page.getByRole("status").filter({ hasText: "Reading" }).count(), 1);
        t.assert.equal(await page.locator(ROWS).count(), 0);
        held.release();
        await waitForRows(page, 2);
        t.assert.equal(await page.getByRole("status").filter({ hasText: "Reading" }).count(), 0);
    });

    it("gives the refusal's message when usage.list is refused, AC-4", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { port } = await startWorld(false);
        const page = await openReport(t);
        if (page === undefined) return;
        const held = await holdNextRead(page, port, "usage.list", "The usage cannot be read now.");

        await page.goto(pageUrl(port, "/ui/#/usage"));
        await held.isRead;
        held.release();

        await page.getByText("The usage cannot be read now.").waitFor({ timeout: WAIT_MS });
        t.assert.equal(await page.locator(ROWS).count(), 0);
        t.assert.equal(await page.getByRole("status").filter({ hasText: "Reading" }).count(), 0);
    });

    it("shows a row's usage and says its job is being read while jobs.get is held back, AC-5", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, job } = await startWorld(false);
        const page = await openReport(t);
        if (page === undefined) return;
        const held = await holdNextRead(page, port, "jobs.get");

        await page.goto(pageUrl(port, "/ui/#/usage"));
        await held.isRead;
        await waitForRows(page, 2);

        const rows = await page.locator(ROWS).evaluateAll((rows) => rows.map((row) => row.textContent ?? ""));
        t.assert.equal(rows.length, 2);
        for (const text of rows) {
            assert.ok(text.includes("its job is being read"), `the row says so: ${text}`);
            t.assert.equal(text.includes(job.number), false);
        }
        const [first] = (await usageList(daemon)).conversations;
        const usage = (await daemon.invoke("usage.get", { conversationId: first?.conversationId })) as Usage;
        const [model] = Object.keys(usage.models);
        assert.ok(model !== undefined && rows.some((text) => text.includes(model)), "a row shows its usage");

        held.release();
        await waitForText(page, [`${job.number} lead`]);
        t.assert.equal((await reportText(page)).includes("its job is being read"), false);
    });

    it("gives the three conversations that cost most first, as usage.list orders them, AC-027.3", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startManyConversations();
        const page = await openReport(t);
        if (page === undefined) return;
        const everything = await usageList(daemon, MANY_JOBS);
        const costs = everything.conversations.map(({ models }) =>
            Object.values(models).reduce((total, figures) => total + figures.cost.total, 0),
        );
        assert.ok(costs[0] !== undefined && costs[0] > 0, "the conversations have a cost");
        assert.equal(new Set(costs).size, MANY_JOBS, "no two conversations cost the same");

        await page.goto(pageUrl(port, "/ui/#/usage"));
        await waitForRows(page, PAGE_ROWS);

        const shown = await shownIds(page);
        t.assert.deepEqual(
            shown.slice(0, 3),
            everything.conversations.slice(0, 3).map((each) => each.conversationId),
        );
    });

    it("adds the next conversations in order with Show more, none lost or repeated, until count is shown, AC-027.3", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startManyConversations();
        const page = await openReport(t);
        if (page === undefined) return;
        const expected = (await usageList(daemon, MANY_JOBS)).conversations.map((each) => each.conversationId);
        const showMore = page.getByRole("button", { name: "Show more" });

        await page.goto(pageUrl(port, "/ui/#/usage"));
        await waitForRows(page, PAGE_ROWS);
        t.assert.equal(await showMore.count(), 1, "Show more is offered while count is larger than the rows");
        t.assert.deepEqual(await shownIds(page), expected.slice(0, PAGE_ROWS));

        await showMore.click();
        await waitForRows(page, PAGE_ROWS * 2);
        t.assert.deepEqual(await shownIds(page), expected.slice(0, PAGE_ROWS * 2));

        await showMore.click();
        await waitForRows(page, MANY_JOBS);
        t.assert.deepEqual(await shownIds(page), expected);
        t.assert.equal(await showMore.count(), 0, "Show more is not offered once every conversation is shown");
    });

    it("gives a conversation's new figures with no reload when its run finishes, AC-027.4", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, desk } = await startWorld(true);
        const page = await openReport(t);
        if (page === undefined) return;
        await page.goto(pageUrl(port, "/ui/#/usage"));
        await waitForRows(page, 3);
        const locale = await page.evaluate(() => navigator.language);
        const before = totalsOf(await usageOf(daemon, desk));

        await submitToDesk(daemon, desk, "usage-report-again");
        const after = await until(
            "the desk's usage to grow",
            async () => {
                const totals = totalsOf(await usageOf(daemon, desk));
                // Output, not input: the fake model counts a later turn's prompt as cache reads and writes.
                return totals.output > before.output ? totals : undefined;
            },
            { timeoutMs: WAIT_MS, pollMs: POLL_MS },
        );

        const row = page.locator(ROWS).filter({ hasText: "Front desk" });
        await waitForText(page, [`${tokenText(after.input, locale)} in`, `${tokenText(after.output, locale)} out`]);
        t.assert.equal(await row.count(), 1);
        const summary = await textOf(row.locator("summary"));
        assert.ok(summary.includes(`${tokenText(after.input, locale)} in`), `the row shows ${summary}`);
        assert.ok(summary.includes(`${tokenText(after.output, locale)} out`), `the row shows ${summary}`);
        t.assert.equal(summary.includes(`${tokenText(before.output, locale)} out`), false);
    });

    it("lists a conversation by its name when it gets its first usage with no reload, AC-027.4", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, desk } = await startWorld(false);
        const page = await openReport(t);
        if (page === undefined) return;
        await page.goto(pageUrl(port, "/ui/#/usage"));
        await waitForRows(page, 2);
        t.assert.equal((await reportText(page)).includes("Front desk"), false);

        await submitToDesk(daemon, desk, "usage-report-first");

        await waitForRows(page, 3);
        await waitForText(page, ["Front desk"]);
        t.assert.equal(await page.locator(ROWS).filter({ hasText: "Front desk" }).count(), 1);
    });

    it("keeps the newer read when an older read finishes after it, AC-027.4", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, desk } = await startWorld(false);
        const page = await openReport(t);
        if (page === undefined) return;
        const held = await holdNextRead(page, port, "usage.list");
        let isHeldReadFinished = false;
        page.on("requestfinished", (request) => {
            if (request.url().endsWith("/operations/usage.list") && !isHeldReadFinished) isHeldReadFinished = true;
        });

        await page.goto(pageUrl(port, "/ui/#/usage"));
        await held.isRead;
        await submitToDesk(daemon, desk, "usage-report-overlap");
        await waitForRows(page, 3);

        held.release();
        await until("the older read to reach the page", async () => isHeldReadFinished, {
            timeoutMs: WAIT_MS,
            pollMs: POLL_MS,
        });
        await page.evaluate(
            () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
        );

        t.assert.equal(await page.locator(ROWS).count(), 3, "the older read, from before the run, did not replace it");
    });
});

describe("the back link above a page's heading in chrome", () => {
    for (const route of ["usage", "reminders"]) {
        it(`ends above the heading on #/${route}`, { timeout: TEST_TIMEOUT_MS }, async (t) => {
            const { port } = await startWorld(false);
            const page = await openReport(t);
            if (page === undefined) return;

            await page.goto(pageUrl(port, `/ui/#/${route}`));
            const link = page.locator("main .page-back a");
            const heading = page.locator("main h2.page-heading");
            await link.waitFor({ timeout: WAIT_MS });
            await heading.waitFor({ timeout: WAIT_MS });

            const linkBox = await link.boundingBox();
            const headingBox = await heading.boundingBox();
            assert.ok(linkBox !== null && headingBox !== null, "both are laid out");
            const linkBottom = linkBox.y + linkBox.height;
            assert.ok(
                headingBox.y >= linkBottom,
                `the heading starts at ${headingBox.y}, the link ends at ${linkBottom}`,
            );
        });
    }
});

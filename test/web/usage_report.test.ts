import { describe, it, type TestContext } from "node:test";
import type { Page } from "playwright-core";
import { costText, tokenText } from "../../web/ui/model/number_text.ts";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { holdNextRead } from "../support/hold_read.ts";
import { pageUntil } from "../support/page_wait.ts";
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
type Listing = { id: string; isFrontDesk: boolean; isLead: boolean; jobId: string | null; seat: { role: string } | null };
type Job = { id: string; number: string; status: string };
type World = { daemon: DaemonProcess; port: number; desk: string; job: Job };

/**
 * A daemon on the `invoke-and-complete` script, with one job done: its lead invoked one agent. With `isDeskUsed` the
 * front desk has answered an input too, so it holds usage; without it, the front desk holds none.
 */
async function startWorld(isDeskUsed: boolean): Promise<World> {
    const env = await createHermeticEnv();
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

const usageList = async (daemon: DaemonProcess) => (await daemon.invoke("usage.list", {})) as UsageList;
const listing = async (daemon: DaemonProcess, conversationId: string) =>
    (await daemon.invoke("conversations.get", { conversationId })) as Listing;

/** What the Usage report calls a conversation of this world, worked out from the service's own answers. */
const nameOf = (facts: Listing, job: Job): string =>
    facts.isFrontDesk ? "Front desk" : `${job.number} ${facts.isLead ? "lead" : "invoked"} · ${facts.seat?.role}`;

async function openReport(t: TestContext): Promise<Page | undefined> {
    const browser = await launchBrowser(t, "chrome");
    if (browser === undefined) return undefined;
    return browser.newPage();
}

const reportText = (page: Page) => page.locator(MAIN).innerText();

const waitForRows = (page: Page, count: number) =>
    pageUntil(
        page,
        ({ selector, expected }) => document.querySelectorAll(selector).length === expected,
        { selector: ROWS, expected: count },
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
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
        const links = await page.locator("nav a").allInnerTexts();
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
            listed.conversations.map(async ({ conversationId }) =>
                nameOf(await listing(daemon, conversationId), job),
            ),
        );
        t.assert.equal(names.filter((name) => name === "Front desk").length, 1);
        t.assert.equal(names.filter((name) => name.includes(" lead · ")).length, 1);
        t.assert.equal(names.filter((name) => name.includes(" invoked · ")).length, 1);

        await page.goto(pageUrl(port, "/ui/#/usage"));
        await waitForRows(page, listed.conversations.length);
        await pageUntil(
            page,
            (wanted) => wanted.every((name) => document.body.innerText.includes(name)),
            names,
            { timeoutMs: WAIT_MS, pollMs: POLL_MS },
        );

        const rows = await page.locator(ROWS).allInnerTexts();
        const rowOf = (name: string) => rows.filter((text) => text.includes(name));
        for (const name of names) t.assert.equal(rowOf(name).length, 1, `one row names ${name}`);

        await page.locator(ROWS).filter({ hasText: " lead · " }).getByRole("link", { name: job.number }).click();
        await pageUntil(page, (number) => document.body.innerText.includes(number), job.number, {
            timeoutMs: WAIT_MS,
            pollMs: POLL_MS,
        });
        t.assert.equal(new URL(page.url()).hash, `#/jobs/${job.number}`);
        t.assert.ok((await reportText(page)).includes(job.number), "the Job page shows the job's short number");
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
            const text = await row.innerText();
            const all = [...Object.entries(usage.models), ...Object.entries(usage.tools)];
            t.assert.ok(all.length > 0);
            for (const [figureName, figures] of all) {
                t.assert.ok(text.includes(figureName), `${name} shows ${figureName}`);
                t.assert.ok(text.includes(tokenText(figures.input, locale)), `${name} shows ${figureName}'s tokens in`);
                t.assert.ok(text.includes(tokenText(figures.output, locale)), `${name} shows ${figureName}'s tokens out`);
                t.assert.ok(text.includes(costText(figures.cost.total, locale)), `${name} shows ${figureName}'s cost`);
            }
            const sum = (pick: (figures: Figures) => number) => all.reduce((total, [, each]) => total + pick(each), 0);
            const summary = await row.locator("summary").innerText();
            t.assert.ok(summary.includes(tokenText(sum((each) => each.input), locale)), `${name}: tokens in`);
            t.assert.ok(summary.includes(tokenText(sum((each) => each.output), locale)), `${name}: tokens out`);
            t.assert.ok(summary.includes(costText(sum((each) => each.cost.total), locale)), `${name}: cost`);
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

        const rows = await page.locator(ROWS).allInnerTexts();
        t.assert.equal(rows.length, 2);
        for (const text of rows) {
            t.assert.ok(text.includes("its job is being read"), `the row says so: ${text}`);
            t.assert.equal(text.includes(job.number), false);
        }
        const [first] = (await usageList(daemon)).conversations;
        const usage = (await daemon.invoke("usage.get", { conversationId: first?.conversationId })) as Usage;
        const [model] = Object.keys(usage.models);
        t.assert.ok(model !== undefined && rows.some((text) => text.includes(model)), "a row shows its usage");

        held.release();
        await pageUntil(page, (number) => document.body.innerText.includes(`${number} lead`), job.number, {
            timeoutMs: WAIT_MS,
            pollMs: POLL_MS,
        });
        t.assert.equal((await reportText(page)).includes("its job is being read"), false);
    });
});

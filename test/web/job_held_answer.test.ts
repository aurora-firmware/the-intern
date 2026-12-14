/**
 * The answer form of a held job on the Job page (S-006 REQ-004, AC-004.5; REQ-003): the owned accounts that can send
 * and no monitored one, Send unavailable until one is chosen, the text box only when the lead continues, and the page
 * and the Board following the hold's release without a reload. The daemon runs in this process over the fake mail
 * server, with a scripted lead.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { writeMail } from "../../src/mail/mail_store.ts";
import { leadConversationOf } from "../../src/service/job_operations.ts";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import {
    ANA,
    calls,
    type DaemonWorld,
    heldCompletion,
    heldCompletionScript,
    OTHER,
    startDaemonWorld,
    startOtherServer,
    TEST_TIMEOUT_MS,
    WAIT_MS,
} from "../support/held_mail_world.ts";
import { DEFAULT_PAGE_POLL_MS, pageUntil } from "../support/page_wait.ts";
import { until } from "../support/wait.ts";

const HELPDESK = "helpdesk";
const WATCHER = "watcher";
const FORM = "main .answer-held";
const ACCOUNT = `${FORM} select[name="mail-account"]`;
const OPTIONS = `${ACCOUNT} option`;
const SEND = `${FORM} button.button`;
const TEXT = `${FORM} textarea`;
const REASON = 'main .job-field[data-field="blocked-reason"] .job-value';
const CARD_REASON = ".board-card-blocked .reason";
const QUESTION_REASON = "needs a server";

// An owned account that sends through a second fake mail server, and a monitored one the form must not offer.
async function addAccounts(world: DaemonWorld): Promise<void> {
    const other = await startOtherServer();
    await world.createAccount(HELPDESK, other, OTHER);
    await world.untilReady(HELPDESK);
    await world.invoke("mail.accounts.create", {
        name: WATCHER,
        kind: "monitored",
        address: "watcher@example.test",
        imap_host: "127.0.0.1",
        imap_port: other.imapPort,
        imap_security: "none",
        auth: "password",
        password: "pw",
    });
}

async function openJob(
    t: Parameters<typeof launchBrowser>[0],
    port: number,
    number: string,
): Promise<Page | undefined> {
    const browser = await launchBrowser(t, "chrome");
    if (browser === undefined) return undefined;
    const page = await browser.newPage();
    await page.goto(pageUrl(port, `/ui/#/jobs/${number}`));
    await page.waitForSelector(FORM, { timeout: WAIT_MS });
    return page;
}

// Waits in the page until `condition(argument)` is truthy: a function predicate, as test/AGENTS.md rule 6 asks.
const pageHas = (page: Page, condition: (selector: string) => unknown, selector: string) =>
    page.waitForFunction(condition, selector, { timeout: WAIT_MS, polling: DEFAULT_PAGE_POLL_MS });

// The same wait for a selector whose text must equal, or differ from, a given text.
const pageHasText = (page: Page, selector: string, text: string, isEqual: boolean) =>
    page.waitForFunction(
        ([target, wanted, equal]) => (document.querySelector(target)?.textContent?.trim() === wanted) === equal,
        [selector, text, isEqual] as [string, string, boolean],
        { timeout: WAIT_MS, polling: DEFAULT_PAGE_POLL_MS },
    );

const optionsOf = (page: Page) =>
    page.$$eval(`${ACCOUNT} option`, (options) => options.map((option) => (option as HTMLOptionElement).value));

const markDocument = (page: Page) => page.evaluate(() => Object.assign(globalThis, { notReloaded: true }));
const isMarked = (page: Page) => page.evaluate(() => (globalThis as { notReloaded?: boolean }).notReloaded === true);

// A job held with its result reply for the removed account `intern`, and a browser on its page.
async function openHeldCompletion(t: Parameters<typeof launchBrowser>[0]) {
    const { promise: hold, resolve: release } = Promise.withResolvers<void>();
    const world = await startDaemonWorld(heldCompletionScript(hold), { hasNetworkListener: true });
    const held = await heldCompletion(world, release);
    await addAccounts(world);
    const page = await openJob(t, world.port as number, held.number);
    return page === undefined ? undefined : { world, held, page };
}

describe("the answer form of a held job", { timeout: TEST_TIMEOUT_MS }, () => {
    it("lists the owned accounts that can send, no monitored one, and no text box for a held result reply, ac_004_5", async (t) => {
        const opened = await openHeldCompletion(t);
        if (opened === undefined) return;
        const { page } = opened;

        await pageHas(page, (selector) => document.querySelectorAll(selector).length > 1, OPTIONS);

        assert.deepEqual(await optionsOf(page), ["", HELPDESK]);
        assert.equal(await page.locator(TEXT).count(), 0);
    });

    it("keeps Send unavailable until an account is chosen, ac_004_3", async (t) => {
        const opened = await openHeldCompletion(t);
        if (opened === undefined) return;
        const { page } = opened;
        await pageHas(page, (selector) => document.querySelectorAll(selector).length > 1, OPTIONS);

        assert.equal(await page.locator(SEND).isDisabled(), true);
        await page.selectOption(ACCOUNT, HELPDESK);
        assert.equal(await page.locator(SEND).isDisabled(), false);
    });

    it("shows the job Done without a reload when the account is chosen and Send pressed, ac_004_5", async (t) => {
        const opened = await openHeldCompletion(t);
        if (opened === undefined) return;
        const { page, held } = opened;
        await pageHas(page, (selector) => document.querySelectorAll(selector).length > 1, OPTIONS);
        await markDocument(page);

        await page.selectOption(ACCOUNT, HELPDESK);
        await page.click(SEND);

        await pageUntil(page, () => document.querySelector(".job-resolution") !== null, undefined, {
            timeoutMs: WAIT_MS,
        });
        assert.equal((await opened.world.ctx.jobStore.getJob(held.id)).status, "done");
        assert.equal(await page.locator(FORM).count(), 0);
        assert.equal(await isMarked(page), true);
    });
});

// A job held at its lead's turn end: its question is owed, the account is removed, and the lead is released.
async function openHeldResume(t: Parameters<typeof launchBrowser>[0]) {
    const { promise: hold, resolve: release } = Promise.withResolvers<void>();
    const world = await startDaemonWorld(
        { "Running work": [{ hold }] },
        { turnEndRule: true, hasNetworkListener: true },
    );
    const job = await world.heldJobOf("Running work");
    await owedQuestion(world, job.id);
    await world.invoke("mail.accounts.remove", { name: "intern" });
    release();
    const held = await world.untilBlocked(job.id);
    await addAccounts(world);
    const page = await openJob(t, world.port as number, held.number);
    return page === undefined ? undefined : { world, held, page };
}

const owedQuestion = (world: DaemonWorld, job: string, name = "1") =>
    writeMail(world.ctx.jobStore, (tx) =>
        tx.insertOutbox({
            key: `question:${job}:${name}`,
            job,
            account: "intern",
            kind: "question",
            recipients: [ANA],
            subject: "Owed",
            mailText: "Owed text",
            inReplyTo: null,
            references: null,
        }),
    );

describe("the answer form of a job held at its lead's turn end", { timeout: TEST_TIMEOUT_MS }, () => {
    it("shows the text box beside the account choice and sends its text with the account, ac_004_4", async (t) => {
        const opened = await openHeldResume(t);
        if (opened === undefined) return;
        const { page, world, held } = opened;
        await pageHas(page, (selector) => document.querySelectorAll(selector).length > 1, OPTIONS);

        await page.fill(TEXT, "go on please");
        await page.selectOption(ACCOUNT, HELPDESK);
        await page.click(SEND);

        await until(
            "the lead to be given the text",
            async () => {
                const lead = (await leadConversationOf(world.ctx.host, held.id)) as string;
                const { entries } = await world.ctx.host.readEntries(lead, { limit: 1000 });
                return JSON.stringify(entries).includes("go on please") ? true : undefined;
            },
            { timeoutMs: WAIT_MS },
        );
    });
});

describe("a held job released while its Job page is open", { timeout: TEST_TIMEOUT_MS }, () => {
    it("shows the earlier Blocked reason on the page and on the Board card without a reload, ac_004_5", async (t) => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const world = await startDaemonWorld(
            {
                "Blocked work": [
                    { hold },
                    calls({ name: "block_job", arguments: { reason: QUESTION_REASON, mailText: "Which server?" } }),
                ],
            },
            { hasNetworkListener: true },
        );
        const job = await world.heldJobOf("Blocked work");
        release();
        const blocked = await world.untilBlocked(job.id);
        await addAccounts(world);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const jobPage = await browser.newPage();
        await jobPage.goto(pageUrl(world.port as number, `/ui/#/jobs/${blocked.number}`));
        const board = await browser.newPage();
        await board.goto(pageUrl(world.port as number, "/ui/#/"));
        await jobPage.waitForSelector(REASON, { timeout: WAIT_MS });
        await board.waitForSelector(CARD_REASON, { timeout: WAIT_MS });
        await markDocument(jobPage);
        await markDocument(board);

        await owedQuestion(world, job.id, "owed");
        await world.invoke("mail.accounts.remove", { name: "intern" });
        await pageHas(jobPage, (selector) => document.querySelector(selector) !== null, FORM);
        await pageHasText(jobPage, REASON, QUESTION_REASON, false);
        await pageHas(jobPage, (selector) => document.querySelectorAll(selector).length > 1, OPTIONS);
        await jobPage.selectOption(ACCOUNT, HELPDESK);
        await jobPage.click(SEND);

        await pageHasText(jobPage, REASON, QUESTION_REASON, true);
        await pageHasText(board, CARD_REASON, QUESTION_REASON, true);
        assert.equal((await world.ctx.jobStore.getJob(job.id)).status, "blocked");
        assert.equal(await isMarked(jobPage), true);
        assert.equal(await isMarked(board), true);
    });
});

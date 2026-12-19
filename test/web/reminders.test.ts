/**
 * The reminders card on the Front desk page and the Reminders page (S-011 REQ-013, REQ-014, AC-013.1, AC-014.1; S-006
 * REQ-001, REQ-008, REQ-013, REQ-014). The daemon is the reminder rig's, in this process, on the fake model against the
 * fake mail server under a clock the test moves: the daemon counts the 7 days, so the test moves the daemon's clock,
 * not the browser's. Every state comes from the product, by tool calls, the clock and the fake mail server.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { refuseOperations } from "../support/hold_read.ts";
import { pastTimeText } from "../support/local_time_text.ts";
import { type ReminderRig, type ScriptedCall, startReminderRig } from "../support/reminder_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const TEST_TIMEOUT_MS = scaled(120_000);
const TIME_ZONE = "Asia/Kolkata";
const REFUSED = "ana@example.com";
const NO_SUCH_USER = "550 5.1.1 No such user";
/** A local time in November 2026. */
const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute);

const CARD = "main .desk-side .reminders-card";
const CARD_ITEMS = `${CARD} .reminder-item`;
const CARD_TEXTS = `${CARD_ITEMS} .reminder-text`;
const SEE_ALL = `${CARD} .reminders-all`;
const PAGE_CARDS = "main .reminders .reminder";
const MORE = "main .reminders .reminders-more";
const sidebarLink = 'nav.sidebar a[href="#/reminders"]';
const cardOf = (number: number) => `${PAGE_CARDS}[data-number="${number}"]`;
const fieldOf = (number: number, field: string) => `${cardOf(number)} .reminder-${field}`;

const front = (args: Record<string, unknown>): ScriptedCall => ({
    name: "set_reminder",
    arguments: { text: "Renew the certificate.", ...args },
});

async function setInFrontDesk(rig: ReminderRig, ...calls: ScriptedCall[]): Promise<void> {
    for (const result of await rig.ask(...calls)) assert.equal(result.isError, false, result.text);
}

const portOf = (rig: ReminderRig): number => {
    assert.ok(rig.port !== undefined, "the rig serves the web interface");
    return rig.port;
};

const untilEnded = (rig: ReminderRig, number: number) =>
    until(`reminder ${number} to be not sent`, async () => (await rig.reminder(number)).state === "not_sent", {
        timeoutMs: WAIT_MS,
    });

async function startRig(clockStart: Date): Promise<ReminderRig> {
    const rig = await startReminderRig({ clockStart, hasNetworkListener: true });
    await rig.untilStatus("intern", "ready");
    rig.server.refuseRecipient(REFUSED, NO_SUCH_USER);
    return rig;
}

/**
 * At 10:00 on 20 November: reminders 1 and 2 were not sent, 8 days and a day before, and 3 and 4 wait for the 25th and
 * the 28th.
 */
async function startWithOldNotSent(): Promise<ReminderRig> {
    const rig = await startRig(at(12, 8, 59));
    await setInFrontDesk(
        rig,
        front({ date: "2026-11-12", address: REFUSED }),
        front({ date: "2026-11-19", address: REFUSED }),
        front({ date: "2026-11-25", text: "Pay the rent." }),
        front({ date: "2026-11-28", text: "Book the train." }),
    );
    await rig.moveClock(at(12, 9));
    await untilEnded(rig, 1);
    await rig.moveClock(at(19, 9));
    await untilEnded(rig, 2);
    await rig.moveClock(at(20, 10));
    return rig;
}

async function openPage(browser: Browser, port: number, path: string): Promise<Page> {
    const context: BrowserContext = await browser.newContext({ timezoneId: TIME_ZONE, locale: "en-US" });
    const page = await context.newPage();
    await page.goto(pageUrl(port, path));
    return page;
}

const WAIT = { timeout: WAIT_MS, polling: POLL_MS };

/** Waits until `condition`, run in the page with `argument`, answers something true. */
const pageWhen = (page: Page, condition: (argument: string) => unknown, argument = "") =>
    page.waitForFunction(condition, argument, WAIT);

const textsOf = (page: Page, selector: string) => page.locator(selector).allTextContents();

/** Waits until the selector's elements show exactly these texts, in this order. */
const untilTexts = (page: Page, selector: string, expected: string[]) =>
    page.waitForFunction<boolean, [string, string[]]>(
        ([each, wanted]: [string, string[]]) => {
            const shown = [...document.querySelectorAll(each)].map((element) => element.textContent ?? "");
            return shown.length === wanted.length && shown.every((text, index) => text === wanted[index]);
        },
        [selector, expected],
        WAIT,
    );

describe("the reminders card on the Front desk page (S-011 AC-013.1, REQ-013)", () => {
    it("shows a reminder set before the others first and a cancelled one no more, with no reload (AC-013.1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const rig = await startWithOldNotSent();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await openPage(browser, portOf(rig), "/ui/#/desk");
        await untilTexts(page, CARD_TEXTS, ["Pay the rent.", "Book the train."]);
        await page.evaluate(() => Object.assign(window, { stayedOnThePage: true }));

        await setInFrontDesk(rig, front({ date: "2026-11-22", text: "Call Ana." }));
        await rig.invoke("reminders.cancel", { number: 3 });

        await untilTexts(page, CARD_TEXTS, ["Call Ana.", "Book the train."]);
        assert.equal(await page.evaluate(() => "stayedOnThePage" in window), true, "the page was not loaded again");
    });

    it("says how many were not sent in the last 7 days, leaving out one not sent 8 days ago (AC-013.1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const rig = await startWithOldNotSent();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;

        const page = await openPage(browser, portOf(rig), "/ui/#/desk");

        await untilTexts(page, `${CARD} .reminders-counts`, ["1 not sent in the last 7 days"]);
    });

    it("says how many are late, and shows the card without counts when none is late or not sent (REQ-013)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const rig = await startRig(at(12, 8, 59));
        await setInFrontDesk(rig, front({ date: "2026-11-13" }), front({ date: "2026-11-20" }));
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await openPage(browser, portOf(rig), "/ui/#/desk");
        await untilTexts(page, CARD_TEXTS, ["Renew the certificate.", "Renew the certificate."]);
        assert.equal(await page.locator(`${CARD} .reminders-counts`).count(), 0, "no count with none late");

        await rig.invoke("mail.notices.set", {});
        await rig.moveClock(at(13, 9));

        await untilTexts(page, `${CARD} .reminders-counts`, ["1 late"]);
    });

    it("tells that nothing waits when no reminder does (REQ-013)", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const rig = await startRig(at(12, 8, 59));
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;

        const page = await openPage(browser, portOf(rig), "/ui/#/desk");

        await untilTexts(page, `${CARD} .side-quiet`, ["No reminders are waiting."]);
        assert.equal(await page.locator(CARD_ITEMS).count(), 0);
    });

    it("opens the Reminders page from See all, which shows every reminder, the old not sent ones too (AC-013.1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const rig = await startWithOldNotSent();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await openPage(browser, portOf(rig), "/ui/#/desk");
        await page.locator(SEE_ALL).click({ timeout: WAIT_MS });

        await untilTexts(page, `${PAGE_CARDS} .reminder-number`, ["3", "4", "2", "1"]);
        assert.equal(new URL(page.url()).hash, "#/reminders");
        assert.deepEqual(await textsOf(page, `${PAGE_CARDS} .reminder-state`), [
            "Waiting",
            "Waiting",
            "Not sent",
            "Not sent",
        ]);
    });
});

describe("the Reminders page (S-011 AC-014.1, REQ-014)", () => {
    it("shows 20 reminders at first and 20 more on request, until none is left (REQ-014)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const rig = await startRig(at(12, 8, 59));
        const days = Array.from({ length: 22 }, (_, index) => `2026-12-${String(index + 1).padStart(2, "0")}`);
        await setInFrontDesk(rig, ...days.map((date) => front({ date })));
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await openPage(browser, portOf(rig), "/ui/#/reminders");
        await page.locator(MORE).waitFor({ timeout: WAIT_MS });
        assert.equal(await page.locator(PAGE_CARDS).count(), 20);

        await page.locator(MORE).click();

        await pageWhen(page, (selector) => document.querySelectorAll(selector).length === 22, PAGE_CARDS);
        assert.equal(await page.locator(MORE).count(), 0, "no more to ask for");
    });

    it("tells that no reminder has been set when none has (REQ-014)", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const rig = await startRig(at(12, 8, 59));
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;

        const page = await openPage(browser, portOf(rig), "/ui/#/reminders");

        await untilTexts(page, "main .reminders .reminders-empty", ["No reminder has been set."]);
    });
});

/** The email that a job's lead sets a reminder from. */
const INVOICE = {
    from: `Ana <${REFUSED}>`,
    subject: "Invoice 12",
    date: at(12, 8, 30).toUTCString(),
    messageId: "<invoice-12@example.com>",
};

/**
 * At 09:00 on 14 November: 1 was not sent, 2 is late because the notice settings are gone, and 3 waits, set by the lead
 * of an email's job. Returns the job's number.
 */
async function startWithEachState(): Promise<{ rig: ReminderRig; job: string }> {
    const rig = await startRig(at(12, 8, 59));
    await rig.untilWatching();
    await setInFrontDesk(
        rig,
        front({ date: "2026-11-13", address: REFUSED, text: "Pay Ana." }),
        front({ date: "2026-11-14", text: "Call the bank." }),
    );
    const job = await rig.emailJob(INVOICE);
    const [fromEmail] = await rig.askLead(job, {
        name: "set_email_reminder",
        arguments: { text: "Pay the invoice.", date: "2026-11-25", senderAsked: true },
    });
    assert.equal(fromEmail?.isError, false, fromEmail?.text);
    await rig.moveClock(at(13, 9));
    await untilEnded(rig, 1);
    await rig.invoke("mail.notices.set", {});
    await rig.moveClock(at(14, 9));
    await until("reminder 2 to be late", async () => (await rig.reminder(2)).late !== undefined, {
        timeoutMs: WAIT_MS,
    });
    return { rig, job: job.number };
}

describe("seeing a reminder on the Reminders page (S-011 AC-014.1)", () => {
    it("shows each reminder's text, recipient, kind, next due time, state, reasons, last outcome and origin", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { rig } = await startWithEachState();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;

        const page = await openPage(browser, portOf(rig), "/ui/#/reminders");

        await untilTexts(page, `${PAGE_CARDS} .reminder-number`, ["2", "3", "1"]);
        const shown = async (number: number, field: string) =>
            (await page.locator(fieldOf(number, field)).textContent()) ?? "";
        const invoiceDate = pastTimeText(new Date(INVOICE.date).toISOString(), TIME_ZONE);
        assert.deepEqual(await Promise.all(["text", "recipient", "kind", "state"].map((field) => shown(3, field))), [
            "Pay the invoice.",
            REFUSED,
            "One-time",
            "Waiting",
        ]);
        assert.equal(await shown(3, "next"), pastTimeText(at(25, 9).toISOString(), TIME_ZONE));
        assert.equal(
            await shown(3, "origin-text"),
            `Set because the sender asked, in the email "Invoice 12" from ${REFUSED} on ${invoiceDate}`,
        );
        assert.equal(await shown(2, "state"), "Waiting, late");
        assert.match(await shown(2, "reason"), /^Late since .*: .*notice_from and notice_to/);
        assert.equal(await shown(2, "origin-text"), "Front desk, by command line");
        assert.equal(await shown(1, "state"), "Not sent");
        assert.match(await shown(1, "reason"), /No such user/);
        assert.match(await shown(1, "last"), /^Not sent for .* to ana@example\.com from intern@example\.com$/);
    });

    it("keeps the Reminders page through a reload, and a link to its job opens the job and back returns (AC-014.1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { rig, job } = await startWithEachState();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await openPage(browser, portOf(rig), "/ui/#/reminders");
        await untilTexts(page, `${PAGE_CARDS} .reminder-number`, ["2", "3", "1"]);

        await page.locator(`${fieldOf(3, "origin")} a`).click();
        await pageWhen(page, (hash) => window.location.hash === hash, `#/jobs/${job}`);
        await page.goBack();
        await untilTexts(page, `${PAGE_CARDS} .reminder-number`, ["2", "3", "1"]);
        await page.reload();

        await untilTexts(page, `${PAGE_CARDS} .reminder-number`, ["2", "3", "1"]);
        assert.equal(new URL(page.url()).hash, "#/reminders");
        assert.equal(await page.locator(sidebarLink).count(), 0, "the sidebar has no link to the page");
    });

    it("cancels a reminder with the keyboard alone after one confirmation, in both browsers, with no reload (AC-014.1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { rig } = await startWithEachState();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const first = await openPage(browser, portOf(rig), "/ui/#/reminders");
        const second = await openPage(browser, portOf(rig), "/ui/#/reminders");
        for (const page of [first, second]) await untilTexts(page, `${PAGE_CARDS} .reminder-number`, ["2", "3", "1"]);
        await second.evaluate(() => Object.assign(window, { stayedOnThePage: true }));
        let cancelCalls = 0;
        first.on("request", (request) => {
            if (request.url().endsWith("/operations/reminders.cancel")) cancelCalls += 1;
        });
        const question = `${cardOf(3)} dialog[open]`;

        await first.locator(`${cardOf(3)} .reminder-cancel`).click();
        await first.locator(question).waitFor({ timeout: WAIT_MS });
        await first.locator(`${question} .reminder-cancel-keep`).click();
        await pageWhen(first, (selector) => document.querySelector(selector) === null, question);
        assert.equal(cancelCalls, 0, "declining called nothing");
        assert.equal((await rig.reminder(3)).state, "waiting");

        await first.locator(`${cardOf(3)} .reminder-cancel`).focus();
        await first.keyboard.press("Enter");
        await first.locator(question).waitFor({ timeout: WAIT_MS });
        await first.keyboard.press("Tab");
        await pageWhen(
            first,
            () => document.activeElement?.classList.contains("reminder-cancel-confirm") === true,
            undefined,
        );
        await first.keyboard.press("Enter");

        for (const page of [first, second]) {
            await pageWhen(
                page,
                (selector) => document.querySelector(selector)?.textContent === "Cancelled",
                fieldOf(3, "state"),
            );
            assert.equal(
                await page.locator(`${cardOf(3)} .reminder-cancel`).count(),
                0,
                "a cancelled reminder has no Cancel",
            );
        }
        assert.equal(cancelCalls, 1);
        assert.equal(await second.evaluate(() => "stayedOnThePage" in window), true, "the page was not loaded again");
    });

    it("offers Cancel only for a waiting reminder (REQ-014)", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { rig } = await startWithEachState();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;

        const page = await openPage(browser, portOf(rig), "/ui/#/reminders");

        await untilTexts(page, `${PAGE_CARDS} .reminder-number`, ["2", "3", "1"]);
        assert.deepEqual(await textsOf(page, `${PAGE_CARDS}:has(.reminder-cancel) .reminder-number`), ["2", "3"]);
    });

    it("shows the service's refusal of a cancel next to the reminder and keeps it (S-006 REQ-013)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { rig } = await startWithEachState();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await openPage(browser, portOf(rig), "/ui/#/reminders");
        await untilTexts(page, `${PAGE_CARDS} .reminder-number`, ["2", "3", "1"]);
        await page.locator(`${cardOf(3)} .reminder-cancel`).click();
        const liftRefusal = await refuseOperations(page, "The reminder is being sent.");

        await page.locator(`${cardOf(3)} .reminder-cancel-confirm`).click();

        await untilTexts(page, `${cardOf(3)} .refusal`, ["The reminder is being sent."]);
        await liftRefusal();
        assert.equal((await rig.reminder(3)).state, "waiting");
    });

    it("disables Cancel while the connection is lost (S-006 REQ-014)", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { rig } = await startWithEachState();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await openPage(browser, portOf(rig), "/ui/#/reminders");
        await untilTexts(page, `${PAGE_CARDS} .reminder-number`, ["2", "3", "1"]);
        await page.locator(`${cardOf(3)} .reminder-cancel`).click();
        const confirm = page.locator(`${cardOf(3)} .reminder-cancel-confirm`);
        assert.equal(await confirm.isDisabled(), false);

        await rig.stop();

        await pageWhen(page, () => document.querySelector(".connection-banner") !== null);
        assert.equal(await confirm.isDisabled(), true);
        assert.equal(await page.locator(`${cardOf(3)} .reminder-cancel`).isDisabled(), true);
    });
});

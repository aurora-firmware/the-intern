/**
 * The tabs of a mail account's page (S-009 REQ-018): the Triage tab (AC-018.4) and the Senders and Sending tabs
 * (AC-018.5). Each tab has its own address, saves on its own and says what it saved, and shows a refusal next to the
 * box that holds the refused entry.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { pastTimeText } from "../support/local_time_text.ts";
import { MAIL_CLOCK_START, openMailPage, startMailPageWorld } from "../support/mail_page_world.ts";
import { pageUntil } from "../support/page_wait.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const TEST_TIMEOUT_MS = scaled(120_000);
const MOST_TABS = 60;
const HOST_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const SUPPORT = { name: "support", address: "support@example.test", kind: "monitored" } as const;
const INTERN = { name: "intern", address: "intern@example.test" } as const;
const NOTICE_TO = "ops@example.com";
const DEFAULT_NAMES = ["Spam and automatic mail", "For information", "Needs a reply"];

const SAVED = "main .mail-account-page .mail-saved";
const SETTINGS = "main .mail-triage-settings";
const INSTRUCTIONS = "main .mail-instructions";
const CATEGORIES = "main .mail-categories";
const category = (name: string) => `${CATEGORIES} .mail-category[data-category="${name}"]`;
const EDITED = `${CATEGORIES} .mail-category[data-editing="true"]`;
const list = (name: string) => `main .mail-entries[data-list="${name}"]`;

type Category = { name: string; description: string; action: string; folder?: string };
type Detail = {
    account: {
        triage?: boolean;
        triageRole: string;
        instructions?: string;
        categories: Category[];
        categoriesDefault: boolean;
        blocked: string[];
        trusted: string[];
        allow: string[];
        status: string;
    };
};

const waitForText = (page: Page, selector: string, expected: string) =>
    page.waitForFunction(
        ([target, wanted]) => document.querySelector(target)?.textContent?.trim() === wanted,
        [selector, expected] as [string, string],
        { timeout: WAIT_MS, polling: POLL_MS },
    );

const waitForValue = (page: Page, selector: string, expected: string) =>
    page.waitForFunction(
        ([target, wanted]) => document.querySelector<HTMLTextAreaElement>(target)?.value === wanted,
        [selector, expected] as [string, string],
        { timeout: WAIT_MS, polling: POLL_MS },
    );

const textOf = async (page: Page, selector: string) => ((await page.locator(selector).textContent()) ?? "").trim();
const hashOf = (page: Page) => new URL(page.url()).hash;
const isFocused = (page: Page, selector: string) =>
    page.evaluate((css) => document.activeElement?.matches(css) === true, selector);
const waitForFocus = (page: Page, selector: string) =>
    page.waitForFunction((css) => document.activeElement?.matches(css) === true, selector, {
        timeout: WAIT_MS,
        polling: POLL_MS,
    });

/** Marks the document, so a later check can tell that the page was not reloaded. */
const markDocument = (page: Page) => page.evaluate(() => Object.assign(globalThis, { notReloaded: true }));
const isMarked = (page: Page) => page.evaluate(() => (globalThis as { notReloaded?: boolean }).notReloaded === true);

/** Presses `key` until the element matching `selector` has the focus. */
async function pressUntilFocused(page: Page, key: "Tab" | "Shift+Tab", selector: string): Promise<void> {
    for (let presses = 0; presses < MOST_TABS; presses++) {
        await page.keyboard.press(key);
        if (await isFocused(page, selector)) return;
    }
    throw new Error(`${key} did not reach ${selector} within ${MOST_TABS} presses`);
}

const entriesOf = (page: Page, name: string) => page.locator(`${list(name)} .mail-entry-text`).allTextContents();

/** Types an entry in a list's box and presses Add. */
async function addEntry(page: Page, name: string, entry: string): Promise<void> {
    await page.fill(`${list(name)} input[name="${name}"]`, entry);
    await page.click(`${list(name)} .mail-entry-submit`);
}

describe("the tabs of a mail account's page in chrome", () => {
    it("saves the triage switch and role, the instructions and the categories of a monitored account, ac_018_4", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startMailPageWorld({ accounts: [SUPPORT] });
        await world.invoke("roles.create", { name: "sorter", instructions: "Sort the mail.", tools: [] });
        world.server(SUPPORT.name).createFolder(SUPPORT.address, "Receipts");
        await world.waitForStatus(SUPPORT.name, "ready");
        await world.invoke("mail.accounts.change", { name: SUPPORT.name, instructions: "The first text." });
        await world.waitForStatus(SUPPORT.name, "ready");
        const read = async () => (await world.invoke<Detail>("mail.accounts.get", { name: SUPPORT.name })).account;
        const page = await openMailPage(t, world, `/ui/#/mail/${SUPPORT.name}/triage`);
        if (page === undefined) return;
        await page.waitForSelector(`${CATEGORIES} .mail-category`, { timeout: WAIT_MS });
        t.assert.deepEqual(await page.locator(`${CATEGORIES} .mail-category-name`).allTextContents(), DEFAULT_NAMES);
        t.assert.equal(await page.isChecked(`${SETTINGS} input[name="triage"]`), false);

        // The switch and the triage role.
        await page.check(`${SETTINGS} input[name="triage"]`);
        await page.selectOption(`${SETTINGS} select[name="triageRole"]`, "sorter");
        await page.click(`${SETTINGS} .mail-triage-save`);
        await waitForText(
            page,
            SAVED,
            `Saved the triage of ${SUPPORT.name}: triage on, triage role sorter. Mail already in the inbox starts no job.`,
        );
        t.assert.equal((await read()).triage, true);
        t.assert.equal((await read()).triageRole, "sorter");
        await world.waitForStatus(SUPPORT.name, "ready");

        // The instructions, typed while a hand edit changes the file.
        await waitForValue(page, `${INSTRUCTIONS} textarea`, "The first text.");
        await page.fill(`${INSTRUCTIONS} textarea`, "Typed in the browser.");
        await writeFile(
            join(world.env.dataDir, "instructions", "accounts", `${SUPPORT.name}.md`),
            "Written by hand.\n",
        );
        await page.click(`${INSTRUCTIONS} .mail-instructions-save`);
        await page.waitForSelector(`${INSTRUCTIONS} .refusal`, { timeout: WAIT_MS });
        t.assert.equal(await page.inputValue(`${INSTRUCTIONS} textarea`), "Typed in the browser.");
        t.assert.equal((await read()).instructions, "Written by hand.\n");
        await page.click(`${INSTRUCTIONS} .mail-instructions-use-disk`);
        await waitForValue(page, `${INSTRUCTIONS} textarea`, "Written by hand.\n");
        t.assert.equal(await page.locator(`${INSTRUCTIONS} .refusal`).count(), 0);
        await page.fill(`${INSTRUCTIONS} textarea`, "Typed after reading the disk.");
        await page.click(`${INSTRUCTIONS} .mail-instructions-save`);
        await waitForText(page, SAVED, `Saved the instructions of ${SUPPORT.name}.`);
        t.assert.equal((await read()).instructions, "Typed after reading the disk.");
        await world.waitForStatus(SUPPORT.name, "ready");

        // The categories, with the keyboard alone: one in a folder of the mailbox, picked from the suggestions.
        await page.focus(`${INSTRUCTIONS} textarea`);
        await pressUntilFocused(page, "Tab", `${CATEGORIES} .mail-category-add`);
        await page.keyboard.press("Enter");
        await waitForFocus(page, `${EDITED} input[name="name"]`);
        await page.keyboard.type("Receipts");
        await pressUntilFocused(page, "Tab", `${EDITED} input[name="description"]`);
        await page.keyboard.type("Receipts and invoices.");
        await pressUntilFocused(page, "Tab", `${EDITED} input[name="folder"]`);
        await page.keyboard.type("Rec");
        await page.waitForSelector(`${EDITED} [role="listbox"]:not([hidden])`, { timeout: WAIT_MS });
        t.assert.deepEqual(await page.locator(`${EDITED} [role="option"]`).allTextContents(), ["Receipts"]);
        t.assert.equal(await page.getAttribute(`${EDITED} .mail-folder-hint`, "data-hint"), "new");
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Enter");
        t.assert.equal(await page.inputValue(`${EDITED} input[name="folder"]`), "Receipts");
        t.assert.equal(await textOf(page, `${EDITED} .mail-folder-hint`), "This folder exists in the mailbox.");

        // Another one in a folder the mailbox lacks, moved one place up.
        await pressUntilFocused(page, "Tab", `${CATEGORIES} .mail-category-add`);
        await page.keyboard.press("Enter");
        await waitForFocus(page, `${EDITED} input[name="name"]`);
        await page.keyboard.type("Receipts of 2027");
        await pressUntilFocused(page, "Tab", `${EDITED} input[name="description"]`);
        await page.keyboard.type("Receipts dated 2027.");
        await pressUntilFocused(page, "Tab", `${EDITED} input[name="folder"]`);
        await page.keyboard.type("Receipts/2027");
        t.assert.equal(
            await textOf(page, `${EDITED} .mail-folder-hint`),
            "Receipts/2027 is a new folder, created when you save.",
        );
        await pressUntilFocused(page, "Shift+Tab", `${category("Receipts of 2027")} .mail-category-up`);
        await page.keyboard.press("Enter");
        await waitForFocus(page, `${category("Receipts of 2027")} .mail-category-up`);
        t.assert.deepEqual(await page.locator(`${CATEGORIES} .mail-category-name`).allTextContents(), [
            ...DEFAULT_NAMES,
            "Receipts of 2027",
            "Receipts",
        ]);
        t.assert.deepEqual(
            (await read()).categories.map((held) => held.name),
            DEFAULT_NAMES,
        );
        await pressUntilFocused(page, "Tab", `${CATEGORIES} .mail-categories-save`);
        await page.keyboard.press("Enter");

        await waitForText(
            page,
            SAVED,
            `Saved the categories of ${SUPPORT.name}: 5 categories. Created the folder Receipts/2027.`,
        );
        const saved = await read();
        t.assert.equal(saved.categoriesDefault, false);
        t.assert.deepEqual(
            saved.categories.map((held) => [held.name, held.folder]),
            [
                ...DEFAULT_NAMES.map((name) => [name, undefined]),
                ["Receipts of 2027", "Receipts/2027"],
                ["Receipts", "Receipts"],
            ],
        );
        t.assert.equal(world.server(SUPPORT.name).folders(SUPPORT.address).includes("Receipts/2027"), true);

        // Each tab has its own address, so the browser's back button returns to the tab left.
        await page.click("main #tab-senders");
        await page.waitForSelector(`${list("blocked")} input`, { state: "visible", timeout: WAIT_MS });
        t.assert.equal(hashOf(page), `#/mail/${SUPPORT.name}/senders`);
        t.assert.equal(await page.locator(SAVED).count(), 0);
        await page.goBack();
        await pageUntil(
            page,
            () => document.querySelector("main #tab-triage")?.getAttribute("aria-selected") === "true",
        );
        t.assert.equal(hashOf(page), `#/mail/${SUPPORT.name}/triage`);
        t.assert.equal(await page.locator("main #tabpanel-triage").isVisible(), true);
        t.assert.equal(await page.locator("main #tabpanel-senders").isVisible(), false);
    });

    it("refuses a category next to the category the refusal names, and keeps what was typed", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startMailPageWorld({ accounts: [SUPPORT] });
        await world.waitForStatus(SUPPORT.name, "ready");
        const page = await openMailPage(t, world, `/ui/#/mail/${SUPPORT.name}/triage`);
        if (page === undefined) return;
        await page.waitForSelector(`${CATEGORIES} .mail-category`, { timeout: WAIT_MS });

        await page.click(`${CATEGORIES} .mail-category-add`);
        await page.fill(`${EDITED} input[name="name"]`, "For Information");
        await page.fill(`${EDITED} input[name="description"]`, "A second one.");
        await page.click(`${CATEGORIES} .mail-categories-save`);

        await page.waitForSelector(`${category("For Information")} .refusal`, { timeout: WAIT_MS });
        t.assert.match(await textOf(page, `${category("For Information")} .refusal`), /is used by another category/);
        t.assert.equal(await page.locator("main .refusal").count(), 1);
        t.assert.equal(await page.locator(SAVED).count(), 0);
        t.assert.equal(await page.locator(`${CATEGORIES} .mail-category`).count(), 4);
        const { account } = await world.invoke<Detail>("mail.accounts.get", { name: SUPPORT.name });
        t.assert.equal(account.categoriesDefault, true);
    });

    it("says the mailbox's folders couldn't be read when the read is refused for a ready account", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startMailPageWorld({ accounts: [SUPPORT] });
        await world.waitForStatus(SUPPORT.name, "ready");
        const page = await openMailPage(t, world, "/ui/#/mail");
        if (page === undefined) return;
        await page.route("**/operations/mail.accounts.folders", (route) =>
            route.fulfill({ status: 400, json: { error: { code: "invalid_input", message: "Not ready any more." } } }),
        );

        await page.evaluate((hash) => {
            window.location.hash = hash;
        }, `#/mail/${SUPPORT.name}/triage`);

        await waitForText(
            page,
            "main .mail-folders-failure",
            "The mailbox's folders couldn't be read: Not ready any more.",
        );
        t.assert.equal(await page.getAttribute("main .mail-folders-failure", "role"), "alert");
    });

    it("shows a monitored account no Sending tab, and its first tab at the address of one", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startMailPageWorld({ accounts: [SUPPORT] });
        const page = await openMailPage(t, world, `/ui/#/mail/${SUPPORT.name}/sending`);
        if (page === undefined) return;

        await page.waitForSelector("main .mail-tabs", { timeout: WAIT_MS });
        await pageUntil(page, () => window.location.hash === "#/mail/support/triage");
        t.assert.deepEqual(await page.locator("main .mail-tabs [role=tab]").allInnerTexts(), [
            "Triage",
            "Senders",
            "Connection",
        ]);
        t.assert.equal(await page.locator(list("blocked")).count(), 1);
    });

    it("shows a monitored account's trusted senders, says they have no effect there, and removes one, ac_018_5", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startMailPageWorld({ accounts: [{ ...SUPPORT, toml: 'trusted = ["ana@example.com"]\n' }] });
        const read = async () => (await world.invoke<Detail>("mail.accounts.get", { name: SUPPORT.name })).account;
        const page = await openMailPage(t, world, `/ui/#/mail/${SUPPORT.name}/senders`);
        if (page === undefined) return;

        await page.waitForSelector(`${list("trusted")} .mail-entry`, { timeout: WAIT_MS });
        t.assert.deepEqual(await entriesOf(page, "trusted"), ["ana@example.com"]);
        t.assert.match(
            await textOf(page, `${list("trusted")} .mail-entries-sentence`),
            /no effect on a monitored account/,
        );
        await page.click(`${list("trusted")} button[aria-label="Remove ana@example.com"]`);
        await waitForText(page, SAVED, "Removed ana@example.com from the trusted senders.");
        t.assert.deepEqual((await read()).trusted, []);
    });

    it("saves the blocked and trusted senders and the allowlist, refuses the notice address beside its box, and counts a skip live, ac_018_5", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startMailPageWorld({
            accounts: [INTERN],
            notice: { to: NOTICE_TO, from: INTERN.name },
        });
        await world.waitForStatus(INTERN.name, "ready");
        const read = async () => (await world.invoke<Detail>("mail.accounts.get", { name: INTERN.name })).account;
        const page = await openMailPage(t, world, `/ui/#/mail/${INTERN.name}/senders`);
        if (page === undefined) return;
        await page.waitForSelector(`${list("blocked")} input`, { timeout: WAIT_MS });
        await markDocument(page);
        t.assert.equal(await textOf(page, `${list("blocked")} .mail-skipped`), "no email skipped");
        t.assert.match(await textOf(page, `${list("blocked")} .mail-entries-sentence`), /starts no job/);
        t.assert.match(await textOf(page, `${list("trusted")} .mail-entries-sentence`), /Only these senders can ask/);

        await addEntry(page, "blocked", "@spam.example");
        await waitForText(page, SAVED, "Added @spam.example to the blocked senders.");
        await page.waitForSelector(`${list("blocked")} .mail-entry`, { timeout: WAIT_MS });
        t.assert.deepEqual(await entriesOf(page, "blocked"), ["@spam.example"]);
        t.assert.equal(await page.inputValue(`${list("blocked")} input[name="blocked"]`), "");

        await addEntry(page, "trusted", "ana@example.com");
        await waitForText(page, SAVED, "Added ana@example.com to the trusted senders.");
        await page.waitForSelector(`${list("trusted")} .mail-entry`, { timeout: WAIT_MS });
        t.assert.deepEqual(await entriesOf(page, "trusted"), ["ana@example.com"]);
        t.assert.deepEqual((await read()).trusted, ["ana@example.com"]);
        await page.click(`${list("trusted")} button[aria-label="Remove ana@example.com"]`);
        await waitForText(page, SAVED, "Removed ana@example.com from the trusted senders.");
        await page.waitForSelector(`${list("trusted")} .mail-entry`, { state: "detached", timeout: WAIT_MS });
        t.assert.deepEqual((await read()).trusted, []);

        await addEntry(page, "blocked", NOTICE_TO);
        await page.waitForSelector(`${list("blocked")} .refusal`, { timeout: WAIT_MS });
        t.assert.match(
            await textOf(page, `${list("blocked")} .refusal`),
            /matches the notice address ops@example\.com/,
        );
        t.assert.equal(await page.getAttribute(`${list("blocked")} .refusal`, "role"), "alert");
        t.assert.equal(await page.locator("main .refusal").count(), 1);
        t.assert.equal(await page.inputValue(`${list("blocked")} input[name="blocked"]`), NOTICE_TO);
        t.assert.deepEqual(await entriesOf(page, "blocked"), ["@spam.example"]);
        t.assert.deepEqual((await read()).blocked, ["@spam.example"]);

        await page.click("main #tab-sending");
        t.assert.equal(hashOf(page), `#/mail/${INTERN.name}/sending`);
        t.assert.equal(await page.getAttribute("main .mail-can-send", "data-can-send"), "true");
        const watches = world.intakeWatches(INTERN.name);
        await addEntry(page, "allow", "@example.com");
        await waitForText(page, SAVED, "Added @example.com to the allowlist.");
        await page.waitForSelector(`${list("allow")} .mail-entry`, { timeout: WAIT_MS });
        t.assert.deepEqual(await entriesOf(page, "allow"), ["@example.com"]);
        t.assert.deepEqual((await read()).allow, ["@example.com"]);

        // The save started the account afresh; an email that arrives once it watches its inbox again is skipped.
        await page.click("main #tab-senders");
        await world.waitForIntake(INTERN.name, watches);
        world.deliver(INTERN.name, "x@spam.example");

        await waitForText(page, `${list("blocked")} .mail-skipped-count`, "1 email skipped");
        t.assert.equal(
            await textOf(page, `${list("blocked")} .mail-skipped-at`),
            pastTimeText(MAIL_CLOCK_START, HOST_TIME_ZONE),
        );
        t.assert.equal(await isMarked(page), true);
        await until(
            "the skip to be counted by the service",
            async () =>
                (
                    await world.invoke<{ account: { skipped: { count: number } } }>("mail.accounts.get", {
                        name: INTERN.name,
                    })
                ).account.skipped.count === 1,
            { timeoutMs: WAIT_MS, pollMs: POLL_MS },
        );
    });
});

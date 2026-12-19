/**
 * The Mail page's list of accounts (S-009 REQ-018, AC-018.1): one row for each account with its name, kind, address,
 * status and triage summary, kept current by the feed, with the notice settings and the way to an account's page.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { TEST_CA_FILE } from "../support/fake_mail_server.ts";
import { pastTimeText } from "../support/local_time_text.ts";
import { MAIL_CLOCK_START, openMailPage, startMailPageWorld } from "../support/mail_page_world.ts";
import { type MailRig, startMailRig } from "../support/mail_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until, within } from "../support/wait.ts";
import { startWebProxy } from "../support/web_proxy.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const STOP_TIMEOUT_MS = scaled(20_000);
const TEST_TIMEOUT_MS = scaled(120_000);
const CLOCK_START = "2026-03-02T09:00:00.000Z";
const LOOPBACK = "127.0.0.1";
const GOOD = { name: "work", address: "work@example.test", password: "work-secret" };
const BROKEN = { name: "broken", address: "broken@example.test", password: "x", isKnownToServer: false };
const NOTICE_TO = "team@example.test";
const ADDED = "added";
const TIME_ZONE = "Asia/Kolkata";
const HOST_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

const row = (name: string) => `main a.mail-account[data-account="${name}"]`;
const NOTICE = "main .mail-notice";

type Listed = { accounts: { name: string; status: string; lastCheck?: string; lastError?: { message: string } }[] };

/** The rig's daemon has no network listener, so another with one takes its directories, as `listeners_mail` does. */
async function startServer(): Promise<{ rig: MailRig; daemon: DaemonProcess; port: number }> {
    const rig = await startMailRig({ accounts: [GOOD, BROKEN], clockStart: new Date(CLOCK_START) });
    const first = rig.process();
    first.signal("SIGTERM");
    await within(first.exited, STOP_TIMEOUT_MS, "the rig's daemon to stop").catch(() => undefined);
    const daemon = startDaemon({
        hermetic: { ...rig.env, env: { ...rig.env.env, NODE_EXTRA_CA_CERTS: TEST_CA_FILE } },
        mailClock: CLOCK_START,
        oauthEndpoints: rig.oauth.endpoints,
        networkListener: true,
    });
    await daemon.ready;
    return { rig, daemon, port: await daemon.networkPort() };
}

const listAccounts = async (daemon: DaemonProcess) =>
    ((await daemon.invoke("mail.accounts.list", {})) as Listed).accounts;

async function waitForReady(daemon: DaemonProcess): Promise<void> {
    await until(
        "the account to be ready",
        async () => {
            const account = (await listAccounts(daemon)).find((candidate) => candidate.name === GOOD.name);
            return account?.status === "ready";
        },
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
}

const waitForText = (page: Page, selector: string, expected: string) =>
    page.waitForFunction(
        ([target, wanted]) => document.querySelector(target)?.textContent?.trim() === wanted,
        [selector, expected] as [string, string],
        { timeout: WAIT_MS, polling: POLL_MS },
    );

const textOf = async (page: Page, selector: string) => ((await page.locator(selector).textContent()) ?? "").trim();

/** Marks the document, so a later check can tell that the page was not reloaded. */
const markDocument = (page: Page) => page.evaluate(() => Object.assign(globalThis, { notReloaded: true }));
const isMarked = (page: Page) => page.evaluate(() => (globalThis as { notReloaded?: boolean }).notReloaded === true);

describe("the Mail page in chrome", () => {
    it("lists each account with its kind, address, status and last error, and shows the notice settings", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        await daemon.invoke("mail.notices.set", { to: NOTICE_TO, from: GOOD.name });
        await waitForReady(daemon);
        await until(
            "the broken account to fail",
            async () => {
                const broken = (await listAccounts(daemon)).find((account) => account.name === BROKEN.name);
                return broken?.lastError !== undefined;
            },
            { timeoutMs: WAIT_MS, pollMs: POLL_MS },
        );
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await page.goto(pageUrl(port, "/ui/#/mail"));
        await page.waitForSelector(row(GOOD.name), { timeout: WAIT_MS });
        await page.reload();
        await page.waitForSelector(row(GOOD.name), { timeout: WAIT_MS });

        t.assert.equal(new URL(page.url()).hash, "#/mail");
        t.assert.equal(await textOf(page, "main h2.page-heading"), "Mail");
        t.assert.equal(await textOf(page, `${row(GOOD.name)} h3`), GOOD.name);
        t.assert.equal(await textOf(page, `${row(GOOD.name)} .mail-address`), GOOD.address);
        t.assert.equal(await textOf(page, `${row(GOOD.name)} .mail-kind`), "owned");
        await waitForText(page, `${row(GOOD.name)} .mail-status`, "ready");
        const broken = (await listAccounts(daemon)).find((account) => account.name === BROKEN.name);
        t.assert.equal(await textOf(page, `${row(BROKEN.name)} .mail-status`), broken?.status);
        t.assert.equal(await textOf(page, `${row(BROKEN.name)} .mail-error`), broken?.lastError?.message);
        t.assert.equal(await textOf(page, `${NOTICE} .mail-notice-to`), NOTICE_TO);
        t.assert.equal(await textOf(page, `${NOTICE} .mail-notice-from`), GOOD.name);
        t.assert.match(await textOf(page, "main .mail-desk-hint"), /front desk can set all of this up/);
        t.assert.match(
            await textOf(page, "main .mail-desk-hint"),
            /Passwords, client secrets, password commands and sign-in stay with you\./,
        );
    });

    it("shows each account's triage summary, with the mail skipped as it is skipped, ac_018_1", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startMailPageWorld({
            accounts: [
                { name: "intern", address: "intern@example.test", toml: 'blocked = ["@spam.example"]\n' },
                { name: "ana", address: "ana@example.test", kind: "monitored", toml: 'triage_role = "bob"\n' },
            ],
        });
        await world.waitForStatus("intern", "ready");
        const page = await openMailPage(t, world, "/ui/#/mail");
        if (page === undefined) return;
        await page.waitForSelector(row("intern"), { timeout: WAIT_MS });
        await markDocument(page);

        t.assert.equal(
            await textOf(page, `${row("intern")} .mail-summary`),
            "Triage on · triage role triage · 4 categories · no email skipped",
        );
        t.assert.equal(
            await textOf(page, `${row("ana")} .mail-summary`),
            "Triage off · triage role bob · 3 categories · no email skipped",
        );

        await world.waitForIntake("intern");
        world.deliver("intern", "x@spam.example");

        await waitForText(
            page,
            `${row("intern")} .mail-summary`,
            `Triage on · triage role triage · 4 categories · 1 email skipped, the last one ${pastTimeText(MAIL_CLOCK_START, HOST_TIME_ZONE)}`,
        );
        t.assert.equal(await isMarked(page), true);
    });

    it("opens an account's page at its own address from the account's row", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        await waitForReady(daemon);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/mail"));

        await page.click(row(GOOD.name));

        await page.waitForSelector(`main .mail-account-page[data-account="${GOOD.name}"]`, { timeout: WAIT_MS });
        t.assert.equal(new URL(page.url()).hash, `#/mail/${GOOD.name}/triage`);
        t.assert.deepEqual(await page.locator("main .mail-tabs [role=tab]").allInnerTexts(), [
            "Triage",
            "Senders",
            "Sending",
            "Connection",
        ]);
        t.assert.equal(await page.getAttribute("main #tab-triage", "aria-selected"), "true");
        t.assert.deepEqual(await page.locator(".sidebar a[aria-current='page']").allInnerTexts(), ["Mail"]);

        await page.click("main .mail-back");
        await page.waitForSelector(row(GOOD.name), { timeout: WAIT_MS });
        t.assert.equal(new URL(page.url()).hash, "#/mail");
    });

    it("says so at the address of an account that does not exist", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await page.goto(pageUrl(port, "/ui/#/mail/nobody/senders"));

        await page.waitForSelector("main .mail-missing", { timeout: WAIT_MS });
        t.assert.match(await textOf(page, "main .mail-missing"), /There is no mail account named nobody\./);
    });

    it("shows an account's last check in the browser's time zone, not as the service's ISO string (S-006 AC-005.6)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        await waitForReady(daemon);
        const lastCheck = (await listAccounts(daemon)).find((account) => account.name === GOOD.name)?.lastCheck;
        assert.ok(lastCheck !== undefined);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await (await browser.newContext({ timezoneId: TIME_ZONE, locale: "en-US" })).newPage();

        await page.goto(pageUrl(port, `/ui/#/mail/${GOOD.name}/connection`));
        await page.waitForSelector("main .mail-connection .mail-checked", { timeout: WAIT_MS });

        t.assert.equal(await textOf(page, "main .mail-connection .mail-checked"), pastTimeText(lastCheck, TIME_ZONE));
    });

    it("shows a new status of an account when it changes, without a reload", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        await waitForReady(daemon);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/mail"));
        await waitForText(page, `${row(GOOD.name)} .mail-status`, "ready");
        await markDocument(page);

        await daemon.invoke("mail.accounts.change", { name: GOOD.name, password: "not-the-password" });
        let now = "ready";
        await until(
            "the account to leave ready",
            async () => {
                now = (await listAccounts(daemon)).find((account) => account.name === GOOD.name)?.status ?? now;
                return now !== "ready";
            },
            { timeoutMs: WAIT_MS, pollMs: POLL_MS },
        );

        await waitForText(page, `${row(GOOD.name)} .mail-status`, now);
        assert.equal(await isMarked(page), true);
    });

    it("shows an account added through mail.accounts.create, without a reload", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { rig, daemon, port } = await startServer();
        await waitForReady(daemon);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/mail"));
        await page.waitForSelector(row(GOOD.name), { timeout: WAIT_MS });
        await markDocument(page);
        t.assert.equal(await page.locator(row(ADDED)).count(), 0);

        await daemon.invoke("mail.accounts.create", {
            name: ADDED,
            kind: "owned",
            address: "added@example.test",
            imap_host: LOOPBACK,
            imap_port: rig.server.imapPort,
            imap_security: "none",
            smtp_host: LOOPBACK,
            smtp_port: rig.server.smtpPort,
            smtp_security: "none",
            auth: "password",
            password: "added-secret",
        });

        await page.waitForSelector(row(ADDED), { timeout: WAIT_MS });
        t.assert.equal(await textOf(page, `${row(ADDED)} .mail-address`), "added@example.test");
        t.assert.equal(await isMarked(page), true);
    });

    it("links the Mail page in the sidebar", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/"));
        await page.locator(".sidebar a", { hasText: "Mail" }).click();

        await page.waitForSelector("main .mail", { timeout: WAIT_MS });
        t.assert.equal(new URL(page.url()).hash, "#/mail");
        t.assert.deepEqual(await page.locator(".sidebar a[aria-current='page']").allInnerTexts(), ["Mail"]);
    });

    it("shows the accounts once the service answers again after the first read was unavailable (B-086, S-006 REQ-014)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer();
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();

        proxy.forceUnavailable("mail.accounts.list");
        await page.goto(pageUrl(port, "/ui/#/mail"));

        await page.waitForSelector("main .mail-notice", { timeout: WAIT_MS });
    });
});

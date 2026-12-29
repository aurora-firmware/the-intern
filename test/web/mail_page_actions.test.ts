/**
 * What a team member does on the Mail page (S-009 REQ-018): the add sequence (AC-018.3), the sign-in and the test
 * (AC-018.1), the Connection tab's change, test and removal with the numbers a removal held (AC-018.2), the notice
 * settings, and the rule that a secret field is never filled from the service.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { TEST_CA_FILE } from "../support/fake_mail_server.ts";
import { doneJobOwingResultReply, startDaemonWorld } from "../support/held_mail_world.ts";
import { type MailRig, startMailRig } from "../support/mail_rig.ts";
import { pageUntil } from "../support/page_wait.ts";
import { scaled } from "../support/time_scale.ts";
import { until, within } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const STOP_TIMEOUT_MS = scaled(20_000);
const TEST_TIMEOUT_MS = scaled(120_000);
const CLOCK_START = "2026-03-02T09:00:00.000Z";
// Each step is far below the access token's life, so a retry uses the token the fake server was told of.
const CLOCK_STEP_MS = 60 * 1000;
const DEVICE_POLL_STEP_MS = 10_000;
const LOOPBACK = "127.0.0.1";
const GOOD = { name: "work", address: "work@example.test", password: "work-secret" };
const OWNED = { name: "added", address: "added@example.test", password: "added-secret" };
const NOTICE_TO = "team@example.test";

const row = (name: string) => `main a.mail-account[data-account="${name}"]`;
const account = (name: string) => `main .mail-account-page[data-account="${name}"]`;
const step = (name: string) => `main .mail-add-step[data-step="${name}"]`;
const field = (name: string) => `main .mail-create [name="${name}"]`;
const CONNECTION = "main .mail-connection";
const edit = (name: string) => `${CONNECTION} .mail-account-form [name="${name}"]`;
/** The refusal drawn next to the box of a setting: inside the box's own label. */
const refusalAt = (scope: string, name: string) => `${scope} label:has([name="${name}"]) .refusal`;
const NOTICE = "main .mail-notice";
const RESULT = "main .mail-result";
const SAVED = "main .mail-account-page .mail-saved";

type Listed = { accounts: { name: string; status: string; checkIntervalSeconds: number }[] };

/** The rig's daemon has no network listener, so another with one takes its directories, as `mail_page` does. */
async function startServer(
    accounts: (typeof GOOD)[] = [],
): Promise<{ rig: MailRig; daemon: DaemonProcess; port: number }> {
    const rig = await startMailRig({ accounts, clockStart: new Date(CLOCK_START) });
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

const waitForText = (page: Page, selector: string, expected: string) =>
    page.waitForFunction(
        ([target, wanted]) => document.querySelector(target)?.textContent?.trim() === wanted,
        [selector, expected] as [string, string],
        { timeout: WAIT_MS, polling: POLL_MS },
    );

const textOf = async (page: Page, selector: string) => ((await page.locator(selector).textContent()) ?? "").trim();
const hashOf = (page: Page) => new URL(page.url()).hash;

/** Marks the document, so a later check can tell that the page was not reloaded. */
const markDocument = (page: Page) => page.evaluate(() => Object.assign(globalThis, { notReloaded: true }));
const isMarked = (page: Page) => page.evaluate(() => (globalThis as { notReloaded?: boolean }).notReloaded === true);

/** Opens the Mail page at `path` and waits until `ready` is drawn. */
async function openMail(
    t: Parameters<typeof launchBrowser>[0],
    port: number,
    path = "/ui/#/mail",
    ready = "main .mail-add",
): Promise<Page | undefined> {
    const browser = await launchBrowser(t, "chrome");
    if (browser === undefined) return undefined;
    const page = await browser.newPage();
    await page.goto(pageUrl(port, path));
    await page.waitForSelector(ready, { timeout: WAIT_MS });
    return page;
}

const openConnection = (t: Parameters<typeof launchBrowser>[0], port: number, name: string) =>
    openMail(t, port, `/ui/#/mail/${name}/connection`, `${CONNECTION} .mail-edit`);

/**
 * Presses Change on the Connection tab, which shows the form, and waits until the page has moved focus into it. The
 * page does that in a late effect: a fill that begins before it can have its text typed into the first field.
 */
async function changeConnection(page: Page): Promise<void> {
    await page.click(`${CONNECTION} .mail-edit`);
    await page.waitForSelector(`${CONNECTION} .mail-account-form`, { timeout: WAIT_MS });
    await pageUntil(page, () => document.activeElement?.closest(".mail-account-form") != null, undefined, {
        timeoutMs: WAIT_MS,
        pollMs: POLL_MS,
    });
}

/**
 * Holds back the focus the page gives a form's first field after Change, as a late effect would on a loaded machine;
 * `releaseFocus()` in the page lets it through.
 */
async function holdFormFocus(page: Page): Promise<void> {
    await page.evaluate(() => {
        const page = globalThis as { heldFocus?: () => void; releaseFocus?: () => void };
        const focus = HTMLElement.prototype.focus;
        HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions) {
            if (this.closest(".mail-account-form") === null) return focus.call(this, options);
            page.heldFocus = () => focus.call(this, options);
        };
        page.releaseFocus = () => page.heldFocus?.();
    });
}

/** Opens the add sequence from the list and picks the kind, which shows the provider step. */
async function startSequence(page: Page, kind: "owned" | "monitored"): Promise<void> {
    await page.click("main .mail-add");
    await page.waitForSelector(step("kind"), { timeout: WAIT_MS });
    await page.click(`main .mail-kind-choice[data-kind="${kind}"]`);
    await page.waitForSelector(step("provider"), { timeout: WAIT_MS });
}

/** Fills the provider step with the fake server's values for the account, and goes on to the sign-in step. */
async function fillServers(page: Page, rig: MailRig): Promise<void> {
    await page.fill(field("name"), OWNED.name);
    await page.fill(field("address"), OWNED.address);
    await page.fill(field("imapHost"), LOOPBACK);
    await page.fill(field("imapPort"), String(rig.server.imapPort));
    await page.selectOption(field("imapSecurity"), "none");
    await page.fill(field("smtpHost"), LOOPBACK);
    await page.fill(field("smtpPort"), String(rig.server.smtpPort));
    await page.selectOption(field("smtpSecurity"), "none");
    await page.click("main .mail-add-next");
    await page.waitForSelector(step("signin"), { timeout: WAIT_MS });
}

/** Goes from the sign-in step to the last one and adds the account. */
async function addAccount(page: Page): Promise<void> {
    await page.click("main .mail-add-next");
    await page.waitForSelector(step("test"), { timeout: WAIT_MS });
    await page.click("main .mail-create-submit");
}

/** Enters the device code at the fake provider and moves the mail clock until `isReady` holds. */
async function finishSignIn(
    rig: MailRig,
    daemon: DaemonProcess,
    code: string,
    isReady: () => Promise<boolean>,
): Promise<void> {
    rig.oauth.enterCode(code);
    let clock = Date.parse(CLOCK_START) + DEVICE_POLL_STEP_MS;
    await daemon.invoke("test.mail.clock.set", { time: new Date(clock).toISOString() });
    await until(
        "the account to be ready on the page",
        async () => {
            const token = await storedAccessToken(rig, OWNED.name);
            if (token === undefined) return false;
            rig.server.acceptToken(OWNED.address, token);
            if (await isReady()) return true;
            clock += CLOCK_STEP_MS;
            await daemon.invoke("test.mail.clock.set", { time: new Date(clock).toISOString() });
            return false;
        },
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
}

const MICROSOFT_ACCOUNT = (rig: MailRig) => ({
    name: OWNED.name,
    kind: "owned",
    address: OWNED.address,
    imap_host: LOOPBACK,
    imap_port: rig.server.imapPort,
    imap_security: "none",
    smtp_host: LOOPBACK,
    smtp_port: rig.server.smtpPort,
    smtp_security: "none",
    auth: "microsoft",
    client_id: "client-1",
    tenant: "contoso",
});

describe("the Mail page actions in chrome", () => {
    it("adds an account in steps at their own address: Microsoft's server values filled in, then an account that the test logs in, ac_018_3", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { rig, daemon, port } = await startServer();
        rig.server.addAccount({ address: OWNED.address, login: OWNED.address, password: OWNED.password });
        const page = await openMail(t, port);
        if (page === undefined) return;
        await markDocument(page);

        await startSequence(page, "owned");
        t.assert.equal(hashOf(page), "#/mail/new");
        t.assert.equal(await textOf(page, "main .mail-step[aria-current='step']"), "2 Provider and address");
        await page.check(`${field("provider")}[value="microsoft"]`);
        await page.fill(field("address"), "intern@contoso.example");

        t.assert.equal(await page.inputValue(field("imapHost")), "outlook.office365.com");
        t.assert.equal(await page.inputValue(field("imapPort")), "993");
        t.assert.equal(await page.inputValue(field("imapSecurity")), "tls");
        t.assert.equal(await page.inputValue(field("smtpHost")), "smtp.office365.com");
        t.assert.equal(await page.inputValue(field("smtpPort")), "587");
        t.assert.equal(await page.inputValue(field("smtpSecurity")), "starttls");
        await page.click("main .mail-add-next");
        await page.waitForSelector(step("signin"), { timeout: WAIT_MS });
        t.assert.equal(await page.inputValue(field("auth")), "microsoft");

        await page.click("main .mail-add-cancel");
        await page.waitForSelector("main .mail-add", { timeout: WAIT_MS });
        t.assert.equal(hashOf(page), "#/mail");
        await startSequence(page, "owned");
        t.assert.equal(await page.inputValue(field("address")), "");
        t.assert.equal(await page.inputValue(field("imapHost")), "");
        await fillServers(page, rig);
        t.assert.equal(await page.inputValue(field("auth")), "password");
        await page.fill(field("password"), OWNED.password);
        await addAccount(page);

        await waitForText(page, "main .mail-create .mail-test-imap", "IMAP: logged in");
        t.assert.equal(await textOf(page, "main .mail-create .mail-test-smtp"), "SMTP: logged in");
        t.assert.equal(hashOf(page), "#/mail/new");
        await page.click("main .mail-add-done");
        await page.waitForSelector(row(OWNED.name), { timeout: WAIT_MS });
        t.assert.equal(await textOf(page, `${row(OWNED.name)} .mail-address`), OWNED.address);
        t.assert.equal(await textOf(page, `${row(OWNED.name)} .mail-kind`), "owned");
        await waitForText(page, `${row(OWNED.name)} .mail-status`, "ready");
        t.assert.match(await textOf(page, `${row(OWNED.name)} .mail-summary`), /^Triage on · triage role triage · 4 /);
        t.assert.equal(
            (await listAccounts(daemon)).some((listed) => listed.name === OWNED.name),
            true,
        );
        t.assert.equal(await isMarked(page), true);
    });

    it("starts the sign-in of a microsoft account at the last step, with its code and address, and tests it once signed in, ac_018_1", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { rig, daemon, port } = await startServer();
        rig.server.addAccount({ address: OWNED.address, login: OWNED.address, password: OWNED.password });
        const page = await openMail(t, port);
        if (page === undefined) return;
        await markDocument(page);

        await startSequence(page, "owned");
        await page.check(`${field("provider")}[value="microsoft"]`);
        await fillServers(page, rig);
        await page.fill(field("clientId"), "client-1");
        await page.fill(field("tenant"), "contoso");
        await addAccount(page);

        await page.waitForSelector("main .mail-create .mail-signin-code", { timeout: WAIT_MS });
        const code = await textOf(page, "main .mail-create .mail-signin-code");
        t.assert.notEqual(code, "");
        t.assert.equal(
            await textOf(page, "main .mail-create .mail-signin-address"),
            `${rig.oauth.endpoints.microsoftBase}/devicelogin`,
        );
        t.assert.equal(await page.locator("main .mail-create .mail-test-result").count(), 0);
        await finishSignIn(
            rig,
            daemon,
            code,
            async () => (await textOf(page, "main .mail-create .mail-created .mail-status")) === "ready",
        );

        await waitForText(page, "main .mail-create .mail-test-imap", "IMAP: logged in");
        await page.waitForSelector("main .mail-create .mail-signin-start", { state: "detached", timeout: WAIT_MS });
        t.assert.equal(await isMarked(page), true);
    });

    it("shows the code and address of a microsoft sign-in on the Connection tab and the account turning ready, without a reload", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { rig, daemon, port } = await startServer();
        rig.server.addAccount({ address: OWNED.address, login: OWNED.address, password: OWNED.password });
        await daemon.invoke("mail.accounts.create", MICROSOFT_ACCOUNT(rig));
        const page = await openConnection(t, port, OWNED.name);
        if (page === undefined) return;
        await markDocument(page);

        await page.click(`${CONNECTION} .mail-signin`);

        await page.waitForSelector(`${CONNECTION} .mail-signin-code`, { timeout: WAIT_MS });
        const code = await textOf(page, `${CONNECTION} .mail-signin-code`);
        t.assert.notEqual(code, "");
        t.assert.equal(
            await textOf(page, `${CONNECTION} .mail-signin-address`),
            `${rig.oauth.endpoints.microsoftBase}/devicelogin`,
        );
        await finishSignIn(
            rig,
            daemon,
            code,
            async () => (await textOf(page, `${account(OWNED.name)} .mail-account-title .mail-status`)) === "ready",
        );
        t.assert.equal(await isMarked(page), true);
    });

    it("offers Sign in only for an account that signs in through its provider", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer([GOOD]);
        const page = await openConnection(t, port, GOOD.name);
        if (page === undefined) return;

        t.assert.equal(await page.locator(`${CONNECTION} .mail-test`).count(), 1);
        t.assert.equal(await page.locator(`${CONNECTION} .mail-signin`).count(), 0);
    });

    it("returns from Change only once the form has taken focus, so a fill is not moved to another field", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer([GOOD]);
        const page = await openConnection(t, port, GOOD.name);
        if (page === undefined) return;
        await holdFormFocus(page);

        let isReady = false;
        const editing = changeConnection(page).then(() => {
            isReady = true;
        });
        await pageUntil(page, () => (globalThis as { heldFocus?: unknown }).heldFocus !== undefined);
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(done)));
        const wasReadyBeforeFocus = isReady;
        await page.evaluate(() => (globalThis as { releaseFocus?: () => void }).releaseFocus?.());
        await editing;

        t.assert.equal(wasReadyBeforeFocus, false);
        t.assert.equal(await page.evaluate(() => document.activeElement?.closest(".mail-account-form") !== null), true);
    });

    it("shows the result of setting the notice, changing and testing the connection, and removing the account", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer([GOOD]);
        const page = await openMail(t, port);
        if (page === undefined) return;
        await markDocument(page);

        await page.click(`${NOTICE} .mail-notice-change`);
        await page.fill(`${NOTICE} [name="to"]`, NOTICE_TO);
        await page.selectOption(`${NOTICE} [name="from"]`, GOOD.name);
        await page.click(`${NOTICE} .mail-notice-save`);
        await waitForText(page, `${NOTICE} .mail-notice-to`, NOTICE_TO);
        await waitForText(page, RESULT, `Notice set: to ${NOTICE_TO}, from ${GOOD.name}`);
        await page.click(`${NOTICE} .mail-notice-clear`);
        await waitForText(page, RESULT, "Notice cleared");
        await waitForText(page, `${NOTICE} .mail-notice-to`, "Not set");

        await page.click(row(GOOD.name));
        await page.click("main #tab-connection");
        t.assert.equal(hashOf(page), `#/mail/${GOOD.name}/connection`);
        await changeConnection(page);
        await page.fill(edit("checkIntervalSeconds"), "30");
        await page.click(`${CONNECTION} .mail-save`);
        await waitForText(page, SAVED, `Saved the connection of ${GOOD.name}.`);
        await waitForText(page, `${CONNECTION} .mail-interval`, "every 30 seconds");
        t.assert.equal((await listAccounts(daemon))[0]?.checkIntervalSeconds, 30);
        await waitForText(page, `${account(GOOD.name)} .mail-account-title .mail-status`, "ready");
        await page.click(`${CONNECTION} .mail-test`);
        await waitForText(page, `${CONNECTION} .mail-test-imap`, "IMAP: logged in");
        t.assert.equal(await textOf(page, `${CONNECTION} .mail-test-smtp`), "SMTP: logged in");

        await page.click("main .mail-remove");
        await waitForText(page, RESULT, `${GOOD.name} removed`);
        await page.waitForSelector(row(GOOD.name), { state: "detached", timeout: WAIT_MS });
        t.assert.equal(hashOf(page), "#/mail");
        t.assert.deepEqual(await listAccounts(daemon), []);
        t.assert.equal(await isMarked(page), true);
    });

    it("shows the number of a Done job whose result reply the removal held, as a link to the job, ac_018_2", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startDaemonWorld({}, { hasNetworkListener: true });
        const number = await doneJobOwingResultReply(world);
        const page = await openConnection(t, world.port as number, "intern");
        if (page === undefined) return;

        await page.click("main .mail-remove");
        await page.waitForSelector(`${RESULT} a`, { timeout: WAIT_MS });

        t.assert.equal(await page.getAttribute(`${RESULT} a`, "href"), `#/jobs/${number}`);
        t.assert.equal(await textOf(page, `${RESULT} a`), number);
        t.assert.match(await textOf(page, RESULT), /^intern removed/);
        t.assert.match(await textOf(page, RESULT), /its result reply was held and won't be sent/);
    });

    it("leaves a secret field empty from the start and empties it after each call", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { rig, port } = await startServer();
        rig.server.addAccount({ address: OWNED.address, login: OWNED.address, password: OWNED.password });
        const page = await openMail(t, port);
        if (page === undefined) return;

        await startSequence(page, "owned");
        await fillServers(page, rig);
        t.assert.equal(await page.inputValue(field("password")), "");
        await page.fill(field("password"), OWNED.password);
        await addAccount(page);
        await page.waitForSelector("main .mail-create .mail-created", { timeout: WAIT_MS });
        t.assert.equal(await page.locator("main .mail-create input[type='password']").count(), 0);

        await page.click("main .mail-open-account");
        await page.click("main #tab-connection");
        await changeConnection(page);
        await page.selectOption(edit("auth"), "password");
        t.assert.equal(await page.inputValue(edit("password")), "");
        await page.fill(edit("password"), "another-secret");
        await page.click(`${CONNECTION} .mail-save`);
        await waitForText(page, SAVED, `Saved the connection of ${OWNED.name}.`);
        await changeConnection(page);
        t.assert.equal(await page.inputValue(edit("password")), "");
    });

    it("empties the secret of a refused add, and shows the refusal next to the box it names, at that box's step (S-006 REQ-013)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { rig, daemon, port } = await startServer([GOOD]);
        const page = await openMail(t, port);
        if (page === undefined) return;

        await startSequence(page, "owned");
        await fillServers(page, rig);
        await page.fill(field("password"), OWNED.password);
        await page.click("main .mail-add-back");
        await page.waitForSelector(step("provider"), { timeout: WAIT_MS });
        await page.fill(field("imapPort"), "abc");
        await page.click("main .mail-add-next");
        t.assert.equal(await page.inputValue(field("password")), OWNED.password);
        await addAccount(page);

        await page.waitForSelector(refusalAt(step("provider"), "imapPort"), { timeout: WAIT_MS });
        t.assert.match(await textOf(page, refusalAt(step("provider"), "imapPort")), /imap_port/);
        t.assert.equal(await page.getAttribute(refusalAt(step("provider"), "imapPort"), "role"), "alert");
        t.assert.equal(await page.inputValue(field("imapPort")), "abc");
        t.assert.deepEqual(
            (await listAccounts(daemon)).map((listed) => listed.name),
            [GOOD.name],
        );
        await page.click("main .mail-add-next");
        await page.waitForSelector(step("signin"), { timeout: WAIT_MS });
        t.assert.equal(await page.inputValue(field("password")), "");
    });

    it("says what each kind is for in the add sequence, and warns while no account is owned", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { rig, daemon, port } = await startServer();
        rig.server.addAccount({ address: OWNED.address, login: OWNED.address, password: OWNED.password });
        const page = await openMail(t, port);
        if (page === undefined) return;

        t.assert.match(await textOf(page, "main .mail-no-owned"), /No owned account/);
        t.assert.equal(await page.locator("main .mail-create").count(), 0);
        await page.click("main .mail-add");
        await page.waitForSelector(step("kind"), { timeout: WAIT_MS });
        t.assert.match(await textOf(page, `main [data-kind="owned"] .mail-kind-help`), /becomes a job/);
        t.assert.match(await textOf(page, `main [data-kind="monitored"] .mail-kind-help`), /never sends/);

        await page.click("main .mail-add-cancel");
        await page.waitForSelector("main .mail-no-owned", { timeout: WAIT_MS });
        await daemon.invoke("mail.accounts.create", { ...MICROSOFT_ACCOUNT(rig), auth: "password", password: "x" });

        await page.waitForSelector(row(OWNED.name), { timeout: WAIT_MS });
        await page.waitForSelector("main .mail-no-owned", { state: "detached", timeout: WAIT_MS });
    });

    it("refuses a check interval that is not a number next to its box and keeps the setting and the typed text (S-006 REQ-013)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer([GOOD]);
        await daemon.invoke("mail.accounts.change", { name: GOOD.name, check_interval_seconds: 30 });
        const page = await openConnection(t, port, GOOD.name);
        if (page === undefined) return;

        await changeConnection(page);
        await page.fill(edit("checkIntervalSeconds"), "60s");
        await page.click(`${CONNECTION} .mail-save`);
        await page.waitForSelector(refusalAt(CONNECTION, "checkIntervalSeconds"), { timeout: WAIT_MS });

        t.assert.match(await textOf(page, refusalAt(CONNECTION, "checkIntervalSeconds")), /check_interval_seconds/);
        t.assert.equal(await page.getAttribute(refusalAt(CONNECTION, "checkIntervalSeconds"), "role"), "alert");
        t.assert.equal(await page.locator("main .refusal").count(), 1);
        t.assert.equal(await page.inputValue(edit("checkIntervalSeconds")), "60s");
        t.assert.equal(await page.locator(SAVED).count(), 0);
        t.assert.equal((await listAccounts(daemon))[0]?.checkIntervalSeconds, 30);
    });

    it("drops a refused save's message when Cancel drops the change", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { port } = await startServer([GOOD]);
        const page = await openConnection(t, port, GOOD.name);
        if (page === undefined) return;

        await changeConnection(page);
        await page.fill(edit("checkIntervalSeconds"), "0");
        await page.click(`${CONNECTION} .mail-save`);
        await page.waitForSelector(`${CONNECTION} .refusal`, { timeout: WAIT_MS });

        await page.click(`${CONNECTION} .mail-cancel`);
        await pageUntil(
            page,
            () =>
                document.querySelector<HTMLElement>("main #tabpanel-connection .mail-tab")?.dataset.editing === "false",
        );
        t.assert.equal(await page.locator(`${CONNECTION} .refusal`).count(), 0);
    });
});

async function storedAccessToken(rig: MailRig, name: string): Promise<string | undefined> {
    try {
        const file = join(rig.env.stateDir, "secrets", "mail", `${name}.json`);
        return (JSON.parse(await readFile(file, "utf8")) as { accessToken?: string }).accessToken;
    } catch {
        return undefined;
    }
}

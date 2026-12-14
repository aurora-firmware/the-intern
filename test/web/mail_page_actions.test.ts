import assert from "node:assert/strict";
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
const ALLOWED = "boss@example.test";

const card = (name: string) => `main .mail-account[data-account="${name}"]`;
const create = (field: string) => `main .mail-create [name="${field}"]`;
const edit = (name: string, field: string) => `${card(name)} [name="${field}"]`;
const NOTICE = "main .mail-notice";
const RESULT = "main .mail-result";

type Listed = { accounts: { name: string; status: string; allow: string[] }[] };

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

/** Marks the document, so a later check can tell that the page was not reloaded. */
const markDocument = (page: Page) => page.evaluate(() => Object.assign(globalThis, { notReloaded: true }));
const isMarked = (page: Page) => page.evaluate(() => (globalThis as { notReloaded?: boolean }).notReloaded === true);

async function refusalOf(call: Promise<unknown>): Promise<string> {
    try {
        await call;
    } catch (error) {
        return (error as Error).message;
    }
    return assert.fail("the call was not refused");
}

async function openMail(t: Parameters<typeof launchBrowser>[0], port: number): Promise<Page | undefined> {
    const browser = await launchBrowser(t, "chrome");
    if (browser === undefined) return undefined;
    const page = await browser.newPage();
    await page.goto(pageUrl(port, "/ui/#/mail"));
    await page.waitForSelector("main .mail-add", { timeout: WAIT_MS });
    return page;
}

/** Opens the form that adds an account; the page shows it only after "+ Add email account". */
async function openCreateForm(page: Page): Promise<void> {
    await page.click("main .mail-add");
    await page.waitForSelector("main .mail-create", { timeout: WAIT_MS });
}

/**
 * Presses Edit on an account's card, which shows its change form, and waits until the page has moved focus into it.
 * The page does that in a late effect: a fill that begins before it can have its text typed into the first field.
 */
async function editAccount(page: Page, name: string): Promise<void> {
    await page.click(`${card(name)} .mail-edit`);
    await page.waitForSelector(`${card(name)} .mail-account-form`, { timeout: WAIT_MS });
    await pageUntil(page, () => document.activeElement?.closest(".mail-account-form") != null, undefined, {
        timeoutMs: WAIT_MS,
        pollMs: POLL_MS,
    });
}

/**
 * Holds back the focus the page gives a form's first field after Edit, as a late effect would on a loaded machine;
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

async function fillCreateForm(page: Page, rig: MailRig): Promise<void> {
    await openCreateForm(page);
    await page.fill(create("name"), OWNED.name);
    await page.fill(create("address"), OWNED.address);
    await page.fill(create("imapHost"), LOOPBACK);
    await page.fill(create("imapPort"), String(rig.server.imapPort));
    await page.selectOption(create("imapSecurity"), "none");
    await page.fill(create("smtpHost"), LOOPBACK);
    await page.fill(create("smtpPort"), String(rig.server.smtpPort));
    await page.selectOption(create("smtpSecurity"), "none");
    await page.fill(create("password"), OWNED.password);
}

describe("the Mail page actions in chrome", () => {
    it("creates an owned account that turns ready and tests it, without a reload", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { rig, daemon, port } = await startServer();
        rig.server.addAccount({ address: OWNED.address, login: OWNED.address, password: OWNED.password });
        const page = await openMail(t, port);
        if (page === undefined) return;
        await markDocument(page);

        await fillCreateForm(page, rig);
        await page.click("main .mail-create-submit");

        await page.waitForSelector(card(OWNED.name), { timeout: WAIT_MS });
        t.assert.equal(await textOf(page, `${card(OWNED.name)} .mail-address`), OWNED.address);
        t.assert.equal(
            (await listAccounts(daemon)).some((account) => account.name === OWNED.name),
            true,
        );
        await page.click(`${card(OWNED.name)} .mail-test`);
        await waitForText(page, `${card(OWNED.name)} .mail-test-imap`, "IMAP: ok");
        t.assert.equal(await textOf(page, `${card(OWNED.name)} .mail-test-smtp`), "SMTP: ok");
        t.assert.equal(await isMarked(page), true);
    });

    it("shows the code and address of a microsoft sign-in and the account turning ready, without a reload", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { rig, daemon, port } = await startServer();
        rig.server.addAccount({ address: OWNED.address, login: OWNED.address, password: OWNED.password });
        await daemon.invoke("mail.accounts.create", {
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
        const page = await openMail(t, port);
        if (page === undefined) return;
        await markDocument(page);

        await page.click(`${card(OWNED.name)} .mail-signin`);

        await page.waitForSelector(`${card(OWNED.name)} .mail-signin-code`, { timeout: WAIT_MS });
        const code = await textOf(page, `${card(OWNED.name)} .mail-signin-code`);
        t.assert.notEqual(code, "");
        t.assert.equal(
            await textOf(page, `${card(OWNED.name)} .mail-signin-address`),
            `${rig.oauth.endpoints.microsoftBase}/devicelogin`,
        );
        rig.oauth.enterCode(code);
        let clock = Date.parse(CLOCK_START) + DEVICE_POLL_STEP_MS;
        await daemon.invoke("test.mail.clock.set", { time: new Date(clock).toISOString() });
        await until(
            "the account to be ready on the page",
            async () => {
                const token = await storedAccessToken(rig, OWNED.name);
                if (token === undefined) return false;
                rig.server.acceptToken(OWNED.address, token);
                const status = await textOf(page, `${card(OWNED.name)} .mail-status`);
                if (status === "ready") return true;
                clock += CLOCK_STEP_MS;
                await daemon.invoke("test.mail.clock.set", { time: new Date(clock).toISOString() });
                return false;
            },
            { timeoutMs: WAIT_MS, pollMs: POLL_MS },
        );
        t.assert.equal(await isMarked(page), true);
    });

    it("returns from Edit only once the form has taken focus, so a fill is not moved to another field", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer([GOOD]);
        const page = await openMail(t, port);
        if (page === undefined) return;
        await holdFormFocus(page);

        let isReady = false;
        const editing = editAccount(page, GOOD.name).then(() => {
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

    it("shows the result of changing the allowlist, setting the notice and removing an account", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer([GOOD]);
        const page = await openMail(t, port);
        if (page === undefined) return;

        await editAccount(page, GOOD.name);
        await page.fill(edit(GOOD.name, "allow"), ALLOWED);
        await page.click(`${card(GOOD.name)} .mail-save`);
        await waitForText(page, RESULT, `${GOOD.name} saved`);
        t.assert.deepEqual((await listAccounts(daemon)).find((account) => account.name === GOOD.name)?.allow, [
            ALLOWED,
        ]);

        await page.fill(`${NOTICE} [name="to"]`, NOTICE_TO);
        await page.selectOption(`${NOTICE} [name="from"]`, GOOD.name);
        await page.click(`${NOTICE} .mail-notice-save`);
        await waitForText(page, `${NOTICE} .mail-notice-to`, NOTICE_TO);
        await waitForText(page, RESULT, `Notice set: to ${NOTICE_TO}, from ${GOOD.name}`);
        await page.click(`${NOTICE} .mail-notice-clear`);
        await waitForText(page, RESULT, "Notice cleared");
        await waitForText(page, `${NOTICE} .mail-notice-to`, "Not set");

        await page.click(`${card(GOOD.name)} .mail-remove`);
        await waitForText(page, RESULT, `${GOOD.name} removed`);
        await page.waitForSelector(card(GOOD.name), { state: "detached", timeout: WAIT_MS });
        t.assert.deepEqual(await listAccounts(daemon), []);
    });

    it("shows the number of a Done job whose result reply the removal held, as a link to the job, ac_018_2", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startDaemonWorld({}, { hasNetworkListener: true });
        const number = await doneJobOwingResultReply(world);
        const page = await openMail(t, world.port as number);
        if (page === undefined) return;

        await page.click(`${card("intern")} .mail-remove`);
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

        await fillCreateForm(page, rig);
        t.assert.equal(await page.inputValue(create("password")), OWNED.password);
        await page.click("main .mail-create-submit");
        await page.waitForSelector(card(OWNED.name), { timeout: WAIT_MS });
        await page.waitForSelector("main .mail-create", { state: "detached", timeout: WAIT_MS });
        await openCreateForm(page);
        t.assert.equal(await page.inputValue(create("password")), "");
        await editAccount(page, OWNED.name);
        t.assert.equal(await page.inputValue(edit(OWNED.name, "password")), "");

        await page.fill(edit(OWNED.name, "password"), "another-secret");
        await page.click(`${card(OWNED.name)} .mail-save`);
        await waitForText(page, RESULT, `${OWNED.name} saved`);
        await editAccount(page, OWNED.name);
        t.assert.equal(await page.inputValue(edit(OWNED.name, "password")), "");
    });

    it("says what each kind is for, warns while no account is owned, and shows the add form only on request", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { rig, port } = await startServer();
        rig.server.addAccount({ address: OWNED.address, login: OWNED.address, password: OWNED.password });
        const page = await openMail(t, port);
        if (page === undefined) return;

        t.assert.match((await textOf(page, `main .mail-kind-help[data-kind="owned"]`)) ?? "", /becomes a job/);
        t.assert.match((await textOf(page, `main .mail-kind-help[data-kind="monitored"]`)) ?? "", /never sends/);
        t.assert.match((await textOf(page, "main .mail-no-owned")) ?? "", /No owned account/);
        t.assert.equal(await page.locator("main .mail-create").count(), 0);

        await openCreateForm(page);
        await page.click("main .mail-create-cancel");
        await page.waitForSelector("main .mail-create", { state: "detached", timeout: WAIT_MS });
        await fillCreateForm(page, rig);
        await page.click("main .mail-create-submit");

        await page.waitForSelector(card(OWNED.name), { timeout: WAIT_MS });
        await page.waitForSelector("main .mail-no-owned", { state: "detached", timeout: WAIT_MS });
        t.assert.equal(await page.locator(`${card(OWNED.name)} [name="allow"]`).count(), 0);
    });

    it("shows the service's refusal next to the account it concerns", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer([GOOD]);
        const refusal = await refusalOf(daemon.invoke("mail.accounts.signin", { name: GOOD.name }));
        const page = await openMail(t, port);
        if (page === undefined) return;

        await page.click(`${card(GOOD.name)} .mail-signin`);

        await waitForText(page, `${card(GOOD.name)} .refusal`, refusal);
        t.assert.equal(await page.locator(`${card(GOOD.name)} .refusal`).getAttribute("role"), "alert");
    });

    it("refuses a check interval that is not a number and keeps the setting and the typed text (B-098)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer([GOOD]);
        await daemon.invoke("mail.accounts.change", { name: GOOD.name, check_interval_seconds: 30 });
        const page = await openMail(t, port);
        if (page === undefined) return;

        await editAccount(page, GOOD.name);
        await page.fill(edit(GOOD.name, "checkIntervalSeconds"), "60s");
        await page.click(`${card(GOOD.name)} .mail-save`);
        await page.waitForSelector(`${card(GOOD.name)} .refusal`, { timeout: WAIT_MS });

        t.assert.match(await textOf(page, `${card(GOOD.name)} .refusal`), /check_interval_seconds/);
        t.assert.equal(await page.inputValue(edit(GOOD.name, "checkIntervalSeconds")), "60s");
        t.assert.equal(await page.locator(RESULT).count(), 0);
        const held = (await listAccounts(daemon)).find((account) => account.name === GOOD.name);
        t.assert.equal((held as { checkIntervalSeconds?: number }).checkIntervalSeconds, 30);
    });

    it("refuses a port that is not a number on the add form and adds no account (B-098)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { rig, daemon, port } = await startServer([GOOD]);
        const page = await openMail(t, port);
        if (page === undefined) return;

        await fillCreateForm(page, rig);
        await page.fill(create("imapPort"), "abc");
        await page.click("main .mail-create-submit");
        await page.waitForSelector("main .mail-create .refusal", { timeout: WAIT_MS });

        t.assert.match(await textOf(page, "main .mail-create .refusal"), /imap_port/);
        t.assert.equal(await page.inputValue(create("imapPort")), "abc");
        t.assert.deepEqual(
            (await listAccounts(daemon)).map((account) => account.name),
            [GOOD.name],
        );
    });

    it("drops a refused save's message when Cancel drops the change", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { port } = await startServer([GOOD]);
        const page = await openMail(t, port);
        if (page === undefined) return;

        await editAccount(page, GOOD.name);
        await page.fill(edit(GOOD.name, "checkIntervalSeconds"), "0");
        await page.click(`${card(GOOD.name)} .mail-save`);
        await page.waitForSelector(`${card(GOOD.name)} .refusal`, { timeout: WAIT_MS });

        await page.click(`${card(GOOD.name)} .mail-cancel`);
        await pageUntil(page, `document.querySelector('${card(GOOD.name)}')?.dataset.editing === "false"`);
        t.assert.equal(await page.locator(`${card(GOOD.name)} .refusal`).count(), 0);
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

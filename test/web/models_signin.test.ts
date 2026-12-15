/**
 * Signing in from the Models page in chrome (S-006 REQ-028, AC-028.1): a daemon child process on the fake sign-in
 * providers, on The Intern's own pi agent folder with no credential.
 */
import { describe, it, type TestContext } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createFakeSignInProviders, FAKE_AUTH_URL, FAKE_DEVICE_CODE } from "../support/fake_sign_in_provider.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { holdNextRead } from "../support/hold_read.ts";
import { pageUntil } from "../support/page_wait.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const TEST_TIMEOUT_MS = scaled(120_000);
const PAGE = "main .models";
const PANEL = `${PAGE} .signin-panel`;
const fake = createFakeSignInProviders();
const SECRET_KEY = "sk-the-key-that-must-not-stay-1234";

type Opened = { daemon: DaemonProcess; page: Page };

async function openModels(t: TestContext): Promise<Opened | undefined> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({
        hermetic: env,
        turnEndRule: false,
        networkListener: true,
        signInProviders: true,
        ownPiAgentFolder: true,
    });
    await daemon.ready;
    const browser = await launchBrowser(t, "chrome");
    if (browser === undefined) return undefined;
    const page = await browser.newPage();
    await page.goto(pageUrl(await daemon.networkPort(), "/ui/#/models"));
    await page.waitForSelector(`${PAGE} [data-provider-row]`, { timeout: WAIT_MS });
    return { daemon, page };
}

const openPanel = (page: Page, provider: string) =>
    page.click(`${PAGE} [data-provider-row="${provider}"] .models-signin`);

const isSignedIn = (page: Page, provider: string) =>
    page
        .locator(`${PAGE} [data-provider-row="${provider}"]`)
        .getAttribute("data-signed-in")
        .then((value) => value === "true");

/** Answers the default model and thinking level choices the sign-in ends with, until the provider shows signed in. */
const chooseUntilSignedIn = (page: Page, provider: string) =>
    until(
        `${provider} to show signed in`,
        async () => {
            const option = page.locator(`${PANEL} .signin-option`).first();
            if (await option.isVisible()) await option.click();
            return (await isSignedIn(page, provider)) || undefined;
        },
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );

const warningFirst = (page: Page) =>
    page.evaluate(
        (panel) =>
            document.querySelector(panel)?.firstElementChild?.getAttribute("data-field") === "signin-warning" &&
            /sent over the network to the daemon/.test(
                document.querySelector(panel)?.firstElementChild?.textContent ?? "",
            ),
        PANEL,
    );

describe("signing in on the Models page in chrome", () => {
    it("signs in with a device code, showing the warning before the code and the code with its address (AC-028.1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const opened = await openModels(t);
        if (opened === undefined) return;
        const { daemon, page } = opened;

        await openPanel(page, fake.ids.deviceCode);
        await page.waitForSelector(`${PANEL} [data-step="device_code"]`, { timeout: WAIT_MS });

        t.assert.equal(await warningFirst(page), true);
        t.assert.equal(
            ((await page.locator(`${PANEL} [data-step="device_code"]`).textContent()) ?? "").includes(FAKE_DEVICE_CODE),
            true,
        );
        t.assert.equal(
            await page.locator(`${PANEL} [data-step="device_code"] a`).getAttribute("href"),
            "https://fake-sign-in.example/device",
        );
        daemon.reportDeviceCodeEntered();
        await chooseUntilSignedIn(page, fake.ids.deviceCode);
    });

    it("signs in with a pasted redirect address, showing the warning before the prompt (AC-028.1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const opened = await openModels(t);
        if (opened === undefined) return;
        const { page } = opened;

        await openPanel(page, fake.ids.manualCode);
        await page.waitForSelector(`${PANEL} input[type="text"]`, { timeout: WAIT_MS });

        t.assert.equal(await warningFirst(page), true);
        t.assert.equal(await page.locator(`${PANEL} [data-step="auth_url"] a`).getAttribute("href"), FAKE_AUTH_URL);
        await page.fill(`${PANEL} input[type="text"]`, "https://localhost/callback?code=abc");
        await page.click(`${PANEL} form [type="submit"]`);
        await chooseUntilSignedIn(page, fake.ids.manualCode);
    });

    it("signs in with an API key in a password field, and the key is in no element or attribute afterwards (AC-028.1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const opened = await openModels(t);
        if (opened === undefined) return;
        const { page } = opened;

        await openPanel(page, fake.ids.apiKey);
        await page.waitForSelector(`${PANEL} input[type="password"]`, { timeout: WAIT_MS });

        t.assert.equal(await warningFirst(page), true);
        t.assert.equal(await page.locator(`${PANEL} input[type="password"]`).getAttribute("autocomplete"), "off");
        await page.fill(`${PANEL} input[type="password"]`, SECRET_KEY);
        await page.click(`${PANEL} form [type="submit"]`);
        await page.waitForSelector(`${PANEL} .signin-option`, { timeout: WAIT_MS });

        const holdsKey = await page.evaluate((key) => {
            const everyElement = [document.documentElement, ...document.querySelectorAll("*")];
            return everyElement.some(
                (element) =>
                    [...element.attributes].some((attribute) => attribute.value.includes(key)) ||
                    (element instanceof HTMLInputElement && element.value.includes(key)) ||
                    (element.childNodes.length > 0 &&
                        [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent?.includes(key))),
            );
        }, SECRET_KEY);
        t.assert.equal(holdsKey, false);
        await chooseUntilSignedIn(page, fake.ids.apiKey);
    });

    it("cancels the sign-in when the panel is closed (REQ-028)", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const opened = await openModels(t);
        if (opened === undefined) return;
        const { daemon, page } = opened;
        await openPanel(page, fake.ids.deviceCode);
        await page.waitForSelector(`${PANEL} [data-step="device_code"]`, { timeout: WAIT_MS });
        const session = (await page.locator(PANEL).getAttribute("data-session")) ?? "";

        await page.click(`${PANEL} .signin-close`);

        await until(
            "the session to end cancelled",
            async () => {
                const state = (await daemon.invoke("models.signin.wait", { session, after: 0, timeoutMs: 0 })) as {
                    state: string;
                };
                return state.state === "cancelled" || undefined;
            },
            { timeoutMs: WAIT_MS, pollMs: POLL_MS },
        );
        await pageUntil(page, () => document.querySelector("main .models .signin-panel") === null);
    });

    it("cancels the sign-in when the panel is closed before the service has answered the start (REQ-028)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const opened = await openModels(t);
        if (opened === undefined) return;
        const { daemon, page } = opened;
        const held = await holdNextRead(page, await daemon.networkPort(), "models.signin.start");
        await openPanel(page, fake.ids.deviceCode);
        await held.isRead;
        await page.click(`${PANEL} .signin-close`);
        const answered = page.waitForResponse((response) => response.url().endsWith("/operations/models.signin.start"));

        held.release();

        const session = ((await (await answered).json()) as { result: { session: string } }).result.session;
        await until(
            "the session to end cancelled",
            async () => {
                const state = (await daemon.invoke("models.signin.wait", { session, after: 0, timeoutMs: 0 })) as {
                    state: string;
                };
                return state.state === "cancelled" || undefined;
            },
            { timeoutMs: WAIT_MS, pollMs: POLL_MS },
        );
    });
});

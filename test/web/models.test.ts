/**
 * The Models page in chrome (S-006 REQ-028, AC-028.2, AC-028.3): a daemon child process on the fake sign-in providers,
 * once with The Intern's own pi agent folder holding credentials and once with an external folder.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createFakeSignInProviders } from "../support/fake_sign_in_provider.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { pageUntil } from "../support/page_wait.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";
import { startWebProxy } from "../support/web_proxy.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const TEST_TIMEOUT_MS = scaled(120_000);
const PAGE = "main .models";
const fake = createFakeSignInProviders();
const KEPT = fake.ids.apiKey;
const OTHER = fake.ids.deviceCode;
const SETTINGS = JSON.stringify({ defaultProvider: KEPT, defaultModel: "plain-model", defaultThinkingLevel: "off" });
const AUTH = JSON.stringify({
    [KEPT]: { type: "api_key", key: "seeded-key" },
    [OTHER]: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 3_600_000 },
});

type Providers = { defaultModel: { model: string; thinkingLevel: string } | null };

async function start(kind: "own" | "external", port = true) {
    const env = await createHermeticEnv();
    const folder = kind === "own" ? join(env.stateDir, "pi-agent") : env.piAgentDir;
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, "settings.json"), SETTINGS);
    await writeFile(join(folder, "auth.json"), AUTH, { mode: 0o600 });
    const daemon = startDaemon({
        hermetic: env,
        turnEndRule: false,
        networkListener: port,
        signInProviders: true,
        ...(kind === "own" && { ownPiAgentFolder: true }),
    });
    await daemon.ready;
    return { daemon, folder, port: await daemon.networkPort() };
}

async function openModels(page: Page, port: number): Promise<void> {
    await page.goto(pageUrl(port, "/ui/#/models"));
    await page.waitForSelector(`${PAGE} [data-provider]`, { timeout: WAIT_MS });
}

const text = (page: Page, selector: string) => page.locator(`${PAGE} ${selector}`).textContent();
const signedIn = (page: Page, id: string) =>
    page.locator(`${PAGE} [data-provider="${id}"]`).getAttribute("data-signed-in");
const defaultOf = (daemon: DaemonProcess) =>
    daemon.invoke("models.providers.list", {}).then((list) => (list as Providers).defaultModel);

describe("the Models page on the own folder in chrome", () => {
    it("shows the folder as the own one, each provider and the default model (AC-028.1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, folder, port } = await start("own");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await openModels(page, port);

        t.assert.equal(await text(page, '[data-field="folder"]'), folder);
        t.assert.match((await text(page, '[data-field="folder-kind"]')) ?? "", /own folder/);
        t.assert.equal(await signedIn(page, KEPT), "true");
        t.assert.equal(await signedIn(page, OTHER), "true");
        t.assert.equal(await signedIn(page, fake.ids.manualCode), "false");
        t.assert.match((await text(page, '[data-field="default-model"]')) ?? "", new RegExp(`${KEPT}/plain-model`));
        t.assert.equal(await page.locator(`${PAGE} .models-signout`).count(), 2);
        t.assert.equal((await defaultOf(daemon))?.model, `${KEPT}/plain-model`);
    });

    it("shows a sign-out on the Models page and the Status page with no reload (AC-028.2)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await start("own");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openModels(page, port);

        await page.click(`${PAGE} [data-provider="${KEPT}"] .models-signout`);

        await pageUntil(
            page,
            () =>
                document
                    .querySelector('main .models [data-provider="fake-api-key"]')
                    ?.getAttribute("data-signed-in") === "false",
        );
        t.assert.equal(await text(page, '[data-field="default-model"]'), "None");
        t.assert.equal(await defaultOf(daemon), null);
        await page.click('.sidebar a[href="#/status"]');
        await pageUntil(page, () =>
            document.querySelector('main .status [data-check="Default model"]')?.textContent?.includes("None"),
        );
    });

    it("changes the default model and shows it on the Models page and the Status page (AC-028.2)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await start("own");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openModels(page, port);

        await page.click(`${PAGE} .models-change`);
        await page.selectOption(`${PAGE} select[name="model"]`, `${KEPT}/thinking-model`);
        await page.selectOption(`${PAGE} select[name="thinkingLevel"]`, "low");
        await page.click(`${PAGE} .models-change-form [type="submit"]`);

        await pageUntil(page, () =>
            document
                .querySelector('main .models [data-field="default-model"]')
                ?.textContent?.includes("thinking-model"),
        );
        t.assert.deepEqual(await defaultOf(daemon), { model: `${KEPT}/thinking-model`, thinkingLevel: "low" });
        await page.click('.sidebar a[href="#/status"]');
        await pageUntil(page, () =>
            document
                .querySelector('main .status [data-check="Default model"]')
                ?.textContent?.includes("thinking-model"),
        );
    });

    it("shows a change of the default made in another run when the feed reconnects, with no reload (AC-028.2)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await start("own");
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openModels(page, port);
        await until("the feed to be open", async () => proxy.feedBytes() > 0, { timeoutMs: WAIT_MS, pollMs: POLL_MS });

        await daemon.invoke("models.default.set", { model: `${OTHER}/thinking-model`, thinkingLevel: "low" });
        const bytes = proxy.feedBytes();
        proxy.forceFeedEnd("lagging");
        await until("the feed to reconnect", async () => proxy.feedBytes() > bytes, {
            timeoutMs: WAIT_MS,
            pollMs: POLL_MS,
        });

        await pageUntil(page, () =>
            document
                .querySelector('main .models [data-field="default-model"]')
                ?.textContent?.includes("fake-device-code"),
        );
    });

    it("shows the service's refusal of a sign-out of a provider that holds no credential", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await start("own");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openModels(page, port);
        await daemon.invoke("models.signout", { provider: KEPT });

        await page.click(`${PAGE} [data-provider="${KEPT}"] .models-signout`);

        await pageUntil(page, () =>
            document.querySelector("main .models .refusal")?.textContent?.includes("no credential"),
        );
    });
});

describe("the Models page on an external folder in chrome", () => {
    it("shows the folder, says it is managed with pi, links to its documentation and offers no action (AC-028.3)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { folder, port } = await start("external");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await openModels(page, port);

        t.assert.equal(await text(page, '[data-field="folder"]'), folder);
        t.assert.match((await text(page, '[data-field="folder-kind"]')) ?? "", /managed with pi/);
        t.assert.equal(
            await page.locator(`${PAGE} [data-field="pi-docs"]`).getAttribute("href"),
            "https://docs.pi.dev",
        );
        t.assert.equal(await page.locator(`${PAGE} button`).count(), 0);
    });
});

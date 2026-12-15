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
    await page.waitForSelector(`${PAGE} [data-provider-row]`, { timeout: WAIT_MS });
}

const text = (page: Page, selector: string) => page.locator(`${PAGE} ${selector}`).textContent();
const signedIn = (page: Page, id: string) =>
    page.locator(`${PAGE} [data-provider-row="${id}"]`).getAttribute("data-signed-in");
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

    it("lists each provider as on the Status page, with its models folded and the default marked", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await start("own");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        const models = (await daemon.invoke("models.list", {})) as { model: string }[];
        const expected = models.map(({ model }) => model).filter((model) => model.startsWith(`${KEPT}/`));
        await openModels(page, port);
        const row = page.locator(`${PAGE} [data-provider-row="${KEPT}"]`);

        t.assert.equal(await row.locator(".status-provider-count").textContent(), String(expected.length));
        t.assert.equal(await row.locator(`summary [data-default="${KEPT}"]`).count(), 1);
        t.assert.equal(await row.locator(".status-model").first().isVisible(), false);
        await row.locator("summary").click();
        await row.locator(".status-model").first().waitFor({ timeout: WAIT_MS });

        const listed = await row
            .locator(".status-model")
            .evaluateAll((all) => all.map((each) => each.getAttribute("data-model")));
        t.assert.deepEqual(listed, expected);
        t.assert.equal(await row.locator(`.status-model [data-default="${KEPT}/plain-model"]`).count(), 1);
    });

    it("lists the signed-in providers apart from the others, and finds one of those by name or model", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await start("own");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openModels(page, port);
        const rowsOf = (list: string) =>
            page
                .locator(`${PAGE} [data-providers="${list}"] [data-provider-row]`)
                .evaluateAll((all) => all.map((each) => each.getAttribute("data-provider-row")));
        const search = `${PAGE} [data-providers="other"] .models-search`;

        t.assert.deepEqual((await rowsOf("signed-in")).sort(), [KEPT, OTHER].sort());
        t.assert.equal((await rowsOf("other")).includes(fake.ids.manualCode), true);
        await page.fill(search, fake.ids.manualCode.toUpperCase());
        t.assert.deepEqual(await rowsOf("other"), [fake.ids.manualCode]);
        await page.fill(search, "no such provider");
        t.assert.deepEqual(await rowsOf("other"), []);
        t.assert.equal((await rowsOf("signed-in")).length, 2);
    });

    it("keeps the sign-in running when its credential is saved before its last question, then moves the provider", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await start("own");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        const id = fake.ids.manualCode;
        const panel = `${PAGE} .signin-panel`;
        await openModels(page, port);
        await page.click(`${PAGE} [data-provider-row="${id}"] .models-signin`);
        await page.fill(`${panel} input[type="text"]`, "https://localhost/callback?code=fake");
        await page.click(`${panel} [type="submit"]`);
        // The credential is saved now, and the sign-in still asks for the default model.
        await page.waitForSelector(`${panel} .signin-option`, { timeout: WAIT_MS });
        const session = await page.locator(panel).getAttribute("data-session");

        await page.waitForSelector(`${PAGE} [data-provider-row="${id}"][data-signed-in="true"]`, { timeout: WAIT_MS });

        t.assert.equal(await page.locator(panel).getAttribute("data-session"), session);
        t.assert.equal(await page.locator(`${PAGE} [data-provider-row="${id}"] .models-signout`).count(), 0);
        await page.locator(`${panel} .signin-option`).first().click();
        await page.locator(`${panel} [role="status"]`, { hasText: "Signed in to" }).waitFor({ timeout: WAIT_MS });
        await page.click(`${panel} .signin-close`);
        await page.waitForSelector(`${PAGE} [data-providers="signed-in"] [data-provider-row="${id}"]`, {
            timeout: WAIT_MS,
        });
    });

    it("shows a sign-out on the Models page and the Status page with no reload (AC-028.2)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await start("own");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openModels(page, port);

        await page.click(`${PAGE} [data-provider-row="${KEPT}"] .models-signout`);

        await pageUntil(
            page,
            () =>
                document
                    .querySelector('main .models [data-provider-row="fake-api-key"]')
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

        await page.click(`${PAGE} [data-provider-row="${KEPT}"] .models-signout`);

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

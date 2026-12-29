/**
 * The no-model banner and the Status page's notice (S-006 REQ-011, REQ-023; ADR-014 decision 6): a daemon whose
 * isolated pi agent folder names no default model shows the banner on every page, and the open page follows the
 * folder with no reload.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { MODEL_ID, startFakeModelServer } from "../install/fake_model_server.ts";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { type DaemonProcess, SHORT_READ_PERIOD_MS, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(180_000);
const POLL_MS = 100;
const BANNER = ".no-model-banner";
const NOTICE = "main .status-no-model";
const VERDICT = "main .status-verdict";
const NO_DEFAULT = "{}";
const LOOPBACK_DEFAULT = JSON.stringify({ defaultProvider: "loopback", defaultModel: MODEL_ID });
/** The page with no sidebar link, reached from the Front desk's reminders card (S-011 REQ-014). */
const REMINDERS_HASH = "#/reminders";
const PAGES = ["#/", "#/desk", "#/roles", "#/workspaces", "#/schedules", "#/mail", "#/status", "#/usage"];

type Rig = { env: HermeticEnv; daemon: DaemonProcess; port: number };

// The fake model registers in the daemon's first model runtime only, so the default the test names is a model the
// pi agent folder defines in `models.json`, on a loopback server.
async function startNoModelDaemon(): Promise<Rig> {
    const env = await createHermeticEnv();
    const server = await startFakeModelServer(() => "ok");
    deferCleanup(() => server.close());
    const models = {
        providers: {
            loopback: {
                baseUrl: server.baseUrl,
                api: "openai-completions",
                apiKey: "not-a-real-key",
                models: [{ id: MODEL_ID, reasoning: false }],
            },
        },
    };
    await writeFile(join(env.piAgentDir, "models.json"), JSON.stringify(models));
    await writeFile(join(env.piAgentDir, "settings.json"), NO_DEFAULT);
    // The tests change the folder while the daemon runs, so it reads the folder with a short period.
    const daemon = startDaemon({
        hermetic: env,
        realModels: true,
        turnEndRule: false,
        networkListener: true,
        timings: { piAgentReadPeriodMs: SHORT_READ_PERIOD_MS },
    });
    await daemon.ready;
    return { env, daemon, port: await daemon.networkPort() };
}

type Status = { noDefaultModel: { message: string } | null };

const readStatus = async (daemon: DaemonProcess) => (await daemon.invoke("daemon.status", {})) as Status;

/** Rewrites the folder's settings, then waits until `daemon.status` shows that the daemon noticed. */
async function setDefault(rig: Rig, settings: string, hasModel: boolean): Promise<void> {
    await writeFile(join(rig.env.piAgentDir, "settings.json"), settings);
    await until(
        "the daemon to notice the change of the default model",
        async () => ((await readStatus(rig.daemon)).noDefaultModel === null) === hasModel,
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
}

const waitForCount = (page: Page, selector: string, count: number) =>
    page.waitForFunction(
        ([sel, wanted]) => document.querySelectorAll(sel).length === wanted,
        [selector, count] as [string, number],
        { timeout: WAIT_MS, polling: POLL_MS },
    );

const openPage = async (page: Page, port: number, hash: string) => {
    await page.goto(pageUrl(port, `/ui/${hash}`));
    await waitForCount(page, "main h2.page-heading", 1);
};

describe("the no-model banner in chrome", () => {
    it("shows the banner on each sidebar page, on the Usage report and on a Job page while the folder names no default model", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const rig = await startNoModelDaemon();
        const job = (await rig.daemon.invoke("jobs.create", { text: "wait for a model" })) as { number: string };
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openPage(page, rig.port, "#/");
        for (const hash of [...PAGES, REMINDERS_HASH, `#/jobs/${job.number}`]) {
            await page.evaluate((target) => {
                location.hash = target;
            }, hash);
            await waitForCount(page, BANNER, 1);
            t.assert.equal(await page.locator(`main ${BANNER}`).count(), 1, hash);
            t.assert.equal(await page.locator(`main ${BANNER} a`).getAttribute("href"), "#/models", hash);
        }
    });

    it("words the banner and links its text to the Models page, which opens (AC-023.1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const rig = await startNoModelDaemon();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openPage(page, rig.port, "#/roles");
        await waitForCount(page, BANNER, 1);

        t.assert.equal(
            ((await page.locator(BANNER).textContent()) ?? "").trim(),
            "There is no default model. Work you send is accepted and waits for one. Sign in on the Models page",
        );
        t.assert.deepEqual(await page.locator(`${BANNER} a`).allTextContents(), ["Sign in on the Models page"]);
        await page.locator(`${BANNER} a`).click();
        await page.waitForFunction(() => location.hash === "#/models", undefined, {
            timeout: WAIT_MS,
            polling: POLL_MS,
        });
    });

    it("removes the banner and shows it again with no reload as the folder names a default model and stops", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const rig = await startNoModelDaemon();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openPage(page, rig.port, "#/roles");
        await waitForCount(page, BANNER, 1);
        await page.evaluate(() => {
            Object.assign(globalThis, { notReloaded: true });
        });

        await setDefault(rig, LOOPBACK_DEFAULT, true);
        await waitForCount(page, BANNER, 0);
        await setDefault(rig, NO_DEFAULT, false);
        await waitForCount(page, BANNER, 1);

        t.assert.equal(await page.evaluate(() => (globalThis as { notReloaded?: boolean }).notReloaded), true);
    });

    it("removes the banner from the Usage report and shows it again with no reload as the folder names a default model and stops", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const rig = await startNoModelDaemon();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openPage(page, rig.port, "#/usage");
        await waitForCount(page, BANNER, 1);
        await page.evaluate(() => {
            Object.assign(globalThis, { notReloaded: true });
        });

        await setDefault(rig, LOOPBACK_DEFAULT, true);
        await waitForCount(page, BANNER, 0);
        await setDefault(rig, NO_DEFAULT, false);
        await waitForCount(page, BANNER, 1);

        t.assert.equal(await page.evaluate(() => (globalThis as { notReloaded?: boolean }).notReloaded), true);
    });

    it("says on the Status page that a blocking condition applies, then that nothing needs a team member, with no reload (AC-011.2, AC-023.1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const rig = await startNoModelDaemon();
        const message = (await readStatus(rig.daemon)).noDefaultModel?.message ?? "";
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openPage(page, rig.port, "#/status");
        await waitForCount(page, NOTICE, 1);
        const verdictText = async () => (await page.locator(VERDICT).textContent()) ?? "";
        assert.match(await verdictText(), /Needs a team member/);
        const noticeText = (await page.locator(NOTICE).textContent()) ?? "";
        assert.ok(noticeText.includes(message.replaceAll("`", "")), noticeText);
        assert.equal(noticeText.includes("`"), false);
        const spans = [...message.matchAll(/`([^`]*)`/g)].map((match) => match[1]);
        assert.deepEqual(await page.locator(`${NOTICE} code`).allTextContents(), spans);
        assert.equal(await page.locator(`${NOTICE} a`).getAttribute("href"), "#/models");
        assert.equal(((await page.locator(`${NOTICE} a`).textContent()) ?? "").trim(), "Models page");
        await page.evaluate(() => {
            Object.assign(globalThis, { notReloaded: true });
        });

        await setDefault(rig, LOOPBACK_DEFAULT, true);
        await waitForCount(page, NOTICE, 0);
        await page.waitForFunction(
            (selector) => /Everything is up/.test(document.querySelector(selector)?.textContent ?? ""),
            VERDICT,
            { timeout: WAIT_MS, polling: POLL_MS },
        );
        t.assert.equal(await page.evaluate(() => (globalThis as { notReloaded?: boolean }).notReloaded), true);
    });

    it("gives the four checks of the Status page, the agents working with the threads in use and those waiting (AC-3)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const rig = await startNoModelDaemon();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openPage(page, rig.port, "#/status");
        await waitForCount(page, "main .status-check", 4);

        const names = await page.locator("main .status-check > strong").allTextContents();
        t.assert.deepEqual(names, ["Service", "Default model", "Mail accounts", "Agents working"]);
        const agents = (await page.locator('main [data-check="Agents working"]').textContent()) ?? "";
        t.assert.match(agents, /\d+ of \d+ worker threads in use, 0 conversations waiting/);
    });

    it("keeps the actions of the Front desk and a Job page enabled while the banner shows", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const rig = await startNoModelDaemon();
        const job = (await rig.daemon.invoke("jobs.create", { text: "wait for a model" })) as { number: string };
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        const isEnabled = (selector: string) =>
            page.waitForFunction(
                (sel) => {
                    const button = document.querySelector(sel) as HTMLButtonElement | null;
                    return button !== null && !button.disabled;
                },
                selector,
                { timeout: WAIT_MS, polling: POLL_MS },
            );

        await openPage(page, rig.port, "#/desk");
        await waitForCount(page, BANNER, 1);
        await isEnabled("main .desk-send");
        await page.evaluate((target) => {
            location.hash = target;
        }, `#/jobs/${job.number}`);
        await waitForCount(page, BANNER, 1);
        await isEnabled("main .job-complete");
        await isEnabled("main .job-cancel");
        t.assert.equal(await page.locator(`main ${BANNER}`).count(), 1);
    });
});

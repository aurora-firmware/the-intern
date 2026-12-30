/**
 * Pi agent errors in the web interface (S-006 REQ-001, REQ-011, REQ-023; ADR-019): the red light on the sidebar's
 * Status entry, the condition and the check button on the Status page, and the notice of an unknown model. A daemon on
 * the fake model, whose answers the test switches and holds.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, startDaemon, stepsInput } from "../support/daemon_process.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { waitForJobStatus } from "../support/job_status.ts";
import { type JobView, jobOf } from "../support/jobs_crash_support.ts";
import { untilCount } from "../support/page_wait.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(180_000);
const FAUX_1 = "faux/faux-1";
const FIRST = "the session of this account ended";
const LIGHT = '.sidebar a[href="#/status"] .sidebar-light';
const PAGES = ["#/", "#/desk", "#/roles", "#/workspaces", "#/schedules", "#/mail", "#/models", "#/status"];

type Rig = { daemon: DaemonProcess; port: number };

async function startRig(): Promise<Rig> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({
        hermetic: env,
        script: "steps",
        moreModels: ["faux-2"],
        networkListener: true,
        turnEndRule: true,
    });
    await daemon.ready;
    return { daemon, port: await daemon.networkPort() };
}

/** A job whose lead's request on `model` fails with `message`, once it is Blocked. */
async function blockedJob(daemon: DaemonProcess, message: string, model = FAUX_1) {
    const created = (await daemon.invoke("jobs.create", {
        text: stepsInput({ modelError: message }),
        model,
    })) as JobView;
    await waitForJobStatus(async () => (await jobOf(daemon, created.id)).status, "blocked");
    return (await jobOf(daemon, created.id)) as JobView & { number: string };
}

/** Clears every error whose model answers again, as the check of the connection does. */
const clearByCheck = (daemon: DaemonProcess) => daemon.invoke("models.check", {});

async function openPage(page: Page, port: number, hash: string): Promise<void> {
    await page.goto(pageUrl(port, `/ui/${hash}`));
    await untilCount(page, ".sidebar a", PAGES.length, { timeoutMs: WAIT_MS });
}

const show = (page: Page, hash: string) =>
    page.evaluate((target) => {
        location.hash = target;
    }, hash);

/** A mark the page loses when it loads again. */
const markLoaded = (page: Page) => page.evaluate(() => void Object.assign(globalThis, { notReloaded: true }));
const isStillLoaded = (page: Page) => page.evaluate(() => (globalThis as { notReloaded?: boolean }).notReloaded);

describe("the light on the sidebar's Status entry", () => {
    it("appears on the open page with no reload, shows on every page opened, and goes once cleared (AC-001.4)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startRig();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openPage(page, port, "#/");
        await markLoaded(page);
        assert.equal(await page.locator(LIGHT).count(), 0, "a light with no pi agent error");

        const job = await blockedJob(daemon, FIRST);

        await untilCount(page, LIGHT, 1, { timeoutMs: WAIT_MS });
        assert.equal(await page.locator(LIGHT).getAttribute("aria-label"), "A model can't be used");
        for (const hash of PAGES) {
            await show(page, hash);
            await untilCount(page, `.sidebar a[aria-current="page"][href="${hash}"]`, 1, { timeoutMs: WAIT_MS });
            assert.equal(await page.locator(LIGHT).count(), 1, hash);
        }
        await show(page, `#/jobs/${job.number}`);
        await untilCount(page, "main .job", 1, { timeoutMs: WAIT_MS });
        assert.equal(await page.locator(LIGHT).count(), 1, "the Job page");
        const fresh = await browser.newPage();
        await openPage(fresh, port, "#/roles");
        await untilCount(fresh, LIGHT, 1, { timeoutMs: WAIT_MS });
        assert.equal(await isStillLoaded(page), true);

        await show(page, "#/");
        await clearByCheck(daemon);

        await untilCount(page, LIGHT, 0, { timeoutMs: WAIT_MS });
        assert.equal(await isStillLoaded(page), true);
    });
});

import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { pageUntil } from "../support/page_wait.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(120_000);
const TEXT = "main .create-job textarea";
const TITLE = "main .create-job input";
const CREATE = "main .create-job button";
const REFUSAL = "main .create-job .refusal";
const BANNER = ".connection-banner";

type Job = { id: string; number: string; title?: string; text?: string };

async function startServer(): Promise<{ daemon: DaemonProcess; port: number }> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({ hermetic: env, script: "echo", turnEndRule: false, networkListener: true });
    await daemon.ready;
    return { daemon, port: await daemon.networkPort() };
}

async function openDesk(page: Page, port: number): Promise<void> {
    await page.goto(pageUrl(port, "/ui/#/desk"));
    // The form that creates a job is folded in the side panel.
    await page.click("main .desk-create > summary", { timeout: WAIT_MS });
    await page.waitForSelector(TEXT, { timeout: WAIT_MS });
}

const jobsOf = async (daemon: DaemonProcess): Promise<Job[]> =>
    ((await daemon.invoke("jobs.list", {})) as { jobs: Job[] }).jobs;

describe("creating a job from the Front desk page in chrome", () => {
    it("opens the new job as W-n and shows it on the Board", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openDesk(page, port);

        await page.fill(TITLE, "Fence");
        await page.fill(TEXT, "paint the fence");
        await page.click(CREATE);

        await pageUntil(page, "/^#\\/jobs\\/W-\\d+$/.test(location.hash)");
        const [job] = await jobsOf(daemon);
        t.assert.match(job?.number ?? "", /^W-\d+$/);
        t.assert.equal(await page.evaluate(() => location.hash), `#/jobs/${job?.number}`);
        t.assert.equal(job?.title, "Fence");
        await page.evaluate(() => Object.assign(location, { hash: "#/" }));
        await page.waitForSelector(`main a[href='#/jobs/${job?.number}']`, { timeout: WAIT_MS });
    });

    it("shows the service's refusal for empty text and creates nothing", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openDesk(page, port);

        await page.click(CREATE);

        await page.waitForSelector(REFUSAL, { timeout: WAIT_MS });
        t.assert.notEqual((await page.locator(REFUSAL).textContent()) ?? "", "");
        t.assert.deepEqual(await jobsOf(daemon), []);
        t.assert.equal(await page.evaluate(() => location.hash), "#/desk");
    });

    it("disables creating a job while the service can't be reached", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openDesk(page, port);
        await page.fill(TEXT, "paint the fence");

        daemon.kill9();
        await daemon.exited;

        await pageUntil(page, `document.querySelector(${JSON.stringify(BANNER)}) !== null`);
        t.assert.equal(await page.locator(CREATE).isDisabled(), true);
    });
});

import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { type BrowserName, launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";

const BROWSERS: BrowserName[] = ["chrome", "msedge", "firefox"];
const WAIT_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(120_000);
const PAGE_HASHES = ["#/", "#/desk", "#/roles", "#/workspaces", "#/schedules", "#/mail", "#/status", "#/usage"];
/** The page with no sidebar link, reached from the Front desk's reminders card (S-011 REQ-014). */
const REMINDERS_HASH = "#/reminders";
const JOB_TEXT = "which colour";

type Job = { id: string; number: string };

async function startNetworkDaemon(
    script: "block-with-reason" | "gated",
): Promise<{ daemon: DaemonProcess; port: number }> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({ hermetic: env, script, turnEndRule: true, networkListener: true });
    await daemon.ready;
    return { daemon, port: await daemon.networkPort() };
}

/** The Blocked count: "Nothing is blocked" at none, "1 Blocked" and so on otherwise, on every page. */
const blockedCount = (page: Page, count: number) =>
    page.getByText(count === 0 ? "Nothing is blocked" : `${count} Blocked`, { exact: true }).first();
/** The link to a Blocked job by its short number, in the bar or the Front desk's side panel. */
const blockedJobLink = (page: Page, number: string) =>
    page.locator(".needs-me, .desk-needs").getByRole("link", { name: number, exact: true }).first();
const working = (page: Page) => page.getByText("An agent is running", { exact: true });
const idle = (page: Page) => page.getByText("No agent is running", { exact: true });
const shows = (locator: ReturnType<Page["getByText"]>) => locator.waitFor({ state: "visible", timeout: WAIT_MS });

for (const name of BROWSERS) {
    describe(`what needs a team member on every page in ${name}`, () => {
        it("raises the Blocked count on every page, follows its link to the Blocked job and lowers it after an answer", {
            timeout: TEST_TIMEOUT_MS,
        }, async (t) => {
            const { daemon, port } = await startNetworkDaemon("block-with-reason");
            const browser = await launchBrowser(t, name);
            if (browser === undefined) return;
            const page = await (await browser.newContext()).newPage();
            await page.goto(pageUrl(port, "/ui/#/roles"));
            await shows(blockedCount(page, 0));
            await page.evaluate(() => Object.assign(globalThis, { notReloaded: true }));

            const job = (await daemon.invoke("jobs.create", { text: JOB_TEXT })) as Job;

            await shows(blockedCount(page, 1));
            for (const hash of [...PAGE_HASHES, REMINDERS_HASH, `#/jobs/${job.number}`]) {
                await page.evaluate((to) => {
                    location.hash = to;
                }, hash);
                await shows(blockedCount(page, 1));
            }
            await page.evaluate(() => {
                location.hash = "#/roles";
            });
            await blockedJobLink(page, job.number).click();
            await shows(page.getByText(JOB_TEXT).first());
            t.assert.equal(new URL(page.url()).hash, `#/jobs/${job.number}`);

            const second = await (await browser.newContext()).newPage();
            await second.goto(pageUrl(port, `/ui/#/jobs/${job.number}`));
            await second.getByRole("textbox", { name: "Your answer" }).fill("blue");
            await second.getByRole("button", { name: "Send answer and resume", exact: true }).click();

            await shows(blockedCount(page, 0));
            t.assert.equal(await page.evaluate(() => "notReloaded" in globalThis), true);
        });

        it("gives the Blocked count on the Usage report, follows its link to the Blocked job and lowers it there after an answer (AC-2)", {
            timeout: TEST_TIMEOUT_MS,
        }, async (t) => {
            const { daemon, port } = await startNetworkDaemon("block-with-reason");
            const browser = await launchBrowser(t, name);
            if (browser === undefined) return;
            const page = await (await browser.newContext()).newPage();
            await page.goto(pageUrl(port, "/ui/#/usage"));
            await shows(blockedCount(page, 0));
            await page.evaluate(() => Object.assign(globalThis, { notReloaded: true }));

            const job = (await daemon.invoke("jobs.create", { text: JOB_TEXT })) as Job;

            await shows(blockedCount(page, 1));
            await blockedJobLink(page, job.number).click();
            await shows(page.getByText(JOB_TEXT).first());
            t.assert.equal(new URL(page.url()).hash, `#/jobs/${job.number}`);

            await page.evaluate(() => {
                location.hash = "#/usage";
            });
            await shows(blockedCount(page, 1));
            const second = await (await browser.newContext()).newPage();
            await second.goto(pageUrl(port, `/ui/#/jobs/${job.number}`));
            await second.getByRole("textbox", { name: "Your answer" }).fill("blue");
            await second.getByRole("button", { name: "Send answer and resume", exact: true }).click();

            await shows(blockedCount(page, 0));
            t.assert.equal(new URL(page.url()).hash, "#/usage");
            t.assert.equal(await page.evaluate(() => "notReloaded" in globalThis), true);
        });

        it("shows the Blocked count and the running marker whenever a page's content is shown", {
            timeout: TEST_TIMEOUT_MS,
        }, async (t) => {
            const { daemon, port } = await startNetworkDaemon("block-with-reason");
            const browser = await launchBrowser(t, name);
            if (browser === undefined) return;
            await daemon.invoke("jobs.create", { text: JOB_TEXT });
            const warm = await (await browser.newContext()).newPage();
            await warm.goto(pageUrl(port, "/ui/#/roles"));
            await shows(blockedCount(warm, 1));
            const page = await (await browser.newContext()).newPage();
            await page.addInitScript(() => {
                const watcher = new MutationObserver(() => {
                    if (document.querySelector("h2.page-heading") === null) return;
                    Object.assign(globalThis, {
                        barWithContent: document.querySelector(".needs-me")?.textContent ?? "",
                    });
                    watcher.disconnect();
                });
                watcher.observe(document, { childList: true, subtree: true });
            });
            await page.goto(pageUrl(port, "/ui/#/status"));
            await shows(blockedCount(page, 1));
            const bar = await page.evaluate(() => (globalThis as { barWithContent?: string }).barWithContent);
            t.assert.match(bar ?? "", /1 Blocked/);
            t.assert.match(bar ?? "", /No agent is running/);
        });

        it('shows the Blocked job in the count on a page opened after the job blocked, and never "Nothing is blocked"', {
            timeout: TEST_TIMEOUT_MS,
        }, async (t) => {
            const { daemon, port } = await startNetworkDaemon("block-with-reason");
            const browser = await launchBrowser(t, name);
            if (browser === undefined) return;
            const page = await (await browser.newContext()).newPage();
            await page.goto(pageUrl(port, "/ui/#/roles"));
            await shows(blockedCount(page, 0));
            const job = (await daemon.invoke("jobs.create", { text: JOB_TEXT })) as Job;
            await shows(blockedCount(page, 1));

            const fresh = await (await browser.newContext()).newPage();
            await fresh.addInitScript(() => {
                Object.assign(globalThis, { sawZero: false });
                new MutationObserver(() => {
                    if (document.body?.textContent?.includes("Nothing is blocked"))
                        Object.assign(globalThis, { sawZero: true });
                }).observe(document, { childList: true, subtree: true, characterData: true });
            });
            await fresh.goto(pageUrl(port, `/ui/#/jobs/${job.number}`));
            await shows(blockedCount(fresh, 1));
            t.assert.equal(await fresh.evaluate(() => (globalThis as { sawZero?: boolean }).sawZero), false);
        });

        it("shows that an agent is running on both pages while a lead runs, and that none is after it ends", {
            timeout: TEST_TIMEOUT_MS,
        }, async (t) => {
            const { daemon, port } = await startNetworkDaemon("gated");
            const browser = await launchBrowser(t, name);
            if (browser === undefined) return;
            const first = await (await browser.newContext()).newPage();
            await first.goto(pageUrl(port, "/ui/#/status"));
            await shows(idle(first));
            await first.evaluate(() => Object.assign(globalThis, { notReloaded: true }));

            await daemon.invoke("jobs.create", { text: JOB_TEXT });
            await shows(working(first));
            const second = await (await browser.newContext()).newPage();
            await second.goto(pageUrl(port, "/ui/#/mail"));
            await shows(working(second));

            daemon.releaseRuns();
            await shows(idle(first));
            await shows(idle(second));
            t.assert.equal(await first.evaluate(() => "notReloaded" in globalThis), true);
        });
    });
}

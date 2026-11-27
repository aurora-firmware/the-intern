import { afterEach, describe, it } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { waitForJobStatus } from "../support/job_status.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(20_000);
const TEST_TIMEOUT_MS = scaled(120_000);
const FIRST_DESCRIPTION = "Two coats of green";
const NEW_DESCRIPTION = "Sand it first, then one coat of blue";
const LEAD_ROLE = "bob";
const HOURS_LATER_MS = 3 * 60 * 60 * 1000;
const ISO_8601 = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

type Job = { id: string; number: string };

const envs: HermeticEnv[] = [];
const daemons: DaemonProcess[] = [];

afterEach(async () => {
    for (const daemon of daemons.splice(0)) {
        daemon.releaseRuns();
        daemon.kill9();
        await daemon.exited;
    }
    for (const env of envs.splice(0)) await env.dispose();
});

const card = (page: Page) => page.locator("main .board-column:has(h3:text-is('In progress')) .card");
const lastChange = (page: Page) => card(page).getByText(/^Changed /);

describe("the Board's job details in chrome", () => {
    it("shows the lead's role, the last change and the description start, and follows a changed description", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const env = await createHermeticEnv();
        envs.push(env);
        const daemon = startDaemon({ hermetic: env, script: "gated", turnEndRule: true, networkListener: true });
        daemons.push(daemon);
        await daemon.ready;
        const job = (await daemon.invoke("jobs.create", { text: "paint the shed" })) as Job;
        await daemon.invoke("jobs.update", { job: job.id, title: "Paint the shed", description: FIRST_DESCRIPTION });
        await waitForJobStatus(
            async () => ((await daemon.invoke("jobs.get", { job: job.id })) as { status: string }).status,
            "in_progress",
        );
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await (await browser.newContext()).newPage();
        await page.clock.install({ time: new Date() });
        await page.goto(pageUrl(await daemon.networkPort(), "/ui/#/"));

        await card(page).getByText(LEAD_ROLE, { exact: false }).waitFor({ timeout: WAIT_MS });
        await card(page).getByText(FIRST_DESCRIPTION, { exact: true }).waitFor({ timeout: WAIT_MS });
        const before = await lastChange(page).textContent();
        await page.evaluate(() => Object.assign(globalThis, { notReloaded: true }));
        await page.clock.fastForward(HOURS_LATER_MS);
        await daemon.invoke("jobs.update", { job: job.id, description: NEW_DESCRIPTION });

        await card(page).getByText(NEW_DESCRIPTION, { exact: true }).waitFor({ timeout: WAIT_MS });
        t.assert.equal(await card(page).getByText(FIRST_DESCRIPTION).count(), 0);
        t.assert.notEqual(await lastChange(page).textContent(), before);
        t.assert.match(before ?? "", /\d{1,2}:\d{2}/);
        t.assert.equal(await page.evaluate(() => "notReloaded" in globalThis), true);
        t.assert.doesNotMatch((await page.locator("main").textContent()) ?? "", ISO_8601);
    });
});

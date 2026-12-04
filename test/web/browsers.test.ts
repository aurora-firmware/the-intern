import { describe, it } from "node:test";
import { type BrowserName, launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { pageUntil } from "../support/page_wait.ts";
import { scaled } from "../support/time_scale.ts";

const BROWSERS: BrowserName[] = ["chrome", "msedge", "firefox"];
const WAIT_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(120_000);
const BOX = "main .answer textarea";
const SEND = "main .answer button";
const REASON = 'main .job-field[data-field="blocked-reason"]';

type Job = { id: string; number: string };
type Detail = { leadConversation?: string };

async function startBlockedJob(): Promise<{ daemon: DaemonProcess; port: number; job: Job; lead: string }> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({
        hermetic: env,
        script: "block-with-reason",
        turnEndRule: true,
        networkListener: true,
    });
    await daemon.ready;
    const job = (await daemon.invoke("jobs.create", { text: "which colour" })) as Job;
    const lead = ((await daemon.invoke("jobs.get", { job: job.id })) as Detail).leadConversation;
    if (lead === undefined) throw new Error(`job ${job.number} has no lead conversation`);
    return { daemon, port: await daemon.networkPort(), job, lead };
}

for (const name of BROWSERS) {
    describe(`answering a Blocked job from its page in ${name}`, () => {
        it("delivers the answer to the lead, moves the job to In progress and clears the reason", {
            timeout: TEST_TIMEOUT_MS,
        }, async (t) => {
            const { daemon, port, job, lead } = await startBlockedJob();
            const browser = await launchBrowser(t, name);
            if (browser === undefined) return;
            const page = await browser.newPage();
            await page.goto(pageUrl(port, `/ui/#/jobs/${job.number}`));
            await page.waitForSelector(REASON, { timeout: WAIT_MS });
            await page.waitForSelector(BOX);

            await page.fill(BOX, "blue");
            await page.click(SEND);

            await pageUntil(
                page,
                `document.querySelector('main .job-field[data-field="status"] .job-value')?.textContent === "In progress"`,
            );
            await pageUntil(page, `document.querySelector(${JSON.stringify(REASON)}) === null`);
            const entries = await daemon.invoke("conversations.entries", { conversationId: lead, limit: 500 });
            t.assert.match(JSON.stringify(entries), /blue/);
            t.assert.equal(await page.locator(BOX).count(), 0);
            daemon.releaseRuns();
        });
    });
}

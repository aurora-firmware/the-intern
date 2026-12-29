import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, type FakeScript, MODEL_ERROR_MESSAGE, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const TEST_TIMEOUT_MS = scaled(120_000);
const SLOW_MS = 4000;
const ONE_MIB = 1024 * 1024;

type Job = { id: string; number: string };
type Detail = { leadConversation?: string };
type Entry = { id: string; kind: string };

async function startNetworkDaemon(
    script: FakeScript,
    delayMs?: number,
): Promise<{ daemon: DaemonProcess; port: number }> {
    const env = await createHermeticEnv({ helperRole: true });
    const daemon = startDaemon({
        hermetic: env,
        script,
        turnEndRule: true,
        networkListener: true,
        ...(delayMs !== undefined && { delayMs }),
    });
    await daemon.ready;
    return { daemon, port: await daemon.networkPort() };
}

async function leadOf(daemon: DaemonProcess, job: Job): Promise<string> {
    const detail = (await daemon.invoke("jobs.get", { job: job.id })) as Detail;
    if (detail.leadConversation === undefined) throw new Error(`job ${job.number} has no lead conversation`);
    return detail.leadConversation;
}

async function entriesOf(daemon: DaemonProcess, conversationId: string): Promise<Entry[]> {
    const page = (await daemon.invoke("conversations.entries", { conversationId, limit: 500 })) as {
        entries: Entry[];
    };
    return page.entries;
}

async function waitForEntry(daemon: DaemonProcess, conversationId: string, kind: string): Promise<void> {
    await until(
        `a ${kind} entry in ${conversationId}`,
        async () => (await entriesOf(daemon, conversationId)).some((entry) => entry.kind === kind),
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
}

type Tree = { status: string; invoked: Tree[] };

/** Waits until the lead is not running, every agent it invoked is idle, and the lead has been told that each finished. */
async function waitUntilReported(daemon: DaemonProcess, conversationId: string): Promise<void> {
    await until(
        `${conversationId} to be told that its agents finished`,
        async () => {
            const tree = (await daemon.invoke("conversations.invocations", { conversationId })) as Tree;
            const reports = (await entriesOf(daemon, conversationId)).filter((entry) => entry.kind === "intern.report");
            const isDone = tree.status !== "running" && tree.invoked.every((node) => node.status === "idle");
            if (isDone && reports.length >= tree.invoked.length) return true;
            return undefined;
        },
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
}

const sections = (page: Page) => page.locator("main details.activity");
const sectionOf = (page: Page, conversationId: string) =>
    page.locator(`main details.activity[data-conversation="${conversationId}"]`);

const waitForCount = (page: Page, selector: string, count: number) =>
    page.waitForFunction(
        ([css, wanted]) => document.querySelectorAll(css).length >= wanted,
        [selector, count] as [string, number],
        { timeout: WAIT_MS },
    );

async function openJob(page: Page, port: number, number: string): Promise<void> {
    await page.goto(pageUrl(port, `/ui/#/jobs/${number}`));
    await page.waitForSelector("main .job-field");
}

describe("the Job page's live activity in chrome", () => {
    it("shows the provider's error of a model request that failed", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startNetworkDaemon("model-error");
        const job = (await daemon.invoke("jobs.create", { text: "look into it" })) as Job;
        const lead = await leadOf(daemon, job);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openJob(page, port, job.number);

        await sectionOf(page, lead)
            .getByText(`The model request failed: ${MODEL_ERROR_MESSAGE}`)
            .first()
            .waitFor({ timeout: WAIT_MS });
    });

    it("shows the lead's tool call and result and the invoked agents' activity, each under its agent", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startNetworkDaemon("invoke-parked", SLOW_MS);
        const job = (await daemon.invoke("jobs.create", { text: "look into it" })) as Job;
        const lead = await leadOf(daemon, job);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openJob(page, port, job.number);
        await page.evaluate(() => Object.assign(globalThis, { notReloaded: true }));

        await waitForCount(page, "main details.activity", 3);
        // A tool call shows how it ended once its result has arrived, and opens to the result.
        await waitForCount(
            page,
            `main details.activity[data-conversation="${lead}"] .activity-tool-call[data-outcome="succeeded"]`,
            1,
        );
        await waitForCount(page, "main details.activity .activity-assistant:has(.prose)", 3);

        const leadText = (await sectionOf(page, lead).textContent()) ?? "";
        t.assert.match(leadText, /look into it/);
        t.assert.equal(
            await sectionOf(page, lead)
                .locator(".activity-tool-call")
                .first()
                .textContent()
                .then((text) => /invoke/.test(text ?? "")),
            true,
        );
        await sectionOf(page, lead).locator(".activity-tool-call > summary").first().click();
        await sectionOf(page, lead).locator(".activity-tool-result").first().waitFor({ timeout: WAIT_MS });
        t.assert.equal(await sections(page).count(), 3);
        for (const prompt of ["A", "B"]) {
            const invoked = page.locator(`main details.activity:not([data-conversation="${lead}"])`, {
                hasText: `job ${prompt}`,
            });
            t.assert.equal(await invoked.count(), 1);
            t.assert.equal(await invoked.locator("> summary").textContent(), "helper");
        }
        t.assert.equal(await sectionOf(page, lead).locator("summary").first().textContent(), "bob");
        t.assert.equal(await page.evaluate(() => "notReloaded" in globalThis), true);
    });

    it("shows the earlier activity of a job that has run, then follows it with none lost or repeated", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startNetworkDaemon("invoke-parked", SLOW_MS);
        const job = (await daemon.invoke("jobs.create", { text: "look into it" })) as Job;
        const lead = await leadOf(daemon, job);
        await waitForEntry(daemon, lead, "pi.assistant");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await openJob(page, port, job.number);

        await waitForCount(page, `main details.activity[data-conversation="${lead}"] .activity-entry`, 2);
        await waitForCount(page, "main details.activity", 3);
        await waitForCount(page, "main details.activity .activity-entry[data-kind='intern.report']", 1);
        // The slow answers have come to an end once the lead has been told that each agent finished, so the page must
        // come to show every stored entry.
        await waitUntilReported(daemon, lead);
        const storedOf = async () =>
            (await entriesOf(daemon, lead)).filter((entry) =>
                // A tool result draws inside its call, which an earlier entry holds, not as an entry of its own.
                ["pi.user", "pi.assistant", "intern.report"].includes(entry.kind),
            );
        const stored = await storedOf();
        await waitForCount(page, `main details.activity[data-conversation="${lead}"] .activity-entry`, stored.length);
        const shown = await page
            .locator(`main details.activity[data-conversation="${lead}"] .activity-entry`)
            .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-entry-id")));
        t.assert.equal(new Set(shown).size, shown.length);
        t.assert.deepEqual(
            shown,
            stored.map((entry) => entry.id),
        );
    });

    it("collapses a 1 MiB tool result, says there is more and expands it on request", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startNetworkDaemon("long-output");
        const job = (await daemon.invoke("jobs.create", { text: "print it" })) as Job;
        const lead = await leadOf(daemon, job);
        await waitForEntry(daemon, lead, "pi.tool-result");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openJob(page, port, job.number);
        await sectionOf(page, lead).locator(".activity-tool-call > summary").first().click({ timeout: WAIT_MS });
        const result = sectionOf(page, lead).locator(".activity-tool-result");
        await result.waitFor({ timeout: WAIT_MS });

        const collapsed = (await result.locator(".output").textContent()) ?? "";
        t.assert.equal(collapsed.length < ONE_MIB / 100, true);
        t.assert.equal(await result.locator(".output-collapsed").count(), 1);
        const more = result.locator("button.output-more");
        t.assert.match((await more.textContent()) ?? "", /more/i);

        await more.click();
        await page.waitForFunction(
            ([selector, size]) => (document.querySelector(`${selector} .output`)?.textContent ?? "").length === size,
            [`main details.activity[data-conversation="${lead}"] .activity-tool-result`, ONE_MIB] as [string, number],
            { timeout: WAIT_MS },
        );

        t.assert.equal(await result.locator(".output-collapsed").count(), 0);
    });
});

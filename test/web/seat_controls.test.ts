import { describe, it, type TestContext } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, type FakeScript, startDaemon } from "../support/daemon_process.ts";
import { HELPER_ROLE } from "../support/helper_role.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";
import { startWebProxy } from "../support/web_proxy.ts";

const WAIT_MS = scaled(30_000);
const ATTEMPT_MS = scaled(5_000);
const POLL_MS = 100;
const TEST_TIMEOUT_MS = scaled(120_000);
const NEW_ROLE = HELPER_ROLE;
const BANNER = ".connection-banner";

type Job = { id: string; number: string };
type Entry = { id: string; kind: string };
type Rig = { daemon: DaemonProcess; port: number; job: Job; lead: string };

const entriesOf = async (daemon: DaemonProcess, conversationId: string): Promise<Entry[]> =>
    ((await daemon.invoke("conversations.entries", { conversationId, limit: 500 })) as { entries: Entry[] }).entries;

/** A job whose lead has answered once and is idle, so the conversation has something to compact and reset. */
async function startRig(script: FakeScript): Promise<Rig> {
    const env = await createHermeticEnv({ helperRole: true });
    const daemon = startDaemon({ hermetic: env, script, turnEndRule: false, networkListener: true });
    await daemon.ready;
    const job = (await daemon.invoke("jobs.create", { text: "job one" })) as Job;
    const detail = (await daemon.invoke("jobs.get", { job: job.id })) as { leadConversation?: string };
    if (detail.leadConversation === undefined) throw new Error(`job ${job.number} has no lead conversation`);
    const lead = detail.leadConversation;
    await until(
        "the lead to be idle",
        async () =>
            ((await daemon.invoke("conversations.get", { conversationId: lead })) as { status: string }).status ===
            "idle",
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
    await until(
        "the lead's answer",
        async () => (await entriesOf(daemon, lead)).some((e) => e.kind === "pi.assistant"),
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
    return { daemon, port: await daemon.networkPort(), job, lead };
}

const sectionOf = (page: Page, rig: Rig) => page.locator(`main details.activity[data-conversation="${rig.lead}"]`);
/** The lead conversation's settings, folded in the Job page's side column. */
const settingsOf = (page: Page, _rig: Rig) => page.locator("main .job-lead-settings");

/**
 * Opens the settings and waits until the seat form shows. A failed read of the choices leaves the form out until the
 * area is reopened (S-006), so an attempt that sees no form closes the area and opens it again. Each step reads the
 * area's state first, so the wait never toggles it the wrong way.
 */
async function openSettings(page: Page, rig: Rig): Promise<void> {
    await page.goto(pageUrl(rig.port, `/ui/#/jobs/${rig.job.number}`));
    await showSeatForm(page, rig);
}

async function showSeatForm(page: Page, rig: Rig): Promise<void> {
    const settings = settingsOf(page, rig);
    const summary = settings.locator("> summary");
    const form = settings.locator(".seat-role", { has: page.locator("option", { hasText: NEW_ROLE }) });
    const isOpen = () => settings.evaluate((area) => (area as HTMLDetailsElement).open);
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
        if (!(await isOpen())) await summary.click({ timeout: WAIT_MS });
        const remaining = deadline - Date.now();
        try {
            await form.waitFor({ state: "visible", timeout: Math.max(1, Math.min(ATTEMPT_MS, remaining)) });
            return;
        } catch (error) {
            if (remaining <= ATTEMPT_MS) throw error;
        }
        if (await isOpen()) await summary.click({ timeout: WAIT_MS });
    }
}

const countOf = async (rig: Rig, kind: string) =>
    (await entriesOf(rig.daemon, rig.lead)).filter((entry) => entry.kind === kind).length;

async function openPage(
    t: TestContext,
    options: { script?: FakeScript; isProxied?: boolean; unavailableOnce?: string } = {},
) {
    const rig = await startRig(options.script ?? "echo");
    const proxy = options.isProxied || options.unavailableOnce !== undefined ? await startWebProxy() : undefined;
    if (options.unavailableOnce !== undefined) proxy?.forceUnavailable(options.unavailableOnce);
    const browser = await launchBrowser(t, "chrome", proxy && { proxyPort: proxy.port });
    if (browser === undefined) return undefined;
    const page = await browser.newPage();
    await openSettings(page, rig);
    return { rig, page, proxy };
}

describe("compact, reset and change seat on the Job page in chrome", () => {
    it("offers the seat form after one failed read of the choices", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const opened = await openPage(t, { unavailableOnce: "models.list" });
        if (opened === undefined) return;
        const { rig, page } = opened;

        t.assert.equal(await settingsOf(page, rig).locator(".seat-role option", { hasText: NEW_ROLE }).count(), 1);
    });

    it("shows the seat form when the area is already open as the wait starts", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const opened = await openPage(t);
        if (opened === undefined) return;
        const { rig, page } = opened;
        const settings = settingsOf(page, rig);

        await showSeatForm(page, rig);

        await settings.locator(".seat-role").waitFor({ state: "visible", timeout: ATTEMPT_MS });
    });

    it("shows a new seat in the section's label and as an entry, with no reload", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const opened = await openPage(t);
        if (opened === undefined) return;
        const { rig, page } = opened;
        await page.evaluate(() => Object.assign(globalThis, { notReloaded: true }));

        await settingsOf(page, rig).locator(".seat-role").selectOption(NEW_ROLE);
        await settingsOf(page, rig).locator(".seat-change").click();

        await sectionOf(page, rig).locator(".activity-seat").waitFor({ timeout: WAIT_MS });
        t.assert.equal(await sectionOf(page, rig).locator("> summary").textContent(), NEW_ROLE);
        t.assert.equal(await page.evaluate(() => "notReloaded" in globalThis), true);
    });

    it("shows a compaction in the section's activity", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const opened = await openPage(t, { script: "long-output" });
        if (opened === undefined) return;
        const { rig, page } = opened;
        const compactions = sectionOf(page, rig).locator(".activity-compaction");
        const before = await countOf(rig, "pi.compaction");
        await page.waitForFunction(
            ([css, wanted]) => document.querySelectorAll(css).length === wanted,
            [`main details.activity[data-conversation="${rig.lead}"] .activity-compaction`, before] as const,
            { timeout: WAIT_MS, polling: POLL_MS },
        );

        await settingsOf(page, rig).locator(".compact-run").click();

        await until("the compaction in the entries", async () => (await countOf(rig, "pi.compaction")) === before + 1, {
            timeoutMs: WAIT_MS,
            pollMs: POLL_MS,
        });
        await page.waitForFunction(
            ([css, wanted]) => document.querySelectorAll(css).length === wanted,
            [`main details.activity[data-conversation="${rig.lead}"] .activity-compaction`, before + 1] as const,
            { timeout: WAIT_MS, polling: POLL_MS },
        );
        t.assert.equal(await compactions.count(), before + 1);
    });

    it("makes only the accepted reset take effect after a declined one", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const opened = await openPage(t);
        if (opened === undefined) return;
        const { rig, page } = opened;
        const settings = settingsOf(page, rig);

        await settings.locator(".reset-open").click();
        await settings.locator(".reset-cancel").click();
        t.assert.equal(await page.locator("dialog[open]").count(), 0);
        t.assert.equal(await countOf(rig, "pi.reset"), 0);

        await settings.locator(".reset-open").click();
        await settings.locator(".reset-confirm").click();

        await sectionOf(page, rig).locator(".activity-reset").waitFor({ timeout: WAIT_MS });
        t.assert.equal(await countOf(rig, "pi.reset"), 1);
        t.assert.equal(await sectionOf(page, rig).locator(".activity-reset").count(), 1);
    });

    it("disables compact, reset and change seat while the service can't be reached", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const opened = await openPage(t, { isProxied: true });
        if (opened === undefined) return;
        const { rig, page, proxy } = opened;
        const settings = settingsOf(page, rig);

        proxy?.forceUnavailable("conversations.compact");
        await settings.locator(".compact-run").click();
        const release = proxy?.holdUnavailable("daemon.status");

        await page.waitForSelector(BANNER, { timeout: WAIT_MS });
        for (const control of [".compact-run", ".reset-open", ".seat-change"]) {
            t.assert.equal(await settings.locator(control).isDisabled(), true, control);
        }
        release?.();
    });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { costText, tokenText } from "../../web/ui/model/number_text.ts";
import { type Clock, throttled } from "../../web/ui/model/throttle.ts";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, type FakeScript, startDaemon } from "../support/daemon_process.ts";
import { TEST_CA_FILE } from "../support/fake_mail_server.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { holdNextRead, refuseOperations, trackOperations } from "../support/hold_read.ts";
import { type MailRig, startMailRig } from "../support/mail_rig.ts";
import { pageUntil } from "../support/page_wait.ts";
import { scaled } from "../support/time_scale.ts";
import { until, within } from "../support/wait.ts";
import { startWebProxy, type WebProxy } from "../support/web_proxy.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const TEST_TIMEOUT_MS = scaled(120_000);
const STATUS = "main .status";
const TOTAL_TOKENS = `${STATUS} .status-usage-total .status-usage-line[data-kind="model"]`;

type Totals = { totalTokens: number };
type UsageReport = { models: Record<string, Totals>; tools: Record<string, Totals> };
type Status = {
    phase: string;
    startedAt: string;
    versions: { intern: string; pi: string };
    instance: { configDir: string; stateDir: string; dataDir: string; runtimeDir: string };
    workerThreads: { count: number; inUse: number; waiting: unknown[] };
};
type ModelSummary = { model: string; thinkingLevels: string[] };

/** A clock the test moves by hand; a timer runs when the clock reaches its time. */
function manualClock(): Clock & { advance(ms: number): void } {
    let time = 0;
    let timers: { at: number; run: () => void }[] = [];
    return {
        now: () => time,
        setTimer(run, ms) {
            timers.push({ at: time + ms, run });
        },
        advance(ms) {
            time += ms;
            const due = timers.filter((timer) => timer.at <= time);
            timers = timers.filter((timer) => timer.at > time);
            for (const timer of due) timer.run();
        },
    };
}

describe("throttled", () => {
    it("runs the first call at once", (t) => {
        const clock = manualClock();
        let runs = 0;
        throttled(() => runs++, 1000, clock)();
        t.assert.equal(runs, 1);
    });

    it("runs a burst of calls within a second once more, when the second is over", (t) => {
        const clock = manualClock();
        let runs = 0;
        const trigger = throttled(() => runs++, 1000, clock);
        trigger();
        clock.advance(100);
        trigger();
        trigger();
        trigger();
        t.assert.equal(runs, 1);

        clock.advance(899);
        t.assert.equal(runs, 1);
        clock.advance(1);
        t.assert.equal(runs, 2);
        clock.advance(5000);
        t.assert.equal(runs, 2);
    });

    it("runs a call after a quiet second at once", (t) => {
        const clock = manualClock();
        let runs = 0;
        const trigger = throttled(() => runs++, 1000, clock);
        trigger();
        clock.advance(1000);
        trigger();
        t.assert.equal(runs, 2);
    });
});

async function startServer(
    script: FakeScript = "echo",
    isPriced = false,
): Promise<{ daemon: DaemonProcess; port: number; desk: string }> {
    const env = await createHermeticEnv();
    const hermetic = isPriced ? { ...env, env: { ...env.env, BOB_TEST_PRICED_MODEL: "1" } } : env;
    const daemon = startDaemon({ hermetic, script, turnEndRule: false, networkListener: true });
    await daemon.ready;
    const { conversationId } = (await daemon.invoke("desk.get", {})) as { conversationId: string };
    return { daemon, port: await daemon.networkPort(), desk: conversationId };
}

let requestCount = 0;
async function say(daemon: DaemonProcess, desk: string, content: string): Promise<void> {
    requestCount += 1;
    await daemon.invoke("conversations.submit", {
        conversationId: desk,
        content,
        requestId: `status-${requestCount}`,
        busyMode: "followUp",
    });
}

const totalUsage = async (daemon: DaemonProcess) => (await daemon.invoke("usage.get", {})) as UsageReport;

const tokensOf = (report: UsageReport): number =>
    Object.values(report.models).reduce((sum, each) => sum + each.totalTokens, 0);

/** Waits until the daemon's total usage has tokens, which is when the fake model has answered. */
async function waitForUsage(daemon: DaemonProcess, above: number): Promise<number> {
    return until(
        `usage to rise above ${above}`,
        async () => {
            const tokens = tokensOf(await totalUsage(daemon));
            if (tokens > above) return tokens;
            return undefined;
        },
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
}

const waitForShownTotal = (page: Page, tokens: number) =>
    page.waitForFunction(
        ({ selector, expected }) =>
            [...document.querySelectorAll(selector)].reduce(
                (sum, row) => sum + Number(row.getAttribute("data-total-tokens")),
                0,
            ) === expected,
        { selector: TOTAL_TOKENS, expected: tokens },
        { timeout: WAIT_MS, polling: POLL_MS },
    );

const shownTokens = (page: Page): Promise<number[]> =>
    page.locator(TOTAL_TOKENS).evaluateAll((rows) => rows.map((row) => Number(row.getAttribute("data-total-tokens"))));

async function openStatus(page: Page, port: number): Promise<void> {
    await page.goto(pageUrl(port, "/ui/#/status"));
    await page.waitForSelector(STATUS, { timeout: WAIT_MS });
}

const callsTo = (proxy: WebProxy, operation: string): number =>
    proxy.requests().filter((request) => request.url.includes(`/operations/${operation}`)).length;

/** Waits until the page has read the feed's first snapshot, so the next `reconnectFeed` ends an open stream. */
const waitForFeed = (proxy: WebProxy) =>
    until("the feed to be open", async () => proxy.feedBytes() > 0, { timeoutMs: WAIT_MS, pollMs: POLL_MS });

/** Ends the feed once and waits for the new stream's snapshot, which makes the page read everything once. */
async function reconnectFeed(proxy: WebProxy): Promise<void> {
    const bytes = proxy.feedBytes();
    proxy.forceFeedEnd("lagging");
    await until("the feed to reconnect", async () => proxy.feedBytes() > bytes, {
        timeoutMs: WAIT_MS,
        pollMs: POLL_MS,
    });
}

/** Opens the Status page through a proxy and waits until it shows its usage, models and an open feed. */
async function openStatusThroughProxy(t: Parameters<typeof launchBrowser>[0], port: number, isUsageAwaited = true) {
    const proxy = await startWebProxy();
    const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
    if (browser === undefined) return undefined;
    const page = await browser.newPage();
    await openStatus(page, port);
    if (isUsageAwaited) await page.waitForSelector(`${STATUS} .status-usage-total`, { timeout: WAIT_MS });
    await page.waitForSelector(`${STATUS} .status-provider`, { timeout: WAIT_MS });
    await waitForFeed(proxy);
    return { page, proxy };
}

describe("the Status page in chrome", () => {
    it("shows the state, usage and models the operations return", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port, desk } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        await say(daemon, desk, "hello");
        const tokens = await waitForUsage(daemon, 0);
        const page = await browser.newPage();

        await openStatus(page, port);
        await pageUntil(page, `document.querySelectorAll(${JSON.stringify(TOTAL_TOKENS)}).length > 0`);

        const status = (await daemon.invoke("daemon.status", {})) as Status;
        const field = (name: string) => page.locator(`${STATUS} [data-field="${name}"]`).textContent();
        t.assert.equal(await field("intern"), status.versions.intern);
        t.assert.equal(await field("pi"), status.versions.pi);
        t.assert.equal(await field("configDir"), status.instance.configDir);

        t.assert.equal(
            (await shownTokens(page)).reduce((sum, each) => sum + each, 0),
            tokens,
        );
        const models = (await daemon.invoke("models.list", {})) as ModelSummary[];
        const listed = await page.locator(`${STATUS} .status-model`).evaluateAll((all) =>
            all.map((each) => ({
                model: each.getAttribute("data-model") ?? "",
                levels: each.querySelector(".status-model-levels")?.textContent ?? "",
            })),
        );
        t.assert.deepEqual(
            listed,
            models.map((each) => ({ model: each.model, levels: each.thinkingLevels.join(", ") })),
        );
    });

    it("shows more usage after the daemon works again, with no reload", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port, desk } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        await say(daemon, desk, "first");
        const before = await waitForUsage(daemon, 0);
        const page = await browser.newPage();
        await openStatus(page, port);
        await pageUntil(page, `document.querySelectorAll(${JSON.stringify(TOTAL_TOKENS)}).length > 0`);

        await say(daemon, desk, "second");
        const after = await waitForUsage(daemon, before);

        await waitForShownTotal(page, after);
    });

    it("reads the status and usage again on a new instance snapshot", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port, desk } = await startServer();
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        await say(daemon, desk, "first");
        const before = await waitForUsage(daemon, 0);
        const page = await browser.newPage();
        await openStatus(page, port);
        await pageUntil(page, `document.querySelectorAll(${JSON.stringify(TOTAL_TOKENS)}).length > 0`);

        proxy.dropFeedEvents();
        await say(daemon, desk, "missed");
        const after = await waitForUsage(daemon, before);
        proxy.forceFeedEnd("lagging");

        await waitForShownTotal(page, after);
    });

    it("keeps the newer usage when an older read finishes last", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port, desk } = await startServer("gated");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openStatus(page, port);
        await page.waitForSelector(`${STATUS} .status-usage-total`, { timeout: WAIT_MS });
        const calls = trackOperations(page);
        const held = await holdNextRead(page, port, "usage.get");

        await say(daemon, desk, "ask");
        await held.isRead;
        daemon.releaseRuns();
        const after = await waitForUsage(daemon, 0);
        await waitForShownTotal(page, after);
        held.release();
        await calls.settled();

        t.assert.equal(
            (await shownTokens(page)).reduce((sum, each) => sum + each, 0),
            after,
        );
    });

    it("keeps the newer usage when an older read is refused last", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { port } = await startServer();
        const opened = await openStatusThroughProxy(t, port);
        if (opened === undefined) return;
        const { page, proxy } = opened;
        const calls = trackOperations(page);
        const held = await holdNextRead(page, port, "usage.get", "The older read is refused.");
        await reconnectFeed(proxy);
        await held.isRead;
        const before = callsTo(proxy, "usage.get");
        const newerCalls = 1;

        await reconnectFeed(proxy);
        await until("the newer read's usage calls", async () => callsTo(proxy, "usage.get") >= before + newerCalls, {
            timeoutMs: WAIT_MS,
            pollMs: POLL_MS,
        });
        await calls.settled(1);
        held.release();
        await calls.settled();

        t.assert.equal(await page.locator(`${STATUS} .refusal`).count(), 0);
    });

    it("keeps the refusal of a newer read when an older read succeeds last", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer();
        const opened = await openStatusThroughProxy(t, port);
        if (opened === undefined) return;
        const { page, proxy } = opened;
        const calls = trackOperations(page);
        const held = await holdNextRead(page, port, "usage.get");
        await reconnectFeed(proxy);
        await held.isRead;
        const liftRefusal = await refuseOperations(page, "The newer read is refused.");

        await reconnectFeed(proxy);
        await page.waitForSelector(`${STATUS} .refusal`, { timeout: WAIT_MS });
        await liftRefusal();
        held.release();
        await calls.settled();

        t.assert.equal(await page.locator(`${STATUS} .status-usage-section .refusal`).count(), 1);
    });

    it("shows a usage read although a read of another kind started after it", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, desk } = await startServer();
        // Not waiting for the usage: with one counter for all kinds the page never shows it, and the test must get as
        // far as its own assertion.
        const opened = await openStatusThroughProxy(t, port, false);
        if (opened === undefined) return;
        const { page, proxy } = opened;
        proxy.dropFeedEvents();
        await say(daemon, desk, "first");
        const tokens = await waitForUsage(daemon, 0);
        const calls = trackOperations(page);
        const held = await holdNextRead(page, port, "usage.get");
        const modelCalls = callsTo(proxy, "models.list");

        await reconnectFeed(proxy);
        await held.isRead;
        await until("the models read", async () => callsTo(proxy, "models.list") > modelCalls, {
            timeoutMs: WAIT_MS,
            pollMs: POLL_MS,
        });
        await calls.settled(1);
        held.release();
        await calls.settled();

        t.assert.equal(
            (await shownTokens(page)).reduce((sum, each) => sum + each, 0),
            tokens,
        );
    });

    it("shows the usage once the service answers again after the first usage read was unavailable (B-086, S-006 REQ-014)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer();
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();

        proxy.forceUnavailable("usage.get");
        await page.goto(pageUrl(port, "/ui/#/status"));

        await page.waitForSelector("main .status .status-usage-total", { timeout: WAIT_MS });
    });

    it("shows the models once the service answers again after the first models read was unavailable (B-086, S-006 REQ-014)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer();
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();

        proxy.forceUnavailable("models.list");
        await page.goto(pageUrl(port, "/ui/#/status"));

        await page.waitForSelector("main .status .status-provider", { timeout: WAIT_MS });
    });

    it("reads neither the conversations nor the usage of one, and shows no usage per conversation (AC-1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, desk } = await startServer();
        await say(daemon, desk, "hello");
        await waitForUsage(daemon, 0);
        const opened = await openStatusThroughProxy(t, port);
        if (opened === undefined) return;
        const { page, proxy } = opened;
        const calls = trackOperations(page);
        await reconnectFeed(proxy);
        await calls.settled();

        t.assert.equal(callsTo(proxy, "conversations.list"), 0);
        // Each read of the state calls the status once and the usage once, however many reads the 10-second timer
        // adds, and the status is read elsewhere too. A call per conversation would put the usage calls above them.
        assert.ok(callsTo(proxy, "usage.get") <= callsTo(proxy, "daemon.status"));
        t.assert.equal(await page.locator(`${STATUS} .status-usage-conversation`).count(), 0);
    });
});

describe("the Status page's facts and read states in chrome", () => {
    it("gives the start time, versions, four directories and worker threads the status answers (AC-1, AC-011.1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await openStatus(page, port);
        await page.waitForSelector(`${STATUS} [data-field="intern"]`, { state: "attached", timeout: WAIT_MS });

        const status = (await daemon.invoke("daemon.status", {})) as Status;
        const field = (name: string) => page.locator(`${STATUS} [data-field="${name}"]`).textContent();
        t.assert.equal(await field("intern"), status.versions.intern);
        t.assert.equal(await field("pi"), status.versions.pi);
        t.assert.equal(await field("configDir"), status.instance.configDir);
        t.assert.equal(await field("stateDir"), status.instance.stateDir);
        t.assert.equal(await field("dataDir"), status.instance.dataDir);
        t.assert.equal(await field("runtimeDir"), status.instance.runtimeDir);
        t.assert.match(
            (await page.locator(`${STATUS} [data-field="startedAt"] .status-started-ago`).textContent()) ?? "",
            /^(now|\d+ (seconds?|minutes?|hours?|days?) ago)$/,
        );
        t.assert.equal(
            await page.locator(`${STATUS} [data-check="Agents working"]`).textContent(),
            `Agents working Info${status.workerThreads.inUse} of ${status.workerThreads.count} worker threads in use, ` +
                `${status.workerThreads.waiting.length} conversations waiting`,
        );
    });

    it("gives the start time in the browser's time zone (AC-2, AC-005.6)", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const timeZone = "Pacific/Kiritimati";
        const page = await (await browser.newContext({ locale: "en-US", timezoneId: timeZone })).newPage();

        await openStatus(page, port);
        await page.waitForSelector(`${STATUS} .status-started-time`, { timeout: WAIT_MS });

        const { startedAt } = (await daemon.invoke("daemon.status", {})) as Status;
        const timeIn = (zone: string) =>
            new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(
                new Date(startedAt),
            );
        const shown = (await page.locator(`${STATUS} .status-started-time`).textContent()) ?? "";
        t.assert.notEqual(timeIn(timeZone), timeIn("UTC"));
        assert.ok(shown.includes(timeIn(timeZone)), `${shown} should include ${timeIn(timeZone)}`);
    });

    it("says the daemon's data is being read while the status is held back, then gives it (AC-3, AC-011.4)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        // The page's own connection reads the status once on opening, so the Status page is opened from another page.
        await page.goto(pageUrl(port, "/ui/#/board"));
        await page.waitForSelector("main", { timeout: WAIT_MS });
        const calls = trackOperations(page);
        await calls.settled();
        const held = await holdNextRead(page, port, "daemon.status");

        await page.evaluate(() => {
            location.hash = "#/status";
        });
        await held.isRead;
        await page.waitForSelector(`${STATUS} .status-health [role="status"]`, { timeout: WAIT_MS });
        t.assert.equal(await page.locator(`${STATUS} .status-health [role="status"]`).textContent(), "Reading…");
        t.assert.equal(await page.locator(`${STATUS} [data-field="intern"]`).count(), 0);

        held.release();
        await page.waitForSelector(`${STATUS} [data-field="intern"]`, { state: "attached", timeout: WAIT_MS });
        t.assert.equal(await page.locator(`${STATUS} .status-health [role="status"]`).count(), 0);
    });

    it("gives the refusal's message in the part whose read is refused, and in no other (AC-4, AC-011.4)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        const held = await holdNextRead(page, port, "usage.get", "The usage is refused.");

        await page.goto(pageUrl(port, "/ui/#/status"));
        await held.isRead;
        held.release();

        await page.waitForSelector(`${STATUS} .status-usage-section .refusal`, { timeout: WAIT_MS });
        t.assert.equal(
            await page.locator(`${STATUS} .status-usage-section .refusal`).textContent(),
            "The usage is refused.",
        );
        t.assert.equal(await page.locator(`${STATUS} .status-usage-section [role="status"]`).count(), 0);
        t.assert.equal(await page.locator(`${STATUS} .status-usage-section .refusal`).count(), 1);
    });
});

const MAIL_ACCOUNT = { name: "work", address: "work@example.test", password: "work-secret", isKnownToServer: false };
const CHECK_STEP_MS = 3_600_000;
const MAIL_CLOCK_START = "2026-03-02T09:00:00.000Z";
const STOP_TIMEOUT_MS = scaled(20_000);

/** The rig's daemon has no network listener, so another with one takes its directories, as `mail_page` does. */
async function startMailServer(
    accounts: (typeof MAIL_ACCOUNT)[] = [MAIL_ACCOUNT],
): Promise<{ rig: MailRig; daemon: DaemonProcess; port: number }> {
    const rig = await startMailRig({ accounts, clockStart: new Date(MAIL_CLOCK_START) });
    const first = rig.process();
    first.signal("SIGTERM");
    await within(first.exited, STOP_TIMEOUT_MS, "the rig's daemon to stop").catch(() => undefined);
    const daemon = startDaemon({
        hermetic: { ...rig.env, env: { ...rig.env.env, NODE_EXTRA_CA_CERTS: TEST_CA_FILE } },
        mailClock: MAIL_CLOCK_START,
        oauthEndpoints: rig.oauth.endpoints,
        networkListener: true,
    });
    await daemon.ready;
    return { rig, daemon, port: await daemon.networkPort() };
}

/** Marks the document, so a later check can tell that the page was not reloaded. */
const markDocument = (page: Page) => page.evaluate(() => Object.assign(globalThis, { notReloaded: true }));
const isMarked = (page: Page) => page.evaluate(() => (globalThis as { notReloaded?: boolean }).notReloaded === true);

const accountStatus = async (daemon: DaemonProcess, name = MAIL_ACCOUNT.name): Promise<string | undefined> =>
    ((await daemon.invoke("mail.accounts.list", {})) as { accounts: { name: string; status: string }[] }).accounts.find(
        (account) => account.name === name,
    )?.status;

describe("the Status page's mail accounts in chrome", () => {
    it("sets an account's status from a mail_account_status delta with no read of the accounts (AC-2)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startMailServer();
        await until("the account to fail its first check", async () => (await accountStatus(daemon)) === "failing", {
            timeoutMs: WAIT_MS,
            pollMs: POLL_MS,
        });
        const opened = await openStatusThroughProxy(t, port);
        if (opened === undefined) return;
        const { page, proxy } = opened;
        const calls = trackOperations(page);
        await calls.settled();
        const statusReads = callsTo(proxy, "daemon.status");
        const accountReads = callsTo(proxy, "mail.accounts.list");
        const shownChecks = () =>
            page.locator(STATUS).evaluate((root) => JSON.parse(root.getAttribute("data-mail-accounts") ?? "[]"));
        const firstCheck = (await shownChecks())[0]?.lastCheck;
        t.assert.notEqual(firstCheck, undefined);
        const mailCheck = `${STATUS} [data-check="Mail accounts"]`;
        await until(
            "the Mail accounts check to list the failing account",
            async () => (await page.locator(`${mailCheck} a`).count()) === 1,
            {
                timeoutMs: WAIT_MS,
                pollMs: POLL_MS,
            },
        );
        t.assert.equal(await page.locator(`${mailCheck} a`).getAttribute("href"), "#/mail");
        t.assert.equal(await page.locator(`${mailCheck} a`).textContent(), MAIL_ACCOUNT.name);
        t.assert.match((await page.locator(`${mailCheck} li`).textContent()) ?? "", /\(owned\): failing/);
        t.assert.match((await page.locator(mailCheck).textContent()) ?? "", /Needs a team member/);
        const delta = proxy.nextFeedEvent((event) => event.includes("mail_account_status"));

        // The next check of the failing account ends in a status delta with a new last check, and in no settings change.
        await daemon.invoke("test.mail.clock.set", {
            time: new Date(Date.parse(MAIL_CLOCK_START) + CHECK_STEP_MS).toISOString(),
        });
        await delta;
        // The delta is an instance delta, so the status is read again after it: by then the page has handled the delta.
        await until("the status read after the delta", async () => callsTo(proxy, "daemon.status") > statusReads, {
            timeoutMs: WAIT_MS,
            pollMs: POLL_MS,
        });
        await calls.settled();

        t.assert.equal(callsTo(proxy, "mail.accounts.list"), accountReads);
        const listed = (
            (await daemon.invoke("mail.accounts.list", {})) as {
                accounts: { name: string; lastCheck?: string }[];
            }
        ).accounts.find((account) => account.name === MAIL_ACCOUNT.name);
        t.assert.notEqual(listed?.lastCheck, firstCheck);
        t.assert.equal((await shownChecks())[0]?.lastCheck, listed?.lastCheck);
    });

    it("reads the accounts again after a settings_changed delta of a mail section (AC-3)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startMailServer();
        const opened = await openStatusThroughProxy(t, port);
        if (opened === undefined) return;
        const { page, proxy } = opened;
        const calls = trackOperations(page);
        await calls.settled();
        const accountReads = callsTo(proxy, "mail.accounts.list");

        await daemon.invoke("mail.notices.set", { to: "team@example.test", from: MAIL_ACCOUNT.name });

        await until(
            "the accounts read after the mail settings change",
            async () => {
                return callsTo(proxy, "mail.accounts.list") > accountReads;
            },
            { timeoutMs: WAIT_MS, pollMs: POLL_MS },
        );
    });

    it("shows the status page although a mail accounts read started after another and the first was unavailable (AC-4, B-086)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startMailServer();
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();

        proxy.forceUnavailable("mail.accounts.list");
        await page.goto(pageUrl(port, "/ui/#/status"));
        await page.waitForSelector(`${STATUS} .status-provider`, { timeout: WAIT_MS });
        const reads = () => callsTo(proxy, "mail.accounts.list");
        await until("the accounts read to be made again", async () => reads() >= 2, {
            timeoutMs: WAIT_MS,
            pollMs: POLL_MS,
        });

        t.assert.equal(await page.locator(`${STATUS} .refusal`).count(), 0);
    });
});

const READY_ACCOUNT = { address: "work@example.test", password: "work-secret" };
const OWNED_NAME = "work";
const MONITORED_NAME = "watch";
const WRONG_PASSWORD = "not-the-password";
const VERDICT = `${STATUS} .status-verdict`;
const MAIL_CHECK = `${STATUS} [data-check="Mail accounts"]`;

const waitForAccount = (daemon: DaemonProcess, name: string, isWanted: (status: string | undefined) => boolean) =>
    until(
        `account ${name} to reach the wanted status`,
        async () => (isWanted(await accountStatus(daemon, name)) ? true : undefined),
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );

const textOfAll = async (page: Page, selector: string): Promise<string> =>
    (await page.locator(selector).allTextContents()).join(" ");

const waitForText = (page: Page, selector: string, test: (text: string) => boolean, what: string) =>
    until(what, async () => (test(await textOfAll(page, selector)) ? true : undefined), {
        timeoutMs: WAIT_MS,
        pollMs: POLL_MS,
    });

/**
 * Returns a function that changes an account's password and moves the daemon's mail clock by an hour at a time until
 * the account has the status. The clock's steps are counted per daemon, so each test starts at the first.
 */
const passwordSetter = (daemon: DaemonProcess) => {
    let steps = 0;
    return async (name: string, password: string, status: string): Promise<void> => {
        await daemon.invoke("mail.accounts.change", { name, password });
        await until(
            `account ${name} to be ${status}`,
            async () => {
                if ((await accountStatus(daemon, name)) === status) return true;
                steps += 1;
                await daemon.invoke("test.mail.clock.set", {
                    time: new Date(Date.parse(MAIL_CLOCK_START) + steps * CHECK_STEP_MS).toISOString(),
                });
                return undefined;
            },
            { timeoutMs: WAIT_MS, pollMs: POLL_MS },
        );
    };
};

/** An owned and a monitored account on the test mail server, both ready, and the Status page open on them. */
async function openWithBothAccounts(t: Parameters<typeof launchBrowser>[0]) {
    // The rig's accounts use a password command, which a password change does not touch: both are created here.
    const { rig, daemon, port } = await startMailServer([]);
    rig.server.addAccount({ ...READY_ACCOUNT, login: READY_ACCOUNT.address });
    const imap = { imap_host: "127.0.0.1", imap_port: rig.server.imapPort, imap_security: "none" };
    const login = { address: READY_ACCOUNT.address, auth: "password", password: READY_ACCOUNT.password };
    await daemon.invoke("mail.accounts.create", {
        ...imap,
        ...login,
        name: OWNED_NAME,
        kind: "owned",
        smtp_host: "127.0.0.1",
        smtp_port: rig.server.smtpPort,
        smtp_security: "none",
    });
    await daemon.invoke("mail.accounts.create", { ...imap, ...login, name: MONITORED_NAME, kind: "monitored" });
    for (const name of [OWNED_NAME, MONITORED_NAME]) {
        await waitForAccount(daemon, name, (status) => status === "ready");
    }
    const opened = await openStatusThroughProxy(t, port);
    if (opened === undefined) return undefined;
    await waitForText(
        opened.page,
        VERDICT,
        (text) => text.includes("Everything is up"),
        "the verdict to say all is up",
    );
    return { daemon, page: opened.page, setPassword: passwordSetter(daemon) };
}

describe("the Status page's mail conditions in chrome", () => {
    it("says a blocking condition applies and names the owned account while it fails, and drops it when ready again (AC-1, AC-3)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const opened = await openWithBothAccounts(t);
        if (opened === undefined) return;
        const { setPassword, page } = opened;
        await markDocument(page);

        await setPassword(OWNED_NAME, WRONG_PASSWORD, "failing");
        await waitForText(page, VERDICT, (text) => text.includes("Needs a team member"), "the blocking verdict");
        await waitForText(page, MAIL_CHECK, (text) => text.includes(OWNED_NAME), "the owned account's condition");

        t.assert.match(await textOfAll(page, MAIL_CHECK), /Needs a team member/);
        t.assert.match(await textOfAll(page, `${MAIL_CHECK} li`), /work \(owned\)/);
        t.assert.doesNotMatch(await textOfAll(page, MAIL_CHECK), new RegExp(MONITORED_NAME));

        await setPassword(OWNED_NAME, READY_ACCOUNT.password, "ready");
        await waitForText(page, VERDICT, (text) => text.includes("Everything is up"), "the verdict to clear");

        t.assert.equal(await page.locator(`${MAIL_CHECK} li`).count(), 0);
        t.assert.equal(await isMarked(page), true);
    });

    it("says only warnings apply and names the monitored account while it fails, and drops it when ready again (AC-2, AC-3)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const opened = await openWithBothAccounts(t);
        if (opened === undefined) return;
        const { setPassword, page } = opened;
        await markDocument(page);

        await setPassword(MONITORED_NAME, WRONG_PASSWORD, "failing");
        await waitForText(page, VERDICT, (text) => text.includes("Up, with a warning"), "the warning verdict");
        await waitForText(
            page,
            MAIL_CHECK,
            (text) => text.includes(MONITORED_NAME),
            "the monitored account's condition",
        );

        t.assert.doesNotMatch(await textOfAll(page, VERDICT), /Needs a team member/);
        t.assert.match(await textOfAll(page, MAIL_CHECK), /Warning/);
        t.assert.match(await textOfAll(page, `${MAIL_CHECK} li`), /watch \(monitored\)/);
        t.assert.doesNotMatch(await textOfAll(page, MAIL_CHECK), /work/);

        await setPassword(MONITORED_NAME, READY_ACCOUNT.password, "ready");
        await waitForText(page, VERDICT, (text) => text.includes("Everything is up"), "the verdict to clear");

        t.assert.equal(await page.locator(`${MAIL_CHECK} li`).count(), 0);
        t.assert.equal(await isMarked(page), true);
    });

    it("gives no mail condition while the instance has no mail account (AC-4)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer();
        const opened = await openStatusThroughProxy(t, port);
        if (opened === undefined) return;
        const { page } = opened;
        await page.waitForSelector(MAIL_CHECK, { timeout: WAIT_MS });

        t.assert.equal(await page.locator(`${MAIL_CHECK} li`).count(), 0);
        t.assert.match(await textOfAll(page, MAIL_CHECK), /Every account is ready/);
        t.assert.doesNotMatch(await textOfAll(page, MAIL_CHECK), /Warning|Needs a team member/);
    });
});

const LOCALE = "en-US";
const USAGE_TOTAL = `${STATUS} .status-usage-total`;

type Figures = { input: number; output: number; totalTokens: number; cost: { total: number } };
type Usage = { models: Record<string, Figures>; tools: Record<string, Figures> };

/** The figures the page shows in total: tokens in, tokens out and cost over the models and the tools. */
function summed(report: Usage): { input: number; output: number; cost: number } {
    const sum = { input: 0, output: 0, cost: 0 };
    for (const each of [...Object.values(report.models), ...Object.values(report.tools)]) {
        sum.input += each.input;
        sum.output += each.output;
        sum.cost += each.cost.total;
    }
    return sum;
}

const shownField = (page: Page, name: string) => page.locator(`${USAGE_TOTAL} [data-field="${name}"]`).textContent();

const shownLines = (page: Page, kind: "model" | "tool") =>
    page.locator(`${USAGE_TOTAL} .status-usage-line[data-kind="${kind}"]`).evaluateAll((rows) =>
        rows.map((row) => ({
            name: row.getAttribute("data-name") ?? "",
            cells: [...row.querySelectorAll("td")].map((cell) => cell.textContent ?? ""),
        })),
    );

const expectedLines = (bucket: Record<string, Figures>) =>
    Object.entries(bucket).map(([name, each]) => ({
        name,
        cells: [name, tokenText(each.input, LOCALE), tokenText(each.output, LOCALE), costText(each.cost.total, LOCALE)],
    }));

describe("the usage in total on the Status page", () => {
    it("gives the cost, tokens in and tokens out in total, for each model and for each tool, AC-1", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, desk } = await startServer("echo", true);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        await say(daemon, desk, "hello");
        await waitForUsage(daemon, 0);
        // The fake model has no tool that reports usage, so the page is served a total with two tools in it.
        const served: Usage = {
            ...((await totalUsage(daemon)) as Usage),
            tools: {
                invoke: { input: 1200, output: 340, totalTokens: 1540, cost: { total: 0.0123 } },
                bash: { input: 5, output: 7, totalTokens: 12, cost: { total: 0 } },
            },
        };
        const page = await browser.newPage({ locale: LOCALE });
        await page.route("**/operations/usage.get", (route) => route.fulfill({ json: { result: served } }));

        await openStatus(page, port);
        await waitForShownTotal(page, tokensOf(served));

        const total = summed(served);
        t.assert.equal(await shownField(page, "usage-cost"), costText(total.cost, LOCALE));
        t.assert.equal(await shownField(page, "usage-input"), tokenText(total.input, LOCALE));
        t.assert.equal(await shownField(page, "usage-output"), tokenText(total.output, LOCALE));
        t.assert.deepEqual(await shownLines(page, "model"), expectedLines(served.models));
        t.assert.deepEqual(await shownLines(page, "tool"), expectedLines(served.tools));
    });

    it("gives the new total after the daemon works again, with no reload, AC-2", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, desk } = await startServer("echo", true);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        await say(daemon, desk, "first");
        const before = await waitForUsage(daemon, 0);
        const page = await browser.newPage({ locale: LOCALE });
        await openStatus(page, port);
        await waitForShownTotal(page, before);
        const costBefore = await shownField(page, "usage-cost");

        await say(daemon, desk, "second");
        await waitForUsage(daemon, before);
        const report = (await totalUsage(daemon)) as Usage;
        const expected = summed(report);

        await pageUntil(
            page,
            `document.querySelector(${JSON.stringify(`${USAGE_TOTAL} [data-field="usage-cost"]`)})?.textContent === ${JSON.stringify(costText(expected.cost, LOCALE))}`,
        );
        t.assert.notEqual(costBefore, costText(expected.cost, LOCALE));
        t.assert.equal(await shownField(page, "usage-input"), tokenText(expected.input, LOCALE));
        t.assert.equal(await shownField(page, "usage-output"), tokenText(expected.output, LOCALE));
    });

    it("opens the Usage report when the link to it is followed, AC-3", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openStatus(page, port);

        await page.getByRole("link", { name: "Usage per conversation" }).click();

        await page.getByRole("heading", { name: "Usage report" }).waitFor({ timeout: WAIT_MS });
        t.assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, "/ui/#/usage");
    });
});

describe("the models by provider on the Status page", () => {
    const PROVIDERS = `${STATUS} .status-models .status-provider`;
    const EXTRA_MODELS: ModelSummary[] = [
        { model: "anthropic/sonnet-x", thinkingLevels: ["off", "low", "high"] },
        { model: "anthropic/haiku-x", thinkingLevels: ["off"] },
        { model: "openai/gpt-x", thinkingLevels: ["minimal", "medium"] },
        { model: "radius/zeta", thinkingLevels: ["off", "xhigh"] },
    ];

    /** Opens the page with `models.list` answered by the daemon's own list and the extra models, and the logo requests noted. */
    async function openWithModels(t: Parameters<typeof launchBrowser>[0]) {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return undefined;
        const real = (await daemon.invoke("models.list", {})) as ModelSummary[];
        const served = [...real, ...EXTRA_MODELS];
        const status = (await daemon.invoke("daemon.status", {})) as { defaultModel: { model: string } | null };
        const page = await browser.newPage();
        const logoRequests: string[] = [];
        page.on("request", (request) => {
            if (request.url().includes("/assets/providers/")) logoRequests.push(request.url());
        });
        await page.route("**/operations/models.list", (route) => route.fulfill({ json: { result: served } }));
        await openStatus(page, port);
        await page.waitForSelector(PROVIDERS, { timeout: WAIT_MS });
        return { page, served, defaultModel: status.defaultModel?.model, logoRequests };
    }

    const providerOf = (model: string) => model.split("/", 1)[0] as string;

    it("gives each provider with the number of its models, AC-1", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const opened = await openWithModels(t);
        if (opened === undefined) return;

        const shown = await shownProviders(opened.page);

        const expected = new Map<string, number>();
        for (const { model } of opened.served) {
            expected.set(providerOf(model), (expected.get(providerOf(model)) ?? 0) + 1);
        }
        t.assert.deepEqual(
            shown.map(({ name, count }) => [name, count]),
            [...expected].map(([name, count]) => [name, String(count)]),
        );
        t.assert.equal(await opened.page.locator(`${PROVIDERS}[open]`).count(), 0);
    });

    it("marks the default model and its provider as default, and no other, AC-2", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const opened = await openWithModels(t);
        if (opened === undefined) return;
        assert.ok(opened.defaultModel !== undefined, "the test daemon names a default model");
        const defaultModel = opened.defaultModel as string;

        const marked = await opened.page
            .locator(`${PROVIDERS} [data-default]`)
            .evaluateAll((all) =>
                all.map((each) => ({ kind: each.getAttribute("data-default"), text: each.textContent?.trim() })),
            );

        t.assert.deepEqual(marked, [
            { kind: providerOf(defaultModel), text: "default" },
            { kind: defaultModel, text: "default" },
        ]);
    });

    it("gives each model's thinking levels when its provider is opened, AC-3", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const opened = await openWithModels(t);
        if (opened === undefined) return;

        await opened.page.locator(`${PROVIDERS}[data-provider="anthropic"] > summary`).click();

        const shown = await opened.page
            .locator(`${PROVIDERS}[data-provider="anthropic"] .status-model`)
            .evaluateAll((all) =>
                all.map((each) => ({
                    model: each.getAttribute("data-model"),
                    levels: each.querySelector(".status-model-levels")?.textContent,
                    isVisible: each.getClientRects().length > 0,
                })),
            );
        t.assert.deepEqual(
            shown,
            opened.served
                .filter(({ model }) => providerOf(model) === "anthropic")
                .map(({ model, thinkingLevels }) => ({ model, levels: thinkingLevels.join(", "), isVisible: true })),
        );
    });

    it("shows the initial of a provider with no logo and requests no file for it, AC-4", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const opened = await openWithModels(t);
        if (opened === undefined) return;
        const radius = `${PROVIDERS}[data-provider="radius"]`;
        const anthropic = `${PROVIDERS}[data-provider="anthropic"]`;

        t.assert.equal(await opened.page.locator(`${radius} > summary .status-provider-initial`).textContent(), "R");
        t.assert.equal(await opened.page.locator(`${radius} > summary img`).count(), 0);
        t.assert.equal(await opened.page.locator(`${anthropic} > summary .status-provider-initial`).count(), 0);
        await pageUntil(
            opened.page,
            `document.querySelector(${JSON.stringify(`${anthropic} > summary img`)})?.complete === true`,
        );
        t.assert.equal(
            await opened.page.locator(`${anthropic} > summary img`).getAttribute("src"),
            "assets/providers/anthropic.svg",
        );
        assert.ok(opened.logoRequests.some((url) => url.endsWith("/assets/providers/anthropic.svg")));
        t.assert.deepEqual(
            opened.logoRequests.filter((url) => url.includes("radius")),
            [],
        );
    });
});

const shownProviders = (page: Page) =>
    page.locator(`${STATUS} .status-models .status-provider`).evaluateAll((all) =>
        all.map((each) => ({
            name: each.getAttribute("data-provider") ?? "",
            count: each.querySelector(".status-provider-count")?.textContent ?? "",
        })),
    );

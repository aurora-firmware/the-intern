import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { droppedMessages, type SentMessage, unsettledMessages } from "../../web/ui/model/desk_queue.ts";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, type FakeScript, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { holdNextRead, trackOperations } from "../support/hold_read.ts";
import { pageUntil } from "../support/page_wait.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";
import { startWebProxy } from "../support/web_proxy.ts";

const sent = (submissionId: string, text: string): SentMessage => ({ submissionId, text });

describe("the Front desk's sent messages", () => {
    const messages = [sent("s1", "first"), sent("s2", "second"), sent("s3", "third"), sent("s4", "fourth")];
    const before = new Map([
        ["s1", "running"],
        ["s2", "queued"],
        ["s3", "queued"],
        ["s4", "queued"],
    ]);
    const after = new Map([
        ["s1", "unanswered"],
        ["s2", "unanswered"],
        ["s3", "queued"],
        ["s4", "done"],
    ]);

    it("names as dropped only the messages that were queued before the stop and are unanswered after it", () => {
        assert.deepEqual(droppedMessages(messages, before, after), [sent("s2", "second")]);
    });

    it("names no message as dropped when the service has no state for it", () => {
        assert.deepEqual(droppedMessages([sent("s9", "unknown")], before, after), []);
    });

    it("keeps holding the messages that are queued or running, and lets go of done and unanswered ones", () => {
        assert.deepEqual(unsettledMessages(messages, after), [sent("s3", "third")]);
    });

    it("keeps holding a message whose state is not known yet", () => {
        assert.deepEqual(unsettledMessages([sent("s9", "unknown")], after), [sent("s9", "unknown")]);
    });
});

const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const TEST_TIMEOUT_MS = scaled(120_000);
const BOX = "main .desk textarea";
const SEND = "main .desk .desk-send";
const STOP = "main .desk .desk-stop";
const DROPPED = "main .desk .desk-dropped li";
const CHAT = "main .desk .desk-chat";
const CLEAR = "main .desk .desk-clear";
const BANNER = ".connection-banner";

type Job = { id: string; number: string };
type Entry = { id: string; kind: string };

async function startDesk(script: FakeScript): Promise<{ daemon: DaemonProcess; port: number; desk: string }> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({ hermetic: env, script, turnEndRule: true, networkListener: true });
    await daemon.ready;
    const { conversationId } = (await daemon.invoke("desk.get", {})) as { conversationId: string };
    return { daemon, port: await daemon.networkPort(), desk: conversationId };
}

const answers = (page: Page) => page.locator("main .activity-assistant").allTextContents();

const waitForAnswer = (page: Page, text: string) =>
    page.waitForFunction(
        (wanted) =>
            [...document.querySelectorAll("main .activity-assistant")].some((node) =>
                node.textContent?.includes(wanted),
            ),
        text,
        { timeout: WAIT_MS, polling: POLL_MS },
    );

async function openDesk(page: Page, port: number): Promise<void> {
    await page.goto(pageUrl(port, "/ui/#/desk"));
    await page.waitForSelector(`${BOX}, main .error`);
    await page.waitForSelector("main .activity-chat");
}

async function sendMessage(page: Page, text: string): Promise<void> {
    await page.fill(BOX, text);
    await page.click(SEND);
    await pageUntil(page, "document.querySelector('main .desk textarea')?.value === ''");
}

const jobsOf = async (daemon: DaemonProcess): Promise<Job[]> =>
    ((await daemon.invoke("jobs.list", {})) as { jobs: Job[] }).jobs;

const entriesOf = async (daemon: DaemonProcess, conversationId: string): Promise<Entry[]> =>
    ((await daemon.invoke("conversations.entries", { conversationId, limit: 500 })) as { entries: Entry[] }).entries;

describe("the Front desk page in chrome", () => {
    it("waits for an answer that is not shown yet and resolves once it is", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.setContent("<main></main>");

        const waiting = waitForAnswer(page, "echo: later").then(() => "resolved");
        // An answer that is not the awaited one, shown and seen by the page, comes before the test looks at `waiting`.
        await page.evaluate(() => {
            document
                .querySelector("main")
                ?.insertAdjacentHTML("beforeend", "<p class='activity-assistant'>echo: earlier</p>");
        });
        await waitForAnswer(page, "echo: earlier");
        const early = await Promise.race([waiting, Promise.resolve("waiting")]);
        await page.evaluate(() => {
            document
                .querySelector("main")
                ?.insertAdjacentHTML("beforeend", "<p class='activity-assistant'>echo: later</p>");
        });

        t.assert.equal(early, "waiting");
        t.assert.equal(await waiting, "resolved");
    });

    it("shows the answer to a request for a job and the job on the Board as W-n", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startDesk("desk-create-job");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openDesk(page, port);

        await sendMessage(page, "create job paint the fence");

        await until("the job to be made", async () => (await jobsOf(daemon)).length > 0, {
            timeoutMs: WAIT_MS,
            pollMs: POLL_MS,
        });
        await waitForAnswer(page, "echo: create job paint the fence");
        const [job] = await jobsOf(daemon);
        t.assert.match(job?.number ?? "", /^W-\d+$/);
        await page.evaluate(() => Object.assign(location, { hash: "#/" }));
        await page.waitForSelector(`main a[href='#/jobs/${job?.number}']`, { timeout: WAIT_MS });
    });

    it("stops an answer with no confirmation, names the queued message it dropped, and answers a new one", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, desk } = await startDesk("gated");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openDesk(page, port);
        await sendMessage(page, "first question");
        await page.waitForSelector(STOP, { timeout: WAIT_MS });
        await sendMessage(page, "second question");

        await page.click(STOP);

        await page.waitForSelector(DROPPED, { timeout: WAIT_MS });
        t.assert.deepEqual(await page.locator(DROPPED).allTextContents(), ["second question"]);
        t.assert.equal(await page.locator("dialog[open]").count(), 0);
        await pageUntil(page, "document.querySelector('main .desk .desk-stop') === null");
        daemon.releaseRuns();
        await sendMessage(page, "third question");
        await waitForAnswer(page, "echo: third question");
        t.assert.equal(
            (await answers(page)).some((text) => text.includes("second question")),
            false,
        );
        t.assert.equal(JSON.stringify(await entriesOf(daemon, desk)).includes("second question"), false);
    });

    it("reads the desk and the entries it missed again when the feed ends lagging", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, desk } = await startDesk("echo");
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openDesk(page, port);
        const deskReads = () => proxy.requests().filter((request) => request.url.includes("desk.get")).length;
        const before = deskReads();

        proxy.dropFeedEvents();
        await daemon.invoke("conversations.submit", {
            conversationId: desk,
            content: "missed",
            requestId: "missed-1",
            busyMode: "followUp",
        });
        proxy.forceFeedEnd("lagging");

        await waitForAnswer(page, "echo: missed");
        await until("the desk to be read again", async () => deskReads() > before, {
            timeoutMs: WAIT_MS,
            pollMs: POLL_MS,
        });
    });

    it("keeps showing the desk when an older read is refused after a newer one succeeded", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startDesk("echo");
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();
        const calls = trackOperations(page);
        const held = await holdNextRead(page, port, "desk.get", "The first read is refused.");

        await page.goto(pageUrl(port, "/ui/#/desk"));
        await held.isRead;
        proxy.forceFeedEnd("lagging");
        await page.waitForSelector(BOX, { timeout: WAIT_MS });
        held.release();
        await calls.settled();

        t.assert.equal(await page.locator("main .refusal").count(), 0);
        await sendMessage(page, "still here");
        await waitForAnswer(page, "echo: still here");
    });

    it("disables sending and Stop while the service can't be reached", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startDesk("gated");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openDesk(page, port);
        await sendMessage(page, "hold on");
        await page.waitForSelector(STOP, { timeout: WAIT_MS });

        daemon.kill9();
        await daemon.exited;

        await pageUntil(page, `document.querySelector(${JSON.stringify(BANNER)}) !== null`);
        t.assert.equal(await page.locator(SEND).isDisabled(), true);
        t.assert.equal(await page.locator(STOP).isDisabled(), true);
    });

    it("sends on Enter, starts a new line on Shift+Enter, and sends nothing for an empty box", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, desk } = await startDesk("echo");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        // Every message the page sends: the service would refuse an empty one and store nothing, so the request, not
        // what is stored, shows whether the page held it back.
        const submitted: string[] = [];
        page.on("request", (request) => {
            if (request.url().includes("/operations/conversations.submit")) submitted.push(request.postData() ?? "");
        });
        await openDesk(page, port);

        // Enter in the empty box sends nothing; only the one message below reaches the service.
        await page.focus(BOX);
        await page.keyboard.press("Enter");
        await page.keyboard.type("line one");
        await page.keyboard.press("Shift+Enter");
        await page.keyboard.type("line two");
        t.assert.equal(await page.inputValue(BOX), "line one\nline two");

        await page.keyboard.press("Enter");
        await pageUntil(page, `document.querySelector(${JSON.stringify(BOX)})?.value === ""`);
        await waitForAnswer(page, "line two");
        // What a team member sends from the page is stored as a steer entry, whose content is the message.
        const sentTexts = (await entriesOf(daemon, desk))
            .filter((entry) => entry.kind === "intern.steer")
            .map((entry) => (entry as Entry & { data: { content?: string } }).data.content);
        t.assert.deepEqual(sentTexts, ["line one\nline two"]);
        t.assert.equal(submitted.length, 1);
        t.assert.match(submitted[0] ?? "", /line one\\nline two/);
    });

    it("enables sending once the service answers again after the first desk read was unavailable (B-086, S-006 REQ-014)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startDesk("echo");
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();

        proxy.forceUnavailable("desk.get");
        await page.goto(pageUrl(port, "/ui/#/desk"));

        await page.waitForSelector("main .desk-send:not([disabled])", { timeout: WAIT_MS });
    });

    it("shows the newest message first, under the message box, in a window that scrolls", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startDesk("echo");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openDesk(page, port);
        const long = Array.from({ length: 15 }, (_, line) => `line ${line}`).join("\n");
        for (const name of ["first", "second", "third"]) {
            await sendMessage(page, `${name}\n${long}`);
            await waitForAnswer(page, `echo: ${name}`);
        }

        const texts = await page.locator(`${CHAT} .activity-own`).allTextContents();
        t.assert.deepEqual(
            texts.map((text) => ["first", "second", "third"].find((name) => text.includes(name))),
            ["third", "second", "first"],
        );
        const chat = page.locator(CHAT);
        t.assert.equal(await chat.evaluate((node) => node.scrollHeight > node.clientHeight), true);
        const boxTop = await page.locator(BOX).evaluate((node) => node.getBoundingClientRect().top);
        t.assert.equal(await chat.evaluate((node, top) => node.getBoundingClientRect().top > top, boxTop), true);
        t.assert.equal(await page.locator("main .desk details.activity").count(), 0);

        await chat.evaluate((node) => {
            node.scrollTop = node.scrollHeight;
        });
        await sendMessage(page, "fourth");
        await pageUntil(page, `document.querySelector(${JSON.stringify(CHAT)}).scrollTop === 0`);
    });

    it("clears the conversation after one confirmation, on the page, after a reload and for the front desk", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, desk } = await startDesk("echo");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openDesk(page, port);
        await sendMessage(page, "before");
        await waitForAnswer(page, "echo: before");
        const resets = async () => (await entriesOf(daemon, desk)).filter((entry) => entry.kind === "pi.reset").length;

        await page.click(CLEAR);
        await page.click("main .desk-clear-cancel");
        t.assert.equal(await page.locator("dialog[open]").count(), 0);
        t.assert.equal(await page.locator(`${CHAT} .activity-entry`).count(), 2);
        t.assert.equal(await resets(), 0);

        await page.click(CLEAR);
        await page.click("main .desk-clear-confirm");
        await pageUntil(page, `document.querySelector(${JSON.stringify(`${CHAT} .activity-entry`)}) === null`);
        await page.locator(CHAT).getByText("No messages yet.").waitFor({ timeout: WAIT_MS });
        t.assert.equal(await resets(), 1);
        t.assert.equal(JSON.stringify(await entriesOf(daemon, desk)).includes("echo: before"), true);

        await sendMessage(page, "after");
        await waitForAnswer(page, "echo: after");
        await page.reload();
        await waitForAnswer(page, "echo: after");
        t.assert.equal((await page.locator(CHAT).textContent())?.includes("before"), false);
    });

    it("offers no clearing while the front desk answers", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startDesk("gated");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openDesk(page, port);
        await sendMessage(page, "question");
        await page.waitForSelector(STOP, { timeout: WAIT_MS });

        t.assert.equal(await page.locator(CLEAR).isDisabled(), true);

        daemon.releaseRuns();
        await page.waitForSelector(`${CLEAR}:not([disabled])`, { timeout: WAIT_MS });
    });
});

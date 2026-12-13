import { describe, it } from "node:test";
import type { Locator, Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, type FakeScript, startDaemon } from "../support/daemon_process.ts";
import { HELPER_ROLE } from "../support/helper_role.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const TEST_TIMEOUT_MS = scaled(120_000);
// Half an hour from UTC and from most zones, so a time shown in the wrong zone has other minutes.
const TIME_ZONE = "Asia/Kolkata";
// A time that is only an ISO 8601 string; a message may quote one in its words.
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const ABSENT_CONVERSATION = "99999";

type Job = { id: string; number: string };
type Message = { role?: string; timestamp?: number; isError?: boolean; content?: { text?: string }[] };
type Entry = { id: string; kind: string; data: Message[] | null; at?: number };

async function startServer(script: FakeScript): Promise<{ daemon: DaemonProcess; port: number }> {
    const env = await createHermeticEnv({ helperRole: true });
    const daemon = startDaemon({ hermetic: env, script, turnEndRule: true, networkListener: true });
    await daemon.ready;
    return { daemon, port: await daemon.networkPort() };
}

async function leadOf(daemon: DaemonProcess, job: Job): Promise<string> {
    const detail = (await daemon.invoke("jobs.get", { job: job.id })) as { leadConversation?: string };
    if (detail.leadConversation === undefined) throw new Error(`job ${job.number} has no lead conversation`);
    return detail.leadConversation;
}

async function entriesOf(daemon: DaemonProcess, conversationId: string): Promise<Entry[]> {
    const page = (await daemon.invoke("conversations.entries", { conversationId, limit: 500 })) as {
        entries: Entry[];
    };
    return page.entries;
}

/** The tool results of a conversation, once it holds `count` of them. */
async function toolResultsOf(daemon: DaemonProcess, conversationId: string, count: number): Promise<Message[]> {
    return until(
        `${conversationId} to hold ${count} tool results`,
        async () => {
            const results = (await entriesOf(daemon, conversationId))
                .filter((entry) => entry.kind === "pi.tool-result")
                .flatMap((entry) => entry.data ?? []);
            if (results.length >= count) return results;
            return undefined;
        },
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
}

/** The clock time of an instant in the browser's zone, as a person reads it. */
const clockTime = (timestamp: number): string =>
    new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, hour: "numeric", minute: "2-digit" })
        .format(new Date(timestamp))
        .replace(/\s/g, " ");

/** The kinds of entry the page draws with a time of their own. Each tool result message is a box of its own. */
const TIMED_KINDS = [
    "pi.user",
    "pi.assistant",
    "pi.tool-result",
    "intern.steer",
    "intern.report",
    "intern.seat",
    "pi.reset",
];

/** The boxes an entry draws: one per message of a tool result, one otherwise; a conversation's first seat is undrawn. */
function boxCount(entry: Entry): number {
    if (entry.kind === "pi.tool-result") return entry.data?.length ?? 0;
    if (entry.kind === "intern.seat") return (entry.data as { previous?: unknown } | null)?.previous ? 1 : 0;
    return 1;
}

/** The times of the entries the page draws, from their `at`, in the browser's zone, each with how many boxes have it. */
async function shownTimes(daemon: DaemonProcess, conversationId: string): Promise<Map<string, number>> {
    const times = new Map<string, number>();
    for (const entry of (await entriesOf(daemon, conversationId)).filter((each) => TIMED_KINDS.includes(each.kind))) {
        const count = boxCount(entry);
        if (count === 0) continue;
        if (entry.at === undefined) throw new Error(`entry ${entry.id} of kind ${entry.kind} has no at`);
        const text = clockTime(entry.at);
        times.set(text, (times.get(text) ?? 0) + count);
    }
    return times;
}

/** Waits until the conversation holds an entry of each kind. */
async function waitForKinds(daemon: DaemonProcess, conversationId: string, kinds: string[]): Promise<void> {
    let missing = kinds;
    await until(
        () => `${conversationId} to hold an entry of each kind, missing ${missing.join(", ")}`,
        async () => {
            const held = new Set((await entriesOf(daemon, conversationId)).map((entry) => entry.kind));
            missing = kinds.filter((kind) => !held.has(kind));
            return missing.length === 0;
        },
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
}

async function openInZone(t: Parameters<typeof launchBrowser>[0], url: string): Promise<Page | undefined> {
    const browser = await launchBrowser(t, "chrome");
    if (browser === undefined) return undefined;
    const context = await browser.newContext({ timezoneId: TIME_ZONE, locale: "en-US" });
    const page = await context.newPage();
    await page.goto(url);
    return page;
}

const visibleText = (page: Page, text: string | RegExp, isExact = false): Locator =>
    page.getByText(text, { exact: isExact }).filter({ visible: true });

const normalized = (text: string | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();

type Call = { name: string; outcome: "succeeded" | "failed"; argument: string; result: string };

/** The tool call shows its name and outcome with arguments and result collapsed, and expanding shows them. */
async function expectCallCollapsedThenExpanded(
    t: { assert: { equal: (actual: unknown, expected: unknown, message?: string) => void } },
    page: Page,
    call: Call,
): Promise<void> {
    const outcome = visibleText(page, call.outcome, true);
    await outcome.first().waitFor({ timeout: WAIT_MS });
    t.assert.equal(await outcome.count(), 1, `one tool call ${call.outcome}`);
    t.assert.equal(await visibleText(page, call.name, true).count(), 1, `the name ${call.name} is shown once`);
    t.assert.equal(await visibleText(page, call.argument).count(), 0, "the arguments are collapsed");
    const resultShownBefore = await visibleText(page, call.result, true).count();

    await outcome.click();

    await visibleText(page, call.argument).first().waitFor({ timeout: WAIT_MS });
    t.assert.equal(await visibleText(page, call.result, true).count(), resultShownBefore + 1, "the result expands");
}

/** A visible activity time with the text; the Job page's worklog and history entries show local times too. */
const activityTime = (page: Page, text: string): Locator =>
    page.locator(".activity .activity-time").filter({ hasText: text, visible: true });

/** Each drawn entry's time shows in the browser's zone, and none of the page's times is an ISO string. */
async function expectTimes(
    t: { assert: { equal: (actual: unknown, expected: unknown, message?: string) => void } },
    page: Page,
    times: Map<string, number>,
): Promise<void> {
    for (const [text, count] of times) {
        await activityTime(page, text).first().waitFor({ timeout: WAIT_MS });
        t.assert.equal(await activityTime(page, text).count(), count, `${count} entries show ${text}`);
    }
    t.assert.equal(await visibleText(page, ISO_TIME).count(), 0, "no ISO time is shown");
}

describe("the activity's times and tool outcomes in chrome", () => {
    it("shows a succeeded tool call of a lead with its arguments and result collapsed, and the entries' times", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer("bash-sleep");
        const job = (await daemon.invoke("jobs.create", { text: "look into it" })) as Job;
        const lead = await leadOf(daemon, job);
        await toolResultsOf(daemon, lead, 1);
        const page = await openInZone(t, pageUrl(port, `/ui/#/jobs/${job.number}`));
        if (page === undefined) return;

        await expectCallCollapsedThenExpanded(t, page, {
            name: "bash",
            outcome: "succeeded",
            argument: '"command": "sleep 1"',
            result: "ran: sleep 1",
        });

        await expectTimes(t, page, await shownTimes(daemon, lead));
    });

    it("shows a failed tool call of a lead and a succeeded one of the front desk, with the entries' times", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer("desk-steer");
        const job = (await daemon.invoke("jobs.create", { text: "look into it" })) as Job;
        const lead = await leadOf(daemon, job);
        // A lead has no `send_to_conversation`, so its call fails; the front desk's call to the lead succeeds.
        await daemon.invoke("conversations.submit", {
            conversationId: lead,
            content: `steer ${ABSENT_CONVERSATION}`,
            requestId: "fail-a-tool",
        });
        const [failed] = await toolResultsOf(daemon, lead, 1);
        const { conversationId: desk } = (await daemon.invoke("desk.get", {})) as { conversationId: string };
        await daemon.invoke("conversations.submit", {
            conversationId: desk,
            content: `steer ${lead}`,
            requestId: "steer-the-lead",
        });
        const [steered] = await toolResultsOf(daemon, desk, 1);
        await toolResultsOf(daemon, lead, 1);
        await daemon.invoke("conversations.seat", { conversationId: lead, role: HELPER_ROLE });
        await daemon.invoke("conversations.reset", { conversationId: lead });
        await waitForKinds(daemon, lead, ["intern.steer", "intern.seat", "pi.reset"]);
        const leadPage = await openInZone(t, pageUrl(port, `/ui/#/jobs/${job.number}`));
        if (leadPage === undefined) return;

        await expectCallCollapsedThenExpanded(t, leadPage, {
            name: "send_to_conversation",
            outcome: "failed",
            argument: `"conversationId": "${ABSENT_CONVERSATION}"`,
            result: normalized(failed?.content?.[0]?.text),
        });
        await expectTimes(t, leadPage, await shownTimes(daemon, lead));

        const deskPage = await openInZone(t, pageUrl(port, "/ui/#/desk"));
        if (deskPage === undefined) return;
        await expectCallCollapsedThenExpanded(t, deskPage, {
            name: "send_to_conversation",
            outcome: "succeeded",
            argument: `"conversationId": "${lead}"`,
            result: normalized(steered?.content?.[0]?.text),
        });
        await expectTimes(t, deskPage, await shownTimes(daemon, desk));
    });
});

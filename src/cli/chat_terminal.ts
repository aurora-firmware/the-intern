/**
 * `bob chat` on a terminal (S-005 REQ-009). It opens the front desk, prints the recent history and a prompt, submits
 * each typed line as a follow-up and prints the answers as the conversation feed brings them, an answer still being
 * written as it grows (chat_screen.ts). A daemon that goes away is waited for, with typed lines kept. Ctrl-C aborts the
 * current turn and names the lines the abort dropped, also while Ctrl-D waits; Ctrl-D leaves once every submitted line
 * is answered, or says which are not when the daemon goes away. Imports the client library types only, never the
 * daemon.
 */
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Writable } from "node:stream";
import type { Client } from "../client/client.ts";
import {
    createNoticeWatcher,
    type DeskNotice,
    historyBound,
    placeNotices,
    rebuildNotices,
} from "../client/desk_notices.ts";
import { assistantText, createChatScreen, partialAnswer, requestFailures, responseTimestamps } from "./chat_screen.ts";
import type { CommandIo } from "./command_line.ts";
import { EXIT_CODES } from "./command_line.ts";
import { type AttributedEntryLike, createEntryTracker, followFeed, outageNoticeFor } from "./feed_follower.ts";
import { conversationEntryLine } from "./feed_text.ts";
import { noticeLines } from "./job_text.ts";
import { writeError, writeJson, writeLine } from "./output.ts";
import { patientClient } from "./patient_client.ts";
import { flat } from "./terminal_text.ts";

const PROMPT = "> ";
const HISTORY_LINES = 10;
const ENTRY_PAGE_SIZE = 500;
// The most a single submissions.wait lasts (S-002 REQ-012); an unsettled submission is waited on again.
const WAIT_MS = 300_000;

export type TerminalChatOptions = { reset: boolean; json: boolean };

/** A transcript entry; `at` is when it was written, in milliseconds, absent when the entry holds no time. */
type HistoryEntry = AttributedEntryLike & { at?: number };
type EntryPage = { entries: HistoryEntry[]; next?: string };
type SubmitAnswer = { submissionId: string } | { held: true };
type SentLine = { submissionId: string; line: string };
/** What the chat knows of a transcript entry: its kind, and the text of a typed line. */
type SeenEntry = { kind: string; content?: string };
/** A typed line; its request id is fixed when it is typed, so every attempt to submit it is the same submission. */
type TypedLine = { line: string; requestId: string };

/** One history entry as text: a typed line is `intern.steer` (who sent it, and the text), the rest reads as in a feed. */
function historyText(entry: AttributedEntryLike): string | undefined {
    if (entry.kind !== "intern.steer") return conversationEntryLine(entry);
    const { content } = entry.data as { content?: unknown };
    return typeof content === "string" ? `input: ${flat(content)}` : undefined;
}

async function readHistory(client: Client, conversationId: string, io: CommandIo, json: boolean) {
    const entries: HistoryEntry[] = [];
    let after: string | undefined;
    do {
        const page = (await client.invoke("conversations.entries", {
            conversationId,
            limit: ENTRY_PAGE_SIZE,
            ...(after !== undefined && { after }),
        })) as EntryPage;
        if (json) writeJson(io, page);
        entries.push(...page.entries);
        after = page.next;
    } while (after !== undefined);
    return entries;
}

/** A failure the follower recovers from by subscribing again: the daemon is gone, or starting or stopping. */
function isReconnectable(error: unknown): boolean {
    return outageNoticeFor(error) !== undefined;
}

async function waitUntilSettled(client: Client, submissionId: string): Promise<void> {
    for (;;) {
        const { state } = (await client.invoke("submissions.wait", { submissionId, timeoutMs: WAIT_MS })) as {
            state: string;
        };
        if (state === "done" || state === "unanswered") return;
    }
}

function seenEntry(entry: AttributedEntryLike): SeenEntry {
    const { content } = (entry.data ?? {}) as { content?: unknown };
    return {
        kind: entry.kind as string,
        ...(entry.kind === "intern.steer" && typeof content === "string" && { content }),
    };
}

/** Whether an answer follows the newest typed line with this text in the transcript read so far. */
function isAnsweredLater(seen: readonly SeenEntry[], line: string): boolean {
    const steer = seen.findLastIndex((entry) => entry.kind === "intern.steer" && entry.content === line);
    return steer >= 0 && seen.slice(steer + 1).some((entry) => entry.kind === "pi.assistant");
}

type ModelStatus = {
    noDefaultModel: { message: string } | null;
    defaultModel?: { model: string } | null;
    modelErrors?: { model: string; kind: string }[];
};

// The model the role names, or pi agent's default, when the daemon reports it as unknown.
async function unknownModelOf(client: Client, role: string, status: ModelStatus): Promise<string | undefined> {
    const unknown = (status.modelErrors ?? []).filter(({ kind }) => kind === "unknown").map(({ model }) => model);
    if (unknown.length === 0) return undefined;
    const { roles } = (await client.invoke("roles.list")) as { roles: { name: string; model?: string }[] };
    const model = roles.find(({ name }) => name === role)?.model ?? status.defaultModel?.model;
    return model !== undefined && unknown.includes(model) ? model : undefined;
}

/**
 * Why a front desk seated with the role has no model: the unknown model it waits for, or the daemon's notice for a
 * missing default model. Undefined when the daemon reports neither, as when a model has just come.
 */
export async function noModelNotice(client: Client, role: string): Promise<string | undefined> {
    const status = (await client.invoke("daemon.status")) as ModelStatus;
    const unknownModel = await unknownModelOf(client, role, status);
    if (unknownModel === undefined) return status.noDefaultModel?.message;
    return (
        `The Intern doesn't know the model ${flat(unknownModel)}, so the front desk has no model. ` +
        "The lines wait in the front desk and are answered once it has one."
    );
}

export async function runTerminalChat(
    connect: () => Client,
    io: CommandIo,
    options: TerminalChatOptions,
): Promise<number> {
    const { json } = options;
    const client = connect();
    // A daemon that is absent at the start ends the command (S-005 AC-002.2); one that is starting or stopping, or lost
    // later, is waited for (REQ-015).
    const starting = patientClient(client, { onNotice: (text) => writeError(io, text), isAbsentFatalAtStart: true });
    const desk = (await starting.invoke("desk.get")) as {
        conversationId: string;
        seat?: { model: string | null; role: string };
    };
    const { conversationId } = desk;
    if (json) writeJson(io, desk);
    if (options.reset) await starting.invoke("conversations.reset", { conversationId });

    const tracker = createEntryTracker(conversationId);
    // Its calls go through the patient client made below, which waits out an outage.
    const watcher = createNoticeWatcher((name, input) => patient.invoke(name, input));
    const history = await readHistory(starting, conversationId, io, json);
    for (const entry of history) tracker.markPrinted(entry.id);
    if (desk.seat?.model === null) {
        const notice = await noModelNotice(starting, desk.seat.role);
        if (notice !== undefined) writeError(io, notice);
    }
    if (!json) {
        // The whole transcript was read, so its start is shown and every front desk job's notices are rebuilt.
        const rebuilt = await rebuildNotices(
            (name, input) => starting.invoke(name, input),
            historyBound(history, true),
        );
        watcher.markShown(rebuilt);
        const placed = placeNotices(history, rebuilt);
        const lines = placed
            .flatMap((item) => ("entry" in item ? (historyText(item.entry) ?? []) : noticeLines(item.notice)))
            .flatMap((l) => l.split("\n"));
        for (const line of lines.slice(-HISTORY_LINES)) writeLine(io, line);
    }

    const lines = createInterface({
        input: io.stdin,
        output: json ? io.stderr : io.stdout,
        terminal: true,
        prompt: PROMPT,
    });
    const outcome = Promise.withResolvers<number>();
    const stop = new AbortController();
    // Aborted by Ctrl-D: from then on a call that meets an outage gives up, so a gone daemon doesn't trap the team member.
    const leaving = new AbortController();
    const sent: SentLine[] = [];
    // The transcript entries the chat has read, in order: a line settled `no_model` is answered once an answer follows it.
    const seen: SeenEntry[] = history.map(seenEntry);
    // Lines typed and not yet admitted by the service, in the order they were typed.
    const unadmitted: TypedLine[] = [];
    // One notice per outage, whether the feed or a call meets it first.
    let lastNotice: string | undefined;
    // Ctrl-D closes the interface while submitted lines are still being answered; a closed interface refuses a prompt.
    let isInputClosed = false;
    const screen = createChatScreen({
        output: (json ? io.stderr : io.stdout) as Writable & { columns?: number },
        lines,
        prompt: PROMPT,
        isOpen: () => !isInputClosed,
    });
    // The line editor takes Enter after this listener, so the screen can take the answer's tail off the prompt first.
    io.stdin.prependListener("keypress", (_character: unknown, key?: { name?: string }) => {
        if (key?.name === "return" || key?.name === "enter") screen.beforeSubmit();
    });
    // A notice or a message of the command's own goes on a line of its own, not in the middle of an answer or a typed line.
    const warn = (text: string) => screen.notice(() => writeError(io, text));
    const notify = (text: string) => {
        if (text === lastNotice) return;
        lastNotice = text;
        warn(text);
    };
    const patient = patientClient(client, {
        onNotice: notify,
        onRecovered: () => {
            lastNotice = undefined;
        },
        signal: leaving.signal,
    });
    // Everything that talks to the service runs one step at a time, in the order the keys came.
    let steps: Promise<void> = Promise.resolve();
    const enqueue = (step: () => Promise<void>) => {
        steps = steps.then(step).catch(outcome.reject);
    };

    const showPrompt = (shouldKeepCursor = false) => {
        if (!isInputClosed) lines.prompt(shouldKeepCursor);
    };

    let tail: Promise<void> = Promise.resolve();
    let isCatchUpQueued = false;
    let feedClient: Client | undefined;

    async function printMissed(from: Client): Promise<void> {
        isCatchUpQueued = false;
        let missed: AttributedEntryLike[];
        try {
            missed = await tracker.catchUp(from);
        } catch (error) {
            // The daemon went away mid-read; the follower's next snapshot catches up again.
            if (isReconnectable(error)) return;
            throw error;
        }
        seen.push(...missed.map(seenEntry));
        // With --json the feed's own JSON is the output; the entries are read only to know which lines are answered.
        if (json) return;
        const shown = missed.filter((entry) => entry.kind === "pi.assistant" || entry.kind === "intern.notice");
        const saysNothing = (entry: AttributedEntryLike) =>
            entry.kind === "pi.assistant" && assistantText(entry) === "" && requestFailures(entry).length === 0;
        if (shown.every(saysNothing)) return;
        for (const entry of shown) {
            if (entry.kind === "intern.notice") screen.notice(() => writeLine(io, conversationEntryLine(entry) ?? ""));
            else {
                screen.showAnswer(assistantText(entry), responseTimestamps(entry));
                for (const failure of requestFailures(entry)) warn(failure);
            }
        }
    }

    /** Shows the response in flight, in order with the answers printed from the entries. */
    function showLive(live: unknown): Promise<void> {
        const partial = partialAnswer(live);
        if (partial === undefined) return tail;
        tail = tail.then(() => screen.showPartial(partial.text, partial.timestamp)).catch(outcome.reject);
        return tail;
    }

    function catchUp(from: Client | undefined = feedClient): Promise<void> {
        if (from === undefined || isCatchUpQueued) return tail;
        isCatchUpQueued = true;
        tail = tail.then(() => printMissed(from)).catch(outcome.reject);
        return tail;
    }

    const feed = followFeed({
        connect,
        scope: { scope: "conversation", conversationId },
        signal: stop.signal,
        onNotice: notify,
        async onSnapshot(snapshot, from) {
            lastNotice = undefined;
            feedClient = from;
            if (json) {
                writeJson(io, snapshot);
                await catchUp(from);
                return;
            }
            await catchUp(from);
            await showLive((snapshot as { live?: unknown }).live);
        },
        async onDelta(delta) {
            if (json) {
                writeJson(io, delta);
                await catchUp();
                return;
            }
            await showLive((delta as { view?: { live?: unknown } }).view?.live);
            await catchUp();
        },
    });
    feed.catch(outcome.reject);

    /** Prints each notice above the prompt, in order with the entries printed from the feed. */
    function showNotices(found: readonly DeskNotice[]): void {
        const lines = found.flatMap(noticeLines);
        if (lines.length === 0) return;
        const write = () => {
            for (const line of lines) writeLine(io, line);
        };
        tail = tail.then(() => screen.notice(write)).catch(outcome.reject);
    }

    // The instance feed brings the front desk's job notices. Its outages are reported by the conversation feed.
    let isWatching = false;
    const noticeFeed = json
        ? Promise.resolve()
        : followFeed({
              connect,
              scope: { scope: "instance" },
              signal: stop.signal,
              onNotice: () => {},
              async onSnapshot() {
                  // The instance feed doesn't replay what happened while it was down: a later snapshot catches up.
                  if (isWatching) {
                      showNotices(await watcher.catchUp());
                      return;
                  }
                  isWatching = true;
                  await watcher.start();
              },
              async onDelta(delta) {
                  if (isWatching) showNotices(await watcher.delta(delta));
              },
          });
    noticeFeed.catch(outcome.reject);

    /** Submits the line, waiting out an outage; after Ctrl-D it tries once more and then leaves the line unadmitted. */
    async function submitLine(typed: TypedLine): Promise<void> {
        let answer: SubmitAnswer;
        try {
            answer = (await patient.invoke("conversations.submit", {
                conversationId,
                content: typed.line,
                requestId: typed.requestId,
                busyMode: "followUp",
            })) as SubmitAnswer;
        } catch (error) {
            if (isReconnectable(error)) return;
            throw error;
        }
        unadmitted.splice(unadmitted.indexOf(typed), 1);
        if ("held" in answer) warn(`The front desk held the line until it continues: ${typed.line}`);
        else sent.push({ submissionId: answer.submissionId, line: typed.line });
    }

    /** Stops the turn, then names each submitted line the abort left unanswered. */
    async function abortTurn(): Promise<void> {
        try {
            await patient.invoke("conversations.abort", { conversationId });
            for (const entry of [...sent]) {
                const { state, reason } = (await patient.invoke("submissions.get", {
                    submissionId: entry.submissionId,
                })) as { state: string; reason?: string };
                // A line settled `no_model` keeps that state after the model answers it from the transcript.
                const isAnswered = reason === "no_model" && isAnsweredLater(seen, entry.line);
                if (state === "unanswered" && !isAnswered) warn(`Dropped, not answered: ${entry.line}`);
                if (state === "unanswered" || state === "done") sent.splice(sent.indexOf(entry), 1);
            }
        } catch (error) {
            if (!isReconnectable(error)) throw error;
            // Only Ctrl-D makes a call give up on an outage; the abort that was asked for isn't done.
            warn("The Intern went away before the turn was stopped; it may still be running");
            return;
        }
        // The abort leaves the typed line as it is, and the cursor where it was in it.
        showPrompt(true);
    }

    /** Names each submitted line that has no answer because the daemon went away while Ctrl-D waited for it. */
    function reportLostAnswers(settled: ReadonlySet<string>): void {
        for (const { submissionId, line } of sent.splice(0)) {
            if (!settled.has(submissionId)) warn(`The Intern went away; not answered: ${line}`);
        }
    }

    /** Waits for the answers to the submitted lines; a daemon that goes away after Ctrl-D ends the wait, said so. */
    async function waitForAnswers(): Promise<void> {
        const settled = new Set<string>();
        try {
            for (const { submissionId } of [...sent]) {
                await waitUntilSettled(patient, submissionId);
                settled.add(submissionId);
            }
        } catch (error) {
            if (!isReconnectable(error)) throw error;
            reportLostAnswers(settled);
        }
    }

    // Once Ctrl-D has closed the interface it no longer reads Ctrl-C, so the signal reaches the process: it stops the turn.
    // The wait ends as soon as the abort drops the lines, so the abort is waited for before leaving: it is still naming
    // them.
    let interruption: Promise<void> = Promise.resolve();
    const interruptWait = () => {
        interruption = interruption.then(abortTurn).catch(outcome.reject);
    };

    async function leave(): Promise<void> {
        process.on("SIGINT", interruptWait);
        try {
            await waitForAnswers();
        } finally {
            process.off("SIGINT", interruptWait);
        }
        await interruption;
        if (!json) await catchUp(client);
        stop.abort();
        await feed;
        await noticeFeed;
        await tail;
        screen.settle();
        for (const { line } of unadmitted) warn(`Not sent, the front desk was unreachable: ${line}`);
        outcome.resolve(EXIT_CODES.ok);
    }

    lines.on("line", (line) => {
        if (line.trim() !== "") {
            const typed = { line, requestId: randomUUID() };
            unadmitted.push(typed);
            enqueue(() => submitLine(typed));
        }
        screen.afterSubmit();
    });
    lines.on("SIGINT", () => enqueue(abortTurn));
    lines.on("close", () => {
        isInputClosed = true;
        screen.closed();
        leaving.abort();
        enqueue(leave);
    });
    lines.prompt();
    return outcome.promise;
}

/**
 * `bob chat` (S-005 REQ-010). Without a terminal it reads lines from standard input, submits each to the front desk
 * in turn, waits for the submission to settle and prints the answer: no prompt, no history, no colour. A front desk
 * with no model has every line submitted without waiting, the notice once on standard error, and exit 1. A line that
 * isn't answered because the front desk's model is unknown has its notice on standard error. A daemon that goes away
 * while it runs is waited for. The notices of the front desk's jobs that reach Blocked or Done while it runs go to
 * standard error. Imports the client library types only, never the daemon.
 */
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { type Client, createClient } from "../client/client.ts";
import { createNoticeWatcher } from "../client/desk_notices.ts";
import { nodeTransport } from "../client/node_transport.ts";
import { assistantText, requestFailures } from "./chat_screen.ts";
import { noModelNotice, runTerminalChat } from "./chat_terminal.ts";
import type { CommandIo, CommandSpec } from "./command_line.ts";
import { EXIT_CODES } from "./command_line.ts";
import { socketPathFor, withClient } from "./connection.ts";
import { followFeed, pause } from "./feed_follower.ts";
import { conversationEntryLine } from "./feed_text.ts";
import { noticeLines } from "./job_text.ts";
import { writeError, writeJson, writeLine } from "./output.ts";
import { patientClient } from "./patient_client.ts";
import { flat } from "./terminal_text.ts";

// The most a single submissions.wait lasts (S-002 REQ-012); an unsettled submission is waited on again.
const WAIT_MS = 300_000;
const ENTRY_PAGE_SIZE = 500;
const NOTICE_RETRY_MS = 200;
const NOTICE_ATTEMPTS = 25;

type Entry = { kind: string; data: unknown };
type EntryPage = { entries: Entry[]; next?: string };
type SubmitAnswer = { submissionId: string } | { held: true };

/** Where the entries read before a submission end: the cursor of their last page and how many that page holds. */
type EntriesMark = { after?: string; skip: number };

async function markEnd(client: Client, conversationId: string): Promise<EntriesMark> {
    let mark: EntriesMark = { skip: 0 };
    let after: string | undefined;
    do {
        const page = (await client.invoke("conversations.entries", {
            conversationId,
            limit: ENTRY_PAGE_SIZE,
            ...(after !== undefined && { after }),
        })) as EntryPage;
        mark = { ...(after !== undefined && { after }), skip: page.entries.length };
        after = page.next;
    } while (after !== undefined);
    return mark;
}

/** Reads the pages from the mark on; each is passed to `onPage` as the service gave it. */
async function readSince(
    client: Client,
    conversationId: string,
    mark: EntriesMark,
    onPage: (page: EntryPage) => void,
): Promise<Entry[]> {
    const entries: Entry[] = [];
    let after = mark.after;
    do {
        const page = (await client.invoke("conversations.entries", {
            conversationId,
            limit: ENTRY_PAGE_SIZE,
            ...(after !== undefined && { after }),
        })) as EntryPage;
        onPage(page);
        entries.push(...page.entries);
        after = page.next;
    } while (after !== undefined);
    return entries.slice(mark.skip);
}

type Settlement = { state: string; reason?: string };

async function waitUntilSettled(client: Client, submissionId: string): Promise<Settlement> {
    for (;;) {
        const answer = (await client.invoke("submissions.wait", { submissionId, timeoutMs: WAIT_MS })) as Settlement;
        if (answer.state === "done" || answer.state === "unanswered") return answer;
    }
}

const FALLBACK_NO_MODEL_NOTICE =
    "There is no default model: pi agent's settings name none. The lines wait in the front desk and are answered once a model is available.";

const unansweredText = (model: string): string =>
    `The Intern doesn't know the model ${flat(model)}, so the message was not answered. ` +
    "Move the front desk to another model and send the message again.";

/**
 * Returns the text that says why a line got no answer for want of a model, never an empty one. The daemon writes its
 * notice just after it settles the submission, so this waits for it, within a bound, and then says it itself. A front
 * desk that has no model by now waits instead of failing.
 */
async function noModelTexts(client: Client, conversationId: string, mark: EntriesMark): Promise<string[]> {
    for (let attempt = 1; ; attempt++) {
        const entries = await readSince(client, conversationId, mark, () => {});
        const notices = entries.filter(({ kind }) => kind === "intern.notice");
        if (notices.length > 0) return notices.map((notice) => conversationEntryLine(notice) ?? "");
        const { seat } = (await client.invoke("desk.get")) as { seat: { model: string | null; role: string } };
        if (seat.model === null) return [(await noModelNotice(client, seat.role)) ?? FALLBACK_NO_MODEL_NOTICE];
        if (attempt === NOTICE_ATTEMPTS) return [unansweredText(seat.model)];
        await pause(NOTICE_RETRY_MS, new AbortController().signal);
    }
}

/** Submits one line to the front desk and prints its answer; returns false when the service held the line. */
async function exchange(client: Client, io: CommandIo, conversationId: string, line: string, json: boolean) {
    const mark = await markEnd(client, conversationId);
    const answer = (await client.invoke("conversations.submit", {
        conversationId,
        content: line,
        requestId: randomUUID(),
        busyMode: "followUp",
    })) as SubmitAnswer;
    if ("held" in answer) {
        writeError(io, `The front desk held the line until it continues: ${line}`);
        return false;
    }
    const { reason } = await waitUntilSettled(client, answer.submissionId);
    if (reason === "no_model") {
        for (const line of await noModelTexts(client, conversationId, mark)) writeError(io, line);
    }
    const entries = await readSince(client, conversationId, mark, (page) => {
        if (json) writeJson(io, page);
    });
    if (json) return true;
    for (const entry of entries.filter(({ kind }) => kind === "pi.assistant")) {
        const text = assistantText(entry);
        const failures = requestFailures(entry);
        // A failed request that wrote nothing has no answer to print.
        if (text !== "" || failures.length === 0) writeLine(io, text);
        for (const failure of failures) writeError(io, failure);
    }
    return true;
}

/** Submits every line without waiting for an answer: each waits in the front desk until a model is available. */
async function submitWithoutModel(
    client: Client,
    io: CommandIo,
    { conversationId, role }: { conversationId: string; role: string },
): Promise<number> {
    const lines = createInterface({ input: io.stdin, crlfDelay: Number.POSITIVE_INFINITY });
    for await (const line of lines) {
        if (line.trim() === "") continue;
        await client.invoke("conversations.submit", {
            conversationId,
            content: line,
            requestId: randomUUID(),
            busyMode: "followUp",
        });
    }
    writeError(io, (await noModelNotice(client, role)) ?? FALLBACK_NO_MODEL_NOTICE);
    return EXIT_CODES.refused;
}

/**
 * Writes the notices of the front desk's jobs that reach Blocked or Done to standard error while the command runs
 * (ADR-016 decision 6); none is rebuilt at start. Resolves once the watcher has its baselines; `stop` ends the feed.
 */
async function followNotices(connect: () => Client, patient: Client, io: CommandIo): Promise<() => void> {
    const watcher = createNoticeWatcher((name, input) => patient.invoke(name, input));
    const stop = new AbortController();
    let isWatching = false;
    const show = (notices: Awaited<ReturnType<typeof watcher.catchUp>>) => {
        for (const line of notices.flatMap(noticeLines)) writeError(io, line);
    };
    const started = Promise.withResolvers<void>();
    followFeed({
        connect,
        scope: { scope: "instance" },
        signal: stop.signal,
        // The patient client reports the daemon's outages.
        onNotice: () => {},
        async onSnapshot() {
            // The instance feed doesn't replay what happened while it was down: a later snapshot catches up.
            if (isWatching) {
                show(await watcher.catchUp());
                return;
            }
            await watcher.start();
            isWatching = true;
            started.resolve();
        },
        async onDelta(delta) {
            if (isWatching) show(await watcher.delta(delta));
        },
    }).catch((error) => {
        started.reject(error);
        if (isWatching) writeError(io, `The notices of the front desk's jobs stopped: ${String(error)}`);
    });
    await started.promise;
    return () => stop.abort();
}

export async function runPipedChat(
    client: Client,
    io: CommandIo,
    json: boolean,
    reset = false,
    connect?: () => Client,
): Promise<number> {
    // A daemon that is absent at the start ends the command (S-005 AC-002.2); one that is starting or stopping, or lost
    // later, is waited for (REQ-015).
    const patient = patientClient(client, { onNotice: (text) => writeError(io, text), isAbsentFatalAtStart: true });
    const { conversationId, seat } = (await patient.invoke("desk.get")) as {
        conversationId: string;
        seat?: { model: string | null; role: string };
    };
    if (reset) await patient.invoke("conversations.reset", { conversationId });
    if (seat?.model === null) return submitWithoutModel(patient, io, { conversationId, role: seat.role });
    const stopNotices = connect === undefined ? () => {} : await followNotices(connect, patient, io);
    try {
        const lines = createInterface({ input: io.stdin, crlfDelay: Number.POSITIVE_INFINITY });
        for await (const line of lines) {
            if (line.trim() === "") continue;
            if (!(await exchange(patient, io, conversationId, line, json))) return EXIT_CODES.refused;
        }
        return EXIT_CODES.ok;
    } finally {
        stopNotices();
    }
}

export const chatCommand: CommandSpec = {
    verb: "chat",
    summary: "Talk to the front desk.",
    positionals: [],
    options: { reset: { type: "boolean", description: "Empty the front desk's next context before chatting." } },
    isData: true,
    callsService: true,
    run: (input) => {
        const reset = input.options.reset === true;
        // A terminal is standard input and output together (S-005 Definitions); redirected output takes the piped path.
        if (input.io.isStdinTerminal && input.io.isStdoutTerminal) {
            const connect = () => createClient(nodeTransport({ socketPath: socketPathFor(input) }));
            return withClient(input, () => runTerminalChat(connect, input.io, { reset, json: input.json }));
        }
        const connect = () => createClient(nodeTransport({ socketPath: socketPathFor(input) }));
        return withClient(input, (client) => runPipedChat(client, input.io, input.json, reset, connect));
    },
};

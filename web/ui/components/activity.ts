/**
 * The live activity of a conversation (S-006 REQ-005): its stored entries, then what the conversation stream adds. A
 * section follows one conversation, and `JobActivity` holds one section for the lead of a job and for every
 * conversation it invokes, recursively. It reads as a chat: what an agent is told sits on the right, what it answers on
 * the left drawn as Markdown, each tool call one line with its name, a preview of its arguments and how it ended, which
 * opens to its full arguments and result, and the rest as short lines between them. A tab asks the worker to follow a
 * conversation before it reads (ADR-007 decision 3), merges entries by id and catches up after a new stream (decision
 * 4).
 */
import { type ComponentChild, createContext, h } from "preact";
import { useContext, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ClientError, UnreachableError } from "../client/client.ts";
import { type DeskNotice, placeNotices } from "../client/desk_notices.ts";
import { type FeedConnection, type FeedEvent, pageClient } from "../feed_connection.ts";
import {
    type ActivityEntry,
    type ActivitySnapshot,
    catchUp,
    collapseOutput,
    type EntriesPage,
    type EntriesRead,
    heldNotice,
    mergeEntries,
    requestFailure,
    seatRole,
    sinceReset,
    skillChangeWords,
    toolPreview,
} from "../model/activity.ts";
import { timeText } from "../model/time_text.ts";
import { JobAnswer } from "./job_answer.ts";
import { Markdown } from "./markdown.ts";

/** What a conversation's feed state says: whether a run is going on, and the answer being written. */
export type FeedState = { busy: boolean; live: unknown };
/** What to draw in a conversation's section besides its entries; the Job page passes it, the Front desk doesn't. */
export type Controls = (conversationId: string, state: FeedState, entries: readonly ActivityEntry[]) => ComponentChild;

type Part = { type?: string; text?: string; id?: string; name?: string; arguments?: unknown };
type Message = {
    content?: unknown;
    toolName?: string;
    toolCallId?: string;
    isError?: boolean;
    stopReason?: string;
    errorMessage?: string;
};
type Delta = {
    type: string;
    conversationId?: string;
    entries?: ActivityEntry[];
    view?: { live: unknown; busy: boolean };
};

const FIRST_PAGE: EntriesRead = { order: "descending", limit: 200 };
export const NO_ROLE = "agent";
const TEXT_STYLE = "margin: 0; overflow-wrap: anywhere; white-space: pre-wrap;";
const LIST_STYLE = "display: flex; flex-direction: column; gap: 0.75rem; margin: 0; padding: 0; list-style: none;";
const BYTES_PER_KIB = 1024;
/**
 * The level of the heading the activity sits under, so a message's `#` draws one level below it: the Job page's h3
 * "Activity" by default, the page's h2 on the Front desk page.
 */
const HeadingLevel = createContext(3);

const listeners = new WeakMap<FeedConnection, Set<(event: FeedEvent) => void>>();

/** A feed connection has no way to remove a listener, so each gets one that passes events to the mounted sections. */
export const listen = (feed: FeedConnection, listener: (event: FeedEvent) => void): (() => void) => {
    let held = listeners.get(feed);
    if (held === undefined) {
        const set = new Set<(event: FeedEvent) => void>();
        held = set;
        listeners.set(feed, set);
        feed.onEvent((event) => {
            for (const each of [...set]) each(event);
        });
    }
    held.add(listener);
    return () => void held.delete(listener);
};

/** A refusal or failure worth telling the team member; a service that can't be reached shows the banner instead. */
export const failureText = (error: unknown): string | undefined => {
    if (error instanceof UnreachableError || (error instanceof ClientError && error.code === "unavailable")) {
        return undefined;
    }
    return error instanceof Error ? error.message : String(error);
};

const messagesOf = (data: unknown): Message[] => (Array.isArray(data) ? (data as Message[]) : []);
const partsOf = (message: Message): Part[] =>
    typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : Array.isArray(message.content)
          ? (message.content as Part[])
          : [];
const textOf = (message: Message): string =>
    partsOf(message)
        .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
        .join("\n");

/** Long output shows its first lines and a button for the rest; the full text enters the DOM only when expanded. */
/** Text the service supplies as it stands, such as a role's name: the vocabulary search leaves it out. */
const verbatim = (text: string) => h("span", { "data-verbatim": "" }, text);

/** Output as it stands, in a monospace block, or with `isMarkdown` an agent's prose drawn as Markdown. */
const Output = ({ text, isMarkdown = false }: { text: string; isMarkdown?: boolean }) => {
    const headingLevel = useContext(HeadingLevel);
    const [isExpanded, setExpanded] = useState(false);
    const { isCollapsed, shown } = collapseOutput(text);
    const draw = (each: string, isShort: boolean) =>
        isMarkdown
            ? h(Markdown, {
                  text: each,
                  className: isShort ? "prose output-collapsed" : "prose",
                  breaks: true,
                  headingLevel,
              })
            : h(
                  "pre",
                  { class: isShort ? "output output-collapsed" : "output", style: TEXT_STYLE, "data-verbatim": "" },
                  each,
              );
    if (!isCollapsed || isExpanded) return draw(text, false);
    const kib = Math.ceil(new TextEncoder().encode(text).length / BYTES_PER_KIB);
    return [
        draw(shown, true),
        h(
            "button",
            { type: "button", class: "output-more", onClick: () => setExpanded(true) },
            `Show more (${kib} KiB in all)`,
        ),
    ];
};

/**
 * What one entry draws. A `message` is a chat bubble, on the right when the agent is told something (`isOwn`), on the
 * left when it answers; an `event` is a short line between them, such as a seat change or a compaction.
 */
type Box = {
    kind: string;
    label: ComponentChild;
    body: ComponentChild[];
    at?: number;
    shape: "message" | "event";
    isOwn?: boolean;
};

let cachedDay = "";
const cachedTimes = new Map<number, string>();

/**
 * `timeText` builds date formatters on each call, which adds up over the thousands of entries of a long conversation.
 * A time's text only changes with the day, so each is formatted once per day.
 */
const entryTimeText = (at: number): string => {
    const now = new Date();
    const day = now.toDateString();
    if (day !== cachedDay) {
        cachedDay = day;
        cachedTimes.clear();
    }
    let text = cachedTimes.get(at);
    if (text === undefined) {
        text = timeText(new Date(at).toISOString(), now);
        cachedTimes.set(at, text);
    }
    return text;
};

type ToolResult = { message: Message; entry: ActivityEntry };

/**
 * The tool calls the entries hold and the result of each, read once for all the entries. A result whose call is
 * shown draws inside that call, and the call's line shows how and when it ended.
 */
type ToolIndex = { calls: ReadonlySet<string>; results: ReadonlyMap<string, ToolResult> };

const toolIndexOf = (entries: readonly ActivityEntry[]): ToolIndex => {
    const calls = new Set<string>();
    const results = new Map<string, ToolResult>();
    for (const entry of entries) {
        if (entry.kind === "pi.assistant") {
            for (const part of messagesOf(entry.data).flatMap(partsOf)) {
                if (part.type === "toolCall" && part.id !== undefined) calls.add(part.id);
            }
        } else if (entry.kind === "pi.tool-result") {
            for (const message of messagesOf(entry.data)) {
                if (message.toolCallId !== undefined && !results.has(message.toolCallId)) {
                    results.set(message.toolCallId, { message, entry });
                }
            }
        }
    }
    return { calls, results };
};

/** How a tool call stands: running until its result arrives, then succeeded or failed. */
const OUTCOME_MARKS = { running: "…", succeeded: "✓", failed: "✗" } as const;

/**
 * A tool call is one line: its name, a preview of its arguments and, once its result has arrived, how it ended and
 * when, so the result's entry shows its time without being opened (REQ-005). The line opens to the full arguments
 * and the result, which enter the page only then.
 */
const ToolCall = ({ part, tools }: { part: Part; tools: ToolIndex }) => {
    const [isOpen, setOpen] = useState(false);
    const result = part.id === undefined ? undefined : tools.results.get(part.id);
    const outcome = result === undefined ? undefined : result.message.isError === true ? "failed" : "succeeded";
    const preview = toolPreview(part.arguments);
    return h(
        "details",
        {
            class: "activity-tool-call",
            "data-outcome": outcome ?? "running",
            onToggle: (event: Event) => setOpen((event.currentTarget as HTMLDetailsElement).open),
        },
        h(
            "summary",
            { class: "activity-tool-summary" },
            h("span", { class: "tool-mark", "aria-hidden": "true" }, OUTCOME_MARKS[outcome ?? "running"]),
            h("span", { class: "tool-name", "data-verbatim": "" }, part.name ?? "tool"),
            preview === "" ? null : h("span", { class: "tool-preview", "data-verbatim": "" }, preview),
            outcome === undefined ? null : h("span", { class: "activity-outcome" }, outcome),
            result?.entry.at === undefined
                ? null
                : h("span", { class: "activity-time" }, entryTimeText(result.entry.at)),
        ),
        isOpen
            ? h(
                  "div",
                  { class: "tool-detail" },
                  h("span", { class: "caption" }, "Arguments"),
                  h(Output, { text: JSON.stringify(part.arguments ?? {}, null, 2) }),
                  result === undefined
                      ? null
                      : h(
                            "div",
                            { class: "activity-tool-result", "data-entry-id": result.entry.id },
                            h("span", { class: "caption" }, "Result"),
                            h(Output, { text: textOf(result.message) }),
                        ),
              )
            : null,
    );
};

/** A tool result whose call isn't among the entries shown, as an older page holds it: one line that opens to it. */
const LoneToolResult = ({ message }: { message: Message }) =>
    h(
        "details",
        { class: "activity-tool-call", "data-outcome": message.isError ? "failed" : "succeeded" },
        h(
            "summary",
            { class: "activity-tool-summary" },
            h("span", { class: "tool-mark", "aria-hidden": "true" }, message.isError ? "✗" : "✓"),
            h("span", { class: "tool-name", "data-verbatim": "" }, message.toolName ?? "tool"),
            h("span", { class: "activity-outcome" }, message.isError ? "failed" : "returned"),
        ),
        h("div", { class: "tool-detail" }, h(Output, { text: textOf(message) })),
    );

type Seating = { role: string; model: string | null; workspace: string };
const NO_MODEL_WORDS = "no model";

/** A seat change names the previous and the new role. A conversation's first seat record has no previous and stays undrawn. */
const seatBoxes = (entry: ActivityEntry): Box[] => {
    const { previous, next } = (entry.data ?? {}) as { previous?: Seating | null; next?: Seating };
    if (previous === null || previous === undefined || next === undefined) return [];
    const model = next.model === null ? NO_MODEL_WORDS : `on ${next.model}`;
    const text = `${next.role} ${model} in ${next.workspace}`;
    return [
        {
            kind: "seat",
            label: ["Seat changed from ", verbatim(previous.role), " to ", verbatim(next.role)],
            body: [h("span", { class: "event-detail", "data-verbatim": "" }, text)],
            shape: "event",
        },
    ];
};

/** A skill change names its actor, the skill and whether it was enabled or disabled. */
const skillsBoxes = (entry: ActivityEntry): Box[] => {
    const words = skillChangeWords(entry);
    if (words === undefined) return [];
    return [
        {
            kind: "skills",
            label: "Skill changed",
            body: [
                h(
                    "span",
                    { class: "event-detail", "data-verbatim": "" },
                    `${words.skill} ${words.change} by ${words.actor}`,
                ),
            ],
            shape: "event",
        },
    ];
};

/**
 * What an entry draws: one box for most kinds, none for the rest. A tool result draws inside its call (`tools.calls`),
 * so it draws a box of its own only when its call isn't shown.
 */
const boxesWithoutTime = (entry: ActivityEntry, tools: ToolIndex): Box[] => {
    const messages = messagesOf(entry.data);
    const { actor, content } = (entry.data ?? {}) as { actor?: { role?: string }; content?: unknown };
    switch (entry.kind) {
        case "pi.user":
            return [
                {
                    kind: "user",
                    label: "Input",
                    body: [h(Output, { text: messages.map(textOf).join("\n"), isMarkdown: true })],
                    shape: "message",
                    isOwn: true,
                },
            ];
        case "pi.assistant": {
            const parts = messages.flatMap(partsOf);
            const body = parts.flatMap((part) =>
                part.type === "text"
                    ? (part.text ?? "").trim() === ""
                        ? []
                        : [h(Output, { text: part.text ?? "", isMarkdown: true })]
                    : part.type === "toolCall"
                      ? [h(ToolCall, { part, tools })]
                      : [],
            );
            const failures = messages.flatMap((message) => requestFailure(message) ?? []);
            body.push(...failures.map((failure) => h("p", { class: "error", "data-verbatim": "" }, failure)));
            return body.length === 0 ? [] : [{ kind: "assistant", label: "Answer", body, shape: "message" }];
        }
        case "pi.tool-result": {
            const lone = messages.filter(
                (message) => message.toolCallId === undefined || !tools.calls.has(message.toolCallId),
            );
            return lone.map((message) => ({
                kind: "tool-result",
                label: "Tool result",
                body: [h(LoneToolResult, { message })],
                shape: "message",
            }));
        }
        case "intern.report":
            return [
                {
                    kind: "report",
                    label: ["Report from ", verbatim(actor?.role ?? NO_ROLE)],
                    body: [h(Output, { text: String(content ?? ""), isMarkdown: true })],
                    shape: "message",
                },
            ];
        case "intern.steer": {
            const text = heldNotice(entry) ?? (typeof content === "string" ? content : undefined);
            return text === undefined
                ? []
                : [
                      {
                          kind: "steer",
                          label: "Input",
                          body: [h(Output, { text, isMarkdown: true })],
                          shape: "message",
                          isOwn: true,
                      },
                  ];
        }
        case "intern.notice":
            return [
                {
                    kind: "notice",
                    label: "Notice",
                    body: [
                        h(Output, {
                            text: String((entry.data as { text?: unknown } | null)?.text ?? ""),
                            isMarkdown: true,
                        }),
                    ],
                    shape: "message",
                },
            ];
        case "intern.seat":
            return seatBoxes(entry);
        case "intern.skills":
            return skillsBoxes(entry);
        case "pi.compaction":
            return [{ kind: "compaction", label: "Compacted", body: [], shape: "event" }];
        case "pi.reset":
            return [{ kind: "reset", label: "Reset", body: [], shape: "event" }];
        default:
            return [];
    }
};

/** What an entry draws, each box with the time its entry happened (`at`); an entry without `at` shows no time. */
const boxesOf = (entry: ActivityEntry, tools: ToolIndex): Box[] =>
    boxesWithoutTime(entry, tools).map((box) => ({ ...box, at: entry.at }));

const boxClass = (box: Box): string =>
    box.shape === "event"
        ? `activity-entry activity-event activity-${box.kind}`
        : `card activity-entry activity-message activity-${box.kind}${box.isOwn === true ? " activity-own" : ""}`;

const EntryItems = ({ entry, tools }: { entry: ActivityEntry; tools: ToolIndex }) =>
    boxesOf(entry, tools).map((box) =>
        h(
            "li",
            { class: boxClass(box), "data-entry-id": entry.id, "data-kind": entry.kind },
            h(
                "div",
                { class: "activity-heading" },
                h("span", { class: "caption" }, box.label),
                box.at === undefined ? null : h("span", { class: "activity-time" }, entryTimeText(box.at)),
            ),
            ...box.body,
        ),
    );

const partialAnswer = (live: unknown): string => {
    const message = (live as { generation?: { message?: Message } } | null)?.generation?.message;
    return message === undefined ? "" : textOf(message);
};

type SectionProps = {
    feed: FeedConnection | null | undefined;
    conversationId: string;
    role: string;
    controls?: Controls;
    /** Front desk notices, each an item of its own at its place by time among the entries; no transcript entry. */
    notices?: readonly DeskNotice[];
    /** The level of the heading the section sits under; 3, the Job page's "Activity", unless the page says. */
    headingLevel?: number;
    /** Draws an open chat instead of a section that folds: newest first, and only what follows the last reset. */
    isChat?: boolean;
};

/** A notice of a job the front desk created: its short number and how it ended or why it is Blocked, then its answer. */
const NoticeItem = ({ notice }: { notice: DeskNotice }) =>
    h(
        "li",
        {
            class: `card activity-message activity-job-notice activity-job-notice-${notice.kind}`,
            "data-notice": notice.key,
        },
        h(
            "div",
            { class: "activity-heading" },
            h("span", { class: "caption" }, notice.kind === "blocked" ? "Blocked" : "Done"),
            h("span", { class: "activity-time" }, entryTimeText(Date.parse(notice.at))),
        ),
        h(
            "p",
            { style: TEXT_STYLE, "data-verbatim": "" },
            notice.kind === "blocked"
                ? `${notice.number} blocked${notice.reason === undefined ? "" : `: ${notice.reason}`}`
                : `${notice.number} ${notice.resolution ?? "done"}`,
        ),
        notice.answer === undefined ? null : h(JobAnswer, { number: notice.number, answer: notice.answer }),
    );

/** One conversation's section: its entries, the answer being written, and what `controls` draws. */
export const ConversationActivity = ({
    feed,
    conversationId,
    role,
    controls,
    notices,
    headingLevel = 3,
    isChat = false,
}: SectionProps) => {
    const [entries, setEntries] = useState<ActivityEntry[]>([]);
    const [state, setState] = useState<FeedState>({ busy: false, live: null });
    const [failure, setFailure] = useState<string | undefined>();
    const known = useRef<ActivityEntry[]>([]);
    const wasBusy = useRef(false);

    useEffect(() => {
        if (!feed) return;
        let isClosed = false;
        const fail = (error: unknown) => {
            if (!isClosed) setFailure(failureText(error));
        };
        const merge = (added: readonly ActivityEntry[]) => {
            known.current = mergeEntries(known.current, added);
            if (!isClosed) setEntries(known.current);
        };
        const readPage = async (read: EntriesRead) =>
            (await pageClient().invoke("conversations.entries", { conversationId, ...read })) as EntriesPage;
        const unlisten = listen(feed, (event) => {
            if (event.type === "conversation-snapshot" && event.conversationId === conversationId) {
                const snapshot = event.snapshot as ActivitySnapshot & FeedState;
                setState({ busy: snapshot.busy, live: snapshot.live });
                wasBusy.current = snapshot.busy;
                catchUp(known.current, snapshot, readPage).then(merge, fail);
            } else if (event.type === "conversation-delta" && event.conversationId === conversationId) {
                const delta = event.delta as Delta;
                if (delta.view !== undefined) setState({ busy: delta.view.busy, live: delta.view.live });
                merge(delta.entries ?? []);
                // A compaction is listed as live work until it ends, and the entry it adds comes in no delta, so the
                // end of work reads the newest entries again.
                if (delta.view !== undefined) {
                    const hasEnded = wasBusy.current && !delta.view.busy;
                    wasBusy.current = delta.view.busy;
                    if (hasEnded) readPage(FIRST_PAGE).then((page) => merge(page.entries), fail);
                }
            }
        });
        // The page asked the worker to follow before it drew this section, so what is read now meets the stream by id.
        readPage(FIRST_PAGE).then((page) => merge(page.entries), fail);
        return () => {
            isClosed = true;
            unlisten();
        };
    }, [feed, conversationId]);

    const answer = state.busy ? partialAnswer(state.live) : "";
    const tools = useMemo(() => toolIndexOf(entries), [entries]);
    const { shown, clearedAt } = isChat ? sinceReset(entries) : { shown: entries, clearedAt: undefined };
    const shownNotices = (notices ?? []).filter(
        (notice) => clearedAt === undefined || Date.parse(notice.at) >= clearedAt,
    );
    const items = placeNotices(shown, shownNotices).map((item) =>
        "notice" in item
            ? h(NoticeItem, { notice: item.notice, key: item.notice.key })
            : h(EntryItems, { entry: item.entry, tools, key: item.entry.id }),
    );
    const alert = failure !== undefined ? h("div", { class: "error", role: "alert" }, failure) : null;
    const live =
        answer !== ""
            ? h(
                  "div",
                  // No live region: it would be read again on every streamed piece. The answer is read as an entry
                  // once it ends.
                  { class: "card activity-message activity-live" },
                  h("div", { class: "activity-heading" }, h("span", { class: "caption" }, "Writing…")),
                  h(Markdown, { text: answer, className: "prose", breaks: true, headingLevel }),
              )
            : null;
    const list = (drawn: typeof items) => h("ul", { class: "activity-list", style: LIST_STYLE }, ...drawn);
    // The read has answered once there is an entry: every conversation starts with its seat record, which isn't drawn.
    const isEmpty =
        entries.length > 0 &&
        live === null &&
        shownNotices.length === 0 &&
        !shown.some((entry) => boxesOf(entry, tools).length > 0);
    const drawnControls = controls?.(conversationId, state, entries) ?? null;
    return h(
        HeadingLevel.Provider,
        { value: headingLevel },
        isChat
            ? h(
                  "div",
                  { class: "activity activity-chat", "data-conversation": conversationId },
                  alert,
                  live,
                  isEmpty ? h("p", { class: "activity-empty" }, "No messages yet.") : null,
                  list(items.reverse()),
                  drawnControls,
              )
            : h(
                  "details",
                  { class: "activity", open: true, "data-conversation": conversationId },
                  h("summary", null, verbatim(seatRole(entries) ?? role)),
                  alert,
                  list(items),
                  live,
                  drawnControls,
              ),
    );
};

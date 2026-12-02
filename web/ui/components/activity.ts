/**
 * The live activity of a conversation (S-006 REQ-005): its stored entries, then what the conversation stream adds. A
 * section follows one conversation, and `JobActivity` holds one section for the lead of a job and for every
 * conversation it invokes, recursively. A tab asks the worker to follow a conversation before it reads (ADR-007
 * decision 3), merges entries by id and catches up after a new stream (decision 4).
 */
import { type ComponentChild, h } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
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
    seatRole,
    skillChangeWords,
    toolOutcome,
} from "../model/activity.ts";
import { timeText } from "../model/time_text.ts";
import { JobAnswer } from "./job_answer.ts";

/** What a conversation's feed state says: whether a run is going on, and the answer being written. */
export type FeedState = { busy: boolean; live: unknown };
/** What to draw in a conversation's section besides its entries; the Job page passes it, the Front desk doesn't. */
export type Controls = (conversationId: string, state: FeedState) => ComponentChild;

type Part = { type?: string; text?: string; id?: string; name?: string; arguments?: unknown };
type Message = { content?: unknown; toolName?: string; toolCallId?: string; isError?: boolean };
type Delta = {
    type: string;
    conversationId?: string;
    entries?: ActivityEntry[];
    view?: { live: unknown; busy: boolean };
};

const FIRST_PAGE: EntriesRead = { order: "descending", limit: 200 };
export const NO_ROLE = "agent";
const TEXT_STYLE = "margin: 0; overflow-wrap: anywhere; white-space: pre-wrap;";
const LIST_STYLE = "display: flex; flex-direction: column; gap: 0.5rem; margin: 0; padding: 0; list-style: none;";
const BYTES_PER_KIB = 1024;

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

const Output = ({ text }: { text: string }) => {
    const [isExpanded, setExpanded] = useState(false);
    const { isCollapsed, shown } = collapseOutput(text);
    if (!isCollapsed || isExpanded) return h("pre", { class: "output", style: TEXT_STYLE, "data-verbatim": "" }, text);
    const kib = Math.ceil(new TextEncoder().encode(text).length / BYTES_PER_KIB);
    return [
        h("pre", { class: "output output-collapsed", style: TEXT_STYLE, "data-verbatim": "" }, shown),
        h(
            "button",
            { type: "button", class: "output-more", onClick: () => setExpanded(true) },
            `Show more (${kib} KiB in all)`,
        ),
    ];
};

type Box = { kind: string; label: ComponentChild; body: ComponentChild[]; at?: number };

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

const resultOf = (entries: readonly ActivityEntry[], toolCallId: string | undefined): Message | undefined => {
    for (const each of entries) {
        if (each.kind !== "pi.tool-result") continue;
        const found = messagesOf(each.data).find((message) => message.toolCallId === toolCallId);
        if (found !== undefined) return found;
    }
    return undefined;
};

/** A tool call shows its name and, once its result has arrived, how it ended; arguments and result open on request. */
const ToolCall = ({ part, entries }: { part: Part; entries: readonly ActivityEntry[] }) => {
    const [isOpen, setOpen] = useState(false);
    const outcome = part.id === undefined ? undefined : toolOutcome(entries, part.id);
    const result = isOpen ? resultOf(entries, part.id) : undefined;
    return h(
        "details",
        {
            class: "activity-tool-call",
            onToggle: (event: Event) => setOpen((event.currentTarget as HTMLDetailsElement).open),
        },
        h(
            "summary",
            { class: "activity-tool-summary" },
            h("span", { class: "caption" }, "Tool call "),
            verbatim(part.name ?? "tool"),
            " ",
            outcome === undefined ? null : h("span", { class: "activity-outcome" }, outcome),
        ),
        isOpen
            ? [
                  h("span", { class: "caption" }, "Arguments"),
                  h(Output, { text: JSON.stringify(part.arguments ?? {}, null, 2) }),
                  result === undefined ? null : h("span", { class: "caption" }, "Result"),
                  result === undefined ? null : h(Output, { text: textOf(result) }),
              ]
            : null,
    );
};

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
            body: [h(Output, { text })],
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
            body: [h(Output, { text: `${words.skill} ${words.change} by ${words.actor}` })],
        },
    ];
};

/** What an entry draws: one box per message of a tool result, one for the other kinds, none for the rest. */
const boxesWithoutTime = (entry: ActivityEntry, entries: readonly ActivityEntry[]): Box[] => {
    const messages = messagesOf(entry.data);
    const { actor, content } = (entry.data ?? {}) as { actor?: { role?: string }; content?: unknown };
    switch (entry.kind) {
        case "pi.user":
            return [
                {
                    kind: "user",
                    label: "Input",
                    body: [h(Output, { text: messages.map(textOf).join("\n") })],
                },
            ];
        case "pi.assistant": {
            const parts = messages.flatMap(partsOf);
            const body = parts.flatMap((part) =>
                part.type === "text"
                    ? [h(Output, { text: part.text ?? "" })]
                    : part.type === "toolCall"
                      ? [h(ToolCall, { part, entries })]
                      : [],
            );
            return [{ kind: "assistant", label: "Answer", body }];
        }
        case "pi.tool-result":
            return messages.map((message) => ({
                kind: "tool-result",
                label: `${message.toolName ?? "tool"} ${message.isError ? "failed" : "returned"}`,
                body: [h(Output, { text: textOf(message) })],
            }));
        case "intern.report":
            return [
                {
                    kind: "report",
                    label: ["Report from ", verbatim(actor?.role ?? NO_ROLE)],
                    body: [h(Output, { text: String(content ?? "") })],
                },
            ];
        case "intern.steer": {
            const text = heldNotice(entry) ?? (typeof content === "string" ? content : undefined);
            return text === undefined ? [] : [{ kind: "steer", label: "Input", body: [h(Output, { text })] }];
        }
        case "intern.notice":
            return [
                {
                    kind: "notice",
                    label: "Notice",
                    body: [h(Output, { text: String((entry.data as { text?: unknown } | null)?.text ?? "") })],
                },
            ];
        case "intern.seat":
            return seatBoxes(entry);
        case "intern.skills":
            return skillsBoxes(entry);
        case "pi.compaction":
            return [{ kind: "compaction", label: "Compacted", body: [] }];
        case "pi.reset":
            return [{ kind: "reset", label: "Reset", body: [] }];
        default:
            return [];
    }
};

/** What an entry draws, each box with the time its entry happened (`at`); an entry without `at` shows no time. */
const boxesOf = (entry: ActivityEntry, entries: readonly ActivityEntry[]): Box[] =>
    boxesWithoutTime(entry, entries).map((box) => ({ ...box, at: entry.at }));

const EntryItems = ({ entry, entries }: { entry: ActivityEntry; entries: readonly ActivityEntry[] }) =>
    boxesOf(entry, entries).map((box) =>
        h(
            "li",
            { class: `card activity-entry activity-${box.kind}`, "data-entry-id": entry.id, "data-kind": entry.kind },
            h("span", { class: "caption" }, box.label),
            box.at === undefined ? null : h("span", { class: "activity-time" }, entryTimeText(box.at)),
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
};

/** A notice of a job the front desk created: its short number and how it ended or why it is Blocked, then its answer. */
const NoticeItem = ({ notice }: { notice: DeskNotice }) =>
    h(
        "li",
        { class: `card activity-job-notice activity-job-notice-${notice.kind}`, "data-notice": notice.key },
        h("span", { class: "caption" }, notice.kind === "blocked" ? "Blocked" : "Done"),
        h("span", { class: "activity-time" }, entryTimeText(Date.parse(notice.at))),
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
export const ConversationActivity = ({ feed, conversationId, role, controls, notices }: SectionProps) => {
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
    return h(
        "details",
        { class: "activity", open: true, "data-conversation": conversationId },
        h("summary", null, verbatim(seatRole(entries) ?? role)),
        failure !== undefined ? h("div", { class: "error", role: "alert" }, failure) : null,
        h(
            "ul",
            { style: LIST_STYLE },
            ...placeNotices(entries, notices ?? []).map((item) =>
                "notice" in item
                    ? h(NoticeItem, { notice: item.notice, key: item.notice.key })
                    : h(EntryItems, { entry: item.entry, entries, key: item.entry.id }),
            ),
        ),
        answer !== "" ? h("p", { class: "activity-live", style: TEXT_STYLE, "data-verbatim": "" }, answer) : null,
        controls?.(conversationId, state) ?? null,
    );
};

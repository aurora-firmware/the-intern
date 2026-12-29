/**
 * The live activity model (S-006 REQ-005, REQ-014): how entries from a read and from a delta merge, how a tab catches
 * up after a reopen, `lagging` or a restart, how long output collapses and which entry is a held notice. It imports
 * nothing, so Node tests it without a DOM.
 */

/**
 * One conversation entry as `conversations.entries` and the feed's deltas send it. `at` is when it happened, in
 * milliseconds since the epoch; an entry stored before ADR-015 has none.
 */
export type ActivityEntry = { id: string; kind: string; data: unknown; at?: number };

/** The input of one `conversations.entries` read the catch-up makes. */
export type EntriesRead = { order: "descending"; limit: number; after?: string };

export type EntriesPage = { entries: ActivityEntry[]; next?: string };

/** The part of a conversation snapshot the catch-up compares. */
export type ActivitySnapshot = { newestEntryId: string | null };

const PAGE_LIMIT = 200;
const COLLAPSE_LINES = 20;
const COLLAPSE_BYTES = 2048;
const PREVIEW_LINES = 5;
const PREVIEW_BYTES = 1024;
const HELD_NOTICE = "held until it continues";
const STEER_KIND = "intern.steer";
const RESET_KIND = "pi.reset";
const SEAT_KIND = "intern.seat";

/** Compares ids as numbers: as strings, "10" would sort before "9". */
const compareIds = (left: string, right: string): number => {
    const difference = BigInt(left) - BigInt(right);
    return difference < 0n ? -1 : difference > 0n ? 1 : 0;
};

/** Merges entries by id, keeping each once, in numeric id order. The inputs stay unchanged. */
export const mergeEntries = (known: readonly ActivityEntry[], added: readonly ActivityEntry[]): ActivityEntry[] => {
    const byId = new Map<string, ActivityEntry>();
    for (const each of [...known, ...added]) {
        if (!byId.has(each.id)) {
            byId.set(each.id, each);
        }
    }
    return [...byId.values()].sort((left, right) => compareIds(left.id, right.id));
};

/**
 * The entries after the newest reset, and when that reset happened (`clearedAt`). With no reset it is every entry. The
 * earlier entries stay stored; a page that clears with a reset leaves them out.
 */
export const sinceReset = (entries: readonly ActivityEntry[]): { shown: ActivityEntry[]; clearedAt?: number } => {
    const reset = entries.findLastIndex((each) => each.kind === RESET_KIND);
    const clearedAt = entries[reset]?.at;
    return { shown: entries.slice(reset + 1), ...(clearedAt !== undefined && { clearedAt }) };
};

const newestId = (entries: readonly ActivityEntry[]): string | undefined =>
    entries.reduce<string | undefined>(
        (newest, each) => (newest === undefined || compareIds(each.id, newest) > 0 ? each.id : newest),
        undefined,
    );

/**
 * Brings the entries shown up to the snapshot. Reads nothing when the snapshot's newest id is the newest shown (or
 * there is none and nothing is shown). Otherwise it reads newest first, a page of 200 at a time, until a page reaches
 * an entry already shown. With nothing shown it reads one page only, so opening a long job never reads it all.
 */
export const catchUp = async (
    known: readonly ActivityEntry[],
    snapshot: ActivitySnapshot,
    readPage: (read: EntriesRead) => Promise<EntriesPage>,
): Promise<ActivityEntry[]> => {
    if (snapshot.newestEntryId === (newestId(known) ?? null)) {
        return [...known];
    }
    const knownIds = new Set(known.map((each) => each.id));
    let merged = [...known];
    let after: string | undefined;
    for (;;) {
        const page = await readPage(
            after === undefined
                ? { order: "descending", limit: PAGE_LIMIT }
                : { order: "descending", limit: PAGE_LIMIT, after },
        );
        const reachedAt = page.entries.findIndex((each) => knownIds.has(each.id));
        const isReachedKnown = reachedAt !== -1;
        merged = mergeEntries(merged, isReachedKnown ? page.entries.slice(0, reachedAt) : page.entries);
        if (known.length === 0 || isReachedKnown || page.next === undefined) {
            return merged;
        }
        after = page.next;
    }
};

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

const lineCount = (text: string): number => (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n").length;

/** The longest start of `text` within `limit` bytes, never cutting a character in two. */
const clipToBytes = (text: string, limit: number): string => {
    let clipped = "";
    let used = 0;
    for (const character of text) {
        used += byteLength(character);
        if (used > limit) {
            break;
        }
        clipped += character;
    }
    return clipped;
};

/** Collapses a text above 20 lines or 2 KiB to its first lines; a shorter text stays whole. */
export const collapseOutput = (text: string): { isCollapsed: boolean; shown: string } => {
    if (lineCount(text) <= COLLAPSE_LINES && byteLength(text) <= COLLAPSE_BYTES) {
        return { isCollapsed: false, shown: text };
    }
    const firstLines = text.split("\n").slice(0, PREVIEW_LINES).join("\n");
    return { isCollapsed: true, shown: clipToBytes(firstLines, PREVIEW_BYTES) };
};

// What a provider's message must not bring to the page, as `bob` strips it (`src/cli/terminal_text.ts`, which a page
// can't import): control sequences, string sequences and any other escape, one cut off at the end included, then the
// C0 controls except tab and newline, delete, the C1 controls and the characters that reorder text.
const ESC = "\u001b";
const BEL = "\u0007";
const ESCAPE_SEQUENCES = new RegExp(
    [
        `${ESC}\\[[0-?]*[ -/]*[@-~]`,
        `${ESC}\\[[0-?]*[ -/]*$`,
        `${ESC}[\\]PX^_][^${BEL}${ESC}\\n]*(?:${BEL}|${ESC}\\\\)?`,
        `${ESC}[ -/]*[0-~]?`,
    ].join("|"),
    "g",
);
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is what this does
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** What a model message whose request failed reads as: the provider's error. Undefined for any other message. */
export const requestFailure = (message: { stopReason?: unknown; errorMessage?: unknown }): string | undefined => {
    if (message.stopReason !== "error") return undefined;
    const reason =
        typeof message.errorMessage === "string"
            ? message.errorMessage.replace(ESCAPE_SEQUENCES, "").replace(CONTROL_CHARACTERS, "").trim()
            : "";
    return `The model request failed: ${reason || "no error message"}`;
};

/** "held until it continues" for an `intern.steer` record with no `content`; otherwise nothing. */
export const heldNotice = (entry: ActivityEntry): string | undefined => {
    if (entry.kind !== STEER_KIND) {
        return undefined;
    }
    const data = entry.data as { content?: unknown } | null;
    return data?.content === undefined ? HELD_NOTICE : undefined;
};

/** The role the newest `intern.seat` record seats the conversation in; nothing when there is no such record. */
export const seatRole = (entries: readonly ActivityEntry[]): string | undefined => {
    let newest: ActivityEntry | undefined;
    for (const each of entries) {
        if (each.kind === SEAT_KIND && (newest === undefined || compareIds(each.id, newest.id) > 0)) newest = each;
    }
    return (newest?.data as { next?: { role?: string } } | null | undefined)?.next?.role;
};

/** Who made a change, as the activity says it: the way in of a team member, the role of an agent, a source or the daemon. */
type ChangeActor =
    | { kind: "team_member"; wayIn: string }
    | { kind: "agent"; role: string }
    | { kind: "job_source"; source: string }
    | { kind: "daemon" };

/** The words of an `intern.skills` record: its actor, the skill and "enabled" or "disabled". Nothing for malformed data. */
export const skillChangeWords = (
    entry: ActivityEntry,
): { actor: string; skill: string; change: string } | undefined => {
    const data = entry.data as { actor?: ChangeActor; skill?: unknown; change?: unknown } | null;
    if (typeof data?.skill !== "string" || (data.change !== "enabled" && data.change !== "disabled")) {
        return undefined;
    }
    const actor = data.actor;
    const actorWords =
        actor?.kind === "team_member"
            ? `team member by ${actor.wayIn}`
            : actor?.kind === "agent"
              ? `agent ${actor.role}`
              : actor?.kind === "job_source"
                ? `job source ${actor.source}`
                : "daemon";
    return { actor: actorWords, skill: data.skill, change: data.change };
};

/** How a tool call ended, from the error flag of its result entry; nothing while no result has arrived. */
export const toolOutcome = (
    entries: readonly ActivityEntry[],
    toolCallId: string,
): "succeeded" | "failed" | undefined => {
    for (const each of entries) {
        if (each.kind !== "pi.tool-result" || !Array.isArray(each.data)) continue;
        const result = (each.data as { toolCallId?: unknown; isError?: unknown }[]).find(
            (message) => message?.toolCallId === toolCallId,
        );
        if (result !== undefined) return result.isError === true ? "failed" : "succeeded";
    }
    return undefined;
};

/** The arguments a tool call's one-line preview prefers, in order: what the call acts on. */
const PREVIEW_KEYS = ["command", "path", "file_path", "filePath", "pattern", "query", "url", "role", "prompt", "text"];
const TOOL_PREVIEW_CHARACTERS = 80;

const oneLine = (text: string): string => {
    const line = text.replace(/\s+/g, " ").trim();
    return line.length <= TOOL_PREVIEW_CHARACTERS ? line : `${line.slice(0, TOOL_PREVIEW_CHARACTERS - 1).trimEnd()}…`;
};

/**
 * A one-line preview of a tool call's arguments, read at a glance beside its name: the value of the argument it acts
 * on (a command, a path, a query), or else the first text argument, or else the arguments in short. Empty for none.
 */
export const toolPreview = (args: unknown): string => {
    if (args === undefined || args === null) return "";
    if (typeof args === "string") return oneLine(args);
    if (typeof args !== "object" || Array.isArray(args)) return oneLine(JSON.stringify(args));
    const record = args as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 0) return "";
    const named = PREVIEW_KEYS.find((key) => typeof record[key] === "string" && record[key] !== "");
    if (named !== undefined) return oneLine(String(record[named]));
    const firstText = keys.find((key) => typeof record[key] === "string" && record[key] !== "");
    if (firstText !== undefined) return oneLine(String(record[firstText]));
    return oneLine(JSON.stringify(record));
};

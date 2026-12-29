/**
 * Seating (S-001 REQ-004, REQ-005, REQ-007, REQ-012, REQ-017): the only path that changes a conversation's seat. The
 * seat goes into the conversation's pi-durable agent, a snapshot of it and the job links into the `intern.conversation`
 * document, and a seat record into the transcript, all in one commit, so a seat is never applied without its record.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    AgentDoc,
    configure,
    defineDoc,
    defineEntry,
    type Extension,
    InboxDoc,
    LiveDoc,
    ResetEntry,
    type ToolRegistration,
    type Tx,
} from "@earendil-works/pi-durable";
import {
    FRONT_DESK_EXTENSION_NAME,
    FRONT_DESK_TOOL_NAMES,
    JOB_CONVERSATION_EXTENSION_NAMES,
} from "../desk/desk_model.ts";
import { EMAIL_REMINDER_TOOL_NAMES, MAIL_TOOL_NAMES, type Seat } from "../roles/role_model.ts";
import { parseConversationId, toConversationId } from "./conversation_id.ts";
import { type HarnessHost, internalHarness, toAgentSpec } from "./harness_host.ts";
import { createConversationOnce } from "./idempotency.ts";

export const CONVERSATION_META_KIND = "intern.conversation";
export const SEAT_RECORD_KIND = "intern.seat";

export type SeatActor =
    | { kind: "team_member"; wayIn: string }
    | { kind: "agent"; conversationId: string; role: string }
    | { kind: "job_source"; source: string }
    | { kind: "daemon" };

export type Origin =
    | { kind: "request"; wayIn: string }
    | { kind: "schedule"; entry: string; fireTime: string }
    | { kind: "mail_triage"; account: string; sender?: string }
    | { kind: "follow_up"; conversationId: string }
    | { kind: "invocation"; conversationId: string }
    | { kind: "front_desk" };

export type ContextMode = "full" | "compact" | "clean";
export type ParkedState = { waitingFor: "reports" | "answer"; continueOn: "each" | "all" };
// A held message without `kind` is a steer or follow-up; a held report names its kind.
export type HeldMessage = {
    content: string;
    mode: "steer" | "followUp";
    actor: SeatActor;
    requestId: string;
    kind?: "intern.report";
};
export type SeatSummary = { role: string; model: string | null; thinkingLevel?: string; workspace: string };
export type SeatRecord = {
    previous: SeatSummary | null;
    next: SeatSummary;
    actor: SeatActor;
    contextMode?: ContextMode;
    note?: string;
    /** Milliseconds since the epoch, when the host wrote the record. */
    at?: number;
};
export type JobLinks = { jobId: string | null; isLead: boolean; origin: Origin; depth: number; invokedBy?: string };
export type ConversationMeta = JobLinks & {
    /** A seat written since S-008 holds no `skills` or `instructions`; older documents keep both, and no reader uses them. */
    seat: Seat;
    awaiting: string[];
    parked: ParkedState | null;
    held: HeldMessage[];
    aborted: boolean;
    /** Set when the job is Done; a document written without it reads as not closed, and nothing clears it. */
    closed?: boolean;
    /** The entry ID a team member's abort of the job's lead marked; a document without it reads as not marked. */
    stopped?: string;
    /** The skill names enabled for the agent; every seat write resets it to the role's defaults. A document written before S-008 has none. */
    enabledSkills?: string[];
    /**
     * Set while the conversation waits for a model (ADR-014 decision 2): `order` is the id of the period's first
     * waiting entry, the oldest entry the model sees after the newest assistant entry and notice, or of the notice
     * when there is none, and `compaction` is a compaction the conversation needs. A document without it reads as not waiting.
     */
    waitingForModel?: { order: string; compaction?: { instructions?: string } };
};
export type SeatChange = { seat: Seat; actor: SeatActor; contextMode?: ContextMode; note?: string };

const context = BACKGROUND_CONTEXT;

// A document that was never written reads as this placeholder, which has no job id; no committed conversation keeps it.
const unsetMeta = (): ConversationMeta => ({
    jobId: "",
    isLead: false,
    origin: { kind: "request", wayIn: "" },
    depth: 0,
    seat: { role: "", model: "", workspace: "", tools: [], skills: [] },
    awaiting: [],
    parked: null,
    held: [],
    aborted: false,
});

// Latest-only: only the current value is read, and the transcript's seat records are the history. A fork starts from
// the initial value: pi-durable rejects writes to a fork source's current-policy documents in the fork commit, which
// the invoker's `awaiting` and `parked` need, and a fork must not inherit the invoker's job links.
export const conversationMetaDoc = defineDoc<ConversationMeta>({
    kind: CONVERSATION_META_KIND,
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: unsetMeta,
    checkpointWhen: () => false,
});

const seatRecordEntry = defineEntry<SeatRecord>(SEAT_RECORD_KIND);

export class SeatingError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SeatingError";
    }
}

// Stored values are JSON: this drops the undefined fields an optional property can carry.
function toStoredJson<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

function summarize(seat: Seat): SeatSummary {
    return {
        role: seat.role,
        model: seat.model,
        ...(seat.thinkingLevel !== undefined && { thinkingLevel: seat.thinkingLevel }),
        workspace: seat.workspace,
    };
}

// pi-durable stores a tool selection by name and reads only `name` from each registration, so a name is enough.
function toToolSelection(names: readonly string[]): ToolRegistration[] {
    return names.map((name) => ({ name }) as ToolRegistration);
}

// pi-durable reads only `name` from an extension in a selection. `{ add, remove }` edits the default selection, so the
// default extensions that are not named here (admission, role prompt, tools) stay selected.
function extensionSelectionFor(origin: Origin): { add: Extension[]; remove: Extension[] } | undefined {
    if (origin.kind !== "front_desk") return undefined;
    const named = (names: readonly string[]) => names.map((name) => ({ name }) as Extension);
    return { add: named([FRONT_DESK_EXTENSION_NAME]), remove: named(JOB_CONVERSATION_EXTENSION_NAMES) };
}

const EMAIL_WAY_IN = "email";

/**
 * Whether a conversation with this origin leads a job that came by email: a request that came by email, or a monitored
 * account's triage job (S-009 REQ-007). The one place that names such an origin. An agent that another one invoked has
 * the origin `invocation`, in such a job too.
 */
const leadsEmailJob = (origin: Origin): boolean =>
    origin.kind === "mail_triage" || (origin.kind === "request" && origin.wayIn === EMAIL_WAY_IN);

/** The seat's tools and those its place in the job adds, whatever its role's tool set names (S-004 REQ-013). */
const toolsFor = (seat: Seat, { origin }: ConversationMeta): string[] =>
    leadsEmailJob(origin) ? [...new Set([...seat.tools, ...EMAIL_REMINDER_TOOL_NAMES])] : seat.tools;

async function writeSeat(
    tx: Tx,
    conversationId: string,
    change: SeatChange,
    meta: ConversationMeta,
    previous: Seat | null,
): Promise<void> {
    const seat = { ...change.seat, tools: toolsFor(change.seat, meta) };
    const id = toConversationId(conversationId);
    await configure(tx, id, {
        ...toAgentSpec({ model: seat.model, cwd: seat.workspace }),
        thinkingLevel: (seat.thinkingLevel ?? null) as never,
        tools: toToolSelection(seat.tools),
        extensions: extensionSelectionFor(meta.origin) ?? null,
    });
    const { skills: _skills, instructions: _instructions, ...stored } = seat;
    meta.seat = toStoredJson(stored) as Seat;
    meta.enabledSkills = [...seat.skills];
    const record: SeatRecord = {
        previous: previous === null ? null : summarize(previous),
        next: summarize(seat),
        actor: change.actor,
        ...(change.contextMode !== undefined && { contextMode: change.contextMode }),
        ...(change.note !== undefined && { note: change.note }),
        at: Date.now(),
    };
    await tx.appendEntry(seatRecordEntry, id, { data: toStoredJson(record) as never });
}

/** Makes the writes of a seat change in the caller's transaction: agent, document seat and seat record. */
export async function seatWrites(tx: Tx, conversationId: string, change: SeatChange): Promise<void> {
    const meta = await tx.doc(conversationMetaDoc, toConversationId(conversationId));
    if (meta.jobId === "") {
        throw new SeatingError(`Conversation "${conversationId}" was not created by createSeatedConversation.`);
    }
    // A conversation whose document still holds the unset placeholder seat has no earlier seat to record.
    const previous = meta.seat.model === "" ? null : (meta.seat as Seat);
    await writeSeat(tx, conversationId, change, meta as ConversationMeta, previous);
}

/** Creates the conversation for `scope` and `key` once, seated, with its job links and first seat record. */
export async function createSeatedConversation(
    host: HarnessHost,
    input: { scope: string; key: string; job: JobLinks; seat: Seat; actor: SeatActor },
): Promise<{ conversationId: string; created: boolean }> {
    const { scope, key, job, seat, actor } = input;
    return createConversationOnce(host, {
        scope,
        key,
        agent: {
            model: seat.model,
            ...(seat.thinkingLevel !== undefined && { thinkingLevel: seat.thinkingLevel }),
            cwd: seat.workspace,
        },
        init: async (tx, conversationId) => {
            const meta = await tx.doc(conversationMetaDoc, toConversationId(conversationId));
            Object.assign(meta, toStoredJson(job));
            await writeSeat(tx, conversationId, { seat, actor }, meta as ConversationMeta, null);
        },
    });
}

/** Changes the conversation's seat in one commit. A model turn that is running finishes with the old seat. */
export async function changeSeat(host: HarnessHost, conversationId: string, change: SeatChange): Promise<void> {
    await internalHarness(host).commit((tx) => seatWrites(tx, conversationId, change), context);
}

/**
 * The names the conversation's place offers and its stored seat lacks. The front desk is offered its own tools. A job's
 * seat is offered what `writeSeat` adds for its place, and the reminder tools too when it holds a mail tool, which
 * stands for a role that names `mail` (S-011 REQ-004). The lead of a job that came by email is offered `set_category`,
 * which every job seat holds since email triage (S-001 AC-003.9).
 */
function lackedPlaceTools(meta: ConversationMeta): string[] {
    const { seat } = meta;
    const holdsMailTool = seat.tools.some((name) => (MAIL_TOOL_NAMES as readonly string[]).includes(name));
    const offered =
        meta.origin.kind === "front_desk"
            ? [...FRONT_DESK_TOOL_NAMES]
            : [
                  ...toolsFor(seat, meta),
                  ...(holdsMailTool ? EMAIL_REMINDER_TOOL_NAMES : []),
                  ...(leadsEmailJob(meta.origin) ? ["set_category"] : []),
              ];
    return [...new Set(offered)].filter((name) => !seat.tools.includes(name));
}

/**
 * Gives each conversation that isn't closed the names its place offers and its stored seat lacks, in one commit of its
 * own: in the stored seat and in the agent's tool selection, and nothing else (S-001 AC-003.8; architecture, "Seats
 * written before this version"). A seat that lacks none writes nothing. It runs at every start and keeps no record.
 */
export async function offerPlaceTools(host: HarnessHost): Promise<void> {
    const harness = internalHarness(host);
    for (const { id } of await host.listConversations()) {
        const conversationId = toConversationId(id);
        await harness.commit(async (tx) => {
            const meta = (await tx.doc(conversationMetaDoc, conversationId)) as ConversationMeta;
            if (meta.jobId === "" || meta.closed === true) return;
            const lacked = lackedPlaceTools(meta);
            if (lacked.length === 0) return;
            meta.seat.tools.push(...lacked);
            const tools = (await tx.doc(AgentDoc, conversationId)).tools;
            // An unset selection already enables every tool.
            if (Array.isArray(tools)) {
                const missing = lacked.filter((name) => !tools.includes(name));
                if (missing.length > 0) {
                    await configure(tx, conversationId, { tools: toToolSelection([...tools, ...missing]) });
                }
            }
        }, context);
    }
}

/**
 * Resets the conversation's context and changes its seat in one commit, so the new seat and its record never exist
 * without the reset. The reset entry is the one `Conversation.reset` writes, with the note as the start of the new
 * context; the earlier entries stay in the transcript. While a model turn is running the reset is queued in the
 * inbox, as pi-durable's admission does, so it lands at the turn boundary and the turn's answer stays before it.
 */
export async function resetWithSeat(
    host: HarnessHost,
    conversationId: string,
    input: { note?: string; change: SeatChange },
): Promise<void> {
    const { note, change } = input;
    const id = toConversationId(conversationId);
    await internalHarness(host).commit(async (tx) => {
        // The live state is read before any table write, as pi-durable's admission does.
        const isBusy = (await tx.doc(LiveDoc, id)).run !== undefined;
        await seatWrites(tx, conversationId, change);
        const now = Date.now();
        const model =
            note === undefined ? { data: { at: now } } : { model: [{ role: "user", content: note, timestamp: now }] };
        const draft = { head: "self", ...model };
        if (!isBusy) {
            await tx.appendEntry(ResetEntry, id, draft as never);
            return;
        }
        const submission = await tx.createSubmission({ conversationId: id, type: "write", status: "queued" });
        (await tx.doc(InboxDoc, id)).items.push({
            id: submission.id,
            mode: "write",
            entry: { kind: ResetEntry.kind, ...draft },
        } as never);
    }, context);
}

export async function readConversationMeta(
    host: HarnessHost,
    conversationId: string,
): Promise<ConversationMeta | undefined> {
    // A text that is not a canonical id names no conversation, so it has no document.
    const id = parseConversationId(conversationId);
    if (id === undefined) return undefined;
    const stored = await internalHarness(host).snapshot(conversationMetaDoc, id, context);
    return stored === undefined || stored.jobId === "" ? undefined : (stored as ConversationMeta);
}

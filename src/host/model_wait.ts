/**
 * A conversation that waits for a model (ADR-014): the run end that records the wait with its notice, and the release
 * of a conversation that waited, a run that starts with no new input and continues from the transcript, which already
 * holds the input a `no_model` run placed.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    type ConversationId,
    type Cursor,
    defineEntry,
    GenerationTask,
    LiveDoc,
    type Tx,
} from "@earendil-works/pi-durable";
import { toConversationId } from "./conversation_id.ts";
import { type HarnessHost, internalHarness } from "./harness_host.ts";
import { inOpenConversation, isConversationClosed } from "./job_section.ts";
import { lastModelFailure, noModelEndOf } from "./model_failure.ts";
import { type ConversationMeta, conversationMetaDoc, readConversationMeta } from "./seating.ts";

const context = BACKGROUND_CONTEXT;

/** The display-only entry of the no-model notice: it carries no model message, so the model never sees it. */
export const NOTICE_KIND = "intern.notice";
/** `unknown_model` names the model the service's pi doesn't know (ADR-014 decision 9). */
export type NoticeRecord = { text: string; at?: number } & (
    | { notice: "no_default_model" }
    | { notice: "unknown_model"; model: string }
);
const noticeEntry = defineEntry<NoticeRecord>(NOTICE_KIND);

const NOTICE_TEXT =
    "There is no default model: pi agent's settings name none. This conversation waits and runs once a model is available.";
const unknownModelText = (model: string): string =>
    `The Intern doesn't know the model ${model}. This conversation waits and runs once its role has a model.`;
const unansweredText = (model: string): string =>
    `The Intern doesn't know the model ${model}, so the message was not answered. ` +
    "Move the conversation to another model and send the message again.";
const ASSISTANT_KIND = "pi.assistant";

/** The unknown model that leaves a role without a model, or undefined when nothing names one for it. */
export type UnknownModelLookup = (role: string) => string | undefined;

// The roles belong to a component, so the host's modules ask it through its host. A host without one names no model.
const unknownModelLookups = new WeakMap<HarnessHost, UnknownModelLookup>();

export function setUnknownModelLookup(host: HarnessHost, lookup: UnknownModelLookup): void {
    unknownModelLookups.set(host, lookup);
}

/** The model the conversation waits for because its role names it, or pi agent's settings do, and it is unknown. */
export function awaitedModelOf(host: HarnessHost, meta: ConversationMeta): string | undefined {
    if (meta.seat.model !== null || meta.waitingForModel === undefined) return undefined;
    return unknownModelLookups.get(host)?.(meta.seat.role);
}

function waitNotice(unknownModel: string | undefined): NoticeRecord {
    return unknownModel === undefined
        ? { notice: "no_default_model", text: NOTICE_TEXT, at: Date.now() }
        : { notice: "unknown_model", model: unknownModel, text: unknownModelText(unknownModel), at: Date.now() };
}

const ENTRY_SCAN_PAGE_SIZE = 50;

// The id of the period's first waiting entry: the oldest entry that carries model messages after the newest assistant
// entry and the newest notice, found by a descending scan. A table read must come before the commit's first table write.
export async function firstWaitingEntryId(tx: Tx, conversationId: ConversationId): Promise<string | undefined> {
    let first: string | undefined;
    let cursor: Cursor | undefined;
    do {
        const page = await tx.scanEntries({ conversationId, order: "descending" }, ENTRY_SCAN_PAGE_SIZE, cursor);
        for (const entry of page.items) {
            if (entry.kind === ASSISTANT_KIND || entry.kind === NOTICE_KIND) return first;
            if ((entry.model?.length ?? 0) > 0) first = String(entry.id);
        }
        cursor = page.next;
    } while (cursor !== undefined);
    return first;
}

/**
 * Marks the conversation as waiting for a model in the caller's host commit, with the notice, unless the fact is
 * already set: a waiting period gets one notice. A compaction asked for is kept in the fact, also in one that is
 * already set, so it is never dropped. `order` is read from the transcript in the same commit (ADR-014
 * decision 2): the id of the first entry the model sees after the newest assistant entry and notice, or the notice's own
 * id when there is none. A caller that writes before it marks reads that id first with `firstWaitingEntryId`, since a
 * table read must come before the commit's first table write, and passes it as `scanned`. With the `host`, the notice
 * names the unknown model that leaves the seat's role without one.
 */
export async function markWaiting(
    tx: Tx,
    conversationId: string,
    compaction?: { instructions?: string },
    scanned?: { order: string | undefined },
    host?: HarnessHost,
): Promise<void> {
    const id = toConversationId(conversationId);
    const meta = (await tx.doc(conversationMetaDoc, id)) as ConversationMeta;
    if (meta.waitingForModel !== undefined) {
        if (compaction !== undefined) meta.waitingForModel.compaction = JSON.parse(JSON.stringify(compaction));
        return;
    }
    const order = scanned !== undefined ? scanned.order : await firstWaitingEntryId(tx, id);
    const unknownModel = host && unknownModelLookups.get(host)?.(meta.seat.role);
    const notice = await tx.appendEntry(noticeEntry, id, { data: waitNotice(unknownModel) });
    meta.waitingForModel = {
        order: order ?? String(notice.id),
        ...(compaction !== undefined && { compaction: JSON.parse(JSON.stringify(compaction)) }),
    };
}

/**
 * Keeps a compaction for the release when the conversation's seat has no model (ADR-014 decision 3): one host commit
 * sets the fact with the instructions, and the notice for a new period. Returns `false` and changes nothing when the
 * seat has a model, so the caller creates the compaction task.
 */
export async function waitWithCompaction(
    host: HarnessHost,
    conversationId: string,
    instructions: string | undefined,
): Promise<boolean> {
    return internalHarness(host).commit(async (tx) => {
        const meta = (await tx.doc(conversationMetaDoc, toConversationId(conversationId))) as ConversationMeta;
        if (meta.seat.model !== null) return false;
        await markWaiting(tx, conversationId, instructions === undefined ? {} : { instructions }, undefined, host);
        return true;
    }, context);
}

/**
 * Whether the conversation's newest finished run ended because its agent had no model at all: its run end is no turn
 * end, because the agent never ran (ADR-014 decision 2). A run whose agent named an unknown model is a turn end.
 */
export async function endedWithNoModel(host: HarnessHost, conversationId: string): Promise<boolean> {
    return (await noModelEndOf(host, conversationId))?.model === null;
}

/**
 * Whether the conversation's newest finished run found no model and left it waiting for one: its agent had no model at
 * all, or named an unknown one and its seat has no model now.
 */
export async function isWaitingForModel(
    host: HarnessHost,
    conversationId: string,
    seatModel: string | null,
): Promise<boolean> {
    const end = await noModelEndOf(host, conversationId);
    return end !== undefined && (end.model === null || seatModel === null);
}

// Says in the transcript that the run's message was not answered. Each such run end gets its own notice.
async function appendUnanswered(tx: Tx, conversationId: string, model: string): Promise<void> {
    const data: NoticeRecord = { notice: "unknown_model", model, text: unansweredText(model), at: Date.now() };
    await tx.appendEntry(noticeEntry, toConversationId(conversationId), { data });
}

/**
 * Handles the end of a run in the run-end queue (ADR-014 decision 2). Returns `true` when the run ended with `no_model`
 * and delivers no report. A seat that has a model now continues at once after a run whose agent had none. A run whose
 * agent named a model the registry doesn't resolve stays failed, gets a notice that names the model and returns
 * `false` (ADR-014 decision 9). A seat with no model sets the waiting fact and the notice in one commit, unless the
 * fact is set.
 */
export async function handleNoModelEnd(host: HarnessHost, conversationId: string): Promise<boolean> {
    const end = await noModelEndOf(host, conversationId);
    if (end === undefined) return false;
    const meta = await readConversationMeta(host, conversationId);
    if (meta === undefined) return true;
    if (meta.seat.model !== null) {
        if (end.model !== null) {
            const { model } = end;
            await internalHarness(host).commit((tx) => appendUnanswered(tx, conversationId, model), context);
            return false;
        }
        await startRunWithoutInput(host, conversationId);
        return true;
    }
    await internalHarness(host).commit((tx) => markWaiting(tx, conversationId, undefined, undefined, host), context);
    return true;
}

/**
 * Starts a run for the conversation with no input, in one host commit. Returns `false` and changes nothing when a run
 * is already active. It copies `startRun` of pi-durable 1.4.0 (`harness/generation.js`): a `pi.generation` task owned
 * by the conversation, taken as `pi.live.run` with no inputs (it leaves out the `submissionIds` telemetry, which has
 * nothing to list). It is written against that version, and each pi-durable
 * upgrade rechecks it (ADR-014 Consequences). When pi-durable offers a run start without input, use that instead.
 */
export async function startRunWithoutInput(host: HarnessHost, conversationId: string): Promise<boolean> {
    const id = toConversationId(conversationId);
    return internalHarness(host).commit(async (tx) => {
        const live = await tx.doc(LiveDoc, id);
        return startRunWhenIdle(tx, id, live);
    }, context);
}

// The caller read `live` before any table write. Creates the run unless one is active.
async function startRunWhenIdle(tx: Tx, id: ConversationId, live: { run?: unknown }): Promise<boolean> {
    if (live.run !== undefined) return false;
    const taskId = await tx.createTask(GenerationTask, {}, { ownership: { kind: "conversation" }, conversationId: id });
    live.run = { taskId, inputs: [] };
    return true;
}

// Runs the compaction a waiting conversation needs, and waits for it. The task is created in the job section and
// awaited outside it, as a team member's compaction is, so the wait never holds the section.
async function runPendingCompaction(host: HarnessHost, conversationId: string): Promise<void> {
    const taskId = await inOpenConversation(host, conversationId, async () => {
        const meta = await readConversationMeta(host, conversationId);
        const compaction = meta?.waitingForModel?.compaction;
        if (meta === undefined || meta.seat.model === null || compaction === undefined) return undefined;
        const conversation = await internalHarness(host).conversation(toConversationId(conversationId), context);
        return conversation?.compact(compaction.instructions, context);
    });
    if (taskId !== undefined) await internalHarness(host).waitForTask(taskId, context);
}

/**
 * Releases a conversation that waited for a model (ADR-014 decision 4). It does nothing unless the conversation has the
 * waiting fact and its seat has a model. It runs a pending compaction and waits for it, then one host commit starts the
 * run with no input and clears the fact. When a run is already active, that run reads the same transcript, so the
 * commit only clears the fact. It runs inside `inOpenConversation`, so a closed conversation is never released: that
 * throws `ConversationClosedError`.
 */
export async function releaseWaiting(host: HarnessHost, conversationId: string): Promise<void> {
    await runPendingCompaction(host, conversationId);
    const id = toConversationId(conversationId);
    await inOpenConversation(host, conversationId, () =>
        internalHarness(host).commit(async (tx) => {
            const live = await tx.doc(LiveDoc, id);
            const meta = (await tx.doc(conversationMetaDoc, id)) as ConversationMeta;
            if (meta.waitingForModel === undefined || meta.seat.model === null) return;
            await startRunWhenIdle(tx, id, live);
            delete meta.waitingForModel;
        }, context),
    );
}

// Sets the fact and the notice when the open conversation has no model and holds work the model hasn't answered.
async function recoverIfWorkWaits(tx: Tx, host: HarnessHost, conversationId: string): Promise<void> {
    const id = toConversationId(conversationId);
    const meta = (await tx.doc(conversationMetaDoc, id)) as ConversationMeta;
    if (meta.seat.model !== null || meta.waitingForModel !== undefined) return;
    if ((await firstWaitingEntryId(tx, id)) === undefined) return;
    await markWaiting(tx, conversationId, undefined, undefined, host);
}

// Whether the conversation has a notice newer than the run: an entry's id and a task's id count in one sequence.
async function hasNoticeAfter(tx: Tx, conversationId: string, runId: string): Promise<boolean> {
    const query = { conversationId: toConversationId(conversationId), order: "descending" } as const;
    let cursor: Cursor | undefined;
    do {
        const page = await tx.scanEntries(query, ENTRY_SCAN_PAGE_SIZE, cursor);
        for (const entry of page.items) {
            if (Number(entry.id) <= Number(runId)) return false;
            if (entry.kind === NOTICE_KIND) return true;
        }
        cursor = page.next;
    } while (cursor !== undefined);
    return false;
}

// Writes the notice of the newest run when that run ended on an unknown model and has none. It starts no run.
async function recoverUnanswered(host: HarnessHost, conversationId: string): Promise<void> {
    if (((await readConversationMeta(host, conversationId))?.seat.model ?? null) === null) return;
    const failure = await lastModelFailure(host, conversationId);
    if (failure?.kind !== "unknown") return;
    await internalHarness(host).commit(async (tx) => {
        if (await hasNoticeAfter(tx, conversationId, failure.runId)) return;
        await appendUnanswered(tx, conversationId, failure.model);
    }, context);
}

/**
 * Repairs the crash between pi-durable's `no_model` commit and the commit of what follows it (ADR-014 decision 7), for
 * each open conversation, one commit each. One with no model, no fact and an input or a handoff's tool result after its
 * newest assistant entry gets the fact and its notice. One whose seat names a model, and whose newest run ended on an
 * unknown model with no notice after it, gets the notice that the message was not answered. It is a repair of startup
 * step 7, so it runs before work resumes.
 */
export async function recoverWaiting(host: HarnessHost): Promise<void> {
    for (const { id } of await host.listConversations()) {
        if (await isConversationClosed(host, id)) continue;
        await internalHarness(host).commit((tx) => recoverIfWorkWaits(tx, host, id), context);
        await recoverUnanswered(host, id);
    }
}

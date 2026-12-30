/**
 * How pi-durable reports that a model can't be used (S-002 REQ-024, ADR-019 decision 1). This is the one module that
 * reads those outcomes and texts, checked against pi-durable 1.12.0; each pi-durable upgrade rechecks it.
 *
 * A request that failed for good ends its generation or compaction `failed` with `detail.reason: "model_error"`. A run
 * that found no model to send to ends `failed` with `"no_model"` (`failNoModel` in `harness/generation.js` and
 * `harness/compaction.js`), and only its text tells an agent with no model from one whose model the registry lacks.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    AssistantEntry,
    type CommitChange,
    CompactionTask,
    type Cursor,
    type EntryRecord,
    GenerationTask,
    type Tx,
} from "@earendil-works/pi-durable";
import { flat } from "../cli/terminal_text.ts";
import { redactKeys } from "../daemon/redact_keys.ts";
import { toConversationId } from "./conversation_id.ts";
import { type HarnessHost, internalHarness } from "./harness_host.ts";
import { readConversationMeta } from "./seating.ts";

/** `failed`: a request on the model failed for good. `unknown`: the service's pi doesn't know the model. */
export type ModelFailureKind = "failed" | "unknown";
/** The message holds no control sequence and no credential, and is one line. */
export type ModelFailure = { kind: ModelFailureKind; model: string; message: string };

type TaskRecord = Extract<CommitChange, { type: "task" }>["value"];

const GENERATION_KIND = GenerationTask.definition.name;
const COMPACTION_KIND = CompactionTask.definition.name;
const UNKNOWN_MODEL_TEXT = /^Model (.+) is not available$/;
const ENTRY_SCAN_PAGE_SIZE = 20;

const context = BACKGROUND_CONTEXT;

function failedOutcomeOf(task: TaskRecord): { reason?: string; message: string } | undefined {
    if (task.kind !== GENERATION_KIND && task.kind !== COMPACTION_KIND) return undefined;
    if (task.state.status !== "terminal" || task.state.outcome.status !== "failed") return undefined;
    const { error } = task.state.outcome;
    return { reason: (error?.detail as { reason?: string } | undefined)?.reason, message: error?.message ?? "" };
}

/**
 * The model a run that ended `no_model` names, or null when its agent had no model at all. Undefined for a run that
 * ended another way.
 */
function modelOfNoModelEnd(task: TaskRecord): string | null | undefined {
    const outcome = failedOutcomeOf(task);
    if (outcome?.reason !== "no_model") return undefined;
    return UNKNOWN_MODEL_TEXT.exec(outcome.message)?.[1] ?? null;
}

/**
 * The failure of a finished generation or compaction, or undefined when it ended another way. `seatModel` is the model
 * of the conversation's seat, and `requestModel` that of the assistant entry the failed request added: a request of a
 * compaction adds none. A run on an unknown model takes the model from its text, because the seat may have changed.
 */
export function modelFailureOf(
    task: TaskRecord,
    seatModel: string | null,
    requestModel?: string,
): ModelFailure | undefined {
    const outcome = failedOutcomeOf(task);
    if (outcome === undefined) return undefined;
    const message = redactKeys(flat(outcome.message)) || "no error message";
    const unknownModel = modelOfNoModelEnd(task);
    if (unknownModel) return { kind: "unknown", model: unknownModel, message };
    const model = requestModel ?? seatModel;
    if (outcome.reason !== "model_error" || model === null) return undefined;
    return { kind: "failed", model, message };
}

// The model of the request the entry answers, when the task added the entry for a request that failed.
function requestModelIn(entry: EntryRecord | undefined, task: TaskRecord): string | undefined {
    const message = entry?.model?.[0];
    if (entry?.byTaskId !== task.id || message?.role !== "assistant" || message.stopReason === "toolUse") {
        return undefined;
    }
    return `${message.provider}/${message.model}`;
}

/** A failed generation or compaction of one commit; `failureOn` reads it with the model of its conversation's seat. */
export type FailedTask = {
    conversationId: string;
    isRun: boolean;
    failureOn(seatModel: string | null): ModelFailure | undefined;
};

/** The generations and compactions a commit ended `failed`, in the commit's order. */
export function failedTasksIn(changes: readonly CommitChange[]): FailedTask[] {
    const entries = changes.flatMap((change) => (change.type === "entry" ? [change.value] : []));
    return changes.flatMap((change) => {
        if (change.type !== "task" || failedOutcomeOf(change.value) === undefined) return [];
        const task = change.value;
        const requestModel = entries.map((entry) => requestModelIn(entry, task)).find((model) => model !== undefined);
        return [
            {
                conversationId: String(task.conversationId),
                isRun: task.kind === GENERATION_KIND,
                failureOn: (seatModel) => modelFailureOf(task, seatModel, requestModel),
            },
        ];
    });
}

async function newestAssistantEntry(tx: Tx, conversationId: string): Promise<EntryRecord | undefined> {
    const query = { conversationId: toConversationId(conversationId), order: "descending" } as const;
    let cursor: Cursor | undefined;
    do {
        const page = await tx.scanEntries(query, ENTRY_SCAN_PAGE_SIZE, cursor);
        const entry = page.items.find((item) => AssistantEntry.is(item));
        if (entry !== undefined) return entry;
        cursor = page.next;
    } while (cursor !== undefined);
    return undefined;
}

async function newestRun(tx: Tx, conversationId: string, status?: "terminal"): Promise<TaskRecord | undefined> {
    const page = await tx.scanTasks(
        {
            conversationId: toConversationId(conversationId),
            kind: GENERATION_KIND,
            order: "descending",
            ...(status !== undefined && { status }),
        },
        1,
    );
    return page.items[0];
}

/**
 * The failure of the conversation's newest run, with the id of its generation; undefined when that run ended another
 * way or still runs. It reads what pi-durable saved, so it is the same after a restart.
 */
export async function lastModelFailure(
    host: HarnessHost,
    conversationId: string,
): Promise<(ModelFailure & { runId: string }) | undefined> {
    const read = await internalHarness(host).commit(async (tx) => {
        const run = await newestRun(tx, conversationId);
        if (run === undefined || failedOutcomeOf(run) === undefined) return undefined;
        return { run, requestModel: requestModelIn(await newestAssistantEntry(tx, conversationId), run) };
    }, context);
    if (read === undefined) return undefined;
    const seatModel = (await readConversationMeta(host, conversationId))?.seat.model ?? null;
    const failure = modelFailureOf(read.run, seatModel, read.requestModel);
    return failure && { ...failure, runId: String(read.run.id) };
}

/**
 * How the conversation's newest finished run ended when it found no model to send to: `model` is the unknown model its
 * agent named, or null when the agent had none. Undefined when the run ended another way.
 */
export async function noModelEndOf(
    host: HarnessHost,
    conversationId: string,
): Promise<{ model: string | null } | undefined> {
    const run = await internalHarness(host).commit((tx) => newestRun(tx, conversationId, "terminal"), context);
    const model = run && modelOfNoModelEnd(run);
    return model === undefined ? undefined : { model };
}

/**
 * The job actions (S-004 REQ-005 to REQ-007): the one place each action's job write and side effect live. A job write
 * that block, complete or cancel go with is committed first, then the `afterWrite` hook runs, then the pi-durable
 * change is made (ADR-001 decision 4, second bounded exception; S-004 REQ-018). Complete and cancel close every
 * conversation of the job, and the hook runs again after the closed marks, before the aborts.
 */
import type { ServiceContext } from "../daemon/daemon.ts";
import { abortConversation, hasQueuedUserInput, type SubmittedInput } from "../host/conversation_control.ts";
import type { HarnessHost } from "../host/harness_host.ts";
import {
    abortAfterFailedClose,
    abortJobConversations,
    parkConversation,
    unparkConversation,
} from "../host/invocation.ts";
import { ConversationClosedError } from "../host/job_section.ts";
import type { ModelFailure } from "../host/model_failure.ts";
import { readConversationMeta } from "../host/seating.ts";
import { steerConversation } from "../host/steering.ts";
import { leadConversationOf } from "../service/job_operations.ts";
import { allEntries, STORE_PAGE_SIZE } from "../service/job_record_operations.ts";
import { blockResumeCount, type JobAuthor, rerunRequestId } from "./job_model.ts";
import { type Job, JobNotFoundError, JobRefusedError } from "./job_store.ts";
import type { JobsComponentOptions } from "./jobs_component.ts";

/** The request id prefix of the input that `jobs.resume` writes together with the resume. */
export const RESUME_REQUEST_PREFIX = "resume:";
/** The request id prefix of the note that the daemon's rerun writes together with the resume. */
const RERUN_REQUEST_PREFIX = "rerun:";

/** Closes the Blocked reason of a pi agent error (S-004 AC-008.10). */
export const RERUNS_BY_ITSELF = "(the job reruns by itself once the error clears)";

export type JobActionDeps = { ctx: ServiceContext; options: JobsComponentOptions };

/** Starts a To do job. A job that is In progress is returned unchanged, so repeating the start is safe. */
export async function startJob(deps: JobActionDeps, jobId: string): Promise<Job> {
    const { jobStore } = deps.ctx;
    const job = await jobStore.getJob(jobId);
    if (job.status === "in_progress") return job;
    return jobStore.applyAction(job.id, "start", {}, { kind: "daemon" });
}

// The invocation that stops a block: a conversation the lead awaits, else an invoked conversation of the job that runs.
async function activeInvocationOf(ctx: ServiceContext, jobId: string): Promise<string | undefined> {
    const leadId = await leadConversationOf(ctx.host, jobId);
    const awaited = leadId === undefined ? undefined : (await readConversationMeta(ctx.host, leadId))?.awaiting[0];
    if (awaited !== undefined) return awaited;
    for (const { id } of await ctx.host.listConversations()) {
        const meta = await readConversationMeta(ctx.host, id);
        if (meta?.jobId !== jobId || meta.isLead) continue;
        if ((await ctx.host.conversationInfo(id))?.busy) return id;
    }
    return undefined;
}

/**
 * Blocks the job with the reason, then parks its lead conversation to wait for an answer. The question text, the block
 * tool's mail text, goes to the job store's status-change hooks, which may refuse the block or write with it. A
 * `hold` is the daemon's held block at a lead's turn end: the line is the reason. A `modelError` is the pi agent error
 * the daemon blocks the job for: the job's mark and the error, when it is missing, are written with the block, and
 * the job resumes at once when its lead has moved to a model without an error since its run failed.
 */
export async function blockJob(
    deps: JobActionDeps,
    jobId: string,
    reason: string,
    author: JobAuthor,
    questionText?: string,
    hold?: { line: string; then: "resume" },
    modelError?: ModelFailure,
): Promise<Job> {
    const { ctx, options } = deps;
    const job = await ctx.jobStore.getJob(jobId);
    const activeInvocation = await activeInvocationOf(ctx, job.id);
    const leadId = await leadConversationOf(ctx.host, job.id);
    // Read before the block write, so input the lead takes after it is after this entry (S-004 REQ-018 rule 3).
    const blockedAfterEntry = leadId === undefined ? null : await ctx.host.readNewestEntryId(leadId);
    const blocked = await ctx.jobStore.applyAction(
        job.id,
        "block",
        {
            blockedReason: modelError === undefined ? reason : `${reason} ${RERUNS_BY_ITSELF}`,
            ...(activeInvocation !== undefined && { activeInvocation }),
            ...(blockedAfterEntry !== null && { blockedAfterEntry }),
            ...(questionText !== undefined && { questionText }),
            ...(hold !== undefined && { hold }),
            ...(modelError !== undefined && {
                modelErrorWrite: (tx) => ctx.modelErrors.addMissing(tx, modelError),
            }),
        },
        author,
    );
    await options.afterWrite?.("job-blocked", job.id);
    if (leadId === undefined) return blocked;
    await parkConversation(ctx.host, leadId, { waitingFor: "answer", continueOn: "each" });
    // Input that reached the lead between the block and the park has resumed the job and started the lead's run, so
    // the lead must not stay parked.
    if ((await ctx.jobStore.getJob(job.id)).status !== "blocked") {
        await unparkConversation(ctx.host, leadId);
        notifyJobResumed(ctx.host, job.id);
    } else if (await hasQueuedUserInput(ctx.host, leadId)) await resumeForQueuedInput(deps, job.id, leadId);
    // Not awaited: the rerun hands the job back to the turn-end rule, whose queue waits for this block.
    if (modelError !== undefined) void ctx.modelErrors.rerun();
    return blocked;
}

// Input submitted to the lead before the block and still queued is delivered to the parked lead without a submit-time
// notification, so the resume listener never sees it. It reaches the lead all the same (S-004 REQ-006).
async function resumeForQueuedInput(deps: JobActionDeps, jobId: string, leadId: string): Promise<void> {
    await deps.options.afterWrite?.("lead-input", jobId);
    await writeResume(deps, jobId, { kind: "daemon" });
    await unparkConversation(deps.ctx.host, leadId);
    notifyJobResumed(deps.ctx.host, jobId);
}

type JobResumedListener = (jobId: string) => void;

const jobResumedListeners = new WeakMap<HarnessHost, Set<JobResumedListener>>();

/**
 * Registers a listener that is called once a resume is written and its lead is no longer parked. The input that
 * resumes a job starts the lead's run before the resume is written, so the run can end while the job is still Blocked,
 * and this is what tells the turn-end rule. Returns the function that removes it.
 */
export function onJobResumed(host: HarnessHost, listener: JobResumedListener): () => void {
    const listeners = jobResumedListeners.get(host) ?? new Set<JobResumedListener>();
    jobResumedListeners.set(host, listeners);
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function notifyJobResumed(host: HarnessHost, jobId: string): void {
    for (const listener of [...(jobResumedListeners.get(host) ?? [])]) listener(jobId);
}

/**
 * Resumes a Blocked job and clears its reason. A job that is not Blocked is returned unchanged. With
 * `atBlockResumeCount` it resumes only the block of that count, and refuses a later one, or a held job, as `conflict`.
 */
export async function resumeJob(
    deps: JobActionDeps,
    jobId: string,
    author: JobAuthor,
    atBlockResumeCount?: number,
): Promise<Job> {
    const job = await writeResume(deps, jobId, author, atBlockResumeCount);
    notifyJobResumed(deps.ctx.host, job.id);
    return job;
}

/** What the lead receives when the daemon resumes its job after a pi agent error. */
export const RERUN_NOTE =
    "The daemon resumed the job because its model has no pi agent error now. Carry on with the job.";

/**
 * Resumes a job Blocked for a pi agent error whose lead's model has none now, with the daemon as author (S-004
 * REQ-006). The note reaches the lead before the resume is written, as for `jobs.resume`: a crash in between leaves
 * a Blocked job whose lead has input, which the startup repair resumes, and the request id makes a repeated note no
 * second one (ADR-001 decision 4, fifth bounded exception). Before each write it looks at the job again: one that was
 * answered meanwhile, and maybe blocked anew for another reason, is left as it is.
 */
export async function rerunJob(deps: JobActionDeps, jobId: string): Promise<void> {
    const { ctx, options } = deps;
    await options.afterWrite?.("model-error-cleared", jobId);
    const history = await allEntries((cursor) =>
        ctx.jobStore.listHistory(jobId, { limit: STORE_PAGE_SIZE, ...(cursor && { cursor }) }),
    );
    const count = blockResumeCount(history);
    const leadId = await ctx.modelErrors.leadToRerun(jobId);
    if (leadId === undefined) return;
    try {
        await steerConversation(ctx.host, leadId, {
            content: RERUN_NOTE,
            mode: "followUp",
            actor: { kind: "daemon" },
            requestId: rerunRequestId(jobId, count),
        });
    } catch (error) {
        // The job was completed or cancelled since.
        if (error instanceof ConversationClosedError) return;
        throw error;
    }
    await options.afterWrite?.("rerun-noted", jobId);
    try {
        await resumeJob(deps, jobId, { kind: "daemon" }, count);
    } catch (error) {
        // An answer resumed the job after the note, or a hold came, and what came then stands. A held job resumes once
        // it is released, with no second note.
        if (!isConflict(error)) throw error;
    }
}

const isConflict = (error: unknown): boolean => error instanceof JobRefusedError && error.code === "conflict";

async function writeResume(
    deps: JobActionDeps,
    jobId: string,
    author: JobAuthor,
    atBlockResumeCount?: number,
): Promise<Job> {
    const { jobStore } = deps.ctx;
    const job = await jobStore.getJob(jobId);
    if (job.status !== "blocked") return job;
    const input = atBlockResumeCount === undefined ? {} : { atBlockResumeCount };
    try {
        return await jobStore.applyAction(job.id, "resume", input, author);
    } catch (error) {
        if (!isConflict(error)) throw error;
        // Another resume was written since the read: the job is resumed, which is what this one asks for.
        const now = await jobStore.getJob(job.id);
        if (now.status !== "in_progress") throw error;
        return now;
    }
}

/**
 * Resumes a Blocked job when input reaches its lead conversation, with the daemon as author. The input is already
 * committed to the lead. An input of `jobs.resume` (`resume:`) or of a rerun (`rerun:`) is left to its caller, which
 * writes the resume itself.
 */
export async function resumeAfterLeadInput(deps: JobActionDeps, input: SubmittedInput): Promise<void> {
    if ([RESUME_REQUEST_PREFIX, RERUN_REQUEST_PREFIX].some((prefix) => input.requestId.startsWith(prefix))) return;
    const { ctx, options } = deps;
    const meta = await readConversationMeta(ctx.host, input.conversationId);
    if (!meta?.isLead || meta.jobId === null) return;
    try {
        const job = await ctx.jobStore.getJob(meta.jobId);
        if (job.status !== "blocked") return;
        await options.afterWrite?.("lead-input", job.id);
        await writeResume(deps, job.id, { kind: "daemon" });
        // A park that landed after the read above: the input is already in the lead, so it must not stay parked.
        if ((await readConversationMeta(ctx.host, input.conversationId))?.parked) {
            await unparkConversation(ctx.host, input.conversationId);
        }
        notifyJobResumed(ctx.host, job.id);
    } catch (error) {
        if (!(error instanceof JobNotFoundError)) throw error;
    }
}

type CloseFailures = {
    /** The errors thrown by the hook, which stands in for a crash: no recovery follows it. */
    hook: unknown[];
    /** The aborts and compaction stops that were rejected, each logged and attempted only once. */
    aborts: unknown[];
};

/** The steps after the Done or Cancelled write: the hook, the closed marks, the hook again and the aborts. */
async function closeAfterFinish(
    deps: JobActionDeps,
    action: "complete" | "cancel",
    jobId: string,
    failures: CloseFailures,
    ownConversationId?: string,
): Promise<void> {
    const { ctx, options } = deps;
    const runHook = async (point: Parameters<NonNullable<typeof options.afterWrite>>[0]): Promise<void> => {
        try {
            await options.afterWrite?.(point, jobId);
        } catch (error) {
            failures.hook.push(error);
            throw error;
        }
    };
    await runHook(action === "complete" ? "job-completed" : "job-cancelled");
    const reporting = {
        conversationId: ownConversationId,
        onError: (error: unknown) => {
            failures.aborts.push(error);
            logFinishFailure(ctx, jobId, "could not abort a conversation", error);
        },
    };
    await abortJobConversations(ctx.host, jobId, reporting, () => runHook("conversations-closed"));
}

function logFinishFailure(ctx: ServiceContext, jobId: string, what: string, error: unknown): void {
    ctx.logger.error(what, { jobId, cause: error instanceof Error ? error.message : String(error) });
}

type JobAnswerInput = { text: string; stagedFiles?: string[] };

async function heldCompleteInput(
    ctx: ServiceContext,
    jobId: string,
): Promise<{ activeInvocation?: string; blockedAfterEntry?: string }> {
    const activeInvocation = await activeInvocationOf(ctx, jobId);
    const leadId = await leadConversationOf(ctx.host, jobId);
    const blockedAfterEntry = leadId === undefined ? null : await ctx.host.readNewestEntryId(leadId);
    return {
        ...(activeInvocation !== undefined && { activeInvocation }),
        ...(blockedAfterEntry !== null && { blockedAfterEntry }),
    };
}

// The answer's staged files are the caller's to keep until the commit: a refusal or failure before it removes them.
async function writeFinish(
    deps: JobActionDeps,
    action: "complete" | "cancel",
    jobId: string,
    justification: string,
    author: JobAuthor,
    answer?: JobAnswerInput,
): Promise<Job> {
    const { ctx } = deps;
    try {
        const job = await ctx.jobStore.getJob(jobId);
        // A complete that a hook holds is a block, so it has the block's guard and the block's entry (S-004 REQ-005).
        const heldCompleteGuard = () => heldCompleteInput(ctx, job.id);
        const input = {
            justification,
            ...(action === "complete" && { heldCompleteGuard }),
            ...(answer !== undefined && { answer }),
        };
        return await ctx.jobStore.applyAction(job.id, action, input, author);
    } catch (error) {
        await ctx.jobStore.removeStagedAnswerFiles(answer?.stagedFiles ?? []).catch((removeError: unknown) => {
            logFinishFailure(ctx, jobId, "could not remove the staged answer files", removeError);
        });
        throw error;
    }
}

// A held completion: the job is Blocked, so the lead parks as after a block. A lead that called its own tool ends its
// run at the call; for a team member's call the lead's run is aborted, with no stop mark, so the job keeps its reason.
async function holdCompletion(deps: JobActionDeps, held: Job, ownConversationId?: string): Promise<Job> {
    const { ctx, options } = deps;
    await options.afterWrite?.("job-blocked", held.id);
    const leadId = await leadConversationOf(ctx.host, held.id);
    if (leadId === undefined) return held;
    await parkConversation(ctx.host, leadId, { waitingFor: "answer", continueOn: "each" });
    if (ownConversationId === undefined && (await ctx.host.conversationInfo(leadId))?.busy) {
        await abortConversation(ctx.host, leadId);
    }
    return held;
}

async function finishJob(
    deps: JobActionDeps,
    action: "complete" | "cancel",
    jobId: string,
    justification: string,
    author: JobAuthor,
    ownConversationId?: string,
    answer?: JobAnswerInput,
): Promise<Job> {
    const done = await writeFinish(deps, action, jobId, justification, author, answer);
    if (done.status === "blocked") return holdCompletion(deps, done, ownConversationId);
    return closeDoneJob(deps, action, done, ownConversationId);
}

// The job is Done, so a failure after the write must still abort what it can. A lead's own tool call does not
// fail on it: that would drop `terminate` and start another model turn. A team member's call fails `internal`
// with the original error. Repair rule 4 finishes what failed at the next start.
async function closeDoneJob(
    deps: JobActionDeps,
    action: "complete" | "cancel",
    done: Job,
    ownConversationId?: string,
): Promise<Job> {
    const { ctx } = deps;
    const failures: CloseFailures = { hook: [], aborts: [] };
    try {
        await closeAfterFinish(deps, action, done.id, failures, ownConversationId);
    } catch (error) {
        if (ownConversationId === undefined && failures.hook.includes(error)) throw error;
        logFinishFailure(ctx, done.id, "could not finish closing the job after the Done write", error);
        const onAbortError = (abortError: unknown) =>
            logFinishFailure(ctx, done.id, "could not abort a conversation", abortError);
        await abortAfterFailedClose(ctx.host, done.id, ownConversationId, onAbortError).catch(onAbortError);
        if (ownConversationId === undefined) throw error;
    }
    if (ownConversationId === undefined && failures.aborts.length > 0) throw failures.aborts[0];
    return done;
}

/**
 * Releases a held job by a team member naming a mail account (S-009 REQ-003). A held completion is then Done, and its
 * conversations are closed after the commit as any complete's are; a job held with `block` or `resume` stays Blocked.
 */
export async function releaseJob(
    deps: JobActionDeps,
    jobId: string,
    mailAccount: string,
    author: JobAuthor,
): Promise<Job> {
    const released = await deps.ctx.jobStore.releaseHold(jobId, mailAccount, author);
    return released.status === "done" ? closeDoneJob(deps, "complete", released) : released;
}

/**
 * Completes the job with its justification, then closes and aborts every conversation of the job. A lead that
 * completes from its own tool call names its conversation, which is closed and not aborted, and a failure after the
 * Done write is logged and not thrown.
 */
export function completeJob(
    deps: JobActionDeps,
    jobId: string,
    justification: string,
    author: JobAuthor,
    ownConversationId?: string,
    answer?: JobAnswerInput,
) {
    return finishJob(deps, "complete", jobId, justification, author, ownConversationId, answer);
}

/** Cancels the job with its justification, then closes and aborts every conversation of the job. */
export function cancelJob(deps: JobActionDeps, jobId: string, justification: string, author: JobAuthor) {
    return finishJob(deps, "cancel", jobId, justification, author);
}

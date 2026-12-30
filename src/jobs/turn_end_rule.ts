/**
 * The turn-end rule (S-004 REQ-008): when a lead's turn ends with its job In progress and nothing left to wait for,
 * the daemon either reminds the lead once or blocks the job, at once when the turn ended on a pi agent error. A To do
 * job whose lead's run ended on a pi agent error is started first, then judged the same way. The daemon is the actor of
 * the reminder and the author of the start and the block (S-001 v0.7 REQ-007).
 */
import { hasQueuedUserInput, hasSubmissionWithRequestId, isStopMarkLive } from "../host/conversation_control.ts";
import type { HarnessHost } from "../host/harness_host.ts";
import { watchInstance } from "../host/host_observation.ts";
import { lastModelFailure } from "../host/model_failure.ts";
import { endedWithNoModel } from "../host/model_wait.ts";
import { readConversationMeta } from "../host/seating.ts";
import { type SteerInput, steerConversation } from "../host/steering.ts";
import { leadConversationOf } from "../service/job_operations.ts";
import { allEntries, STORE_PAGE_SIZE } from "../service/job_record_operations.ts";
import { blockJob, type JobActionDeps, startJob } from "./job_actions.ts";
import { blockResumeCount, reminderRequestId, turnEndDecision } from "./job_model.ts";
import { type Job, JobNotFoundError, type JobStore } from "./job_store.ts";

/** What the reminder asks of the lead. */
export const REMINDER_TEXT =
    "Your turn ended, but the job is still In progress. Follow the lead's duty in your instructions: continue the " +
    "work, block the job with block_job, or complete it with complete_job.";

/**
 * A component's turn-end hook: asked for an In progress job whose lead waits for nothing and was not stopped by a team
 * member. A line makes the daemon block the job held, with that line as its reason and no reminder (CR-011).
 */
export type JobTurnEndHook = (job: Job) => Promise<{ line: string } | undefined>;

// The hooks of each daemon, by its job store, so daemons of one process keep their own.
const turnEndHooks = new WeakMap<JobStore, Set<JobTurnEndHook>>();

/** Registers a hook for the daemon whose job store this is; the returned function removes it. */
export function addTurnEndHook(jobStore: JobStore, hook: JobTurnEndHook): () => void {
    const hooks = turnEndHooks.get(jobStore) ?? new Set<JobTurnEndHook>();
    turnEndHooks.set(jobStore, hooks);
    hooks.add(hook);
    return () => {
        hooks.delete(hook);
    };
}

// The first line a hook answers, asking the hooks in the order they were registered.
async function heldLine(jobStore: JobStore, job: Job): Promise<string | undefined> {
    for (const hook of [...(turnEndHooks.get(jobStore) ?? [])]) {
        const answer = await hook(job);
        if (answer !== undefined) return answer.line;
    }
    return undefined;
}

// The lead waits for something while it is parked, awaits invoked conversations, runs, has input queued, or waits for a
// model (ADR-014 decision 2); an invoked conversation of the job that runs is work the lead is waiting on too. A queued
// entry write, such as a reset that an abort left behind, is not input the lead will act on, so it is not waited for.
async function isLeadWaiting(deps: JobActionDeps, jobId: string, leadId: string): Promise<boolean> {
    const { host } = deps.ctx;
    const meta = await readConversationMeta(host, leadId);
    if (meta === undefined || meta.parked !== null || meta.awaiting.length > 0) return true;
    if (meta.waitingForModel !== undefined) return true;
    if ((await host.conversationInfo(leadId))?.busy !== false) return true;
    if (await hasQueuedUserInput(host, leadId)) return true;
    for (const { id, busy } of await host.listConversations()) {
        if (busy && id !== leadId && (await readConversationMeta(host, id))?.jobId === jobId) return true;
    }
    return false;
}

// A team member's stop of the lead's run leaves a live stop mark, which blocks the job without a reminder.
async function isLeadStopped(host: HarnessHost, leadId: string): Promise<boolean> {
    const meta = await readConversationMeta(host, leadId);
    return meta !== undefined && (await isStopMarkLive(host, leadId, meta));
}

async function isJobLeadStopped(host: HarnessHost, jobId: string): Promise<boolean> {
    const leadId = await leadConversationOf(host, jobId);
    return leadId !== undefined && (await isLeadStopped(host, leadId));
}

/** A reminder the rule owes a lead conversation. */
export type PendingReminder = { leadId: string; input: SteerInput };

/** Submits a reminder. Submitting turns scheduling on, so the startup repair does it only after the host resumes. */
export async function submitReminder(host: HarnessHost, reminder: PendingReminder): Promise<void> {
    await steerConversation(host, reminder.leadId, reminder.input);
}

/**
 * Judges the job once its lead has stopped, and blocks it when the rule says so. It acts only for a job that the job
 * store holds, that is In progress, and whose lead waits for nothing. A To do job is judged only when its lead's newest
 * run ended on a pi agent error and no team member stopped the lead, and is started first. A reminder is spent when
 * pi-durable already holds a submission with its request id, which names the number of times the job has blocked or
 * resumed. A caller that already knows the job's lead conversation passes it, so the check does not look it up again. A
 * turn that ended on a pi agent error blocks the job with it, after a stop and a component's hold and before the
 * reminder. Returns the reminder the lead is owed, which the caller submits.
 */
export async function evaluateTurnEnd(
    deps: JobActionDeps,
    jobId: string,
    knownLeadId?: string,
): Promise<PendingReminder | undefined> {
    const { ctx } = deps;
    let job = await ctx.jobStore.getJob(jobId).catch((error: unknown) => {
        if (error instanceof JobNotFoundError) return undefined;
        throw error;
    });
    if (job === undefined || (job.status !== "to_do" && job.status !== "in_progress")) return undefined;
    const leadId = knownLeadId ?? (await leadConversationOf(ctx.host, job.id));
    if (leadId === undefined || (await isLeadWaiting(deps, job.id, leadId))) return undefined;

    const isStopped = await isLeadStopped(ctx.host, leadId);
    const modelError = await lastModelFailure(ctx.host, leadId);
    if (job.status === "to_do") {
        // A run on an unknown model ends before it takes a worker thread, which is what starts a job.
        if (isStopped || modelError === undefined) return undefined;
        job = await startJob(deps, job.id);
        await deps.options.afterWrite?.("job-started", job.id);
    }
    if (!isStopped) {
        const line = await heldLine(ctx.jobStore, job);
        if (line !== undefined) {
            // biome-ignore lint/suspicious/noThenProperty: `then` is the field name the specification gives the hold
            const hold = { line, then: "resume" } as const;
            await blockJob(deps, job.id, line, { kind: "daemon" }, undefined, hold);
            return undefined;
        }
    }

    const history = await allEntries((cursor) =>
        ctx.jobStore.listHistory(job.id, { limit: STORE_PAGE_SIZE, ...(cursor && { cursor }) }),
    );
    const requestId = reminderRequestId(job.id, blockResumeCount(history));
    const decision = turnEndDecision({
        definitionOfDone: job.definitionOfDone,
        isReminderSpent: await hasSubmissionWithRequestId(ctx.host, leadId, requestId),
        isStopped,
        ...(modelError !== undefined && { modelError }),
    });
    if (decision.kind !== "remind") {
        const cause = decision.kind === "block_for_model_error" ? modelError : undefined;
        await blockJob(deps, job.id, decision.reason, { kind: "daemon" }, undefined, undefined, cause);
        return undefined;
    }
    return { leadId, input: { content: REMINDER_TEXT, mode: "followUp", actor: { kind: "daemon" }, requestId } };
}

/** Applies the rule to the job once its lead has stopped: blocks the job or submits the reminder. */
export async function checkTurnEnd(deps: JobActionDeps, jobId: string, knownLeadId?: string): Promise<void> {
    const reminder = await evaluateTurnEnd(deps, jobId, knownLeadId);
    if (reminder !== undefined) await submitReminder(deps.ctx.host, reminder);
}

/**
 * Checks the job of each lead conversation whose run finishes, unless the run ended because its seat has no model,
 * which is no turn end (ADR-014 decision 2), and of another conversation of a job whose lead is stopped, and of each
 * lead handed to `leadStopped`, one at a time in the order the runs finished. `jobResumed` checks a job whose resume
 * was just written, in the same queue: its lead's run may have ended while the job was still Blocked. `ready` settles
 * once the watch is in place, so runs that resume after a restart are seen.
 */
export function startTurnEndRule(deps: JobActionDeps): {
    stop(): void;
    ready: Promise<void>;
    leadStopped(leadId: string): void;
    jobResumed(jobId: string): void;
} {
    const { ctx, options } = deps;
    let queue: Promise<void> = Promise.resolve();
    let isStopped = false;
    const check = async (conversationId: string, isRunEnd: boolean): Promise<void> => {
        if (isStopped) return;
        if (isRunEnd && (await endedWithNoModel(ctx.host, conversationId))) return;
        const meta = await readConversationMeta(ctx.host, conversationId);
        if (meta === undefined || meta.jobId === null) return;
        // The run of another conversation of the job matters only when its lead is stopped, which nothing else ends.
        if (!meta.isLead && !(await isJobLeadStopped(ctx.host, meta.jobId))) return;
        await options.afterWrite?.("turn-ended", meta.jobId);
        await checkTurnEnd(deps, meta.jobId);
    };
    const checkResumed = async (jobId: string): Promise<void> => {
        if (isStopped) return;
        const leadId = await leadConversationOf(ctx.host, jobId);
        if (leadId === undefined || (await endedWithNoModel(ctx.host, leadId))) return;
        await checkTurnEnd(deps, jobId, leadId);
    };
    const enqueue = (work: () => Promise<void>, subject: { conversation: string } | { job: string }): void => {
        queue = queue.then(() =>
            work().catch((error: unknown) => {
                options.logger.error("turn-end check failed", {
                    ...subject,
                    cause: error instanceof Error ? error.message : String(error),
                });
            }),
        );
    };
    const enqueueLead = (conversationId: string, isRunEnd: boolean): void =>
        enqueue(() => check(conversationId, isRunEnd), { conversation: conversationId });
    const watching = watchInstance(ctx.host, (event) => {
        if (event.type === "run_finished") enqueueLead(event.conversationId, true);
    });
    return {
        stop() {
            isStopped = true;
            watching.then((watch) => watch.stop()).catch(() => undefined);
        },
        ready: watching.then(() => undefined),
        leadStopped: (leadId) => enqueueLead(leadId, false),
        jobResumed: (jobId) => enqueue(() => checkResumed(jobId), { job: jobId }),
    };
}

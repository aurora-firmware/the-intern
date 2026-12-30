/**
 * The startup repair of jobs (S-004 REQ-018; ADR-001 decision 4, second bounded exception). A job write and the
 * pi-durable change it goes with are two commits, so a crash between them leaves a job and its conversations out of
 * step. These four rules, applied in this order to each job, and the turn-end check that follows them, are the only
 * recovery the daemon applies to jobs. Each rule that applies writes its `repair` history entry first, so a crash
 * before its change lets the rule apply again at the next start, and each rule is safe to repeat.
 */
import type { ServiceContext } from "../daemon/daemon.ts";
import { hasInputSince, hasQueuedUserInput, hasSubmissionWithRequestId } from "../host/conversation_control.ts";
import { continueWithHeld, parkConversation, unparkConversation } from "../host/invocation.ts";
import { markConversationsForAbort, markJobConversationsForAbort } from "../host/repair_abort.ts";
import { readConversationMeta } from "../host/seating.ts";
import {
    leadRefusedJustification,
    leadStartFor,
    leadStartRequestId,
    seatLeadConversation,
    submitLeadFirstInput,
} from "../service/job_operations.ts";
import { allEntries, STORE_PAGE_SIZE } from "../service/job_record_operations.ts";
import { ServiceError } from "../service/operations.ts";
import { type JobActionDeps, resumeJob } from "./job_actions.ts";
import { blockResumeCount } from "./job_model.ts";
import type { Job } from "./job_store.ts";
import { evaluateTurnEnd, type PendingReminder, submitReminder } from "./turn_end_rule.ts";

const DAEMON = { kind: "daemon" } as const;
const PAGE_SIZE = 500;

async function allJobs(ctx: ServiceContext): Promise<Job[]> {
    const jobs: Job[] = [];
    let cursor: string | undefined;
    do {
        const page = await ctx.jobStore.listJobs({ limit: PAGE_SIZE, ...(cursor && { cursor }) });
        jobs.push(...page.jobs);
        cursor = page.cursor;
    } while (cursor !== undefined);
    return jobs;
}

/**
 * What one listing of the conversations shows about a job: its lead, whether one of them isn't closed or runs, parks
 * or awaits, and the closed, idle ones, whose queued input only rule 4 reads, and only for a Done job.
 */
type JobConversations = { leadId?: string; isUnsettled: boolean; idleClosedIds: string[] };

// One pass over the conversations for the whole repair, so its cost grows with the conversations and the jobs, not
// with their product. No listener answers while the repair runs (S-002 REQ-002 step 7), so only the rules themselves
// change a conversation, and rule 1 reports the lead it starts. Rule 4 never turns scheduling on, so no run resumes.
async function indexConversations(ctx: ServiceContext): Promise<Map<string, JobConversations>> {
    const index = new Map<string, JobConversations>();
    for (const { id, busy } of await ctx.host.listConversations()) {
        const meta = await readConversationMeta(ctx.host, id);
        if (meta === undefined || meta.jobId === null) continue;
        const entry = index.get(meta.jobId) ?? { isUnsettled: false, idleClosedIds: [] };
        if (meta.isLead) entry.leadId = id;
        if (meta.closed !== true || busy || meta.parked !== null || meta.awaiting.length > 0) entry.isUnsettled = true;
        else entry.idleClosedIds.push(id);
        index.set(meta.jobId, entry);
    }
    return index;
}

// Input a conversation has not acted on: queued in its inbox (a queued write is not input), or waiting for a model,
// which the waiting fact records (ADR-014).
async function hasUnactedInput(ctx: ServiceContext, conversationId: string): Promise<boolean> {
    const meta = await readConversationMeta(ctx.host, conversationId);
    if (meta?.waitingForModel !== undefined) return true;
    return hasQueuedUserInput(ctx.host, conversationId);
}

// Input the lead has not taken: unacted input (see above), or held. A held message waits only for a lead parked for
// reports (S-004 REQ-012), so one beside a park for an answer is older than the block.
async function leadHoldsInput(ctx: ServiceContext, leadId: string): Promise<boolean> {
    const meta = await readConversationMeta(ctx.host, leadId);
    if (meta === undefined) return false;
    if (meta.held.length > 0 && meta.parked?.waitingFor !== "answer") return true;
    return hasUnactedInput(ctx, leadId);
}

// Input the lead took since the job blocked: an input entry after the one the block recorded (ADR-001 decision 4).
// A job blocked before that entry was recorded has none, so the scan does not apply to it.
async function leadTookInput(ctx: ServiceContext, leadId: string, jobId: string): Promise<boolean> {
    const blockedAfterEntry = await ctx.jobStore.blockedAfterEntryOf(jobId);
    return blockedAfterEntry !== null && hasInputSince(ctx.host, leadId, blockedAfterEntry);
}

/** Held messages rule 3 owes a lead conversation: delivered once the host has resumed, and the job resumed with them. */
export type PendingHeldDelivery = { conversationId: string; jobId: string };

/**
 * Rule 3: a Blocked job whose lead holds or took input is set In progress, and the lead continues with that input.
 * Delivering held messages submits input, which turns scheduling on, so the rule only records the repair and returns
 * the delivery still owed. The job stays Blocked until then, so a crash before the delivery applies the rule again,
 * and the turn-end check does not judge a lead that has not yet taken the input.
 */
async function applyRule3(
    deps: JobActionDeps,
    jobId: string,
    leadId: string | undefined,
): Promise<PendingHeldDelivery | undefined> {
    const { ctx } = deps;
    const job = await ctx.jobStore.getJob(jobId);
    if (job.status !== "blocked" || leadId === undefined) return undefined;
    const holds = await leadHoldsInput(ctx, leadId);
    if (!holds && !(await leadTookInput(ctx, leadId, job.id))) return undefined;
    await ctx.jobStore.recordRepair(job.id, {
        rule: 3,
        did: "Set the job In progress: its lead held or had taken input since the job blocked",
    });
    // The lead takes the input first and the resume follows it, as when the input arrives (S-004 REQ-006). Input the
    // lead already took, or input queued for it, leaves nothing to deliver, but a park for the answer that the block
    // made is cleared all the same: the lead continues, and the turn-end rule sees it as waiting for nothing.
    const meta = await readConversationMeta(ctx.host, leadId);
    if (meta?.held.length) return { conversationId: leadId, jobId: job.id };
    if (meta?.parked) await unparkConversation(ctx.host, leadId);
    await resumeJob(deps, job.id, DAEMON);
    return undefined;
}

/**
 * Whether rule 1 applies: the job isn't Done and has no lead conversation, or it is To do and its lead conversation
 * holds no submission with the first input's request id (a start cut short between the two commits). Only a To do job
 * with a known lead costs the submission read.
 */
async function needsLeadStart(ctx: ServiceContext, job: Job, leadId: string | undefined): Promise<boolean> {
    if (job.status === "done") return false;
    if (leadId === undefined) return true;
    if (job.status !== "to_do") return false;
    return !(await hasSubmissionWithRequestId(ctx.host, leadId, leadStartRequestId(job.id)));
}

/** A first input rule 1 owes a lead conversation: submitted once the host has resumed. */
export type PendingFirstInput = { conversationId: string; jobId: string; firstInput: string };

type Rule1Outcome = { leadId: string | undefined; marked: string[]; pending?: PendingFirstInput };

/**
 * Rule 1: a job that isn't Done and has no lead conversation gets it started, and a To do job whose lead never
 * received its first input gets that input submitted. A refused start cancels the job, and the aborts of its
 * conversations are marks, as in rule 4, because the normal cancel's abort turns scheduling on. So does the
 * submission of the first input, which is why the rule only seats the lead and returns the input still owed.
 * Returns the job's lead conversation after the rule, the conversations it marked for abort, and the pending input.
 */
async function applyRule1(deps: JobActionDeps, jobId: string, leadId: string | undefined): Promise<Rule1Outcome> {
    const { ctx, options } = deps;
    const job = await ctx.jobStore.getJob(jobId);
    if (!(await needsLeadStart(ctx, job, leadId))) return { leadId, marked: [] };
    const did =
        leadId === undefined
            ? "Started the lead conversation, which the job lacked"
            : "Submitted the first input of the lead conversation, whose start was cut short";
    await ctx.jobStore.recordRepair(job.id, { rule: 1, did });
    try {
        const start = await leadStartFor(ctx, job);
        const started = await seatLeadConversation(ctx, options.agents, start, options.afterWrite);
        const { jobId: startedJobId, firstInput } = start;
        return {
            leadId: started.conversationId,
            marked: [],
            pending: { conversationId: started.conversationId, jobId: startedJobId, firstInput },
        };
    } catch (error) {
        if (!(error instanceof ServiceError)) throw error;
        const justification = leadRefusedJustification(error);
        await ctx.jobStore.applyAction(job.id, "cancel", { justification }, DAEMON);
        return { leadId: undefined, marked: await markJobConversationsForAbort(ctx.host, job.id) };
    }
}

/** Rule 2: a Blocked job whose lead conversation isn't parked gets it parked for an answer. */
async function applyRule2(deps: JobActionDeps, jobId: string, leadId: string | undefined): Promise<void> {
    const { ctx } = deps;
    const job = await ctx.jobStore.getJob(jobId);
    if (job.status !== "blocked" || leadId === undefined) return;
    if ((await readConversationMeta(ctx.host, leadId))?.parked !== null) return;
    await ctx.jobStore.recordRepair(job.id, { rule: 2, did: "Parked the lead conversation of the Blocked job" });
    await parkConversation(ctx.host, leadId, { waitingFor: "answer", continueOn: "each" });
}

// Whether a Done job's conversations need rule 4: one isn't closed, runs, parks or awaits, or has queued input or input
// waiting for a model. A queued write is not input: a closed conversation runs nothing, so it is never placed and needs
// no repair.
async function needsClosing(ctx: ServiceContext, known: JobConversations): Promise<boolean> {
    if (known.isUnsettled) return true;
    for (const id of known.idleClosedIds) if (await hasUnactedInput(ctx, id)) return true;
    return false;
}

/**
 * Rule 4: a Done job with a conversation that isn't closed, or that is closed but still runs or has queued input,
 * gets its conversations closed and aborted: the closed marks are committed before the aborts. The aborts are marks
 * on the work, because ending it takes scheduling, which stays off until the daemon resumes the host after the repair.
 * Returns the conversations it marked, which the caller waits for once the host has resumed.
 * `listed` is the job as listed before the rules: a job that rule 1 cancels was not Done then, and that cancel
 * already closed its conversations, so the listing taken before it does not apply to it.
 * A closed conversation with a compaction still running is busy, because every live task counts, so it is unsettled
 * and this rule fires for it too; the abort then stops the compaction, which no closed mark stops by itself.
 */
async function applyRule4(deps: JobActionDeps, listed: Job, known: JobConversations): Promise<string[]> {
    const { ctx } = deps;
    if (listed.status !== "done" || !(await needsClosing(ctx, known))) return [];
    await ctx.jobStore.recordRepair(listed.id, {
        rule: 4,
        did: "Closed and aborted the conversations of the Done job",
    });
    return markJobConversationsForAbort(ctx.host, listed.id);
}

/**
 * A held job's lead never runs (S-004 REQ-018 as CR-011 amends it): its unfinished run is marked for abort, as rule 4's
 * aborts are, and nothing is closed, so its inbox, held messages and park stay as they are. Writes no `repair` entry:
 * marking a run that already ended does nothing, so the mark is safe to repeat.
 */
async function markHeldLead(deps: JobActionDeps, listed: Job, leadId: string | undefined): Promise<string[]> {
    if (listed.hold === undefined || leadId === undefined) return [];
    await markConversationsForAbort(deps.ctx.host, [leadId]);
    return [leadId];
}

/** What the repair leaves for the daemon to do once the host has resumed. */
export type RepairOutcome = {
    marked: string[];
    pendingFirstInputs: PendingFirstInput[];
    pendingHeldDeliveries: PendingHeldDelivery[];
    pendingReminders: PendingReminder[];
};

/** Submits the first inputs rule 1 owed. Call it after `host.resume()`: the submission turns scheduling on. */
export async function submitPendingFirstInputs(ctx: ServiceContext, pending: PendingFirstInput[]): Promise<void> {
    for (const input of pending) await submitLeadFirstInput(ctx, input.conversationId, input);
}

// The job's block-and-resume count, which changes with every block and every resume.
async function blockResumeCountOf(ctx: ServiceContext, jobId: string): Promise<number> {
    const history = await allEntries((cursor) =>
        ctx.jobStore.listHistory(jobId, { limit: STORE_PAGE_SIZE, ...(cursor && { cursor }) }),
    );
    return blockResumeCount(history);
}

/**
 * Delivers the held messages rule 3 owed, then resumes the job when the block rule 3 saw still stands. A delivery that
 * submitted input has already resumed the job, and a block the lead made since stands (S-004 REQ-005). Call it after
 * `host.resume()`: the submission turns scheduling on.
 */
export async function deliverPendingHeld(deps: JobActionDeps, pending: PendingHeldDelivery[]): Promise<void> {
    for (const { conversationId, jobId } of pending) {
        const countBefore = await blockResumeCountOf(deps.ctx, jobId);
        await continueWithHeld(deps.ctx.host, conversationId);
        if ((await blockResumeCountOf(deps.ctx, jobId)) === countBefore) await resumeJob(deps, jobId, DAEMON);
    }
}

/** Submits the reminders the turn-end check owed. Call it after `host.resume()`: the submission turns scheduling on. */
export async function submitPendingReminders(ctx: ServiceContext, pending: PendingReminder[]): Promise<void> {
    for (const reminder of pending) await submitReminder(ctx.host, reminder);
}

/**
 * Applies the four repair rules to every job, then the turn-end rule (S-004 REQ-008) to each In progress job whose
 * lead is idle and waits for nothing, and to each such To do job whose lead's newest run ended on a pi agent error and
 * was not stopped by a team member. The turn-end check is that rule applied to saved state, not a fifth repair.
 * The conversations are listed once, before the rules, so a Done job whose conversations are all closed and idle
 * costs one queued-input read per conversation and no other conversation read.
 * Returns the conversations rules 1 and 4 marked for abort, which end once the host resumes, and the first inputs,
 * held-message deliveries and reminders that rules 1 and 3 and the turn-end check owe, which are submitted then too.
 */
export async function repairJobs(deps: JobActionDeps): Promise<RepairOutcome> {
    const jobs = await allJobs(deps.ctx);
    const index = await indexConversations(deps.ctx);
    const leads = new Map<string, string>();
    const marked: string[] = [];
    const pendingFirstInputs: PendingFirstInput[] = [];
    const pendingHeldDeliveries: PendingHeldDelivery[] = [];
    for (const job of jobs) {
        const { id } = job;
        const known = index.get(id) ?? { isUnsettled: false, idleClosedIds: [] };
        const heldDelivery = job.hold === undefined ? await applyRule3(deps, id, known.leadId) : undefined;
        if (heldDelivery !== undefined) pendingHeldDeliveries.push(heldDelivery);
        const { leadId, marked: markedByRule1, pending } = await applyRule1(deps, id, known.leadId);
        marked.push(...markedByRule1);
        if (pending !== undefined) pendingFirstInputs.push(pending);
        if (leadId !== undefined) leads.set(id, leadId);
        if (heldDelivery === undefined) await applyRule2(deps, id, leadId);
        marked.push(...(await applyRule4(deps, job, known)));
        marked.push(...(await markHeldLead(deps, job, leadId)));
    }
    const pendingReminders: PendingReminder[] = [];
    if (deps.options.turnEndRule === false) {
        return { marked, pendingFirstInputs, pendingHeldDeliveries, pendingReminders };
    }
    // A lead that still owes its first input has not run a turn, so there is none to end; its run's end is checked
    // when it finishes after the resume.
    const awaitingFirstInput = new Set(pendingFirstInputs.map((pending) => pending.jobId));
    for (const { id } of jobs) {
        if (awaitingFirstInput.has(id)) continue;
        const reminder = await evaluateTurnEnd(deps, id, leads.get(id));
        if (reminder !== undefined) pendingReminders.push(reminder);
    }
    return { marked, pendingFirstInputs, pendingHeldDeliveries, pendingReminders };
}

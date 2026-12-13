/**
 * The per-job serial section and the closed checks (S-001 REQ-026; ADR-001 decision 4, first bounded exception). Every
 * conversation of a job closes when the job is Done. The daemon orders, per job, the job abort's closed-mark commits
 * with every input admission, control operation and creation of a conversation of the job, so none slips in between
 * the abort's listing of the job's conversations and its marks. The section is in-process: one daemon owns the database.
 */
import type { JobStatus } from "../jobs/job_model.ts";
import type { HarnessHost } from "./harness_host.ts";
import { readConversationMeta } from "./seating.ts";

export class ConversationClosedError extends Error {
    readonly conversationId: string;

    constructor(conversationId: string) {
        super(`Conversation "${conversationId}" is closed: its job is Done.`);
        this.name = "ConversationClosedError";
        this.conversationId = conversationId;
    }
}

export class JobDoneError extends Error {
    readonly jobId: string;

    constructor(jobId: string) {
        super(`Job "${jobId}" is Done, so its conversations are closed.`);
        this.name = "JobDoneError";
        this.jobId = jobId;
    }
}

/** Input to the lead of a held job is refused: a team member has to name a mail account first (S-009 REQ-003). */
export class JobHeldError extends Error {
    readonly conversationId: string;
    readonly line: string;

    constructor(conversationId: string, line: string) {
        super(`Conversation "${conversationId}" takes no input: its job is held. ${line}`);
        this.name = "JobHeldError";
        this.conversationId = conversationId;
        this.line = line;
    }
}

type JobHoldCheck = (jobId: string) => Promise<{ line: string } | undefined>;
type JobStatusCheck = (jobId: string) => Promise<JobStatus | undefined>;
type SectionHook = (conversationId: string) => void | Promise<void>;
type QueueHook = (jobId: string, conversationId: string) => void;

// The last section of each job that still holds or awaits work; a job with none has no entry.
const sectionTails = new WeakMap<HarnessHost, Map<string, Promise<void>>>();
const jobStatusChecks = new WeakMap<HarnessHost, JobStatusCheck>();
const jobHoldChecks = new WeakMap<HarnessHost, JobHoldCheck>();
const sectionHooks = new WeakMap<HarnessHost, SectionHook>();
const queueHooks = new WeakMap<HarnessHost, QueueHook>();

function tailsOf(host: HarnessHost): Map<string, Promise<void>> {
    const existing = sectionTails.get(host);
    if (existing !== undefined) return existing;
    const created = new Map<string, Promise<void>>();
    sectionTails.set(host, created);
    return created;
}

/**
 * Runs the work after every earlier section of the job has settled, whether it succeeded or failed. A section's work
 * never enters another section: a nested one would wait for the section that holds it.
 */
export function inJobSection<T>(host: HarnessHost, jobId: string, work: () => Promise<T>): Promise<T> {
    const tails = tailsOf(host);
    const result = (tails.get(jobId) ?? Promise.resolve()).then(work);
    const tail = result.then(
        () => undefined,
        () => undefined,
    );
    tails.set(jobId, tail);
    tail.then(() => {
        if (tails.get(jobId) === tail) tails.delete(jobId);
    });
    return result;
}

/**
 * Registers how the host learns a job's status. A new check replaces the old one; with none no job has a status. The
 * check answers `undefined` for a job that does not exist.
 */
export function setJobStatusCheck(host: HarnessHost, check: JobStatusCheck): () => void {
    jobStatusChecks.set(host, check);
    return () => {
        if (jobStatusChecks.get(host) === check) jobStatusChecks.delete(host);
    };
}

/**
 * Registers how the host learns a job's hold: the hold's line, or `undefined` for a job that is not held. A new check
 * replaces the old one; with none no job is held.
 */
export function setJobHoldCheck(host: HarnessHost, check: JobHoldCheck): () => void {
    jobHoldChecks.set(host, check);
    return () => {
        if (jobHoldChecks.get(host) === check) jobHoldChecks.delete(host);
    };
}

/** Test-only: runs after a closed check passed, still inside the section, so a test can hold the work there. */
export function setSectionHook(host: HarnessHost, hook: SectionHook): () => void {
    sectionHooks.set(host, hook);
    return () => {
        if (sectionHooks.get(host) === hook) sectionHooks.delete(host);
    };
}

/** Test-only: runs as work joins the job's section queue, in the same synchronous step, so a test can wait for the join. */
export function setQueueHook(host: HarnessHost, hook: QueueHook): () => void {
    queueHooks.set(host, hook);
    return () => {
        if (queueHooks.get(host) === hook) queueHooks.delete(host);
    };
}

/** Answers the job's status from the registered check, or `undefined` when there is none or the job does not exist. */
export async function readJobStatus(host: HarnessHost, jobId: string): Promise<JobStatus | undefined> {
    return jobStatusChecks.get(host)?.(jobId);
}

/** Throws `JobDoneError` when the registered check reports the job Done. */
export async function refuseIfJobDone(host: HarnessHost, jobId: string): Promise<void> {
    if ((await readJobStatus(host, jobId)) === "done") throw new JobDoneError(jobId);
}

/**
 * Answers whether the conversation is closed: its closed mark is set or its job is Done. The front desk and a
 * conversation without an `intern.conversation` document are never closed.
 */
export async function isConversationClosed(host: HarnessHost, conversationId: string): Promise<boolean> {
    const meta = await readConversationMeta(host, conversationId);
    if (meta === undefined || meta.jobId === null) return false;
    return meta.closed === true || (await readJobStatus(host, meta.jobId)) === "done";
}

/** Throws `ConversationClosedError` when the conversation is closed, then awaits the test hook. Call it in the section. */
export async function refuseIfClosed(host: HarnessHost, conversationId: string): Promise<void> {
    if (await isConversationClosed(host, conversationId)) throw new ConversationClosedError(conversationId);
    await sectionHooks.get(host)?.(conversationId);
}

/** Throws `JobHeldError` when the conversation leads a job the registered hold check reports held. Call it in the section. */
async function refuseIfLeadHeld(host: HarnessHost, conversationId: string): Promise<void> {
    const meta = await readConversationMeta(host, conversationId);
    if (meta === undefined || !meta.isLead || meta.jobId === null) return;
    const hold = await jobHoldChecks.get(host)?.(meta.jobId);
    if (hold !== undefined) throw new JobHeldError(conversationId, hold.line);
}

/**
 * Runs the work in the conversation's job section, after the closed check passes inside it. With `checkHold`, the hold
 * check follows the closed check and refuses the lead of a held job: only the paths that place a team member's or an
 * agent's input set it. The front desk and a conversation without an `intern.conversation` document run the work with
 * no section and no check.
 */
export async function inOpenConversation<T>(
    host: HarnessHost,
    conversationId: string,
    work: () => Promise<T>,
    options: { checkHold?: boolean } = {},
): Promise<T> {
    const meta = await readConversationMeta(host, conversationId);
    if (meta === undefined || meta.jobId === null) return work();
    queueHooks.get(host)?.(meta.jobId, conversationId);
    return inJobSection(host, meta.jobId, async () => {
        await refuseIfClosed(host, conversationId);
        if (options.checkHold === true) await refuseIfLeadHeld(host, conversationId);
        return work();
    });
}

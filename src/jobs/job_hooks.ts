/**
 * The job hooks a component registers through the component API (ADR-017 decision 2). A status-change hook is asked
 * before a job's status write and may refuse it. The work it returns writes inside that write's transaction and is
 * called back after its commit, so a component's write and the status change commit together or not at all (S-004
 * REQ-018). A read hook adds fields to the job `jobs.get` returns (S-004 Interfaces). The core names no component here:
 * it passes the change and runs what the hooks return.
 */
import type { HostSqlExecutor } from "../host/harness_host.ts";
import type { JobAction, JobAuthor } from "./job_model.ts";
import type { Job, MailHistoryEntry } from "./job_store.ts";

/**
 * A component's work in one job store transaction: its own SQL on the instance's one connection, and the `mail`
 * history entry of S-004 Interfaces, which the job history owns. A throw rolls back everything the transaction wrote.
 */
export type JobTransaction = Pick<HostSqlExecutor, "run" | "get" | "all"> & {
    addMailHistory(jobId: string, entry: MailHistoryEntry, author: JobAuthor): Promise<void>;
    /**
     * Holds a Blocked job: the hold's `then` is `block`, and the Blocked reason becomes the reason the job had, a blank
     * line and the line, with a history entry by the daemon. Refuses a job that is not Blocked with `JobRefusedError`.
     */
    holdBlocked(jobId: string, line: string): Promise<void>;
};

/** A status change a hook is asked about, before anything is written. */
export type JobStatusChange = {
    action: JobAction;
    /** The job as it was read before the write. */
    job: Job;
    author: JobAuthor;
    /**
     * The text the change gives the person who asked: a block's question as that person reads it, a complete's answer.
     * Undefined when the call gave none.
     */
    text?: string;
    /** The mail account a team member names to release a held job: only for the action `resume` of a held job. */
    mailAccount?: string;
};

/** What a hook adds to a status change it allows. */
export type JobStatusChangeWork = {
    /**
     * Runs in the status write's transaction, after the status is written; `job` is the job as that transaction read it
     * before the change. A throw rolls back the whole write and is a failed job store write (S-004 REQ-020).
     */
    write?(tx: JobTransaction, job: Job): Promise<void>;
    /**
     * Holds a lead's block: the store writes the Blocked reason as the lead's reason, a blank line and the line, and
     * the job's hold with `then` `block`.
     */
    hold?: { line: string };
    /** Called once the write has committed, never for a write that failed. */
    committed?(): void;
};

/**
 * Asked before a status write: returns the work the change brings, or undefined for none. Throwing
 * `JobChangeRefusedError` refuses the change: nothing is written, and the call fails with that error.
 */
export type JobStatusHook = (change: JobStatusChange) => Promise<JobStatusChangeWork | undefined>;

/** A mark a lead asks to write on its job: the request mark, or the mail category by name, null to clear it. */
export type LeadMarkChange = { mark: "request"; marked: boolean } | { mark: "category"; category: string | null };

/**
 * Asked by the lead's mark request and set category tools before their write (S-004 REQ-013): returns the reason the
 * mark is refused, or undefined to allow it. It writes nothing, so it pairs no write with the job change.
 */
export type LeadMarkHook = (job: Job, change: LeadMarkChange) => Promise<string | undefined>;

/** Returns the fields to add to the job `jobs.get` returns, or undefined to add none. */
export type JobReadHook = (job: Job) => Promise<Readonly<Record<string, unknown>> | undefined>;

/**
 * A status change a hook refused before anything was written. It is the caller's refusal, not a failed write. The
 * `code` is the service refusal an operation answers with: `invalid_input` unless the hook says `conflict`.
 */
export class JobChangeRefusedError extends Error {
    readonly jobId: string;
    readonly code: "conflict" | "invalid_input";

    constructor(jobId: string, message: string, code: "conflict" | "invalid_input" = "invalid_input") {
        super(message);
        this.name = "JobChangeRefusedError";
        this.jobId = jobId;
        this.code = code;
    }
}

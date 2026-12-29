/**
 * The mail policy of a block or a completion (S-004 REQ-018; S-009 REQ-014, REQ-015) and of a job's email details
 * (S-004 Interfaces). Email registers it on the jobs of the component API as a status-change hook and a read hook
 * (ADR-017 decision 2): the hook refuses a change that needs a mail text, writes the owed outbox row or the `not_sent`
 * entry in the job write's transaction, and wakes the senders after its commit.
 */
import type { CoreJobs } from "../core/api/component.ts";
import {
    type Job,
    type JobAuthor,
    JobChangeRefusedError,
    type JobStatusChangeWork,
    type LeadMarkChange,
    type MailHistoryEntry,
} from "../core/api/jobs.ts";
import { mailTxOf } from "./mail_store.ts";

/** One email the job write owes, stored as an outbox row in the same transaction. */
export type OwedMail = {
    key: string;
    account: string;
    kind: "question" | "result";
    recipients: string[];
    subject: string;
    mailText: string;
    inReplyTo: string | null;
    references: string | null;
};

export type MailDecision =
    | { kind: "none" }
    | { kind: "mail_text_required" }
    | { kind: "owe"; row: OwedMail }
    | { kind: "not_sent" }
    /**
     * The job's mail account was removed: the job holds the mail it owes (S-009 REQ-003). `row`, if any, is the new mail,
     * written `held`; `line` is the account line over all the job's held mail; `address` is the removed account's.
     */
    | { kind: "hold"; row?: OwedMail; line: string; address: string };

/** The email details `jobs.get` returns for a job that came by email (S-004 Interfaces). */
export type JobEmail = {
    account: string;
    sender: string;
    subject: string;
    /** The saved message and its attachments, as paths computed at the read. */
    message: { path: string; attachments: { name: string; size: number; path: string }[] } | null;
    thread: {
        direction: "received" | "sent";
        sender: string;
        recipients: string[];
        subject: string;
        date: string | null;
    }[];
};

/** For a completion, `mailText` carries the answer's text. */
export type MailAsk = { job: Job; author: JobAuthor; mailText: string | undefined };

export type MailPolicy = {
    /** The reason the lead's request mark or category is refused, or undefined to allow it (S-009 REQ-027, REQ-028). */
    checkLeadMark?(job: Job, change: LeadMarkChange): Promise<string | undefined>;
    forBlock(ask: MailAsk): Promise<MailDecision>;
    forComplete(ask: MailAsk): Promise<MailDecision>;
    emailDetails(job: Job): Promise<JobEmail | undefined>;
    /**
     * The account line that holds an In progress job at its lead's turn end, when the job holds mail of a removed
     * account (S-009 REQ-003); undefined when it holds none. A policy without it never holds a job there.
     */
    forTurnEnd?(job: Job): Promise<string | undefined>;
    /**
     * Refuses, with `JobChangeRefusedError`, an account a team member names to release a held job's mail unless it is
     * in the configuration file, owned, with an SMTP host. A policy without it accepts any account.
     */
    forResume?(job: Job, account: string): void;
    /** Called after the commit of a job write that owes mail, so the sender can take the row. */
    committed(): void;
};

/** A block or completion needs mail text that the caller did not give; nothing was written. */
export class MailTextRequiredError extends JobChangeRefusedError {
    constructor(jobId: string) {
        super(
            jobId,
            `Job "${jobId}" needs a mail text: its email is answered with it. Give the mail text and try again.`,
        );
        this.name = "MailTextRequiredError";
    }
}

// Writes the new mail of a hold as a `held` row, with the `account_removed` entry its removal would have written.
const heldRowWriter =
    (row: OwedMail, address: string): NonNullable<JobStatusChangeWork["write"]> =>
    async (tx, job) => {
        const mail = mailTxOf(tx);
        const stored = await mail.insertOutbox({ ...row, job: job.id });
        await mail.setOutboxState(stored.id, "held");
        await mail.addMailHistory(
            job.id,
            { mail: "account_removed", from: address, to: row.recipients, subject: row.subject },
            { kind: "daemon" },
        );
    };

// What the job write does for a decision: nothing, a refusal, the owed row with a wake-up, or the `not_sent` entry.
function workOf(decision: MailDecision, change: MailAsk, policy: MailPolicy): JobStatusChangeWork | undefined {
    switch (decision.kind) {
        case "none":
            return undefined;
        case "mail_text_required":
            throw new MailTextRequiredError(change.job.id);
        case "owe":
            return {
                write: async (tx, job) => {
                    await mailTxOf(tx).insertOutbox({ ...decision.row, job: job.id });
                },
                committed: () => policy.committed(),
            };
        case "hold":
            return {
                hold: { line: decision.line },
                ...(decision.row !== undefined && { write: heldRowWriter(decision.row, decision.address) }),
            };
        case "not_sent":
            return {
                write: async (tx, job) => {
                    const entry: MailHistoryEntry = {
                        mail: "not_sent",
                        from: job.mailAccount ?? "",
                        to: [],
                        subject: job.title,
                    };
                    await tx.addMailHistory(job.id, entry, change.author);
                },
            };
    }
}

// The release of a held job's mail: its `held` rows turn `owed` with the named account, in the release's transaction.
function releaseWork(job: Job, mailAccount: string, policy: MailPolicy): JobStatusChangeWork {
    policy.forResume?.(job, mailAccount);
    return {
        write: (tx, held) => mailTxOf(tx).releaseHeldMail(held.id, mailAccount),
        committed: () => policy.committed(),
    };
}

/**
 * Registers the policy as the jobs' status-change hook, asked for a block and a completion, as their read hook,
 * which adds `email` to a job that came by email, and as their turn-end hook, which holds an In progress job that
 * holds mail of a removed account. Returns the function that removes them.
 */
export function registerMailPolicy(
    jobs: Pick<CoreJobs, "onStatusChange" | "onRead"> & Partial<Pick<CoreJobs, "onTurnEnd" | "onLeadMark">>,
    policy: MailPolicy,
): () => void {
    const removeStatusHook = jobs.onStatusChange(async ({ action, job, author, text, mailAccount }) => {
        if (action === "resume" && mailAccount !== undefined) return releaseWork(job, mailAccount, policy);
        if (action !== "block" && action !== "complete") return undefined;
        const ask: MailAsk = { job, author, mailText: text };
        const decision = await (action === "block" ? policy.forBlock(ask) : policy.forComplete(ask));
        return workOf(decision, ask, policy);
    });
    const removeReadHook = jobs.onRead(async (job) => {
        if (job.mailAccount === undefined) return undefined;
        const email = await policy.emailDetails(job);
        return email === undefined ? undefined : { email };
    });
    const removeTurnEndHook = jobs.onTurnEnd?.(async (job) => {
        const line = await policy.forTurnEnd?.(job);
        return line === undefined ? undefined : { line };
    });
    const removeLeadMarkHook = jobs.onLeadMark?.(async (job, change) => policy.checkLeadMark?.(job, change));
    return () => {
        removeStatusHook();
        removeReadHook();
        removeTurnEndHook?.();
        removeLeadMarkHook?.();
    };
}

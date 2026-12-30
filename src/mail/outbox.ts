/**
 * The outbox (S-009 REQ-012 to REQ-015, REQ-022; ADR-001 decision 4). The mail policy decides the mail a block or a
 * completion owes, and the email details `jobs.get` returns: it reads through a job store read and never writes; the
 * job write inserts the owed row it returns, through the hook `registerMailPolicy` makes of it. The senders, one for
 * each account, send the `owed` rows once, oldest first.
 */
import { basename } from "node:path";
import type { Credential } from "../core/api/accounts.ts";
import type { CoreJobs, ModelErrorHook } from "../core/api/component.ts";
import { type Logger, STOP_BOUND_MS } from "../core/api/daemon.ts";
import { type Job, type JobAuthor, JobChangeRefusedError, type LeadMarkChange } from "../core/api/jobs.ts";
import { openImap } from "./imap_client.ts";
import {
    type HeldMail,
    heldBackNotice,
    heldMailLine,
    isAllowed,
    isTrustedSender,
    type MailAccount,
    type MailNotice,
    type MailNoticeText,
    modelErrorNotice,
    notAllowedRecipients,
    questionSubject,
    refusedNotice,
} from "./mail_model.ts";
import type { JobEmail, MailAsk, MailDecision, MailPolicy, OwedMail } from "./mail_policy.ts";
import {
    type MailMessageRow,
    type MailTx,
    mailTxOf,
    type NewOutboxRow,
    type OutboxRow,
    type OutboxState,
    readMail,
    writeMail,
} from "./mail_store.ts";
import { type ComposeAttachment, composeMessage, parseMessage } from "./mime.ts";
import { savedCopyPaths } from "./saved_copy.ts";
import { type SmtpOutcome, sendRaw } from "./smtp_client.ts";
import { categoriesInForce } from "./triage_categories.ts";

/** The job record reads and writes the policy and the senders make; a `JobStore` has them too. */
export type MailJobs = Pick<CoreJobs, "getJob" | "listHistory" | "readAnswerFile" | "transaction" | "read">;

export type MailPolicyDeps = {
    jobStore: MailJobs;
    /** The configured accounts, read at each ask so a change to the file is seen. */
    accounts: () => readonly MailAccount[];
    notice: () => MailNotice | undefined;
    mailDir: string;
    /** Called after the commit of a job write that owes mail, so the senders take the row. */
    committed?: () => void;
};

type Destination = { account: string; recipient: string; replyTo: "job" | "notice" };

// The states of rows that stand for an email of the job: not one the allowlist held back, the server refused or a
// removed account left unsent.
const THREAD_STATES: readonly OutboxState[] = ["owed", "sending", "sent", "may_not_have_gone_out"];
const ALL_STATES: readonly OutboxState[] = [...THREAD_STATES, "held_back", "refused", "account_removed"];

type Removal = { account: string; address: string };

const heldMailOf = (mail: { kind: string; recipients: readonly string[] }): HeldMail => ({
    kind: mail.kind === "result" || mail.kind === "question" ? mail.kind : "email",
    recipients: mail.recipients,
});

const isBlank = (text: string | undefined): text is undefined => text === undefined || text.trim() === "";

const canSend = (account: MailAccount | undefined): account is MailAccount =>
    account?.kind === "owned" && account.smtpHost !== undefined;

// The number in a key `question:<jobId>:<n>`.
const questionNumber = (row: OutboxRow): number => Number(row.key.slice(row.key.lastIndexOf(":") + 1));

async function blockCount(jobStore: MailJobs, job: Job): Promise<number> {
    let count = 0;
    let cursor: string | undefined;
    do {
        const page = await jobStore.listHistory(job.id, cursor === undefined ? {} : { cursor });
        count += page.entries.filter((entry) => entry.field === "status" && entry.new === "blocked").length;
        cursor = page.cursor;
    } while (cursor !== undefined);
    return count;
}

const outboxRowsOf = (jobStore: MailJobs, jobId: string, states: readonly OutboxState[]): Promise<OutboxRow[]> =>
    readMail(jobStore, (tx) => tx.outboxRowsOfJob(jobId, states));

const headersOf = (received: MailMessageRow[]): { inReplyTo: string | null; references: string | null } => {
    const ids = received.flatMap((row) => (row.messageId === null ? [] : [row.messageId]));
    return { inReplyTo: ids.at(-1) ?? null, references: ids.length === 0 ? null : ids.join(" ") };
};

// Oldest first; an email with no date yet, a composed-later sent row, goes last.
const byDate = (a: { date: string | null }, b: { date: string | null }): number => {
    const [left, right] = [a, b].map(({ date }) => (date === null ? Number.POSITIVE_INFINITY : Date.parse(date)));
    return left === right ? 0 : (left as number) < (right as number) ? -1 : 1;
};

export function createMailPolicy(deps: MailPolicyDeps): MailPolicy {
    const { jobStore } = deps;
    const accountNamed = (name: string | undefined) => deps.accounts().find((account) => account.name === name);
    const emailsOf = (jobId: string) => readMail(jobStore, (tx) => tx.emailRowsOf(jobId));

    // The job's account that can send, when the job came by email, and the sender of its first email.
    async function emailSender(job: Job): Promise<{ account: MailAccount; sender: string } | undefined> {
        const account = accountNamed(job.mailAccount);
        if (!canSend(account)) return undefined;
        const sender = (await emailsOf(job.id))[0]?.sender;
        return sender === null || sender === undefined ? undefined : { account, sender };
    }

    async function blockDestination(job: Job): Promise<Destination | undefined> {
        const email = await emailSender(job);
        if (email !== undefined && isAllowed(email.account.allow, email.sender)) {
            return { account: email.account.name, recipient: email.sender, replyTo: "job" };
        }
        const notice = deps.notice();
        if (notice === undefined || !canSend(accountNamed(notice.from))) return undefined;
        return { account: notice.from, recipient: notice.to, replyTo: "notice" };
    }

    // A question to the notice address replies to the job's first one there, once that one is composed.
    async function noticeHeaders(job: Job, recipient: string) {
        const rows = await outboxRowsOf(jobStore, job.id, ALL_STATES);
        const first = rows
            .filter((row) => row.kind === "question" && row.recipients.some((to) => to.toLowerCase() === recipient))
            .sort((a, b) => questionNumber(a) - questionNumber(b))[0];
        return { inReplyTo: first?.messageId ?? null, references: first?.messageId ?? null };
    }

    // The subject of the email that started the job, when it came by email.
    async function subjectOf(job: Job): Promise<{ startingSubject?: string }> {
        const subject = job.mailAccount === undefined ? undefined : (await emailsOf(job.id))[0]?.subject;
        return subject === null || subject === undefined ? {} : { startingSubject: subject };
    }

    // The removal of the job's account, when the job still names it (S-009 REQ-003).
    const removalOf = (job: Job): Promise<Removal | undefined> =>
        jobStore.read((tx) =>
            tx.get<Removal>("SELECT account, address FROM intern_mail_removed_jobs WHERE job = ?", job.id),
        );

    // The hold of a job of a removed account: the account line over the mail it already holds and the new mail, if any.
    async function lineOf(removal: Removal, job: Job, row: OwedMail | undefined): Promise<string> {
        const held = await outboxRowsOf(jobStore, job.id, ["held"]);
        const mails = row === undefined ? held : [...held, row];
        return heldMailLine(removal.account, mails.map(heldMailOf));
    }

    async function holdOf(removal: Removal, job: Job, row: OwedMail | undefined): Promise<MailDecision> {
        const line = await lineOf(removal, job, row);
        return { kind: "hold", line, address: removal.address, ...(row !== undefined && { row }) };
    }

    const hasHeldMail = async (job: Job): Promise<boolean> =>
        (await outboxRowsOf(jobStore, job.id, ["held"])).length > 0;

    // The sender of the job's first email: where a removed account's job owes its question and its result reply.
    async function firstSender(job: Job): Promise<string | undefined> {
        return (await emailsOf(job.id))[0]?.sender ?? undefined;
    }

    async function forRemovedBlock(removal: Removal, { job, author, mailText }: MailAsk): Promise<MailDecision> {
        const sender = author.kind === "agent" ? await firstSender(job) : undefined;
        let row: OwedMail | undefined;
        if (sender !== undefined) {
            if (isBlank(mailText)) return { kind: "mail_text_required" };
            const newest = await readMail(jobStore, (tx) => tx.newestQuestion(job.id));
            if (newest?.mailText !== mailText) {
                row = {
                    key: `question:${job.id}:${(await blockCount(jobStore, job)) + 1}`,
                    account: removal.account,
                    kind: "question",
                    recipients: [sender],
                    subject: questionSubject({ mailText, ...(await subjectOf(job)) }),
                    mailText,
                    ...headersOf(await emailsOf(job.id)),
                };
            }
        }
        if (row === undefined && !(await hasHeldMail(job))) return { kind: "none" };
        return holdOf(removal, job, row);
    }

    async function forRemovedComplete(removal: Removal, { job, author, mailText }: MailAsk): Promise<MailDecision> {
        const sender = job.requestMark === "true" ? await firstSender(job) : undefined;
        if (sender !== undefined && isBlank(mailText) && author.kind === "agent") return { kind: "mail_text_required" };
        let row: OwedMail | undefined;
        if (sender !== undefined && !isBlank(mailText)) {
            row = {
                key: `result:${job.id}`,
                account: removal.account,
                kind: "result",
                recipients: [sender],
                subject: questionSubject({ mailText, ...(await subjectOf(job)) }),
                mailText,
                ...headersOf(await emailsOf(job.id)),
            };
        }
        if (row === undefined && !(await hasHeldMail(job))) {
            return sender === undefined ? { kind: "none" } : withoutMailText(author);
        }
        return holdOf(removal, job, row);
    }

    // The account line over the mail an In progress job holds, once its lead's turn ends.
    async function forTurnEnd(job: Job): Promise<string | undefined> {
        const removal = await removalOf(job);
        if (removal === undefined || !(await hasHeldMail(job))) return undefined;
        return lineOf(removal, job, undefined);
    }

    // The account a team member names to release a held job's mail must be able to send.
    function forResume(job: Job, name: string): void {
        const account = accountNamed(name);
        if (account === undefined) {
            throw new JobChangeRefusedError(
                job.id,
                `There is no mail account named "${name}". Name an owned account with an SMTP host.`,
            );
        }
        if (!canSend(account)) {
            throw new JobChangeRefusedError(
                job.id,
                `The mail account "${name}" can't send: only an owned account with an SMTP host does. Name another.`,
            );
        }
    }

    async function forBlock(ask: MailAsk): Promise<MailDecision> {
        const removal = await removalOf(ask.job);
        return removal === undefined ? forLiveBlock(ask) : forRemovedBlock(removal, ask);
    }

    async function forLiveBlock({ job, author, mailText }: MailAsk): Promise<MailDecision> {
        if (author.kind !== "agent") return { kind: "none" };
        const destination = await blockDestination(job);
        if (destination === undefined) return { kind: "none" };
        if (isBlank(mailText)) return { kind: "mail_text_required" };
        const newest = await readMail(jobStore, (tx) => tx.newestQuestion(job.id));
        if (newest?.mailText === mailText) return { kind: "none" };
        const subject = questionSubject({ mailText, ...(await subjectOf(job)) });
        const headers =
            destination.replyTo === "job"
                ? headersOf(await emailsOf(job.id))
                : await noticeHeaders(job, destination.recipient.toLowerCase());
        const row: OwedMail = {
            key: `question:${job.id}:${(await blockCount(jobStore, job)) + 1}`,
            account: destination.account,
            kind: "question",
            recipients: [destination.recipient],
            subject,
            mailText,
            ...headers,
        };
        return { kind: "owe", row };
    }

    function withoutMailText(author: JobAuthor): MailDecision {
        if (author.kind === "agent") return { kind: "mail_text_required" };
        return author.kind === "team_member" ? { kind: "not_sent" } : { kind: "none" };
    }

    async function forComplete(ask: MailAsk): Promise<MailDecision> {
        const removal = await removalOf(ask.job);
        return removal === undefined ? forLiveComplete(ask) : forRemovedComplete(removal, ask);
    }

    async function forLiveComplete({ job, author, mailText }: MailAsk): Promise<MailDecision> {
        if (job.requestMark !== "true") return { kind: "none" };
        const email = await emailSender(job);
        if (email === undefined) return { kind: "none" };
        if (isBlank(mailText)) return withoutMailText(author);
        const row: OwedMail = {
            key: `result:${job.id}`,
            account: email.account.name,
            kind: "result",
            recipients: [email.sender],
            subject: questionSubject({ mailText, ...(await subjectOf(job)) }),
            mailText,
            ...headersOf(await emailsOf(job.id)),
        };
        return { kind: "owe", row };
    }

    async function receivedEntry(row: MailMessageRow, account: MailAccount | undefined) {
        const parsed = row.raw === null ? undefined : await parseMessage(row.raw);
        const addressed = [...(parsed?.to ?? []), ...(parsed?.cc ?? [])];
        const fallback = account === undefined ? [] : [account.address];
        return {
            direction: "received" as const,
            sender: row.sender ?? "",
            recipients: addressed.length === 0 ? fallback : addressed,
            subject: row.subject ?? "",
            date: row.date,
        };
    }

    async function sentEntry(row: OutboxRow) {
        const parsed = row.raw === null ? undefined : await parseMessage(row.raw);
        return {
            direction: "sent" as const,
            sender: accountNamed(row.account ?? undefined)?.address ?? "",
            recipients: row.recipients,
            subject: row.subject ?? "",
            date: parsed?.date ?? null,
        };
    }

    async function emailDetails(job: Job): Promise<JobEmail | undefined> {
        const emails = await emailsOf(job.id);
        const first = emails[0];
        if (job.mailAccount === undefined || first === undefined) return undefined;
        const account = accountNamed(job.mailAccount);
        const stored = first.attachments as { filename: string | null; size: number }[];
        const paths = savedCopyPaths(
            deps.mailDir,
            first.id,
            stored.map((attachment) => attachment.filename),
        );
        const thread = [
            ...(await Promise.all(emails.map((row) => receivedEntry(row, account)))),
            ...(await Promise.all((await outboxRowsOf(jobStore, job.id, THREAD_STATES)).map(sentEntry))),
        ].sort(byDate);
        return {
            account: job.mailAccount,
            sender: first.sender ?? "",
            subject: first.subject ?? "",
            message: {
                path: paths.message,
                attachments: stored.map((attachment, index) => ({
                    name: attachment.filename ?? basename(paths.attachments[index] as string),
                    size: attachment.size,
                    path: paths.attachments[index] as string,
                })),
            },
            thread,
        };
    }

    // The lead's marks (S-009 REQ-008, REQ-027, REQ-028). Clearing is never refused.
    async function checkLeadMark(job: Job, change: LeadMarkChange): Promise<string | undefined> {
        if (job.mailAccount === undefined) return undefined;
        const account = accountNamed(job.mailAccount);
        if (change.mark === "request") {
            if (!change.marked) return undefined;
            if (account?.kind === "monitored" || job.request.origin.kind === "mail_triage") {
                return (
                    `the email arrived in the monitored account "${job.mailAccount}", and a monitored account's ` +
                    "email is never a request to The Intern."
                );
            }
            if (account === undefined) return undefined;
            const sender = (await firstSender(job)) ?? null;
            if (isTrustedSender(account, sender, deps.notice()?.to)) return undefined;
            return (
                `the sender ${sender ?? "(none)"} is not one of the trusted senders of the mail account ` +
                `"${account.name}", so this email can't be a request. Record it as information.`
            );
        }
        if (change.category === null) return undefined;
        if (account === undefined) return `the mail account "${job.mailAccount}" is no longer configured.`;
        const names = categoriesInForce(account).map((category) => category.name);
        if (names.includes(change.category)) return undefined;
        if (names.length === 0) {
            return `the mail account "${account.name}" has no categories, so no category can be recorded.`;
        }
        return (
            `"${change.category}" is not a category of the mail account "${account.name}". Its categories are: ` +
            `${names.map((name) => `"${name}"`).join(", ")}.`
        );
    }

    return {
        checkLeadMark,
        forBlock,
        forComplete,
        forTurnEnd,
        forResume,
        emailDetails,
        committed: () => deps.committed?.(),
    };
}

export type OutboxPoint = "mail-sending" | "mail-sent";

/** One stored email holds at most this many bytes (S-009 REQ-015): a boundary of the stored email, not a limit on files. */
export const MAX_STORED_MAIL_BYTES = 1_000_000_000;

const TOO_LARGE_REASON = "too large to store";

export type OutboxDeps = {
    jobStore: MailJobs;
    /** The configured accounts, read at each send so a change to the file is seen. */
    accounts: () => readonly MailAccount[];
    notice: () => MailNotice | undefined;
    credential(account: MailAccount): Promise<Credential>;
    /** Whether the account is `ready`: an account in any other status sends nothing. */
    isReady(name: string): boolean;
    /**
     * A send ended `not_taken`, or the account's credential couldn't be had. A credential failure turns the account
     * `needs_sign_in`, any other error `failing`; the account is `ready` again by its retry or its sign-in.
     */
    fail(name: string, error: Error): void;
    logger: Logger;
    afterWrite?: (point: OutboxPoint) => Promise<void>;
    /** Test only: replaces `MAX_STORED_MAIL_BYTES`. */
    maxStoredMailBytes?: number;
    /** The mail clients' connection timeout; `MAIL_CONNECTION_TIMEOUT_MS` by default. */
    connectionTimeoutMs?: number;
    /** How long `stopAll` waits for the sends in flight: the daemon's stop bound, `STOP_BOUND_MS` by default. */
    stopBoundMs?: number;
};

/** One email an agent's `mail_send` call writes: its row is keyed by the conversation and the tool call. */
export type ToolMail = {
    conversationId: string;
    callId: string;
    role: string;
    job: string;
    account: string;
    to: string[];
    subject: string;
    text: string;
    attachments: ComposeAttachment[];
    inReplyTo?: string;
    references?: string[];
};

/** What became of a tool's email; a repeated call returns the same kind from its row. */
export type ToolSendResult =
    | { kind: "sent"; messageId: string; to: string[] }
    | { kind: "waiting" }
    | { kind: "not_ready"; account: string }
    | { kind: "held_back"; notAllowed: string[] }
    | { kind: "refused"; answer: string }
    | { kind: "unknown" }
    | { kind: "not_sent" };

export type Outbox = {
    /** Why the account can't send a tool's email, or undefined when it can: checked before any connection. */
    refusalFor(account: string): string | undefined;
    /** Sends a tool's email once, then copies it to the account's Sent folder. */
    sendFromTool(mail: ToolMail): Promise<ToolSendResult>;
    /**
     * Writes what became of a row's send in one transaction, with the history entry and the refused-mail notice it
     * owes. A pi agent error's email owes neither: what it has in their place is a log line.
     */
    record(row: OutboxRow, account: MailAccount, outcome: SmtpOutcome): Promise<void>;
    /** Wakes every started sender, after a commit that adds an owed row. */
    wake(): void;
    /** Starts the account's sender, which at once takes the account's owed rows. The account is `ready`. */
    startAccount(account: MailAccount): void;
    /** Ends the account's sender after the send in flight. */
    stopAccount(name: string): void;
    /** Ends every sender and waits for the sends in flight, within the stop bound. */
    stopAll(): Promise<void>;
};

const DAEMON_AUTHOR: JobAuthor = { kind: "daemon" };

type Sender = { name: string; isStopped: boolean; isQueued: boolean };

// The servers of these hosts file what is submitted over SMTP in Sent themselves.
const FILING_IMAP_HOSTS: readonly string[] = ["imap.gmail.com", "outlook.office365.com"];

export const skipsSentCopy = (imapHost: string): boolean => FILING_IMAP_HOSTS.includes(imapHost.toLowerCase());

const TOOL_PREFIX = "tool:";

// A tool row's kind is `tool:<role>` and its key `tool:<conversationId>:<toolCallId>`, so its `sent` entry has the
// agent as author even when the sender sends it after a restart.
const authorOf = (row: OutboxRow): JobAuthor =>
    row.kind.startsWith(TOOL_PREFIX)
        ? {
              kind: "agent",
              conversationId: row.key.slice(TOOL_PREFIX.length, row.key.indexOf(":", TOOL_PREFIX.length)),
              role: row.kind.slice(TOOL_PREFIX.length),
          }
        : DAEMON_AUTHOR;

const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

const REFERENCE_PATTERN = /<[^<>\s]+>/g;

const referencesOf = (references: string | null): string[] | undefined =>
    references?.match(REFERENCE_PATTERN) ?? undefined;

const MODEL_ERROR_KEY = "model-error:";

/**
 * Whether the row is the email of a pi agent error. It belongs to no job, so what becomes of a refused or uncertain
 * sending is only logged, and no other email is owed about it (S-009 REQ-022).
 */
export const isModelErrorMail = (row: OutboxRow): boolean => row.key.startsWith(MODEL_ERROR_KEY);

type NoticeSettings = Pick<OutboxDeps, "accounts" | "notice">;

/**
 * Adds the row of a notice to the notice address, in the transaction that writes what it tells, and returns whether it
 * did: without a notice address there is none.
 */
async function oweNotice(
    tx: MailTx,
    settings: NoticeSettings,
    job: string | null,
    { subject, text }: MailNoticeText,
    key: string,
): Promise<boolean> {
    const notice = settings.notice();
    const from = notice === undefined ? undefined : settings.accounts().find((account) => account.name === notice.from);
    if (notice === undefined || from === undefined) return false;
    await tx.insertOutbox({
        key,
        job,
        account: from.name,
        kind: "notice",
        recipients: [notice.to],
        subject,
        mailText: text,
        inReplyTo: null,
        references: null,
    });
    return true;
}

/**
 * The hook Email registers on a pi agent error that starts (ADR-019 decision 8): the notice address is owed one email,
 * which belongs to no job, and `committed` is called once the row is there.
 */
export function modelErrorMail(settings: NoticeSettings & { committed(): void }): ModelErrorHook {
    return async (tx, error) => {
        const key = `${MODEL_ERROR_KEY}${error.model}:${error.since}`;
        const isOwed = await oweNotice(mailTxOf(tx), settings, null, modelErrorNotice(error), key);
        return isOwed ? settings.committed : undefined;
    };
}

export function createOutbox(deps: OutboxDeps): Outbox {
    const { jobStore, logger } = deps;
    const senders = new Map<string, Sender>();
    // The newest pass of each account by name, so a sender started again waits for the one before it.
    const tails = new Map<string, Promise<void>>();

    const accountNamed = (name: string) => deps.accounts().find((account) => account.name === name);

    const wentToNotice = (row: OutboxRow): boolean => {
        const notice = deps.notice();
        return notice !== undefined && row.recipients.some((to) => sameAddress(to, notice.to));
    };

    async function writeHeldBack(tx: MailTx, row: OutboxRow, account: MailAccount, notAllowed: string[]) {
        const subject = row.subject ?? "";
        await tx.setOutboxState(row.id, "held_back");
        const entry = {
            mail: "held_back" as const,
            from: account.address,
            to: row.recipients,
            subject,
            notAllowed,
        };
        await tx.addMailHistory(row.job, entry, DAEMON_AUTHOR);
        const text = heldBackNotice({ account: account.name, recipients: notAllowed, subject });
        await oweNotice(tx, deps, row.job, text, `notice:${row.id}`);
    }

    const holdBack = (row: OutboxRow, account: MailAccount, notAllowed: string[]): Promise<void> =>
        writeMail(jobStore, (tx) => writeHeldBack(tx, row, account, notAllowed));

    // The result reply carries the kept copy of each file of its job's answer, under its name only (S-009 REQ-015).
    async function answerAttachments(row: OutboxRow): Promise<ComposeAttachment[]> {
        if (row.job === null || !row.key.startsWith("result:")) return [];
        const { answer } = await jobStore.getJob(row.job);
        const attachments: ComposeAttachment[] = [];
        for (let position = 1; position <= (answer?.files.length ?? 0); position++) {
            const kept = await jobStore.readAnswerFile(row.job, position);
            const chunks: Uint8Array[] = [];
            for await (const chunk of kept.content) chunks.push(chunk);
            attachments.push({
                filename: kept.name,
                contentType: "application/octet-stream",
                content: Buffer.concat(chunks),
            });
        }
        return attachments;
    }

    // Returns undefined when the daemon refused the composed result reply: it would be too large to store.
    async function markSending(row: OutboxRow, account: MailAccount): Promise<{ raw: Uint8Array } | undefined> {
        // A row that was sent once before goes out again as the same bytes, under its Message-ID and its thread row.
        if (row.raw !== null) {
            await writeMail(jobStore, (tx) => tx.setOutboxState(row.id, "sending"));
            await deps.afterWrite?.("mail-sending");
            return { raw: row.raw };
        }
        const attachments = await answerAttachments(row);
        const composed = await composeMessage({
            from: account.address,
            to: row.recipients,
            subject: row.subject ?? "",
            text: row.mailText ?? "",
            ...(attachments.length > 0 && { attachments }),
            ...(row.inReplyTo !== null && { inReplyTo: row.inReplyTo }),
            ...(referencesOf(row.references) !== undefined && { references: referencesOf(row.references) as string[] }),
        });
        if (
            row.key.startsWith("result:") &&
            composed.raw.byteLength > (deps.maxStoredMailBytes ?? MAX_STORED_MAIL_BYTES)
        ) {
            await writeMail(jobStore, async (tx) => {
                await tx.setOutboxState(row.id, "refused");
                await writeRefusal(tx, row, account, {
                    addresses: row.recipients,
                    reason: { daemonReason: TOO_LARGE_REASON },
                });
            });
            return undefined;
        }
        await writeMail(jobStore, async (tx) => {
            await tx.setOutboxState(row.id, "sending", { messageId: composed.messageId, raw: composed.raw });
            if (row.job === null) return;
            await tx.addThread({ messageId: composed.messageId, job: row.job, direction: "out" });
        });
        await deps.afterWrite?.("mail-sending");
        return { raw: composed.raw };
    }

    // Writes the refusals of a server: the `refused` entry with the answers and, unless the row went to the notice
    // address or is a pi agent error's email, one notice.
    async function writeRefusal(
        tx: MailTx,
        row: OutboxRow,
        account: MailAccount,
        refused: { addresses: string[]; reason: { serverAnswer: string } | { daemonReason: string } },
    ) {
        const subject = row.subject ?? "";
        const entry = {
            mail: "refused" as const,
            from: account.address,
            to: refused.addresses,
            subject,
            ...refused.reason,
        };
        await tx.addMailHistory(row.job, entry, DAEMON_AUTHOR);
        if (wentToNotice(row) || isModelErrorMail(row)) return;
        const text = refusedNotice({
            account: account.name,
            recipients: refused.addresses,
            subject,
            ...refused.reason,
        });
        await oweNotice(tx, deps, row.job, text, `refused:${row.id}`);
    }

    // The log line that stands for the history entry of a pi agent error's email, which has no job.
    function logModelErrorMail(row: OutboxRow, outcome: SmtpOutcome): void {
        if (!isModelErrorMail(row)) return;
        const fields = { account: row.account ?? "", subject: row.subject ?? "" };
        if (outcome.kind === "refused") {
            logger.error("pi agent error email refused by the mail server", { ...fields, answer: outcome.answer });
        } else if (outcome.kind === "unknown") {
            logger.error("pi agent error email may not have gone out", fields);
        }
    }

    async function record(row: OutboxRow, account: MailAccount, outcome: SmtpOutcome): Promise<void> {
        const subject = row.subject ?? "";
        if (outcome.kind === "sent") {
            await writeMail(jobStore, async (tx) => {
                await tx.setOutboxState(row.id, "sent");
                const entry = { mail: "sent" as const, from: account.address, to: outcome.accepted, subject };
                await tx.addMailHistory(row.job, entry, authorOf(row));
                if (outcome.refused.length === 0) return;
                const addresses = outcome.refused.map((refusal) => refusal.address);
                const answer = outcome.refused.map((refusal) => refusal.answer).join("; ");
                await writeRefusal(tx, row, account, { addresses, reason: { serverAnswer: answer } });
            });
            await deps.afterWrite?.("mail-sent");
        } else if (outcome.kind === "unknown") {
            await writeMail(jobStore, async (tx) => {
                await tx.setOutboxState(row.id, "may_not_have_gone_out");
                const entry = {
                    mail: "may_not_have_gone_out" as const,
                    from: account.address,
                    to: row.recipients,
                    subject,
                };
                await tx.addMailHistory(row.job, entry, DAEMON_AUTHOR);
            });
        } else if (outcome.kind === "refused") {
            await writeMail(jobStore, async (tx) => {
                await tx.setOutboxState(row.id, "refused", { serverAnswer: outcome.answer });
                await writeRefusal(tx, row, account, {
                    addresses: row.recipients,
                    reason: { serverAnswer: outcome.answer },
                });
            });
        }
        logModelErrorMail(row, outcome);
    }

    // Sends the bytes of a row that is `sending`. An outcome of `not_taken` puts the row back to `owed`.
    async function deliver(
        row: OutboxRow,
        account: MailAccount,
        raw: Uint8Array,
        credential: Credential,
    ): Promise<SmtpOutcome> {
        const outcome = await sendRaw({
            host: account.smtpHost as string,
            port: account.smtpPort as number,
            security: account.smtpSecurity,
            credential,
            envelope: { from: account.address, to: row.recipients },
            raw,
            ...(deps.connectionTimeoutMs !== undefined && { timeoutMs: deps.connectionTimeoutMs }),
        });
        if (outcome.kind === "not_taken") {
            await writeMail(jobStore, (tx) => tx.setOutboxState(row.id, "owed"));
            deps.fail(account.name, new Error(outcome.message));
        } else {
            await record(row, account, outcome);
        }
        return outcome;
    }

    // The account's credential, or undefined after the account was reported with the reason it has none.
    async function credentialOrFail(account: MailAccount): Promise<Credential | undefined> {
        try {
            return await deps.credential(account);
        } catch (error) {
            deps.fail(account.name, error instanceof Error ? error : new Error("the sign-in failed"));
            return undefined;
        }
    }

    // Sends one row. Returns false when the pass must stop: the row is still `owed` and the account can't send it now.
    async function send(row: OutboxRow, account: MailAccount): Promise<boolean> {
        const notAllowed = notAllowedRecipients(account, row.recipients, deps.notice()?.to);
        if (notAllowed.length > 0) {
            await holdBack(row, account, notAllowed);
            return true;
        }
        // Read before the row is `sending`: a row left `sending` says that the email may have gone out.
        const credential = await credentialOrFail(account);
        if (credential === undefined) return false;
        const sending = await markSending(row, account);
        if (sending === undefined) return true;
        const outcome = await deliver(row, account, sending.raw, credential);
        return outcome.kind !== "not_taken";
    }

    async function appendToSent(account: MailAccount, row: { messageId: string; raw: Uint8Array }): Promise<void> {
        const imap = await openImap({
            host: account.imapHost,
            port: account.imapPort,
            security: account.imapSecurity,
            credential: await deps.credential(account),
            idleSeconds: account.checkIntervalSeconds,
            ...(deps.connectionTimeoutMs !== undefined && { timeoutMs: deps.connectionTimeoutMs }),
        });
        try {
            const folder = await imap.specialFolder("sent");
            if (folder === undefined) throw new Error(`The account ${account.name} has no Sent folder.`);
            if (!(await imap.hasMessageId(folder, row.messageId))) await imap.append(folder, row.raw, ["\\Seen"]);
        } finally {
            await imap.logout();
        }
    }

    // One copy of a sent tool email in the account's Sent folder, then the `copied` mark. A failed copy leaves the mark
    // off: the next pass of a ready account tries again, and the send itself stands.
    const copying = new Set<string>();
    async function copyToSent(key: string, account: MailAccount): Promise<void> {
        const row = await readMail(jobStore, (tx) => tx.outboxByKey(key));
        if (row?.copied !== false || row.messageId === null || row.raw === null || copying.has(row.id)) return;
        copying.add(row.id);
        try {
            if (!skipsSentCopy(account.imapHost))
                await appendToSent(account, { messageId: row.messageId, raw: row.raw });
            await writeMail(jobStore, (tx) => tx.setOutboxState(row.id, "sent", { copied: true }));
        } catch (error) {
            const cause = error instanceof Error ? error.message : "the copy failed";
            logger.error("mail copy to Sent failed", { account: account.name, cause });
        } finally {
            copying.delete(row.id);
        }
    }

    async function copyPending(account: MailAccount): Promise<void> {
        const sent = await readMail(jobStore, (tx) => tx.rowsInState("sent", account.name));
        for (const row of sent) if (row.copied === false) await copyToSent(row.key, account);
    }

    async function sendOwed(sender: Sender): Promise<void> {
        while (!sender.isStopped && deps.isReady(sender.name)) {
            const account = accountNamed(sender.name);
            if (account?.smtpHost === undefined) return;
            const [row] = await readMail(jobStore, (tx) => tx.owedRows(sender.name));
            if (row === undefined) return;
            if (!(await send(row, account))) return;
            // The notice a row owed may belong to another account's sender.
            wake();
        }
    }

    async function pass(sender: Sender): Promise<void> {
        await sendOwed(sender);
        const account = accountNamed(sender.name);
        if (account === undefined || sender.isStopped || !deps.isReady(sender.name)) return;
        await copyPending(account);
    }

    function enqueue(sender: Sender): void {
        if (sender.isQueued) return;
        sender.isQueued = true;
        const next = (tails.get(sender.name) ?? Promise.resolve()).then(async () => {
            sender.isQueued = false;
            await pass(sender);
        });
        tails.set(
            sender.name,
            next.catch((error: unknown) => {
                const message = error instanceof Error ? error.message : "the send failed";
                logger.error("mail sender failed", { account: sender.name, cause: message });
                deps.fail(sender.name, error instanceof Error ? error : new Error(message));
            }),
        );
    }

    function wake(): void {
        for (const sender of senders.values()) enqueue(sender);
    }

    function stopAccount(name: string): void {
        const sender = senders.get(name);
        if (sender === undefined) return;
        sender.isStopped = true;
        senders.delete(name);
    }

    function resultOfRow(row: OutboxRow): ToolSendResult {
        switch (row.state) {
            case "owed":
                return { kind: "waiting" };
            case "sent":
                return { kind: "sent", messageId: row.messageId ?? "", to: row.recipients };
            case "held_back": {
                const account = accountNamed(row.account ?? "");
                const notAllowed =
                    account === undefined
                        ? row.recipients
                        : notAllowedRecipients(account, row.recipients, deps.notice()?.to);
                return { kind: "held_back", notAllowed };
            }
            case "refused":
                return { kind: "refused", answer: row.serverAnswer ?? "" };
            case "account_removed":
                return { kind: "not_sent" };
            default:
                return { kind: "unknown" };
        }
    }

    function refusalFor(name: string): string | undefined {
        const account = accountNamed(name);
        if (account === undefined) return `There is no mail account named "${name}".`;
        if (account.kind === "monitored") return `The mail account "${name}" is monitored: it never sends.`;
        if (account.smtpHost === undefined) return `The mail account "${name}" has no SMTP host to send through.`;
        return undefined;
    }

    async function sendFromTool(mail: ToolMail): Promise<ToolSendResult> {
        const key = `${TOOL_PREFIX}${mail.conversationId}:${mail.callId}`;
        const existing = await readMail(jobStore, (tx) => tx.outboxByKey(key));
        if (existing !== undefined) return resultOfRow(existing);
        if (!deps.isReady(mail.account)) return { kind: "not_ready", account: mail.account };
        const account = accountNamed(mail.account) as MailAccount;
        const owed: NewOutboxRow = {
            key,
            job: mail.job,
            account: account.name,
            kind: `${TOOL_PREFIX}${mail.role}`,
            recipients: mail.to,
            subject: mail.subject,
            mailText: mail.text,
            inReplyTo: mail.inReplyTo ?? null,
            references: mail.references?.join(" ") ?? null,
        };
        const notAllowed = notAllowedRecipients(account, mail.to, deps.notice()?.to);
        if (notAllowed.length > 0) {
            await writeMail(jobStore, async (tx) =>
                writeHeldBack(tx, await tx.insertOutbox(owed), account, notAllowed),
            );
            wake();
            return { kind: "held_back", notAllowed };
        }
        const composed = await composeMessage({
            from: account.address,
            to: mail.to,
            subject: mail.subject,
            text: mail.text,
            attachments: mail.attachments,
            ...(mail.inReplyTo !== undefined && { inReplyTo: mail.inReplyTo }),
            ...(mail.references !== undefined && { references: mail.references }),
        });
        const credential = await credentialOrFail(account);
        if (credential === undefined) {
            await writeMail(jobStore, (tx) => tx.insertOutbox(owed));
            return { kind: "waiting" };
        }
        const row = await writeMail(jobStore, async (tx) => {
            const inserted = await tx.insertOutbox(owed);
            const written = { messageId: composed.messageId, raw: composed.raw, copied: false };
            await tx.setOutboxState(inserted.id, "sending", written);
            await tx.addThread({ messageId: composed.messageId, job: mail.job, direction: "out" });
            return inserted;
        });
        await deps.afterWrite?.("mail-sending");
        const outcome = await deliver(row, account, composed.raw, credential);
        if (outcome.kind === "not_taken") return { kind: "waiting" };
        if (outcome.kind === "refused") return { kind: "refused", answer: outcome.answer };
        if (outcome.kind === "unknown") return { kind: "unknown" };
        await copyToSent(key, account);
        return { kind: "sent", messageId: composed.messageId, to: row.recipients };
    }

    return {
        refusalFor,
        sendFromTool,
        record,
        wake,
        startAccount(account) {
            const sender = senders.get(account.name) ?? { name: account.name, isStopped: false, isQueued: false };
            senders.set(account.name, sender);
            enqueue(sender);
        },
        stopAccount,
        async stopAll() {
            for (const name of [...senders.keys()]) stopAccount(name);
            let timer: NodeJS.Timeout | undefined;
            const bound = new Promise<void>((resolve) => {
                timer = setTimeout(resolve, deps.stopBoundMs ?? STOP_BOUND_MS);
            });
            await Promise.race([Promise.all(tails.values()), bound]);
            clearTimeout(timer);
        },
    };
}

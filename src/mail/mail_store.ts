// The mail store (S-009 REQ-009, REQ-021, REQ-022; ADR-001 decision 4): reads and writes the `intern_mail_` tables in
// a job store transaction of the component API (ADR-017 decision 2). It imports no pi package, no mail library and no
// other mail module.

import { randomUUID } from "node:crypto";
import type { CoreJobs } from "../core/api/component.ts";
import type { JobAuthor, JobTransaction, MailHistoryEntry } from "../core/api/jobs.ts";
import { type HeldMail, heldMailLine, type MailKind } from "./mail_model.ts";

// The SQL of a job store transaction, which every function but `markAccountRemoved` needs alone.
type SqlExecutor = Pick<JobTransaction, "run" | "get" | "all">;

export type MailRoute = "new" | "related" | "input";
export type ThreadDirection = "in" | "out";
export type OutboxState =
    | "owed"
    | "sending"
    | "sent"
    | "held_back"
    | "refused"
    | "held"
    | "account_removed"
    | "may_not_have_gone_out";

/** The outbox kind of a reminder's email (S-009 REQ-030). */
export const REMINDER_KIND = "reminder";

export type NewMessage = {
    account: string;
    /** The kind of the account it came through, kept after the account is removed (S-009 REQ-030). */
    accountKind: MailKind;
    uidvalidity: number;
    uid: number;
    messageId: string | null;
    inReplyTo: string | null;
    references: string | null;
    sender: string | null;
    subject: string | null;
    date: string | null;
    raw: Uint8Array;
    size: number;
    attachments: unknown[];
    route: MailRoute | null;
    job: string | null;
};

export type MailMessageRow = Omit<NewMessage, "raw"> & { id: string; raw: Uint8Array | null; outcome: string | null };

export type IntakeRecord = { uidvalidity: number; nextUid: number; identity: string };

export type NewOutboxRow = {
    key: string;
    /** Null for mail of no job: a reminder's email, its refused-mail notice and a pi agent error's email. */
    job: string | null;
    account: string | null;
    kind: string;
    recipients: string[];
    subject: string | null;
    mailText: string | null;
    inReplyTo: string | null;
    references: string | null;
};

export type OutboxRow = NewOutboxRow & {
    id: string;
    messageId: string | null;
    raw: Uint8Array | null;
    state: OutboxState;
    serverAnswer: string | null;
    copied: boolean | null;
};

export type OutboxChange = {
    messageId?: string;
    raw?: Uint8Array;
    serverAnswer?: string;
    copied?: boolean;
};

type MessageColumns = {
    id: string;
    account: string;
    account_kind: MailKind;
    uidvalidity: number;
    uid: number;
    message_id: string | null;
    in_reply_to: string | null;
    refs: string | null;
    sender: string | null;
    subject: string | null;
    date: string | null;
    raw: Uint8Array | null;
    size: number | null;
    attachments: string | null;
    route: MailRoute | null;
    job: string | null;
    outcome: string | null;
};

type OutboxColumns = {
    id: string;
    key: string;
    job: string | null;
    account: string | null;
    kind: string;
    recipients: string;
    subject: string | null;
    mail_text: string | null;
    in_reply_to: string | null;
    refs: string | null;
    message_id: string | null;
    raw: Uint8Array | null;
    state: OutboxState;
    server_answer: string | null;
    copied: number | null;
};

const toMessage = (row: MessageColumns): MailMessageRow => ({
    id: row.id,
    account: row.account,
    accountKind: row.account_kind,
    uidvalidity: row.uidvalidity,
    uid: row.uid,
    messageId: row.message_id,
    inReplyTo: row.in_reply_to,
    references: row.refs,
    sender: row.sender,
    subject: row.subject,
    date: row.date,
    raw: row.raw,
    size: row.size ?? 0,
    attachments: JSON.parse(row.attachments ?? "[]"),
    route: row.route,
    job: row.job,
    outcome: row.outcome,
});

const toOutbox = (row: OutboxColumns): OutboxRow => ({
    id: row.id,
    key: row.key,
    job: row.job,
    account: row.account,
    kind: row.kind,
    recipients: JSON.parse(row.recipients),
    subject: row.subject,
    mailText: row.mail_text,
    inReplyTo: row.in_reply_to,
    references: row.refs,
    messageId: row.message_id,
    raw: row.raw,
    state: row.state,
    serverAnswer: row.server_answer,
    copied: row.copied === null ? null : row.copied === 1,
});

/** Keeps an existing row for the same (account, UIDVALIDITY, UID) with its route, and returns the row. */
async function saveMessage(tx: SqlExecutor, message: NewMessage): Promise<MailMessageRow> {
    await tx.run(
        `INSERT OR IGNORE INTO intern_mail_messages
            (id, account, account_kind, uidvalidity, uid, message_id, in_reply_to, refs, sender, subject, date, raw,
             size, attachments, route, job)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        randomUUID(),
        message.account,
        message.accountKind,
        message.uidvalidity,
        message.uid,
        message.messageId,
        message.inReplyTo,
        message.references,
        message.sender,
        message.subject,
        message.date,
        message.raw,
        message.size,
        JSON.stringify(message.attachments),
        message.route,
        message.job,
    );
    const row = await tx.get<MessageColumns>(
        "SELECT * FROM intern_mail_messages WHERE account = ? AND uidvalidity = ? AND uid = ?",
        message.account,
        message.uidvalidity,
        message.uid,
    );
    if (!row) throw new Error(`Saved email ${message.account}/${message.uidvalidity}/${message.uid} is not readable`);
    return toMessage(row);
}

async function recordIntakeOutcome(
    tx: SqlExecutor,
    id: string,
    result: { outcome: string; route?: MailRoute; job?: string },
): Promise<void> {
    await tx.run(
        "UPDATE intern_mail_messages SET outcome = ?, route = COALESCE(?, route), job = COALESCE(?, job) WHERE id = ?",
        result.outcome,
        result.route ?? null,
        result.job ?? null,
        id,
    );
}

async function readIntake(tx: SqlExecutor, account: string): Promise<IntakeRecord | undefined> {
    const row = await tx.get<{ uidvalidity: number; next_uid: number; identity: string }>(
        "SELECT uidvalidity, next_uid, identity FROM intern_mail_intake WHERE account = ?",
        account,
    );
    return row && { uidvalidity: row.uidvalidity, nextUid: row.next_uid, identity: row.identity };
}

async function writeIntake(tx: SqlExecutor, account: string, record: IntakeRecord): Promise<void> {
    await tx.run(
        `INSERT INTO intern_mail_intake (account, uidvalidity, next_uid, identity) VALUES (?, ?, ?, ?)
         ON CONFLICT (account) DO UPDATE SET
            uidvalidity = excluded.uidvalidity, next_uid = excluded.next_uid, identity = excluded.identity`,
        account,
        record.uidvalidity,
        record.nextUid,
        record.identity,
    );
}

/** Removes the intake record of every account not named. Saved messages stay: the jobs hold them. */
async function removeIntakeExcept(tx: SqlExecutor, accounts: readonly string[]): Promise<void> {
    const marks = accounts.map(() => "?").join(", ");
    await tx.run(`DELETE FROM intern_mail_intake WHERE account NOT IN (${marks})`, ...accounts);
}

/** Removes the account's intake record, so an intake started later takes only the mail that arrives after its start. */
async function removeIntake(tx: SqlExecutor, account: string): Promise<void> {
    await tx.run("DELETE FROM intern_mail_intake WHERE account = ?", account);
}

/** The emails an account skipped for a blocked sender, and the time of the last one. */
export type MailSkips = { count: number; lastAt?: string };

/** Counts one skipped email of the account and returns the new count. */
async function addSkip(tx: SqlExecutor, account: string, at: string): Promise<MailSkips> {
    await tx.run(
        `INSERT INTO intern_mail_skips (account, count, last_at) VALUES (?, 1, ?)
         ON CONFLICT (account) DO UPDATE SET count = count + 1, last_at = excluded.last_at`,
        account,
        at,
    );
    return (await skips(tx)).get(account) as MailSkips;
}

/** The skip record of each account that skipped an email. */
async function skips(tx: SqlExecutor): Promise<Map<string, MailSkips>> {
    const rows = await tx.all<{ account: string; count: number; last_at: string }>(
        "SELECT account, count, last_at FROM intern_mail_skips",
    );
    return new Map(rows.map((row) => [row.account, { count: row.count, lastAt: row.last_at }]));
}

/** Removes the skip record of every account not named, as the intake record of a removed account goes. */
async function removeSkipsExcept(tx: SqlExecutor, accounts: readonly string[]): Promise<void> {
    const marks = accounts.map(() => "?").join(", ");
    await tx.run(`DELETE FROM intern_mail_skips WHERE account NOT IN (${marks})`, ...accounts);
}

async function removeSkips(tx: SqlExecutor, account: string): Promise<void> {
    await tx.run("DELETE FROM intern_mail_skips WHERE account = ?", account);
}

/** The kind recorded for each account at its last start. */
async function accountKinds(tx: SqlExecutor): Promise<Map<string, string>> {
    const rows = await tx.all<{ account: string; kind: string }>("SELECT account, kind FROM intern_mail_account_kind");
    return new Map(rows.map((row) => [row.account, row.kind]));
}

async function recordAccountKind(tx: SqlExecutor, account: string, kind: string): Promise<void> {
    await tx.run("INSERT OR REPLACE INTO intern_mail_account_kind (account, kind) VALUES (?, ?)", account, kind);
}

async function forgetAccountKind(tx: SqlExecutor, account: string): Promise<void> {
    await tx.run("DELETE FROM intern_mail_account_kind WHERE account = ?", account);
}

async function addThread(
    tx: SqlExecutor,
    row: { messageId: string; job: string; direction: ThreadDirection },
): Promise<void> {
    await tx.run(
        "INSERT INTO intern_mail_thread (message_id, job, direction) VALUES (?, ?, ?)",
        row.messageId,
        row.job,
        row.direction,
    );
}

/** The job of each recorded `Message-ID` among those given. An unrecorded one is absent from the map. */
async function jobsOfMessageIds(tx: SqlExecutor, messageIds: readonly string[]): Promise<Map<string, string>> {
    const jobs = new Map<string, string>();
    for (const messageId of messageIds) {
        const row = await tx.get<{ job: string }>(
            "SELECT job FROM intern_mail_thread WHERE message_id = ? ORDER BY rowid LIMIT 1",
            messageId,
        );
        if (row) jobs.set(messageId, row.job);
    }
    return jobs;
}

async function insertOutbox(tx: SqlExecutor, row: NewOutboxRow): Promise<OutboxRow> {
    const id = randomUUID();
    await tx.run(
        `INSERT INTO intern_mail_outbox (id, key, job, account, kind, recipients, subject, mail_text, in_reply_to, refs, state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'owed')`,
        id,
        row.key,
        row.job,
        row.account,
        row.kind,
        JSON.stringify(row.recipients),
        row.subject,
        row.mailText,
        row.inReplyTo,
        row.references,
    );
    const stored = await outboxByKey(tx, row.key);
    if (!stored) throw new Error(`Outbox row ${row.key} is not readable`);
    return stored;
}

async function outboxByKey(tx: SqlExecutor, key: string): Promise<OutboxRow | undefined> {
    const row = await tx.get<OutboxColumns>("SELECT * FROM intern_mail_outbox WHERE key = ?", key);
    return row && toOutbox(row);
}

/** The account's `owed` rows, oldest first. */
function owedRows(tx: SqlExecutor, account: string): Promise<OutboxRow[]> {
    return rowsInState(tx, "owed", account);
}

async function setOutboxState(
    tx: SqlExecutor,
    id: string,
    state: OutboxState,
    change: OutboxChange = {},
): Promise<void> {
    await tx.run(
        `UPDATE intern_mail_outbox SET state = ?, message_id = COALESCE(?, message_id), raw = COALESCE(?, raw),
            server_answer = COALESCE(?, server_answer), copied = COALESCE(?, copied) WHERE id = ?`,
        state,
        change.messageId ?? null,
        change.raw ?? null,
        change.serverAnswer ?? null,
        change.copied === undefined ? null : Number(change.copied),
        id,
    );
}

/** Whether the `Message-ID` is that of a reminder's email The Intern sent (S-009 REQ-030). */
async function isReminderEmail(tx: SqlExecutor, messageId: string): Promise<boolean> {
    const row = await tx.get(
        "SELECT 1 FROM intern_mail_outbox WHERE message_id = ? AND kind = ?",
        messageId,
        REMINDER_KIND,
    );
    return row !== undefined;
}

/** Forgets a row whose email the server never took, so its key may be sent again. */
async function removeOutbox(tx: SqlExecutor, id: string): Promise<void> {
    await tx.run("DELETE FROM intern_mail_outbox WHERE id = ?", id);
}

/** The rows in one state, oldest first, for one account or for all. */
async function rowsInState(tx: SqlExecutor, state: OutboxState, account?: string): Promise<OutboxRow[]> {
    const rows =
        account === undefined
            ? await tx.all<OutboxColumns>("SELECT * FROM intern_mail_outbox WHERE state = ? ORDER BY rowid", state)
            : await tx.all<OutboxColumns>(
                  "SELECT * FROM intern_mail_outbox WHERE state = ? AND account = ? ORDER BY rowid",
                  state,
                  account,
              );
    return rows.map(toOutbox);
}

/** The job's rows in the given states, oldest first; no other job's row is read. */
async function outboxRowsOfJob(tx: SqlExecutor, job: string, states: readonly OutboxState[]): Promise<OutboxRow[]> {
    if (states.length === 0) return [];
    const marks = states.map(() => "?").join(", ");
    const rows = await tx.all<OutboxColumns>(
        `SELECT * FROM intern_mail_outbox WHERE job = ? AND state IN (${marks}) ORDER BY rowid`,
        job,
        ...states,
    );
    return rows.map(toOutbox);
}

type OwingJob = { status: string; letter: string; n: number; mail_account: string | null };

const heldMailOf = (row: OutboxRow): HeldMail => ({
    kind: row.kind === "result" || row.kind === "question" ? row.kind : "email",
    recipients: row.recipients,
});

/**
 * Settles the account's removal (S-009 REQ-003): records each of its jobs that isn't Done, then, for each job that owes
 * mail through it, holds the `owed` rows of a job that came by the account and turns the others `account_removed`, each
 * row with its history entry by the daemon. A Blocked job is held with them. Returns the short numbers of the Done
 * jobs whose reply it held. A row with no job is never held: it turns `account_removed`, with no history entry.
 * A job whose email came through a monitored account is never recorded: it owes no mail through the account, and its
 * questions go to the notice address. Its saved email's kind tells, since a removal forgets the account's own kind.
 */
async function markAccountRemoved(tx: JobTransaction, account: string, address: string): Promise<string[]> {
    await tx.run(
        `INSERT OR IGNORE INTO intern_mail_removed_jobs (job, account, address)
         SELECT j.id, ?, ? FROM intern_jobs j WHERE j.mail_account = ? AND j.status <> 'done'
         AND NOT EXISTS (SELECT 1 FROM intern_mail_messages m
             WHERE m.id = j.mail_message AND m.account_kind = 'monitored')`,
        account,
        address,
        account,
    );
    const rowsOfJob = new Map<string, OutboxRow[]>();
    for (const row of await rowsInState(tx, "owed", account)) {
        if (row.job === null) {
            await setOutboxState(tx, row.id, "account_removed");
            continue;
        }
        rowsOfJob.set(row.job, [...(rowsOfJob.get(row.job) ?? []), row]);
    }
    const heldResultReplies: string[] = [];
    for (const [job, rows] of rowsOfJob) {
        const owing = await tx.get<OwingJob>(
            "SELECT status, letter, n, mail_account FROM intern_jobs WHERE id = ?",
            job,
        );
        const cameByAccount = owing?.mail_account === account;
        for (const row of rows) {
            await setOutboxState(tx, row.id, cameByAccount ? "held" : "account_removed");
            await tx.addMailHistory(
                job,
                { mail: "account_removed", from: address, to: row.recipients, subject: row.subject ?? "" },
                { kind: "daemon" },
            );
        }
        if (!cameByAccount || owing === undefined) continue;
        if (owing.status === "blocked") await tx.holdBlocked(job, heldMailLine(account, rows.map(heldMailOf)));
        if (owing.status === "done") heldResultReplies.push(`${owing.letter}-${owing.n}`);
    }
    return heldResultReplies;
}

/** The names of the accounts that the jobs not Done came by. */
async function accountsOfOpenJobs(tx: SqlExecutor): Promise<string[]> {
    const rows = await tx.all<{ mail_account: string }>(
        "SELECT DISTINCT mail_account FROM intern_jobs WHERE mail_account IS NOT NULL AND status <> 'done'",
    );
    return rows.map((row) => row.mail_account);
}

/**
 * Releases the job's held mail (S-009 REQ-003): its `held` rows turn `owed` with the named account, and its
 * removed-account record goes.
 */
async function releaseHeldMail(tx: SqlExecutor, job: string, account: string): Promise<void> {
    await tx.run(
        "UPDATE intern_mail_outbox SET state = 'owed', account = ? WHERE job = ? AND state = 'held'",
        account,
        job,
    );
    await tx.run("DELETE FROM intern_mail_removed_jobs WHERE job = ?", job);
}

/** The job's newest question row that wasn't held back, or undefined. */
async function newestQuestion(tx: SqlExecutor, job: string): Promise<OutboxRow | undefined> {
    const row = await tx.get<OutboxColumns>(
        "SELECT * FROM intern_mail_outbox WHERE job = ? AND kind = 'question' AND state <> 'held_back' ORDER BY rowid DESC LIMIT 1",
        job,
    );
    return row && toOutbox(row);
}

/** The saved emails of one job, oldest first. */
async function emailRowsOf(tx: SqlExecutor, job: string): Promise<MailMessageRow[]> {
    const rows = await tx.all<MessageColumns>("SELECT * FROM intern_mail_messages WHERE job = ? ORDER BY rowid", job);
    return rows.map(toMessage);
}

/** The saved email that started the job; undefined for a job that didn't come by email. */
async function startingEmailOf(tx: SqlExecutor, job: string): Promise<MailMessageRow | undefined> {
    const row = await tx.get<MessageColumns>(
        "SELECT * FROM intern_mail_messages WHERE id = (SELECT mail_message FROM intern_jobs WHERE id = ?)",
        job,
    );
    return row && toMessage(row);
}

/** The store's functions bound to one job store transaction. */
export function bindMailStore(tx: JobTransaction) {
    return {
        saveMessage: (message: NewMessage) => saveMessage(tx, message),
        recordIntakeOutcome: (id: string, result: { outcome: string; route?: MailRoute; job?: string }) =>
            recordIntakeOutcome(tx, id, result),
        readIntake: (account: string) => readIntake(tx, account),
        writeIntake: (account: string, record: IntakeRecord) => writeIntake(tx, account, record),
        removeIntakeExcept: (accounts: readonly string[]) => removeIntakeExcept(tx, accounts),
        removeIntake: (account: string) => removeIntake(tx, account),
        addSkip: (account: string, at: string) => addSkip(tx, account, at),
        skips: () => skips(tx),
        removeSkipsExcept: (accounts: readonly string[]) => removeSkipsExcept(tx, accounts),
        removeSkips: (account: string) => removeSkips(tx, account),
        accountKinds: () => accountKinds(tx),
        recordAccountKind: (account: string, kind: string) => recordAccountKind(tx, account, kind),
        forgetAccountKind: (account: string) => forgetAccountKind(tx, account),
        addThread: (row: { messageId: string; job: string; direction: ThreadDirection }) => addThread(tx, row),
        jobsOfMessageIds: (messageIds: readonly string[]) => jobsOfMessageIds(tx, messageIds),
        insertOutbox: (row: NewOutboxRow) => insertOutbox(tx, row),
        outboxByKey: (key: string) => outboxByKey(tx, key),
        owedRows: (account: string) => owedRows(tx, account),
        setOutboxState: (id: string, state: OutboxState, change?: OutboxChange) =>
            setOutboxState(tx, id, state, change),
        isReminderEmail: (messageId: string) => isReminderEmail(tx, messageId),
        removeOutbox: (id: string) => removeOutbox(tx, id),
        rowsInState: (state: OutboxState, account?: string) => rowsInState(tx, state, account),
        outboxRowsOfJob: (job: string, states: readonly OutboxState[]) => outboxRowsOfJob(tx, job, states),
        markAccountRemoved: (account: string, address: string) => markAccountRemoved(tx, account, address),
        accountsOfOpenJobs: () => accountsOfOpenJobs(tx),
        releaseHeldMail: (job: string, account: string) => releaseHeldMail(tx, job, account),
        newestQuestion: (job: string) => newestQuestion(tx, job),
        emailRowsOf: (job: string) => emailRowsOf(tx, job),
        startingEmailOf: (job: string) => startingEmailOf(tx, job),
    };
}

export type MailStoreFunctions = ReturnType<typeof bindMailStore>;

/** The mail store's functions in one job store transaction, with the writer of `mail` history entries. */
export type MailTx = MailStoreFunctions & {
    /** Writes nothing for mail that belongs to no job. */
    addMailHistory(jobId: string | null, entry: MailHistoryEntry, author: JobAuthor): Promise<void>;
};

export function mailTxOf(tx: JobTransaction): MailTx {
    return {
        ...bindMailStore(tx),
        addMailHistory: async (jobId, entry, author) => {
            if (jobId !== null) await tx.addMailHistory(jobId, entry, author);
        },
    };
}

/** The jobs a mail write or read goes through: the component API's, or a job store in a test. */
export type MailJobAccess = Pick<CoreJobs, "transaction" | "read">;

/** Runs `work` in one job store transaction with the mail store. A throw rolls back everything it wrote. */
export function writeMail<T>(jobs: MailJobAccess, work: (tx: MailTx) => Promise<T>): Promise<T> {
    return jobs.transaction((tx) => work(mailTxOf(tx)));
}

/** Runs `work` for reads of the mail store, outside a write. */
export function readMail<T>(jobs: MailJobAccess, work: (tx: MailTx) => Promise<T>): Promise<T> {
    return jobs.read((tx) => work(mailTxOf(tx)));
}

/**
 * The fields of a job created for an email: its account and saved row, and, when it has a `Message-ID`, the thread row
 * that starts the job's thread, written in the job's insert transaction.
 */
export function emailJobFields(email: { account: string; savedId: string; messageId?: string | undefined }): {
    email: { account: string; savedId: string };
    writeOnCreate?: (tx: JobTransaction, jobId: string) => Promise<void>;
} {
    const { messageId } = email;
    const fields = { email: { account: email.account, savedId: email.savedId } };
    if (messageId === undefined) return fields;
    return {
        ...fields,
        writeOnCreate: (tx, jobId) => bindMailStore(tx).addThread({ messageId, job: jobId, direction: "in" }),
    };
}

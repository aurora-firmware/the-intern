/**
 * The reminder store (S-011 REQ-001, REQ-019; ADR-001 decision 4): reads and writes `intern_reminders_entries` in job
 * store transactions of the component API (ADR-017 decision 2).
 */
import type { CoreJobs } from "../core/api/component.ts";
import type { JobTransaction } from "../core/api/jobs.ts";
import {
    NOT_SENT_COUNT_DAYS,
    type ReminderChange,
    type ReminderDate,
    type ReminderDraft,
    type ReminderRecipient,
    type ReminderState,
} from "./reminder_model.ts";

/** Where a reminder was set (REQ-001). */
export type ReminderOrigin = { kind: "front_desk"; wayIn: string };

/** Where an email goes, and the sending account's address. */
export type SendAddresses = { to: string; from: string };

/** The last due time that ended. */
export type LastOutcome = { dueAt: string; at: string } & SendAddresses &
    ({ outcome: "sent" } | { outcome: "not_sent"; reason: string });

/** Why a reminder's email is overdue; `reason` is there once a look found that the email can't go out. */
export type Lateness = { since: string; reason?: string };

export type Reminder = {
    number: number;
    text: string;
    date: ReminderDate;
    /** The due time that comes next or is owed; null once the reminder has ended. */
    dueAt: Date | null;
    /** Present exactly while the reminder is late for `dueAt` (REQ-009). */
    late?: Lateness;
    state: ReminderState;
    recipient: ReminderRecipient;
    origin: ReminderOrigin;
    last?: LastOutcome;
    /** The addresses of the latest send Email was asked for, kept until its due time ends. */
    sending?: SendAddresses;
    createdAt: string;
};

export type NewReminder = ReminderDraft & { origin: ReminderOrigin; createdAt: Date };

export type ReminderPage = { state?: ReminderState; limit: number; cursor?: string };

/** One page of the list, with the two counts over all reminders (REQ-011). */
export type ReminderList = { reminders: Reminder[]; cursor?: string; late: number; notSent: number };

export type ReminderStore = {
    get(number: number): Promise<Reminder | undefined>;
    byCallKey(callKey: string): Promise<Reminder | undefined>;
    /** Keeps the reminder unless the call already set one, and returns the one kept (REQ-019). */
    insertOnce(callKey: string, reminder: NewReminder): Promise<{ reminder: Reminder; isNew: boolean }>;
    /**
     * The waiting ones first, soonest first, then the others, newest first. A cursor it didn't return throws. `late`
     * counts the late reminders, and `notSent` those whose last outcome is not sent and of the last 7 days before `now`.
     */
    list(page: ReminderPage, now: Date): Promise<ReminderList>;
    /** The waiting reminders whose due time has come, soonest first. */
    due(now: Date): Promise<Reminder[]>;
    /** Moves a recurring reminder to a later due time that it owes instead. */
    moveDueTime(number: number, dueAt: Date): Promise<Reminder>;
    /** Marks the reminder late, or gives a late one its new reason. */
    markLate(number: number, late: Lateness): Promise<Reminder>;
    /**
     * Keeps where an email is about to go, before Email is asked: after a crash the settings may name others, and
     * Email's own row has the sending account's name only.
     */
    recordSending(number: number, addresses: SendAddresses): Promise<Reminder>;
    /** Writes what a change names; a new due time drops the lateness, so the email it owed is no longer owed. */
    change(number: number, change: ReminderChange): Promise<Reminder>;
    /** Ends the reminder as cancelled, with no due time and no lateness. */
    cancel(number: number): Promise<Reminder>;
    /** Records the outcome of a send whose reminder no longer waits for that due time, and changes nothing else. */
    recordLast(number: number, last: LastOutcome): Promise<Reminder>;
    /** Records how a due time ended, so it is late no more: the reminder waits for `nextDueAt`, or ends with none. */
    endDueTime(number: number, last: LastOutcome, nextDueAt: Date | null): Promise<Reminder>;
};

type Row = {
    number: number;
    text: string;
    at: string | null;
    cron: string | null;
    due_at: string | null;
    state: ReminderState;
    recipient_kind: ReminderRecipient["kind"];
    recipient_address: string | null;
    origin: string;
    late_since: string | null;
    late_reason: string | null;
    last: string | null;
    created_at: string;
};

/** The `last` column: the last outcome, and beside it the addresses of a send whose due time hasn't ended. */
type StoredLast = Partial<LastOutcome> & { sending?: SendAddresses };

type Reads = Pick<JobTransaction, "get" | "all">;
type Cursor = { number: number; dueAt: string | null };

const SELECT = "SELECT * FROM intern_reminders_entries";
const DAY_MS = 86_400_000;

const readLast = (text: string | null): Pick<Reminder, "last" | "sending"> => {
    const { sending, ...last } = JSON.parse(text ?? "{}") as StoredLast;
    return { ...(last.outcome !== undefined && { last: last as LastOutcome }), ...(sending && { sending }) };
};

const toReminder = (row: Row): Reminder => ({
    number: row.number,
    text: row.text,
    date: row.cron === null ? { at: new Date(row.at as string) } : { cron: row.cron },
    dueAt: row.due_at === null ? null : new Date(row.due_at),
    ...(row.late_since !== null && {
        late: { since: row.late_since, ...(row.late_reason !== null && { reason: row.late_reason }) },
    }),
    state: row.state,
    recipient:
        row.recipient_kind === "address"
            ? { kind: "address", address: row.recipient_address as string }
            : { kind: "notice" },
    origin: JSON.parse(row.origin) as ReminderOrigin,
    ...readLast(row.last),
    createdAt: row.created_at,
});

const encodeCursor = (cursor: Cursor): string => Buffer.from(JSON.stringify(cursor)).toString("base64url");

const decodeCursor = (text: string): Cursor => {
    try {
        const { number, dueAt } = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as Partial<Cursor>;
        if (Number.isInteger(number) && (dueAt === null || typeof dueAt === "string")) {
            return { number: number as number, dueAt };
        }
    } catch {
        // Falls through to the error below.
    }
    throw new RangeError("cursor is not one reminders.list returned");
};

// The condition for what the list's order puts after the cursor; only a waiting reminder has a due time.
const afterCursor = ({ number, dueAt }: Cursor): { sql: string; params: (string | number)[] } =>
    dueAt === null
        ? { sql: "due_at IS NULL AND number < ?", params: [number] }
        : {
              sql: "(due_at IS NULL OR due_at > ? OR (due_at = ? AND number > ?))",
              params: [dueAt, dueAt, number],
          };

async function readByCallKey(tx: Reads, callKey: string): Promise<Reminder | undefined> {
    const row = await tx.get<Row>(`${SELECT} WHERE call_key = ?`, callKey);
    return row && toReminder(row);
}

async function readByNumber(tx: Reads, number: number): Promise<Reminder | undefined> {
    const row = await tx.get<Row>(`${SELECT} WHERE number = ?`, number);
    return row && toReminder(row);
}

export function createReminderStore(jobs: Pick<CoreJobs, "read" | "transaction">): ReminderStore {
    const update = (number: number, columns: string, ...values: (string | null)[]): Promise<Reminder> =>
        jobs.transaction(async (tx) => {
            await tx.run(`UPDATE intern_reminders_entries SET ${columns} WHERE number = ?`, ...values, number);
            return (await readByNumber(tx, number)) as Reminder;
        });

    return {
        get: (number) => jobs.read((tx) => readByNumber(tx, number)),
        byCallKey: (callKey) => jobs.read((tx) => readByCallKey(tx, callKey)),
        insertOnce: (callKey, { text, date, dueAt, recipient, origin, createdAt }) =>
            jobs.transaction(async (tx) => {
                const known = await readByCallKey(tx, callKey);
                if (known !== undefined) return { reminder: known, isNew: false };
                await tx.run(
                    `INSERT INTO intern_reminders_entries
                        (call_key, text, at, cron, due_at, state, recipient_kind, recipient_address, origin, created_at)
                     VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?)`,
                    callKey,
                    text,
                    date.at?.toISOString() ?? null,
                    date.cron ?? null,
                    dueAt.toISOString(),
                    recipient.kind,
                    recipient.address ?? null,
                    JSON.stringify(origin),
                    createdAt.toISOString(),
                );
                return { reminder: (await readByCallKey(tx, callKey)) as Reminder, isNew: true };
            }),
        list: ({ state, limit, cursor }, now) =>
            jobs.read(async (tx) => {
                const after = cursor === undefined ? undefined : afterCursor(decodeCursor(cursor));
                const conditions = [...(state === undefined ? [] : ["state = ?"]), ...(after ? [after.sql] : [])];
                const rows = await tx.all<Row>(
                    `${SELECT} ${conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`}
                     ORDER BY due_at IS NULL, due_at, CASE WHEN due_at IS NULL THEN -number ELSE number END LIMIT ?`,
                    ...(state === undefined ? [] : [state]),
                    ...(after?.params ?? []),
                    limit + 1,
                );
                const shown = rows.slice(0, limit);
                const last = shown.at(-1);
                const since = new Date(now.getTime() - NOT_SENT_COUNT_DAYS * DAY_MS).toISOString();
                // `last` can hold a send's addresses alone, with no outcome, so the outcome is tested, not the column.
                const counts = await tx.get<{ late: number; notSent: number }>(
                    `SELECT COALESCE(SUM(late_since IS NOT NULL), 0) AS late,
                            COALESCE(SUM(json_extract(last, '$.outcome') = 'not_sent' AND json_extract(last, '$.at') >= ?), 0)
                                AS notSent
                     FROM intern_reminders_entries`,
                    since,
                );
                return {
                    late: counts?.late ?? 0,
                    notSent: counts?.notSent ?? 0,
                    reminders: shown.map(toReminder),
                    ...(rows.length > limit &&
                        last && { cursor: encodeCursor({ number: last.number, dueAt: last.due_at }) }),
                };
            }),
        due: (now) =>
            jobs.read(async (tx) => {
                const rows = await tx.all<Row>(
                    `${SELECT} WHERE state = 'waiting' AND due_at <= ? ORDER BY due_at, number`,
                    now.toISOString(),
                );
                return rows.map(toReminder);
            }),
        moveDueTime: (number, dueAt) => update(number, "due_at = ?", dueAt.toISOString()),
        markLate: (number, { since, reason }) =>
            update(number, "late_since = ?, late_reason = ?", since, reason ?? null),
        recordSending: (number, { to, from }) =>
            update(number, "last = json_set(COALESCE(last, '{}'), '$.sending', json(?))", JSON.stringify({ to, from })),
        change: (number, { text, due, recipient }) => {
            const columns: string[] = [];
            const values: (string | null)[] = [];
            const write = (column: string, ...given: (string | null)[]): void => {
                columns.push(column);
                values.push(...given);
            };
            if (text !== undefined) write("text = ?", text);
            if (due !== undefined) {
                write(
                    "at = ?, cron = ?, due_at = ?",
                    due.at?.toISOString() ?? null,
                    due.cron ?? null,
                    due.dueAt.toISOString(),
                );
                write("late_since = NULL, late_reason = NULL");
            }
            if (recipient !== undefined)
                write("recipient_kind = ?, recipient_address = ?", recipient.kind, recipient.address ?? null);
            return update(number, columns.join(", "), ...values);
        },
        cancel: (number) => update(number, "state = 'cancelled', due_at = NULL, late_since = NULL, late_reason = NULL"),
        recordLast: (number, last) => update(number, "last = ?", JSON.stringify(last)),
        endDueTime: (number, last, nextDueAt) =>
            update(
                number,
                "state = ?, due_at = ?, last = ?, late_since = NULL, late_reason = NULL",
                nextDueAt === null ? last.outcome : "waiting",
                nextDueAt?.toISOString() ?? null,
                JSON.stringify(last),
            ),
    };
}

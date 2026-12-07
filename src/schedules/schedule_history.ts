// The saved history of schedule entries (S-007 REQ-006, REQ-009, REQ-016): the skipped fires in Schedules' own table
// `intern_schedules_skips`, and the run history read from it and from the core's schedule columns of `intern_jobs`.
// It reaches the database only through the job transactions of the component API (ADR-017 decision 3).

import type { CoreApi, CoreJobs } from "../core/api/component.ts";
import { FIRED_INSTANT_SQL, type Job, type JobTransaction } from "../core/api/jobs.ts";

type SqlExecutor = Pick<JobTransaction, "run" | "get" | "all">;
type SqlValue = string | number;

/** The instance feed's delta for a skipped fire (S-007 REQ-016; S-002 Interfaces), which Schedules publishes. */
export type ScheduleFireSkippedDelta = {
    type: "schedule_fire_skipped";
    entry: string;
    dueTime: string;
    reason: string;
    openRun?: string;
};

declare module "../core/api/component.ts" {
    interface ComponentDeltas {
        schedule_fire_skipped: ScheduleFireSkippedDelta;
    }
}

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 500;

/** A fire that created no job. `dueAt` is UTC, `dueTime` the local text, `openRun` the open scheduled run's number. */
export type ScheduleSkip = {
    entry: string;
    dueAt: string;
    dueTime: string;
    reason: string;
    openRun: string | null;
};

export type ScheduleRunItem = { kind: "run"; firedAt: string; job: Job } | { kind: "skip"; skip: ScheduleSkip };

type ItemKind = ScheduleRunItem["kind"];

// A run sorts before a skip at the same time, so the run's rank is the lower one.
const RANK: Record<ItemKind, number> = { run: 0, skip: 1 };

type HistoryCursor = { at: number; kind: ItemKind; rowid: number };

function encodeCursor(cursor: HistoryCursor): string {
    return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(text: string): HistoryCursor {
    try {
        const value = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as Partial<HistoryCursor>;
        if (
            Number.isInteger(value.at) &&
            (value.kind === "run" || value.kind === "skip") &&
            Number.isInteger(value.rowid)
        ) {
            return value as HistoryCursor;
        }
    } catch {
        // Falls through to the error below.
    }
    // The wording of the job store that held this code before ADR-017, kept so the refusal reads as it did.
    throw new RangeError("cursor is not one this job store returned");
}

/** Whether the source of `kind` can still hold an item after the cursor, and so the condition that selects them. */
function afterCursor(
    kind: ItemKind,
    timeExpression: string,
    cursorTime: SqlValue,
    cursor: HistoryCursor,
): { sql: string; params: SqlValue[] } {
    if (RANK[kind] > RANK[cursor.kind]) return { sql: `${timeExpression} <= ?`, params: [cursorTime] };
    if (RANK[kind] < RANK[cursor.kind]) return { sql: `${timeExpression} < ?`, params: [cursorTime] };
    return {
        sql: `(${timeExpression} < ? OR (${timeExpression} = ? AND rowid < ?))`,
        params: [cursorTime, cursorTime, cursor.rowid],
    };
}

type SkipRow = {
    rowid: number;
    entry: string;
    due_at: string;
    due_time: string;
    reason: string;
    open_run: string | null;
};

type Candidate = { at: number; kind: ItemKind; rowid: number; item: () => Promise<ScheduleRunItem> };

function checkLimit(limit: number | undefined): number {
    if (limit === undefined) return DEFAULT_LIST_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
        throw new RangeError(`limit must be a whole number from 1 to ${MAX_LIST_LIMIT}`);
    }
    return limit;
}

/** Writes the skip and reports whether it did. A row for the same entry and due time is left as it is. */
async function insertSkip(tx: SqlExecutor, skip: ScheduleSkip): Promise<boolean> {
    const existing = await tx.get<{ entry: string }>(
        "SELECT entry FROM intern_schedules_skips WHERE entry = ? AND due_at = ?",
        skip.entry,
        skip.dueAt,
    );
    if (existing) return false;
    await tx.run(
        "INSERT INTO intern_schedules_skips (entry, due_at, due_time, reason, open_run) VALUES (?, ?, ?, ?, ?)",
        skip.entry,
        skip.dueAt,
        skip.dueTime,
        skip.reason,
        skip.openRun,
    );
    return true;
}

/**
 * The newest `limit + 1` of the entry's jobs and of its skips, each read from its index and merged newest first.
 */
async function readScheduleRuns(
    executor: SqlExecutor,
    entry: string,
    page: { limit: number; cursor?: string | undefined },
    readJob: (id: string) => Promise<Job>,
): Promise<{ items: ScheduleRunItem[]; cursor?: string }> {
    const cursor = page.cursor === undefined ? undefined : decodeCursor(page.cursor);
    const jobCondition = cursor ? afterCursor("run", FIRED_INSTANT_SQL, cursor.at, cursor) : undefined;
    const skipCondition = cursor ? afterCursor("skip", "due_at", new Date(cursor.at).toISOString(), cursor) : undefined;
    const jobs = await executor.all<{ rowid: number; id: string; schedule_fired_at: string }>(
        `SELECT rowid, id, schedule_fired_at FROM intern_jobs WHERE schedule_entry = ?
         ${jobCondition ? `AND ${jobCondition.sql}` : ""}
         ORDER BY ${FIRED_INSTANT_SQL} DESC, rowid DESC LIMIT ?`,
        entry,
        ...(jobCondition?.params ?? []),
        page.limit + 1,
    );
    const skips = await executor.all<SkipRow>(
        `SELECT rowid, entry, due_at, due_time, reason, open_run FROM intern_schedules_skips WHERE entry = ?
         ${skipCondition ? `AND ${skipCondition.sql}` : ""}
         ORDER BY due_at DESC, rowid DESC LIMIT ?`,
        entry,
        ...(skipCondition?.params ?? []),
        page.limit + 1,
    );
    const candidates: Candidate[] = [
        ...jobs.map(
            (row): Candidate => ({
                at: Date.parse(row.schedule_fired_at),
                kind: "run",
                rowid: row.rowid,
                item: async () => ({ kind: "run", firedAt: row.schedule_fired_at, job: await readJob(row.id) }),
            }),
        ),
        ...skips.map(
            (row): Candidate => ({
                at: Date.parse(row.due_at),
                kind: "skip",
                rowid: row.rowid,
                item: async () => ({
                    kind: "skip",
                    skip: {
                        entry: row.entry,
                        dueAt: row.due_at,
                        dueTime: row.due_time,
                        reason: row.reason,
                        openRun: row.open_run,
                    },
                }),
            }),
        ),
    ];
    candidates.sort((a, b) => b.at - a.at || RANK[a.kind] - RANK[b.kind] || b.rowid - a.rowid);
    const shown = candidates.slice(0, page.limit);
    const items: ScheduleRunItem[] = [];
    for (const candidate of shown) items.push(await candidate.item());
    const last = shown[shown.length - 1];
    if (candidates.length > page.limit && last) {
        return { items, cursor: encodeCursor({ at: last.at, kind: last.kind, rowid: last.rowid }) };
    }
    return { items };
}

/** The id of the entry's newest job, or undefined when it has none. */
async function newestJobId(executor: SqlExecutor, entry: string): Promise<string | undefined> {
    const row = await executor.get<{ id: string }>(
        `SELECT id FROM intern_jobs WHERE schedule_entry = ? ORDER BY ${FIRED_INSTANT_SQL} DESC, rowid DESC LIMIT 1`,
        entry,
    );
    return row?.id;
}

/**
 * Writes a skipped fire in a job transaction and publishes it to the instance feed after the commit, unless the entry
 * already has one for that due time (S-007 REQ-016).
 */
export async function recordSkip(
    core: { jobs: Pick<CoreJobs, "transaction">; instanceFeed: CoreApi["instanceFeed"] },
    skip: ScheduleSkip,
): Promise<void> {
    const wrote = await core.jobs.transaction((tx) => insertSkip(tx, skip));
    if (!wrote) return;
    const { entry, dueTime, reason, openRun } = skip;
    core.instanceFeed.publish({
        type: "schedule_fire_skipped",
        entry,
        dueTime,
        reason,
        ...(openRun !== null && { openRun }),
    });
}

/**
 * The entry's jobs and skipped fires, newest first, a run before a skip at the same minute (S-007 REQ-009). A limit
 * out of range or a cursor this history didn't return throws a `RangeError`.
 */
export async function listScheduleRuns(
    jobs: Pick<CoreJobs, "read" | "getJob">,
    entry: string,
    page: { limit?: number | undefined; cursor?: string | undefined },
): Promise<{ items: ScheduleRunItem[]; cursor?: string }> {
    const limit = checkLimit(page.limit);
    return jobs.read((tx) => readScheduleRuns(tx, entry, { limit, cursor: page.cursor }, (id) => jobs.getJob(id)));
}

/** The entry's newest job, or undefined when it has none. */
export async function latestScheduledRun(
    jobs: Pick<CoreJobs, "read" | "getJob">,
    entry: string,
): Promise<Job | undefined> {
    const id = await jobs.read((tx) => newestJobId(tx, entry));
    return id === undefined ? undefined : jobs.getJob(id);
}

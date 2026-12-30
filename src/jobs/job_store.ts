// The job store (S-004 REQ-001, REQ-002, REQ-014; ADR-001 decision 1): the job record in the-intern's own `intern_`
// tables in the instance's SQLite file. It uses only `HostDatabase`, so it imports no pi package, and it never
// touches pi-durable's tables. The job schema version lives in `intern_schema`, never in the file's `user_version`; it
// also checks and runs the migrations of the components that own tables, whose versions are rows of
// `intern_component_schema` (ADR-017 decision 3).

import { randomUUID } from "node:crypto";
import type { HostDatabase, HostSqlExecutor, HostSqlValue } from "../host/harness_host.ts";
import type {
    JobReadHook,
    JobStatusChangeWork,
    JobStatusHook,
    JobTransaction,
    LeadMarkChange,
    LeadMarkHook,
} from "./job_hooks.ts";
import {
    blockResumeCount,
    changeKindOf,
    checkAction,
    checkEdit,
    type EditableField,
    formatNumber,
    type JobAction,
    type JobAuthor,
    type JobChange as JobChangeRecord,
    type JobOrigin,
    type JobStatus,
    type Letter,
    type ActionInput as ModelActionInput,
    parseJobRef,
    type Resolution,
} from "./job_model.ts";

/**
 * A scheduled run's fire time as epoch milliseconds. Fire times are stored as local-offset text, so the text is not in
 * instant order; migration 5 indexes this expression, and a query that orders runs by it uses that index.
 */
export const FIRED_INSTANT_SQL = "CAST(round(unixepoch(schedule_fired_at, 'subsec') * 1000) AS INTEGER)";

/** The input of an action: the model's, and what the status-change hooks are asked with. */
export type ActionInput = ModelActionInput & {
    /** A block's question as the person asked reads it, which the hooks get as the change's text. */
    questionText?: string;
    /** The answer a complete writes with its resolution (S-004 REQ-025). A cancel writes none. */
    answer?: { text: string; stagedFiles?: string[] };
    /**
     * The job's `blockResumeCount` as a resume's caller read it. The resume is refused as `conflict` when the job was
     * resumed, blocked or held since, so it never ends a block or a hold the caller hasn't seen.
     */
    atBlockResumeCount?: number;
    /**
     * Read only when a hook holds a complete, before the write: the invocation that refuses it and the lead's newest
     * entry for the block (S-004 REQ-005). A complete that nothing holds never reads them.
     */
    heldCompleteGuard?: () => Promise<{ activeInvocation?: string; blockedAfterEntry?: string }>;
    /** The daemon's held block: the job's hold, with the line as the Blocked reason (S-009 REQ-003). */
    hold?: { line: string; then: "resume" };
    /**
     * A block for a pi agent error: the job gets the mark, and this write, which adds the error's row when it is
     * missing, commits with it (ADR-019 decision 3). Every other action leaves the job without the mark.
     */
    modelErrorWrite?: (tx: JobTransaction) => Promise<void>;
};

/** What the `hold` column stores: the line a held job waits behind and what happens once it is told (CR-011). */
export type JobHold = {
    line: string;
    then: "complete" | "block" | "resume";
    /** The Blocked reason before the line, for `block`. */
    reason?: string;
    /** The justification and author a held complete writes, for `complete`. */
    completion?: { justification: string; author: JobAuthor };
};

/** The text the lead wrote for the person who asked, and the files it kept with it (S-004 REQ-025). */
export type JobAnswer = { text: string; files: { path: string; size: number }[] };

export const JOB_SCHEMA_VERSION = 13;

/**
 * The jobs the front desk started: its request origin names the front desk, or its scheduled run's `onDemand` does. The
 * partial index `intern_jobs_by_front_desk` has this text as its `WHERE`, and the list query reads it as a condition,
 * so the index serves the query. It names the column unqualified, which is valid in both places.
 */
export const FRONT_DESK_ORIGIN_SQL =
    "coalesce(json_extract(origin, '$.frontDesk'), json_extract(origin, '$.onDemand.frontDesk')) IS NOT NULL";

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 500;

/** A component's own tables: one migration per schema version, the version being their count (ADR-017 decision 3). */
export type ComponentSchema = { version: number; migrations: readonly string[] };

/** A component as the schema checks see it: its name, and its schema when it owns tables. */
export type SchemaOwner = { name: string; schema?: ComponentSchema | undefined };

/**
 * The file's job schema is newer than this release's: the core's version, or the schema version of a component this
 * release has (ADR-017 decision 3). `component` names the component; it is absent for the core's version.
 */
export class JobSchemaTooNewError extends Error {
    readonly fileVersion: number;
    readonly supportedVersion: number;
    readonly component?: string;

    constructor(fileVersion: number, owner?: { component: string; supportedVersion: number }) {
        const supportedVersion = owner?.supportedVersion ?? JOB_SCHEMA_VERSION;
        const what = owner === undefined ? "job schema version" : `schema version of the ${owner.component} component`;
        super(
            `The database file holds ${what} ${fileVersion}, newer than the version ${supportedVersion} ` +
                "this release supports. Use a newer release; nothing was changed.",
        );
        this.name = "JobSchemaTooNewError";
        this.fileVersion = fileVersion;
        this.supportedVersion = supportedVersion;
        if (owner !== undefined) this.component = owner.component;
    }
}

export class JobNotFoundError extends Error {
    readonly ref: string;

    constructor(ref: string) {
        super(`No job matches ${JSON.stringify(ref)}.`);
        this.name = "JobNotFoundError";
        this.ref = ref;
    }
}

/** A kept answer file that does not exist: the job has no answer, or its answer holds no file at that position. */
export class AnswerFileNotFoundError extends Error {
    readonly ref: string;
    readonly position: number;

    constructor(ref: string, position: number) {
        super(`The answer of job ${JSON.stringify(ref)} holds no file at position ${position}.`);
        this.name = "AnswerFileNotFoundError";
        this.ref = ref;
        this.position = position;
    }
}

/** A refused write: `conflict` for a status that doesn't allow it, `invalid_input` for a bad value. Nothing changed. */
export class JobRefusedError extends Error {
    readonly code: "conflict" | "invalid_input";
    readonly field?: string;

    constructor(code: "conflict" | "invalid_input", message: string, field?: string) {
        super(message);
        this.name = "JobRefusedError";
        this.code = code;
        if (field !== undefined) this.field = field;
    }
}

/** A start of a schedule entry refused because a job of that entry is still To do or In progress (S-007 REQ-006). */
export class OpenScheduledRunError extends Error {
    readonly openRun: string;

    constructor(openRun: string) {
        super(`A job of this schedule entry is still open: ${openRun}.`);
        this.name = "OpenScheduledRunError";
        this.openRun = openRun;
    }
}

export type Job = {
    id: string;
    number: string;
    createdAt: string;
    updatedAt: string;
    doneAt?: string;
    request: { text: string; origin: JobOrigin };
    statedBy?: string;
    title: string;
    description: string;
    definitionOfDone: string;
    status: JobStatus;
    blockedReason?: string;
    /** The line a held Blocked job waits behind, and what happens after it. */
    hold?: { line: string; then: JobHold["then"] };
    resolution?: Resolution;
    related: string[];
    /** The mail account the job came through, present only for a job that came by email. */
    mailAccount?: string;
    requestMark?: string;
    /** The category the lead recorded, by name; present only for a job that came by email and has one. */
    mailCategory?: string;
    answer?: JobAnswer;
};

export type NewJob = {
    letter: Letter;
    requestText: string;
    origin: JobOrigin;
    title?: string;
    statedBy?: string;
    idempotencyKey?: string;
    idempotencyScope?: "jobs.create" | "schedules.run" | "schedule.fire" | "mail.intake";
    /** A job to relate the new one to, written in the insert's own transaction. */
    relatedTo?: string;
    /**
     * The email the job came from: its account and the saved row. Set only by Email's in-process intake. The job gets
     * the request mark false.
     */
    email?: { account: string; savedId: string };
    /**
     * A component's own write that commits in the insert's transaction, run only when the job is new and not for a
     * repeat of its key. Set only in-process.
     */
    writeOnCreate?: (tx: JobTransaction, jobId: string) => Promise<void>;
    /** The schedule entry that fires the job and the UTC time it fired. Refused while a job of the entry is open. */
    schedule?: { entry: string; firedAt: string };
    /** Who authors that Related link in the history. The daemon when omitted. */
    author?: JobAuthor;
    /** The role, model, thinking level and workspace overrides and the seat actor the lead starts with. Opaque here. */
    leadStart: unknown;
};

export type JobListFilter = {
    status?: JobStatus;
    letter?: Letter;
    relatedTo?: string;
    /** Only the jobs of this schedule entry. */
    schedule?: string;
    /** Only the jobs that came through this mail account. */
    mailAccount?: string;
    /** Only the jobs whose lead recorded this mail category, matched exactly. */
    mailCategory?: string;
    /** Only the jobs the front desk created with its create job tool, not a schedule run it started. */
    frontDesk?: true;
    limit?: number;
    cursor?: string;
};

export type WorklogEntry = { at: string; author: JobAuthor; text: string };
export type HistoryEntry = { at: string; author: JobAuthor; field: string; old: unknown; new: unknown };

/** What a `mail` history entry records about one email (S-004 Interfaces, history entry). */
export type MailHistoryEntry = {
    mail: "received" | "sent" | "held_back" | "may_not_have_gone_out" | "refused" | "account_removed" | "not_sent";
    from: string;
    to: string[];
    subject: string;
    /** `held_back`: the recipients the allowlist didn't allow. */
    notAllowed?: string[];
    /** `refused` by the server: its message. */
    serverAnswer?: string;
    /** `refused` by the daemon: its reason. */
    daemonReason?: string;
};

/** A job that isn't Done, and whether it is Blocked for a pi agent error. */
export type OpenJob = { id: string; number: string; isBlockedForModelError: boolean };

export type EntryPage = { limit?: number; cursor?: string };

export type JobChange =
    | { type: "job_created"; job: Job }
    | {
          type: "job_changed";
          number: string;
          fields: Partial<Record<EditableField | "requestMark" | "blockedReason", string>> & {
              /** The new mail category; null when the lead cleared it. */
              mailCategory?: string | null;
          };
      }
    | { type: "worklog_added"; number: string; entry: WorklogEntry }
    | { type: "status_changed"; number: string; old: JobStatus; new: JobStatus; blockedReason?: string }
    | { type: "job_done"; number: string; resolution: Resolution; answer?: JobAnswer }
    | { type: "related_changed"; numbers: [string, string] };

/** A kept file of a job's answer: its content is read one chunk at a time, each in its own read. */
export type AnswerFileRead = { name: string; size: number; content: AsyncGenerator<Uint8Array> };

export type JobStore = {
    insertJob(input: NewJob): Promise<{ job: Job; created: boolean }>;
    getJob(ref: string): Promise<Job>;
    jobByKey(key: string): Promise<Job | undefined>;
    listJobs(filter: JobListFilter): Promise<{ jobs: Job[]; cursor?: string }>;
    /** Every job that isn't Done, oldest first. */
    listOpenJobs(): Promise<OpenJob[]>;
    /**
     * The ids of the jobs the daemon may run again once their lead's model has no pi agent error: Blocked for such an
     * error and not held for a removed mail account. The job that has been Blocked the longest comes first.
     */
    listJobsToRerun(): Promise<string[]>;
    /** The number of jobs in each status, 0 for a status no job has (S-004 REQ-024). */
    countJobs(): Promise<Record<JobStatus, number>>;
    /** The changes across jobs, newest first, equal times newest written first (S-004 REQ-024). */
    listChanges(page: EntryPage): Promise<{ changes: JobChangeRecord[]; cursor?: string }>;
    leadStartOf(ref: string): Promise<unknown>;
    /** The lead's newest transcript entry ID recorded by the job's block, or null (S-004 REQ-018 rule 3). */
    blockedAfterEntryOf(ref: string): Promise<string | null>;
    updateFields(ref: string, fields: Partial<Record<EditableField, string>>, author: JobAuthor): Promise<Job>;
    /** Sets or clears the request mark of a job that is not Done, with a `requestMark` history entry. */
    setRequestMark(ref: string, marked: boolean, author: JobAuthor): Promise<Job>;
    /** Sets the mail category of a job that is not Done, or clears it with null, with a `mailCategory` history entry. */
    setMailCategory(ref: string, category: string | null, author: JobAuthor): Promise<Job>;
    /** Registers a hook the mark request and set category tools ask before their write. Returns its remover. */
    onLeadMark(hook: LeadMarkHook): () => void;
    /** The first reason a lead mark hook refuses the change with, or undefined when none does. */
    leadMarkRefusal(job: Job, change: LeadMarkChange): Promise<string | undefined>;
    addWorklog(ref: string, text: string, author: JobAuthor): Promise<WorklogEntry>;
    listWorklog(ref: string, page: EntryPage): Promise<{ entries: WorklogEntry[]; cursor?: string }>;
    listHistory(ref: string, page: EntryPage): Promise<{ entries: HistoryEntry[]; cursor?: string }>;
    relate(a: string, b: string, author: JobAuthor): Promise<{ a: Job; b: Job }>;
    unrelate(a: string, b: string, author: JobAuthor): Promise<{ a: Job; b: Job }>;
    applyAction(ref: string, action: JobAction, input: ActionInput, author: JobAuthor): Promise<Job>;
    /**
     * Releases a held job by a team member naming a mail account (S-009 REQ-003): asks the status-change hooks with the
     * action `resume` and the account, then in one write runs their work, sets the job's mail account, clears the hold
     * and does what the hold's `then` says. A job that isn't held is refused `conflict`.
     */
    releaseHold(ref: string, mailAccount: string, author: JobAuthor): Promise<Job>;
    /** Writes a kept file's row with no position and size 0, and returns its id (S-004 REQ-025). */
    stageAnswerFile(jobRef: string, path: string): Promise<string>;
    /** Writes the next chunk of a staged file and adds its length to the size, in a write of its own (at most 1 MiB). */
    appendAnswerChunk(fileId: string, bytes: Uint8Array): Promise<void>;
    /** Removes the named rows that have no position, with their chunks. */
    removeStagedAnswerFiles(fileIds: string[]): Promise<void>;
    /** Removes every row with no position, with its chunks, in one transaction, and returns how many rows went. */
    removeUnlinkedAnswerFiles(): Promise<number>;
    /** Reads the kept file at a position of the job's answer, counted from 1. */
    readAnswerFile(jobRef: string, position: number): Promise<AnswerFileRead>;
    /** Appends one `repair` history entry by the daemon. Reports no change. */
    recordRepair(ref: string, repair: { rule: 1 | 2 | 3 | 4; did: string }): Promise<void>;
    /**
     * Runs a component's `work` in one job store transaction. A throw rolls back everything it wrote, and any throw but
     * a refusal or an unknown job is a failed job store write (S-004 REQ-020).
     */
    transaction<T>(work: (tx: JobTransaction) => Promise<T>): Promise<T>;
    /** Runs a component's `work` for reads, outside a write. */
    read<T>(work: (tx: JobTransaction) => Promise<T>): Promise<T>;
    /**
     * Registers a hook that `applyAction` asks before each status write, in the order of registration. Returns the
     * function that removes it.
     */
    onStatusChange(hook: JobStatusHook): () => void;
    /** Registers a hook that adds fields to the job `jobs.get` returns. Returns the function that removes it. */
    onRead(hook: JobReadHook): () => void;
    /** The fields the read hooks add to the job, in the order of registration; empty without any. */
    readAdditions(job: Job): Promise<Record<string, unknown>>;
    /** Reports each change after its transaction commits. Returns the function that removes the listener. */
    onCommit(listener: (change: JobChange) => void): () => void;
};

export type JobStoreOptions = {
    /** Called when a commit listener throws. The write has committed and stays committed. */
    onListenerError?: (error: unknown) => void;
    /**
     * Called once when a write's transaction fails with anything but a refusal or an unknown job. The transaction has
     * rolled back and the write rejects with the same error (S-004 REQ-020, ADR-001 decision 5).
     */
    onWriteFailure?: (error: unknown) => void;
};

/**
 * The core's migrations, one per job schema version. They are history: a file at any earlier version runs the rest of
 * them in order. Migrations 3 and 6 created `intern_schedule_skips` and Email's four `intern_mail_*` tables until those
 * tables moved to their components' own migrations (ADR-017 decision 3). Those components' first migrations adopt the
 * tables an older file holds and create them on any other, so the two migrations create them no more, and nothing in
 * a later core migration reads them.
 */
export const JOB_MIGRATIONS: readonly string[] = [
    `
    CREATE TABLE intern_schema (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL
    );
    CREATE TABLE intern_jobs (
        id TEXT PRIMARY KEY,
        letter TEXT NOT NULL,
        n INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        definition_of_done TEXT NOT NULL,
        status TEXT NOT NULL,
        blocked_reason TEXT,
        resolution_kind TEXT,
        resolution_justification TEXT,
        request_text TEXT NOT NULL,
        origin TEXT NOT NULL,
        stated_by TEXT,
        lead_start TEXT NOT NULL,
        idempotency_key TEXT UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        done_at TEXT,
        UNIQUE (letter, n)
    );
    CREATE INDEX intern_jobs_by_status ON intern_jobs (status, created_at);
    CREATE INDEX intern_jobs_by_letter ON intern_jobs (letter, created_at);
    CREATE INDEX intern_jobs_by_created ON intern_jobs (created_at);
    CREATE TABLE intern_counters (
        letter TEXT PRIMARY KEY,
        last_value INTEGER NOT NULL
    );
    CREATE TABLE intern_worklog (
        job TEXT NOT NULL REFERENCES intern_jobs (id),
        sequence INTEGER NOT NULL,
        at TEXT NOT NULL,
        author TEXT NOT NULL,
        text TEXT NOT NULL,
        PRIMARY KEY (job, sequence)
    );
    CREATE TABLE intern_history (
        job TEXT NOT NULL REFERENCES intern_jobs (id),
        sequence INTEGER NOT NULL,
        at TEXT NOT NULL,
        author TEXT NOT NULL,
        field TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        PRIMARY KEY (job, sequence)
    );
    CREATE TABLE intern_related (
        job_a TEXT NOT NULL REFERENCES intern_jobs (id),
        job_b TEXT NOT NULL REFERENCES intern_jobs (id),
        PRIMARY KEY (job_a, job_b),
        CHECK (job_a < job_b)
    );
    CREATE INDEX intern_related_by_b ON intern_related (job_b);
    `,
    "ALTER TABLE intern_jobs ADD COLUMN blocked_after_entry TEXT;",
    `
    ALTER TABLE intern_jobs ADD COLUMN schedule_entry TEXT;
    ALTER TABLE intern_jobs ADD COLUMN schedule_fired_at TEXT;
    CREATE INDEX intern_jobs_by_schedule ON intern_jobs (schedule_entry, schedule_fired_at);
    `,
    `
    CREATE TABLE intern_job_keys (scope TEXT NOT NULL, key TEXT NOT NULL, job TEXT NOT NULL REFERENCES intern_jobs(id),
        PRIMARY KEY (scope, key));
    INSERT INTO intern_job_keys SELECT 'jobs.create', idempotency_key, id FROM intern_jobs
        WHERE idempotency_key IS NOT NULL AND json_extract(origin, '$.kind') IS NOT 'schedule';
    INSERT INTO intern_job_keys SELECT 'schedule.fire', idempotency_key, id FROM intern_jobs
        WHERE idempotency_key IS NOT NULL AND json_extract(origin, '$.kind') = 'schedule'
        AND json_type(origin, '$.onDemand') IS NULL;
    INSERT INTO intern_job_keys SELECT 'schedules.run', idempotency_key, id FROM intern_jobs
        WHERE idempotency_key IS NOT NULL AND json_extract(origin, '$.kind') = 'schedule'
        AND json_type(origin, '$.onDemand') IS NOT NULL;
    `,
    `
    CREATE INDEX intern_jobs_by_schedule_instant ON intern_jobs
        (schedule_entry, ${FIRED_INSTANT_SQL});
    `,
    `
    ALTER TABLE intern_jobs ADD COLUMN mail_account TEXT;
    ALTER TABLE intern_jobs ADD COLUMN mail_message TEXT;
    ALTER TABLE intern_jobs ADD COLUMN request_mark TEXT;
    CREATE INDEX intern_jobs_by_mail_account ON intern_jobs (mail_account);
    `,
    `
    CREATE TABLE intern_job_changes (
        seq INTEGER PRIMARY KEY,
        job TEXT NOT NULL REFERENCES intern_jobs (id),
        at TEXT NOT NULL,
        kind TEXT NOT NULL
    );
    CREATE INDEX intern_job_changes_by_at ON intern_job_changes (at, seq);
    INSERT INTO intern_job_changes (job, at, kind)
        SELECT job, at, kind FROM (
            SELECT j.id AS job, j.created_at AS at, 'created' AS kind, 0 AS source, j.rowid AS source_rowid
                FROM intern_jobs j
            UNION ALL
            SELECT h.job, h.at,
                CASE
                    WHEN json_extract(h.new_value, '$') = 'blocked' AND json_extract(h.old_value, '$') != 'blocked'
                        THEN 'blocked'
                    WHEN json_extract(h.old_value, '$') = 'blocked' AND json_extract(h.new_value, '$') = 'in_progress'
                        THEN 'answered'
                    WHEN json_extract(h.new_value, '$') = 'done' AND json_extract(h.old_value, '$') != 'done'
                        THEN j.resolution_kind
                END,
                1, h.rowid
                FROM intern_history h JOIN intern_jobs j ON j.id = h.job
                WHERE h.field = 'status'
        ) WHERE kind IS NOT NULL ORDER BY at, source, source_rowid;
    `,
    `
    ALTER TABLE intern_jobs ADD COLUMN answer_text TEXT;
    CREATE TABLE intern_answer_files (
        id TEXT PRIMARY KEY,
        job TEXT NOT NULL REFERENCES intern_jobs (id),
        position INTEGER,
        path TEXT NOT NULL,
        size INTEGER NOT NULL,
        UNIQUE (job, position)
    );
    CREATE TABLE intern_answer_chunks (
        file TEXT NOT NULL REFERENCES intern_answer_files (id),
        seq INTEGER NOT NULL,
        bytes BLOB NOT NULL,
        PRIMARY KEY (file, seq)
    );
    CREATE INDEX intern_jobs_by_front_desk ON intern_jobs (created_at)
        WHERE json_extract(origin, '$.frontDesk') IS NOT NULL;
    `,
    // The components' schema versions (ADR-017 decision 3). Raising the core's version here makes every release from
    // before that decision, which reads only this version, refuse a file written after it.
    `
    CREATE TABLE intern_component_schema (
        component TEXT PRIMARY KEY,
        version INTEGER NOT NULL
    );
    `,
    // The front desk's jobs include the scheduled runs it started with its run tool (CR-012). The index is written
    // again with the new condition; the stored origins already carry what it reads.
    `
    DROP INDEX intern_jobs_by_front_desk;
    CREATE INDEX intern_jobs_by_front_desk ON intern_jobs (created_at) WHERE ${FRONT_DESK_ORIGIN_SQL};
    `,
    // The hold of a Blocked job, JSON or null: the mail a job owes through a removed mail account (CR-011). No data.
    "ALTER TABLE intern_jobs ADD COLUMN hold TEXT;",
    // The category a triage lead recorded on a job that came by email, by name, or null (S-009 REQ-028). No data.
    `
    ALTER TABLE intern_jobs ADD COLUMN mail_category TEXT;
    CREATE INDEX intern_jobs_by_mail_category ON intern_jobs (mail_category, created_at);
    `,
    // The pi agent errors, one for each model, and the mark of a job Blocked for one (ADR-019). A job Blocked before
    // this version gets no mark.
    `
    CREATE TABLE intern_model_errors (
        model TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        since TEXT NOT NULL
    );
    ALTER TABLE intern_jobs ADD COLUMN model_error INTEGER NOT NULL DEFAULT 0;
    `,
];

if (JOB_MIGRATIONS.length !== JOB_SCHEMA_VERSION) throw new Error("JOB_SCHEMA_VERSION and MIGRATIONS are out of step");

async function hasTable(executor: HostSqlExecutor, name: string): Promise<boolean> {
    const table = await executor.get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        name,
    );
    return table !== undefined;
}

async function versionIn(executor: HostSqlExecutor): Promise<number> {
    if (!(await hasTable(executor, "intern_schema"))) return 0;
    const row = await executor.get<{ version: number }>("SELECT version FROM intern_schema WHERE id = 1");
    return row?.version ?? 0;
}

async function componentVersionsIn(executor: HostSqlExecutor): Promise<Map<string, number>> {
    if (!(await hasTable(executor, "intern_component_schema"))) return new Map();
    const rows = await executor.all<{ component: string; version: number }>(
        "SELECT component, version FROM intern_component_schema",
    );
    return new Map(rows.map((row) => [row.component, row.version]));
}

/** The job schema version of the file: 0 when there is no `intern_schema` table. */
export function readJobSchemaVersion(db: HostDatabase): Promise<number> {
    return versionIn(db);
}

/** Every component's schema version the file records, by component name: none before job schema version 9. */
export function readComponentSchemaVersions(db: HostDatabase): Promise<Map<string, number>> {
    return componentVersionsIn(db);
}

/**
 * Throws `JobSchemaTooNewError` when the file's core version, or the version of one of `components`, is newer than
 * this release's. A component the file records but `components` lacks is no part of the release's job schema and is
 * not checked. Returns the component versions the file records.
 */
async function refuseNewer(
    executor: HostSqlExecutor,
    components: readonly SchemaOwner[],
): Promise<{ core: number; components: Map<string, number> }> {
    const core = await versionIn(executor);
    if (core > JOB_SCHEMA_VERSION) throw new JobSchemaTooNewError(core);
    const versions = await componentVersionsIn(executor);
    for (const { name, schema } of components) {
        const version = versions.get(name) ?? 0;
        if (schema !== undefined && version > schema.version) {
            throw new JobSchemaTooNewError(version, { component: name, supportedVersion: schema.version });
        }
    }
    return { core, components: versions };
}

/**
 * Throws `JobSchemaTooNewError` when the file's core schema, or the schema of one of `components`, is newer than this
 * release's. Writes nothing.
 */
export async function checkJobSchemaVersion(db: HostDatabase, components: readonly SchemaOwner[] = []): Promise<void> {
    await refuseNewer(db, components);
}

const SET_VERSION_SQL =
    "INSERT INTO intern_schema (id, version) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version";
const SET_COMPONENT_VERSION_SQL =
    "INSERT INTO intern_component_schema (component, version) VALUES (?, ?) " +
    "ON CONFLICT (component) DO UPDATE SET version = excluded.version";

/**
 * Runs the missing core migrations, then the missing migrations of each of `components` in their order, all in one
 * transaction, after checking every version: a newer one throws `JobSchemaTooNewError` with the file unchanged. The
 * tables and version row of a component the file records but `components` lacks are left as they are. A file that is
 * already current is left unchanged.
 */
export async function migrateJobStore(db: HostDatabase, components: readonly SchemaOwner[] = []): Promise<void> {
    for (const { name, schema } of components) {
        if (schema !== undefined && schema.migrations.length !== schema.version) {
            throw new Error(`The ${name} component's schema version and migrations are out of step`);
        }
    }
    await db.transaction(async (tx) => {
        const versions = await refuseNewer(tx, components);
        for (let next = versions.core + 1; next <= JOB_SCHEMA_VERSION; next++) {
            await tx.exec(JOB_MIGRATIONS[next - 1] as string);
            await tx.run(SET_VERSION_SQL, next);
        }
        for (const { name, schema } of components) {
            if (schema === undefined) continue;
            for (let next = (versions.components.get(name) ?? 0) + 1; next <= schema.version; next++) {
                await tx.exec(schema.migrations[next - 1] as string);
                await tx.run(SET_COMPONENT_VERSION_SQL, name, next);
            }
        }
    });
}

type JobRow = {
    id: string;
    letter: Letter;
    n: number;
    title: string;
    description: string;
    definition_of_done: string;
    status: JobStatus;
    blocked_reason: string | null;
    hold: string | null;
    resolution_kind: Resolution["kind"] | null;
    resolution_justification: string | null;
    request_text: string;
    origin: string;
    stated_by: string | null;
    created_at: string;
    updated_at: string;
    done_at: string | null;
    mail_account: string | null;
    request_mark: string | null;
    mail_category: string | null;
    answer_text: string | null;
};

const JOB_COLUMNS = `id, letter, n, title, description, definition_of_done, status, blocked_reason, hold, resolution_kind,
    resolution_justification, request_text, origin, stated_by, created_at, updated_at, done_at, mail_account,
    request_mark, mail_category, answer_text`;

async function relatedNumbers(executor: HostSqlExecutor, id: string): Promise<string[]> {
    const rows = await executor.all<{ letter: Letter; n: number }>(
        `SELECT j.letter, j.n FROM intern_related r
         JOIN intern_jobs j ON j.id = CASE WHEN r.job_a = ? THEN r.job_b ELSE r.job_a END
         WHERE r.job_a = ? OR r.job_b = ?
         ORDER BY j.created_at, j.rowid`,
        id,
        id,
        id,
    );
    return rows.map((row) => formatNumber(row.letter, row.n));
}

async function toJob(executor: HostSqlExecutor, row: JobRow): Promise<Job> {
    const job: Job = {
        id: row.id,
        number: formatNumber(row.letter, row.n),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        request: { text: row.request_text, origin: JSON.parse(row.origin) as JobOrigin },
        title: row.title,
        description: row.description,
        definitionOfDone: row.definition_of_done,
        status: row.status,
        related: await relatedNumbers(executor, row.id),
    };
    if (row.done_at !== null) job.doneAt = row.done_at;
    if (row.stated_by !== null) job.statedBy = row.stated_by;
    if (row.mail_account !== null) {
        job.mailAccount = row.mail_account;
        if (row.request_mark !== null) job.requestMark = row.request_mark;
        if (row.mail_category !== null) job.mailCategory = row.mail_category;
    }
    if (row.blocked_reason !== null) job.blockedReason = row.blocked_reason;
    if (row.hold !== null && row.status === "blocked") {
        const { line, then } = JSON.parse(row.hold) as JobHold;
        job.hold = { line, then };
    }
    if (row.resolution_kind !== null) {
        job.resolution = { kind: row.resolution_kind, justification: row.resolution_justification ?? "" };
    }
    if (row.answer_text !== null && row.status === "done") {
        const files = await executor.all<{ path: string; size: number }>(
            "SELECT path, size FROM intern_answer_files WHERE job = ? AND position IS NOT NULL ORDER BY position",
            row.id,
        );
        job.answer = { text: row.answer_text, files: files.map(({ path, size }) => ({ path, size })) };
    }
    return job;
}

async function findRow(executor: HostSqlExecutor, ref: string): Promise<JobRow> {
    const parsed = parseJobRef(ref);
    const row =
        "id" in parsed
            ? await executor.get<JobRow>(`SELECT ${JOB_COLUMNS} FROM intern_jobs WHERE id = ?`, parsed.id)
            : await executor.get<JobRow>(
                  `SELECT ${JOB_COLUMNS} FROM intern_jobs WHERE letter = ? AND n = ?`,
                  parsed.letter,
                  parsed.n,
              );
    if (!row) throw new JobNotFoundError(ref);
    return row;
}

type ListCursor = { createdAt: string; rowid: number };

function encodeCursor(cursor: ListCursor): string {
    return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(text: string): ListCursor {
    try {
        const value = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as Partial<ListCursor>;
        if (typeof value.createdAt === "string" && Number.isInteger(value.rowid)) return value as ListCursor;
    } catch {
        // Falls through to the error below.
    }
    throw new RangeError("cursor is not one this job store returned");
}

function checkLimit(limit: number | undefined): number {
    if (limit === undefined) return DEFAULT_LIST_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
        throw new RangeError(`limit must be a whole number from 1 to ${MAX_LIST_LIMIT}`);
    }
    return limit;
}

const RELATED_TO_SQL =
    "EXISTS (SELECT 1 FROM intern_related r " +
    "WHERE (r.job_a = j.id AND r.job_b = ?) OR (r.job_b = j.id AND r.job_a = ?))";

async function listConditions(
    executor: HostSqlExecutor,
    filter: JobListFilter,
): Promise<{ where: string[]; params: HostSqlValue[] }> {
    const where: string[] = [];
    const params: HostSqlValue[] = [];
    if (filter.status !== undefined) {
        where.push("j.status = ?");
        params.push(filter.status);
    }
    if (filter.letter !== undefined) {
        where.push("j.letter = ?");
        params.push(filter.letter);
    }
    if (filter.relatedTo !== undefined) {
        const { id } = await findRow(executor, filter.relatedTo);
        where.push(RELATED_TO_SQL);
        params.push(id, id);
    }
    if (filter.schedule !== undefined) {
        where.push("j.schedule_entry = ?");
        params.push(filter.schedule);
    }
    if (filter.mailAccount !== undefined) {
        where.push("j.mail_account = ?");
        params.push(filter.mailAccount);
    }
    if (filter.mailCategory !== undefined) {
        where.push("j.mail_category = ?");
        params.push(filter.mailCategory);
    }
    if (filter.frontDesk === true) {
        where.push(FRONT_DESK_ORIGIN_SQL);
    }
    if (filter.cursor !== undefined) {
        const cursor = decodeCursor(filter.cursor);
        where.push("(j.created_at < ? OR (j.created_at = ? AND j.rowid < ?))");
        params.push(cursor.createdAt, cursor.createdAt, cursor.rowid);
    }
    return { where, params };
}

async function listJobsIn(executor: HostSqlExecutor, filter: JobListFilter): Promise<{ jobs: Job[]; cursor?: string }> {
    const limit = checkLimit(filter.limit);
    const { where, params } = await listConditions(executor, filter);
    const rows = await executor.all<JobRow & { rowid: number }>(
        `SELECT j.rowid AS rowid, ${JOB_COLUMNS} FROM intern_jobs j
         ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY j.created_at DESC, j.rowid DESC LIMIT ?`,
        ...params,
        limit + 1,
    );
    const page = rows.slice(0, limit);
    const jobs: Job[] = [];
    for (const row of page) jobs.push(await toJob(executor, row));
    const last = page[page.length - 1];
    if (rows.length > limit && last) {
        return { jobs, cursor: encodeCursor({ createdAt: last.created_at, rowid: last.rowid }) };
    }
    return { jobs };
}

type ChangesCursor = { at: string; seq: number };

function decodeChangesCursor(text: string): ChangesCursor {
    try {
        const value = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as Partial<ChangesCursor>;
        if (typeof value.at === "string" && Number.isInteger(value.seq)) return value as ChangesCursor;
    } catch {
        // Falls through to the error below.
    }
    throw new RangeError("cursor is not one this job store returned");
}

async function listChangesIn(
    executor: HostSqlExecutor,
    page: EntryPage,
): Promise<{ changes: JobChangeRecord[]; cursor?: string }> {
    const limit = checkLimit(page.limit);
    const after = page.cursor === undefined ? undefined : decodeChangesCursor(page.cursor);
    const rows = await executor.all<{
        seq: number;
        at: string;
        kind: JobChangeRecord["kind"];
        letter: Letter;
        n: number;
        title: string;
    }>(
        `SELECT c.seq AS seq, c.at AS at, c.kind AS kind, j.letter AS letter, j.n AS n, j.title AS title
         FROM intern_job_changes c JOIN intern_jobs j ON j.id = c.job
         ${after === undefined ? "" : "WHERE c.at < ? OR (c.at = ? AND c.seq < ?)"}
         ORDER BY c.at DESC, c.seq DESC LIMIT ?`,
        ...(after === undefined ? [] : [after.at, after.at, after.seq]),
        limit + 1,
    );
    const shown = rows.slice(0, limit);
    const changes = shown.map((row) => ({
        at: row.at,
        kind: row.kind,
        number: formatNumber(row.letter, row.n),
        title: row.title,
    }));
    const last = shown[shown.length - 1];
    if (rows.length > limit && last) {
        const cursor: ChangesCursor = { at: last.at, seq: last.seq };
        return { changes, cursor: Buffer.from(JSON.stringify(cursor)).toString("base64url") };
    }
    return { changes };
}

async function listOpenJobsIn(executor: HostSqlExecutor): Promise<OpenJob[]> {
    const rows = await executor.all<{ id: string; letter: Letter; n: number; model_error: number }>(
        "SELECT id, letter, n, model_error FROM intern_jobs WHERE status != 'done' ORDER BY created_at, id",
    );
    return rows.map((row) => ({
        id: row.id,
        number: formatNumber(row.letter, row.n),
        isBlockedForModelError: row.model_error === 1,
    }));
}

async function listJobsToRerunIn(executor: HostSqlExecutor): Promise<string[]> {
    const rows = await executor.all<{ id: string }>(
        `SELECT id FROM intern_jobs WHERE status = 'blocked' AND model_error = 1 AND hold IS NULL
         ORDER BY (SELECT MAX(at) FROM intern_history WHERE job = intern_jobs.id AND field = 'status'), id`,
    );
    return rows.map(({ id }) => id);
}

async function countJobsIn(executor: HostSqlExecutor): Promise<Record<JobStatus, number>> {
    const counts: Record<JobStatus, number> = { to_do: 0, in_progress: 0, blocked: 0, done: 0 };
    const rows = await executor.all<{ status: JobStatus; total: number }>(
        "SELECT status, COUNT(*) AS total FROM intern_jobs GROUP BY status",
    );
    for (const row of rows) counts[row.status] = row.total;
    return counts;
}

async function writeChange(
    tx: HostSqlExecutor,
    jobId: string,
    at: string,
    kind: JobChangeRecord["kind"],
): Promise<void> {
    await tx.run("INSERT INTO intern_job_changes (job, at, kind) VALUES (?, ?, ?)", jobId, at, kind);
}

const NEXT_NUMBER_SQL =
    "INSERT INTO intern_counters (letter, last_value) VALUES (?, 1) " +
    "ON CONFLICT (letter) DO UPDATE SET last_value = last_value + 1";

async function allocateNumber(tx: HostSqlExecutor, letter: Letter): Promise<number> {
    await tx.run(NEXT_NUMBER_SQL, letter);
    const row = await tx.get<{ last_value: number }>("SELECT last_value FROM intern_counters WHERE letter = ?", letter);
    if (!row) throw new Error(`the counter for letter ${letter} was not written`);
    return row.last_value;
}

type Inserted = { job: Job; created: boolean; changes: JobChange[] };

async function refuseOpenScheduledRun(tx: HostSqlExecutor, entry: string): Promise<void> {
    const open = await tx.get<{ letter: Letter; n: number }>(
        "SELECT letter, n FROM intern_jobs WHERE schedule_entry = ? AND status IN ('to_do', 'in_progress') LIMIT 1",
        entry,
    );
    if (open) throw new OpenScheduledRunError(formatNumber(open.letter, open.n));
}

async function insertIn(tx: HostSqlExecutor, input: NewJob): Promise<Inserted> {
    if (input.idempotencyKey !== undefined) {
        const existing = await tx.get<JobRow>(
            `SELECT ${JOB_COLUMNS} FROM intern_jobs WHERE id = (SELECT job FROM intern_job_keys WHERE scope = ? AND key = ?)`,
            input.idempotencyScope ?? "jobs.create",
            input.idempotencyKey,
        );
        if (existing) return { job: await toJob(tx, existing), created: false, changes: [] };
    }
    if (input.schedule !== undefined) await refuseOpenScheduledRun(tx, input.schedule.entry);
    const n = await allocateNumber(tx, input.letter);
    const id = randomUUID();
    const now = new Date().toISOString();
    await tx.run(
        `INSERT INTO intern_jobs (id, letter, n, title, description, definition_of_done, status, request_text, origin,
            stated_by, lead_start, idempotency_key, created_at, updated_at, schedule_entry, schedule_fired_at,
            mail_account, mail_message, request_mark)
         VALUES (?, ?, ?, ?, '', '', 'to_do', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.letter,
        n,
        input.title ?? "",
        input.requestText,
        JSON.stringify(input.origin),
        input.statedBy ?? null,
        JSON.stringify(input.leadStart ?? null),
        null,
        now,
        now,
        input.schedule?.entry ?? null,
        input.schedule?.firedAt ?? null,
        input.email?.account ?? null,
        input.email?.savedId ?? null,
        input.email === undefined ? null : NO_REQUEST_MARK,
    );
    await writeChange(tx, id, now, "created");
    if (input.writeOnCreate !== undefined) await input.writeOnCreate(jobTransactionOf(tx, []), id);
    if (input.idempotencyKey !== undefined) {
        await tx.run(
            "INSERT INTO intern_job_keys (scope, key, job) VALUES (?, ?, ?)",
            input.idempotencyScope ?? "jobs.create",
            input.idempotencyKey,
            id,
        );
    }
    const changes: JobChange[] = [];
    if (input.relatedTo !== undefined) {
        const other = await findRow(tx, input.relatedTo);
        const linked = await setLinkIn(tx, await findRow(tx, id), other, true, input.author ?? DAEMON, now);
        if (linked) changes.push(linked);
    }
    const job = await toJob(tx, await findRow(tx, id));
    return { job, created: true, changes: [{ type: "job_created", job }, ...changes] };
}

const DAEMON: JobAuthor = { kind: "daemon" };

/** The `request_mark` of a job that just came by email: its email asks nothing of The Intern until the lead says so. */
const NO_REQUEST_MARK = "false";

async function addHistory(tx: HostSqlExecutor, jobId: string, entry: HistoryEntry): Promise<void> {
    await tx.run(
        `INSERT INTO intern_history (job, sequence, at, author, field, old_value, new_value)
         VALUES (?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM intern_history WHERE job = ?), ?, ?, ?, ?, ?)`,
        jobId,
        jobId,
        entry.at,
        JSON.stringify(entry.author),
        entry.field,
        JSON.stringify(entry.old ?? null),
        JSON.stringify(entry.new ?? null),
    );
}

const MAIL_TEXTS: Partial<Record<MailHistoryEntry["mail"], string>> = {
    refused: "refused by the server",
    account_removed: "not sent: account removed",
    not_sent: "result reply not sent: no answer",
};

async function addMailHistory(
    tx: HostSqlExecutor,
    jobId: string,
    entry: MailHistoryEntry,
    author: JobAuthor,
): Promise<void> {
    const text =
        entry.daemonReason === undefined ? MAIL_TEXTS[entry.mail] : `refused by The Intern: ${entry.daemonReason}`;
    const detail = text === undefined ? entry : { ...entry, text };
    await addHistory(tx, jobId, { at: new Date().toISOString(), author, field: "mail", old: null, new: detail });
}

async function holdBlockedIn(tx: HostSqlExecutor, jobId: string, line: string, changes: JobChange[]): Promise<void> {
    const row = await findRow(tx, jobId);
    if (row.status !== "blocked") {
        refuse({ code: "conflict", message: `hold refused: the job is ${row.status}, not Blocked` });
    }
    const reason = row.blocked_reason ?? "";
    const next = `${reason}\n\n${line}`;
    // biome-ignore lint/suspicious/noThenProperty: `then` is the field name S-004 gives the job's hold
    const hold: JobHold = { line, then: "block", reason };
    const at = new Date().toISOString();
    await tx.run(
        "UPDATE intern_jobs SET blocked_reason = ?, hold = ?, updated_at = ? WHERE id = ?",
        next,
        JSON.stringify(hold),
        at,
        row.id,
    );
    await addHistory(tx, row.id, {
        at,
        author: { kind: "daemon" },
        field: "blockedReason",
        old: row.blocked_reason,
        new: next,
    });
    changes.push({ type: "job_changed", number: formatNumber(row.letter, row.n), fields: { blockedReason: next } });
}

/** The transaction a component's work runs in; the changes its writes make are added to `changes`. */
function jobTransactionOf(tx: HostSqlExecutor, changes: JobChange[]): JobTransaction {
    return {
        run: (sql, ...params) => tx.run(sql, ...params),
        get: <T extends object>(sql: string, ...params: HostSqlValue[]) => tx.get<T>(sql, ...params),
        all: <T extends object>(sql: string, ...params: HostSqlValue[]) => tx.all<T>(sql, ...params),
        addMailHistory: (jobId, entry, author) => addMailHistory(tx, jobId, entry, author),
        holdBlocked: (jobId, line) => holdBlockedIn(tx, jobId, line, changes),
    };
}

function refuse(check: { code: "conflict" | "invalid_input"; field?: string; message: string }): never {
    throw new JobRefusedError(check.code, check.message, check.field);
}

const FIELD_COLUMNS: Readonly<Record<EditableField, string>> = {
    title: "title",
    description: "description",
    definitionOfDone: "definition_of_done",
};

const STORED_VALUES: Readonly<Record<EditableField, (row: JobRow) => string>> = {
    title: (row) => row.title,
    description: (row) => row.description,
    definitionOfDone: (row) => row.definition_of_done,
};

/** What a write returns, and the changes to report once its transaction has committed. */
type Written<T> = { value: T; changes: JobChange[] };

async function updateFieldsIn(
    tx: HostSqlExecutor,
    ref: string,
    fields: Partial<Record<EditableField, string>>,
    author: JobAuthor,
): Promise<Written<Job>> {
    const row = await findRow(tx, ref);
    const check = checkEdit(row.status, Object.keys(fields));
    if (!check.ok) refuse(check);
    const at = new Date().toISOString();
    const changed: Partial<Record<EditableField, string>> = {};
    for (const name of Object.keys(fields) as EditableField[]) {
        const next = fields[name];
        const old = STORED_VALUES[name](row);
        if (next === undefined || next === old) continue;
        await tx.run(`UPDATE intern_jobs SET ${FIELD_COLUMNS[name]} = ? WHERE id = ?`, next, row.id);
        await addHistory(tx, row.id, { at, author, field: name, old, new: next });
        changed[name] = next;
    }
    if (Object.keys(changed).length === 0) return { value: await toJob(tx, row), changes: [] };
    await tx.run("UPDATE intern_jobs SET updated_at = ? WHERE id = ?", at, row.id);
    const job = await toJob(tx, await findRow(tx, row.id));
    return { value: job, changes: [{ type: "job_changed", number: job.number, fields: changed }] };
}

async function setRequestMarkIn(
    tx: HostSqlExecutor,
    ref: string,
    marked: boolean,
    author: JobAuthor,
): Promise<Written<Job>> {
    const row = await findRow(tx, ref);
    if (row.status === "done") {
        refuse({ code: "conflict", message: "request mark refused: the job is Done and Done is final" });
    }
    const next = String(marked);
    if (row.request_mark === next) return { value: await toJob(tx, row), changes: [] };
    const at = new Date().toISOString();
    await tx.run("UPDATE intern_jobs SET request_mark = ?, updated_at = ? WHERE id = ?", next, at, row.id);
    await addHistory(tx, row.id, { at, author, field: "requestMark", old: row.request_mark, new: next });
    const job = await toJob(tx, await findRow(tx, row.id));
    return { value: job, changes: [{ type: "job_changed", number: job.number, fields: { requestMark: next } }] };
}

async function setMailCategoryIn(
    tx: HostSqlExecutor,
    ref: string,
    category: string | null,
    author: JobAuthor,
): Promise<Written<Job>> {
    const row = await findRow(tx, ref);
    if (row.status === "done") {
        refuse({ code: "conflict", message: "mail category refused: the job is Done and Done is final" });
    }
    if (row.mail_category === category) return { value: await toJob(tx, row), changes: [] };
    const at = new Date().toISOString();
    await tx.run("UPDATE intern_jobs SET mail_category = ?, updated_at = ? WHERE id = ?", category, at, row.id);
    await addHistory(tx, row.id, { at, author, field: "mailCategory", old: row.mail_category, new: category });
    const job = await toJob(tx, await findRow(tx, row.id));
    return { value: job, changes: [{ type: "job_changed", number: job.number, fields: { mailCategory: category } }] };
}

async function addWorklogIn(
    tx: HostSqlExecutor,
    ref: string,
    text: string,
    author: JobAuthor,
): Promise<Written<WorklogEntry>> {
    const row = await findRow(tx, ref);
    if (row.status === "done") {
        refuse({ code: "conflict", message: "worklog refused: the job is Done and Done is final" });
    }
    if (text.trim() === "") refuse({ code: "invalid_input", field: "text", message: "a worklog entry needs text" });
    const entry: WorklogEntry = { at: new Date().toISOString(), author, text };
    await tx.run(
        `INSERT INTO intern_worklog (job, sequence, at, author, text)
         VALUES (?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM intern_worklog WHERE job = ?), ?, ?, ?)`,
        row.id,
        row.id,
        entry.at,
        JSON.stringify(author),
        text,
    );
    return { value: entry, changes: [{ type: "worklog_added", number: formatNumber(row.letter, row.n), entry }] };
}

function decodeSequenceCursor(text: string): number {
    try {
        const value = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as { after?: unknown };
        if (typeof value.after === "number" && Number.isInteger(value.after)) return value.after;
    } catch {
        // Falls through to the error below.
    }
    throw new RangeError("cursor is not one this job store returned");
}

async function listEntries<Row extends { sequence: number }, Entry>(
    executor: HostSqlExecutor,
    table: "intern_worklog" | "intern_history",
    columns: string,
    ref: string,
    page: EntryPage,
    toEntry: (row: Row) => Entry,
): Promise<{ entries: Entry[]; cursor?: string }> {
    const limit = checkLimit(page.limit);
    const after = page.cursor === undefined ? 0 : decodeSequenceCursor(page.cursor);
    const { id } = await findRow(executor, ref);
    const rows = await executor.all<Row>(
        `SELECT sequence, ${columns} FROM ${table} WHERE job = ? AND sequence > ? ORDER BY sequence LIMIT ?`,
        id,
        after,
        limit + 1,
    );
    const shown = rows.slice(0, limit);
    const last = shown[shown.length - 1];
    const entries = shown.map(toEntry);
    if (rows.length > limit && last) {
        return { entries, cursor: Buffer.from(JSON.stringify({ after: last.sequence })).toString("base64url") };
    }
    return { entries };
}

type WorklogRow = { sequence: number; at: string; author: string; text: string };
type HistoryRow = { sequence: number; at: string; author: string; field: string; old_value: string; new_value: string };

const toWorklogEntry = (row: WorklogRow): WorklogEntry => ({
    at: row.at,
    author: JSON.parse(row.author) as JobAuthor,
    text: row.text,
});

const toHistoryEntry = (row: HistoryRow): HistoryEntry => ({
    at: row.at,
    author: JSON.parse(row.author) as JobAuthor,
    field: row.field,
    old: JSON.parse(row.old_value),
    new: JSON.parse(row.new_value),
});

const orderedPair = (a: string, b: string): [string, string] => (a < b ? [a, b] : [b, a]);

/** Adds or removes the link and writes both jobs' history. Returns the change, or undefined when nothing changed. */
async function setLinkIn(
    tx: HostSqlExecutor,
    a: JobRow,
    b: JobRow,
    isLinking: boolean,
    author: JobAuthor,
    at: string,
): Promise<JobChange | undefined> {
    if (a.id === b.id) {
        refuse({ code: "invalid_input", field: "jobs", message: "a job can't be related to itself" });
    }
    const [low, high] = orderedPair(a.id, b.id);
    const existing = await tx.get<{ job_a: string }>(
        "SELECT job_a FROM intern_related WHERE job_a = ? AND job_b = ?",
        low,
        high,
    );
    if ((existing !== undefined) === isLinking) return undefined;
    if (isLinking) await tx.run("INSERT INTO intern_related (job_a, job_b) VALUES (?, ?)", low, high);
    else await tx.run("DELETE FROM intern_related WHERE job_a = ? AND job_b = ?", low, high);
    const numberA = formatNumber(a.letter, a.n);
    const numberB = formatNumber(b.letter, b.n);
    const entryFor = (other: string): HistoryEntry => ({
        at,
        author,
        field: "related",
        old: isLinking ? null : other,
        new: isLinking ? other : null,
    });
    await addHistory(tx, a.id, entryFor(numberB));
    await addHistory(tx, b.id, entryFor(numberA));
    await tx.run("UPDATE intern_jobs SET updated_at = ? WHERE id IN (?, ?)", at, a.id, b.id);
    return { type: "related_changed", numbers: [numberA, numberB] };
}

async function setLinkByRef(
    tx: HostSqlExecutor,
    refA: string,
    refB: string,
    isLinking: boolean,
    author: JobAuthor,
): Promise<Written<{ a: Job; b: Job }>> {
    const rowA = await findRow(tx, refA);
    const rowB = await findRow(tx, refB);
    const change = await setLinkIn(tx, rowA, rowB, isLinking, author, new Date().toISOString());
    const a = await toJob(tx, await findRow(tx, rowA.id));
    const b = await toJob(tx, await findRow(tx, rowB.id));
    return { value: { a, b }, changes: change ? [change] : [] };
}

/** Gives the staged files their positions from 1, refusing a file of another job or one already linked. */
async function linkStagedFiles(tx: HostSqlExecutor, jobId: string, fileIds: string[]): Promise<void> {
    for (const [index, fileId] of fileIds.entries()) {
        const file = await tx.get<{ job: string; position: number | null }>(
            "SELECT job, position FROM intern_answer_files WHERE id = ?",
            fileId,
        );
        if (file === undefined || file.job !== jobId || file.position !== null) {
            refuse({
                code: "invalid_input",
                field: "stagedFiles",
                message: `The staged file ${JSON.stringify(fileId)} is not a staged file of this job that is still unlinked.`,
            });
        }
        await tx.run("UPDATE intern_answer_files SET position = ? WHERE id = ?", index + 1, fileId);
    }
}

const ACTION_RESOLUTIONS: Readonly<Partial<Record<JobAction, Resolution["kind"]>>> = {
    complete: "completed",
    cancel: "cancelled",
};

// The hooks' writes, with the job as it was before the change, in the status write's own transaction.
async function writeHookWork(
    tx: HostSqlExecutor,
    row: JobRow,
    works: readonly JobStatusChangeWork[],
    changes: JobChange[],
): Promise<void> {
    if (!works.some((work) => work.write !== undefined)) return;
    const before = await toJob(tx, row);
    const hookTx = jobTransactionOf(tx, changes);
    for (const work of works) await work.write?.(hookTx, before);
}

// The text a status change gives the person who asked, which the hooks are asked with.
const changeTextOf = (action: JobAction, input: ActionInput): string | undefined =>
    action === "block" ? input.questionText : action === "complete" ? input.answer?.text : undefined;

/** The hold a block writes, from the daemon's own or a hook's, and the Blocked reason with it. */
function heldBlockOf(
    input: ActionInput,
    works: readonly JobStatusChangeWork[],
): { hold: JobHold; blockedReason: string } | undefined {
    const reason = input.blockedReason as string;
    if (input.hold !== undefined) return { hold: input.hold, blockedReason: reason };
    const line = works.find((work) => work.hold !== undefined)?.hold?.line;
    if (line === undefined) return undefined;
    // biome-ignore lint/suspicious/noThenProperty: `then` is the field name S-004 gives the job's hold
    const hold: JobHold = { line, then: "block", reason };
    return { hold, blockedReason: `${reason}\n\n${line}` };
}

/** The hold a held complete writes, and the line as the Blocked reason: the completion waits in the hold. */
function heldCompleteOf(line: string, input: ActionInput, author: JobAuthor): { hold: JobHold; blockedReason: string } {
    const hold: JobHold = {
        line,
        // biome-ignore lint/suspicious/noThenProperty: `then` is the field name S-004 gives the job's hold
        then: "complete",
        completion: { justification: input.justification as string, author },
    };
    return { hold, blockedReason: line };
}

async function applyActionIn(
    tx: HostSqlExecutor,
    ref: string,
    action: JobAction,
    input: ActionInput,
    author: JobAuthor,
    works: readonly JobStatusChangeWork[],
): Promise<Written<Job>> {
    const row = await findRow(tx, ref);
    // The definition of done is a stored field, so a complete that doesn't pass one is judged on the stored one.
    const check = checkAction(row.status, action, {
        ...input,
        definitionOfDone: input.definitionOfDone ?? row.definition_of_done,
    });
    if (!check.ok) refuse(check);
    if (input.atBlockResumeCount !== undefined) {
        const changes = await tx.all<{ old_value: string; new_value: string }>(
            "SELECT old_value, new_value FROM intern_history WHERE job = ? AND field = 'status'",
            row.id,
        );
        const history = changes.map((change) => ({
            field: "status",
            old: JSON.parse(change.old_value),
            new: JSON.parse(change.new_value),
        }));
        if (row.hold !== null || blockResumeCount(history) !== input.atBlockResumeCount) {
            refuse({ code: "conflict", message: `${action} refused: the job was resumed, blocked or held meanwhile` });
        }
    }
    const heldComplete = action === "complete" ? works.find((work) => work.hold !== undefined)?.hold : undefined;
    if (heldComplete !== undefined && input.activeInvocation !== undefined) {
        refuse({
            code: "invalid_input",
            field: "activeInvocation",
            message: `complete refused: invocation ${input.activeInvocation} is still running or awaited`,
        });
    }
    const at = new Date().toISOString();
    const number = formatNumber(row.letter, row.n);
    // A held complete is the daemon's block in place of Done, with the completion kept in the hold.
    const to = heldComplete === undefined ? check.to : "blocked";
    const statusAuthor = heldComplete === undefined ? author : DAEMON;
    await tx.run(
        "UPDATE intern_jobs SET status = ?, updated_at = ?, model_error = ? WHERE id = ?",
        to,
        at,
        input.modelErrorWrite === undefined ? 0 : 1,
        row.id,
    );
    await addHistory(tx, row.id, { at, author: statusAuthor, field: "status", old: row.status, new: to });
    const hook =
        heldComplete === undefined
            ? action === "block"
                ? heldBlockOf(input, works)
                : undefined
            : heldCompleteOf(heldComplete.line, input, author);
    const reason =
        action === "block" || heldComplete !== undefined
            ? (hook?.blockedReason ?? (input.blockedReason as string))
            : null;
    if (hook !== undefined || row.hold !== null) {
        await tx.run(
            "UPDATE intern_jobs SET hold = ? WHERE id = ?",
            hook === undefined ? null : JSON.stringify(hook.hold),
            row.id,
        );
    }
    if (reason !== row.blocked_reason) {
        await tx.run("UPDATE intern_jobs SET blocked_reason = ? WHERE id = ?", reason, row.id);
        await addHistory(tx, row.id, {
            at,
            author: statusAuthor,
            field: "blockedReason",
            old: row.blocked_reason,
            new: reason,
        });
    }
    // Neither a history entry nor a change: the entry is the daemon's own record for rule 3 (S-004 Interfaces).
    if (action === "block" || action === "resume" || heldComplete !== undefined) {
        const entry = action === "resume" ? null : (input.blockedAfterEntry ?? null);
        await tx.run("UPDATE intern_jobs SET blocked_after_entry = ? WHERE id = ?", entry, row.id);
    }
    const hookChanges: JobChange[] = [];
    await writeHookWork(tx, row, works, hookChanges);
    await input.modelErrorWrite?.(jobTransactionOf(tx, hookChanges));
    const kind = heldComplete === undefined ? ACTION_RESOLUTIONS[action] : undefined;
    const changeKind = changeKindOf(row.status, to, kind);
    if (changeKind !== undefined) await writeChange(tx, row.id, at, changeKind);
    let change: JobChange;
    if (kind === undefined) {
        change = { type: "status_changed", number, old: row.status, new: to };
        if (reason !== null) change.blockedReason = reason;
    } else {
        const resolution: Resolution = { kind, justification: input.justification as string };
        await tx.run(
            "UPDATE intern_jobs SET resolution_kind = ?, resolution_justification = ?, done_at = ? WHERE id = ?",
            kind,
            resolution.justification,
            at,
            row.id,
        );
        await addHistory(tx, row.id, { at, author, field: "resolution", old: null, new: resolution });
        change = { type: "job_done", number, resolution };
    }
    if (action === "complete" && input.answer !== undefined) {
        await tx.run("UPDATE intern_jobs SET answer_text = ? WHERE id = ?", input.answer.text, row.id);
        await linkStagedFiles(tx, row.id, input.answer.stagedFiles ?? []);
    }
    const value = await toJob(tx, await findRow(tx, row.id));
    if (change.type === "job_done" && value.answer !== undefined) change.answer = value.answer;
    return { value, changes: [change, ...hookChanges] };
}

/** The status changes of a held complete's release: the team member's resume, then the complete by its author. */
async function completeHeldIn(tx: HostSqlExecutor, row: JobRow, hold: JobHold, author: JobAuthor, at: string) {
    const completion = hold.completion as NonNullable<JobHold["completion"]>;
    await tx.run(
        "UPDATE intern_jobs SET status = 'done', blocked_reason = NULL, blocked_after_entry = NULL, " +
            "resolution_kind = 'completed', resolution_justification = ?, done_at = ? WHERE id = ?",
        completion.justification,
        at,
        row.id,
    );
    await addHistory(tx, row.id, { at, author, field: "status", old: "blocked", new: "in_progress" });
    await addHistory(tx, row.id, { at, author, field: "blockedReason", old: row.blocked_reason, new: null });
    await addHistory(tx, row.id, { at, author: completion.author, field: "status", old: "in_progress", new: "done" });
    const resolution: Resolution = { kind: "completed", justification: completion.justification };
    await addHistory(tx, row.id, { at, author: completion.author, field: "resolution", old: null, new: resolution });
    await writeChange(tx, row.id, at, "completed");
}

async function releaseHoldIn(
    tx: HostSqlExecutor,
    ref: string,
    mailAccount: string,
    author: JobAuthor,
    works: readonly JobStatusChangeWork[],
): Promise<Written<Job>> {
    const row = await findRow(tx, ref);
    if (row.status !== "blocked" || row.hold === null) {
        refuse({ code: "conflict", message: `release refused: job ${formatNumber(row.letter, row.n)} is not held` });
    }
    const hold = JSON.parse(row.hold) as JobHold;
    const at = new Date().toISOString();
    const number = formatNumber(row.letter, row.n);
    const hookChanges: JobChange[] = [];
    await writeHookWork(tx, row, works, hookChanges);
    await tx.run(
        "UPDATE intern_jobs SET mail_account = ?, hold = NULL, updated_at = ? WHERE id = ?",
        mailAccount,
        at,
        row.id,
    );
    const changes: JobChange[] = [];
    if (hold.then === "complete") {
        await completeHeldIn(tx, row, hold, author, at);
        const done = await toJob(tx, await findRow(tx, row.id));
        const change: JobChange = { type: "job_done", number, resolution: done.resolution as Resolution };
        if (done.answer !== undefined) change.answer = done.answer;
        changes.push(change);
    } else if (hold.then === "block") {
        const reason = hold.reason ?? "";
        await tx.run("UPDATE intern_jobs SET blocked_reason = ? WHERE id = ?", reason, row.id);
        await addHistory(tx, row.id, { at, author, field: "blockedReason", old: row.blocked_reason, new: reason });
        changes.push({ type: "job_changed", number, fields: { blockedReason: reason } });
    }
    return { value: await toJob(tx, await findRow(tx, row.id)), changes: [...changes, ...hookChanges] };
}

export function createJobStore(db: HostDatabase, options: JobStoreOptions = {}): JobStore {
    const listeners = new Set<(change: JobChange) => void>();
    const statusHooks = new Set<JobStatusHook>();
    const readHooks = new Set<JobReadHook>();
    const leadMarkHooks = new Set<LeadMarkHook>();

    // A listener or a committed callback runs after the commit: its throw leaves the write committed.
    const afterCommit = (call: () => void): void => {
        try {
            call();
        } catch (error) {
            if (options.onListenerError) options.onListenerError(error);
            else process.emitWarning(`A job store listener threw: ${String(error)}`);
        }
    };

    const report = (change: JobChange): void => {
        for (const listener of [...listeners]) afterCommit(() => listener(change));
    };

    // Asks each status hook before the write; a refusal it throws fails the call with nothing written.
    const askStatusHooks = async (
        ref: string,
        action: JobAction,
        input: ActionInput,
        author: JobAuthor,
        mailAccount?: string,
    ): Promise<JobStatusChangeWork[]> => {
        const hooks = [...statusHooks];
        if (hooks.length === 0) return [];
        let job: Job;
        try {
            job = await toJob(db, await findRow(db, ref));
        } catch (error) {
            // This read was part of the action's write before the hooks: a storage error on it still ends the daemon.
            if (!(error instanceof JobNotFoundError)) options.onWriteFailure?.(error);
            throw error;
        }
        const text = changeTextOf(action, input);
        const works: JobStatusChangeWork[] = [];
        for (const hook of hooks) {
            const work = await hook({
                action,
                job,
                author,
                ...(text !== undefined && { text }),
                ...(mailAccount !== undefined && { mailAccount }),
            });
            if (work !== undefined) works.push(work);
        }
        return works;
    };

    const register = <T>(set: Set<T>, item: T): (() => void) => {
        set.add(item);
        return () => {
            set.delete(item);
        };
    };

    // A refusal or an unknown job is the caller's mistake and changes nothing; any other failure is a storage error.
    const transact = async <T>(body: (tx: HostSqlExecutor) => Promise<T>): Promise<T> => {
        try {
            return await db.transaction(body);
        } catch (error) {
            if (
                !(
                    error instanceof JobRefusedError ||
                    error instanceof JobNotFoundError ||
                    error instanceof OpenScheduledRunError
                )
            )
                options.onWriteFailure?.(error);
            throw error;
        }
    };

    const write = async <T>(body: (tx: HostSqlExecutor) => Promise<Written<T>>): Promise<T> => {
        const { value, changes } = await transact(body);
        for (const change of changes) report(change);
        return value;
    };

    return {
        async insertJob(input) {
            const { job, created, changes } = await transact((tx) => insertIn(tx, input));
            for (const change of changes) report(change);
            return { job, created };
        },
        async jobByKey(key) {
            const row = await db.get<JobRow>(
                `SELECT ${JOB_COLUMNS} FROM intern_jobs WHERE id = (SELECT job FROM intern_job_keys WHERE scope = ? AND key = ?)`,
                "schedules.run",
                key,
            );
            return row === undefined ? undefined : toJob(db, row);
        },
        async getJob(ref) {
            return toJob(db, await findRow(db, ref));
        },
        listJobs: (filter) => listJobsIn(db, filter),
        listOpenJobs: () => listOpenJobsIn(db),
        listJobsToRerun: () => listJobsToRerunIn(db),
        countJobs: () => countJobsIn(db),
        listChanges: (page) => listChangesIn(db, page),
        async leadStartOf(ref) {
            const { id } = await findRow(db, ref);
            const row = await db.get<{ lead_start: string }>("SELECT lead_start FROM intern_jobs WHERE id = ?", id);
            return JSON.parse(row?.lead_start ?? "null");
        },
        async blockedAfterEntryOf(ref) {
            const { id } = await findRow(db, ref);
            const row = await db.get<{ blocked_after_entry: string | null }>(
                "SELECT blocked_after_entry FROM intern_jobs WHERE id = ?",
                id,
            );
            return row?.blocked_after_entry ?? null;
        },
        updateFields: (ref, fields, author) => write((tx) => updateFieldsIn(tx, ref, fields, author)),
        setRequestMark: (ref, marked, author) => write((tx) => setRequestMarkIn(tx, ref, marked, author)),
        setMailCategory: (ref, category, author) => write((tx) => setMailCategoryIn(tx, ref, category, author)),
        onLeadMark: (hook) => register(leadMarkHooks, hook),
        async leadMarkRefusal(job, change) {
            for (const hook of [...leadMarkHooks]) {
                const reason = await hook(job, change);
                if (reason !== undefined) return reason;
            }
            return undefined;
        },
        addWorklog: (ref, text, author) => write((tx) => addWorklogIn(tx, ref, text, author)),
        listWorklog: (ref, page) =>
            listEntries<WorklogRow, WorklogEntry>(db, "intern_worklog", "at, author, text", ref, page, toWorklogEntry),
        listHistory: (ref, page) =>
            listEntries<HistoryRow, HistoryEntry>(
                db,
                "intern_history",
                "at, author, field, old_value, new_value",
                ref,
                page,
                toHistoryEntry,
            ),
        async transaction(work) {
            const changes: JobChange[] = [];
            const result = await transact((tx) => work(jobTransactionOf(tx, changes)));
            for (const change of changes) report(change);
            return result;
        },
        async read(work) {
            const changes: JobChange[] = [];
            const result = await work(jobTransactionOf(db, changes));
            for (const change of changes) report(change);
            return result;
        },
        onStatusChange: (hook) => register(statusHooks, hook),
        onRead: (hook) => register(readHooks, hook),
        async readAdditions(job) {
            const added: Record<string, unknown> = {};
            for (const hook of [...readHooks]) Object.assign(added, await hook(job));
            return added;
        },
        relate: (a, b, author) => write((tx) => setLinkByRef(tx, a, b, true, author)),
        unrelate: (a, b, author) => write((tx) => setLinkByRef(tx, a, b, false, author)),
        async applyAction(ref, action, input, author) {
            const works = await askStatusHooks(ref, action, input, author);
            const isHeld = action === "complete" && works.some((work) => work.hold !== undefined);
            const written =
                isHeld && input.heldCompleteGuard ? { ...input, ...(await input.heldCompleteGuard()) } : input;
            const job = await write((tx) => applyActionIn(tx, ref, action, written, author, works));
            for (const work of works) afterCommit(() => work.committed?.());
            return job;
        },
        async releaseHold(ref, mailAccount, author) {
            const works = await askStatusHooks(ref, "resume", {}, author, mailAccount);
            const job = await write((tx) => releaseHoldIn(tx, ref, mailAccount, author, works));
            for (const work of works) afterCommit(() => work.committed?.());
            return job;
        },
        async stageAnswerFile(jobRef, path) {
            return transact(async (tx) => {
                const { id: job } = await findRow(tx, jobRef);
                const id = randomUUID();
                await tx.run(
                    "INSERT INTO intern_answer_files (id, job, position, path, size) VALUES (?, ?, NULL, ?, 0)",
                    id,
                    job,
                    path,
                );
                return id;
            });
        },
        async appendAnswerChunk(fileId, bytes) {
            await transact(async (tx) => {
                const next = await tx.get<{ seq: number }>(
                    "SELECT COALESCE(MAX(seq) + 1, 0) AS seq FROM intern_answer_chunks WHERE file = ?",
                    fileId,
                );
                await tx.run(
                    "INSERT INTO intern_answer_chunks (file, seq, bytes) VALUES (?, ?, ?)",
                    fileId,
                    next?.seq ?? 0,
                    bytes,
                );
                await tx.run("UPDATE intern_answer_files SET size = size + ? WHERE id = ?", bytes.length, fileId);
            });
        },
        async removeStagedAnswerFiles(fileIds) {
            if (fileIds.length === 0) return;
            const marks = fileIds.map(() => "?").join(", ");
            await transact(async (tx) => {
                const where = `file IN (SELECT id FROM intern_answer_files WHERE position IS NULL AND id IN (${marks}))`;
                await tx.run(`DELETE FROM intern_answer_chunks WHERE ${where}`, ...fileIds);
                await tx.run(`DELETE FROM intern_answer_files WHERE position IS NULL AND id IN (${marks})`, ...fileIds);
            });
        },
        removeUnlinkedAnswerFiles() {
            return transact(async (tx) => {
                await tx.run(
                    "DELETE FROM intern_answer_chunks WHERE file IN (SELECT id FROM intern_answer_files WHERE position IS NULL)",
                );
                const count = await tx.get<{ n: number }>(
                    "SELECT COUNT(*) AS n FROM intern_answer_files WHERE position IS NULL",
                );
                await tx.run("DELETE FROM intern_answer_files WHERE position IS NULL");
                return count?.n ?? 0;
            });
        },
        async readAnswerFile(jobRef, position) {
            const row = await findRow(db, jobRef);
            // A held completion's files are kept but not readable until the job is Done (S-004 REQ-025).
            if (row.status !== "done") throw new AnswerFileNotFoundError(jobRef, position);
            const file = await db.get<{ id: string; path: string; size: number }>(
                "SELECT id, path, size FROM intern_answer_files WHERE job = ? AND position = ?",
                row.id,
                position,
            );
            if (file === undefined) throw new AnswerFileNotFoundError(jobRef, position);
            async function* chunks(): AsyncGenerator<Uint8Array> {
                for (let seq = 0; ; seq++) {
                    const chunk = await db.get<{ bytes: Uint8Array }>(
                        "SELECT bytes FROM intern_answer_chunks WHERE file = ? AND seq = ?",
                        file?.id as string,
                        seq,
                    );
                    if (chunk === undefined) return;
                    yield chunk.bytes;
                }
            }
            return { name: file.path.split(/[\\/]/).pop() as string, size: file.size, content: chunks() };
        },
        async recordRepair(ref, repair) {
            await transact(async (tx) => {
                const { id } = await findRow(tx, ref);
                const at = new Date().toISOString();
                await addHistory(tx, id, { at, author: DAEMON, field: "repair", old: null, new: repair });
            });
        },
        onCommit: (listener) => register(listeners, listener),
    };
}

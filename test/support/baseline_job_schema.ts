/**
 * The job store's migrations as release 0.19.1 and `dev-pi-durable` before ADR-017 decision 3 run them, frozen: job
 * schema version 8, with `intern_schedule_skips` and the four `intern_mail_*` tables in the core's chain. A test builds
 * a file as that release writes it from these, to prove the current release upgrades it. Never edit them.
 */

import type { HostDatabase } from "../../src/host/harness_host.ts";

export const BASELINE_JOB_SCHEMA_VERSION = 8;

export const BASELINE_JOB_MIGRATIONS: readonly string[] = [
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
    CREATE TABLE intern_schedule_skips (
        entry TEXT NOT NULL,
        due_at TEXT NOT NULL,
        due_time TEXT NOT NULL,
        reason TEXT NOT NULL,
        open_run TEXT,
        PRIMARY KEY (entry, due_at)
    );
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
        (schedule_entry, CAST(round(unixepoch(schedule_fired_at, 'subsec') * 1000) AS INTEGER));
    `,
    `
    CREATE TABLE intern_mail_intake (
        account TEXT NOT NULL,
        uidvalidity INTEGER NOT NULL,
        next_uid INTEGER NOT NULL,
        identity TEXT NOT NULL,
        PRIMARY KEY (account)
    );
    CREATE TABLE intern_mail_messages (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        uidvalidity INTEGER NOT NULL,
        uid INTEGER NOT NULL,
        message_id TEXT,
        in_reply_to TEXT,
        refs TEXT,
        sender TEXT,
        subject TEXT,
        date TEXT,
        raw BLOB,
        size INTEGER,
        attachments TEXT,
        route TEXT,
        job TEXT,
        outcome TEXT,
        UNIQUE (account, uidvalidity, uid)
    );
    CREATE TABLE intern_mail_thread (
        message_id TEXT NOT NULL,
        job TEXT NOT NULL,
        direction TEXT NOT NULL
    );
    CREATE INDEX intern_mail_thread_by_message ON intern_mail_thread (message_id);
    CREATE TABLE intern_mail_outbox (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL,
        job TEXT NOT NULL,
        account TEXT,
        kind TEXT NOT NULL,
        recipients TEXT NOT NULL,
        subject TEXT,
        mail_text TEXT,
        in_reply_to TEXT,
        refs TEXT,
        message_id TEXT,
        raw BLOB,
        state TEXT NOT NULL,
        server_answer TEXT,
        copied INTEGER,
        UNIQUE (key)
    );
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
];

/** Builds the job store of the baseline release at `version` in one transaction, as that release's startup does. */
export async function buildBaselineJobStore(
    db: HostDatabase,
    version: number = BASELINE_JOB_SCHEMA_VERSION,
): Promise<void> {
    await db.transaction(async (tx) => {
        for (let step = 0; step < version; step++) await tx.exec(BASELINE_JOB_MIGRATIONS[step] as string);
        await tx.run("INSERT INTO intern_schema (id, version) VALUES (1, ?)", version);
    });
}

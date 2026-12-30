/**
 * The upgrade from a database of the baseline release (ADR-017 decision 3 and its Consequences; S-004 REQ-001; S-007
 * REQ-009, REQ-016; S-009 Interfaces): a file at job schema version 8 written as release 0.19.1 writes it, holding an
 * email job with its mail rows and a scheduled job with skipped fires, is opened by the current daemon, wired as
 * `bob serve` wires it. Email's tables are adopted and Schedules' skips are renamed, with every row kept, and both
 * read through the components as before.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import { type HostDatabase, openHostDatabase } from "../../src/host/harness_host.ts";
import {
    JOB_SCHEMA_VERSION,
    migrateJobStore,
    readComponentSchemaVersions,
    readJobSchemaVersion,
} from "../../src/jobs/job_store.ts";
import { MAIL_SCHEMA } from "../../src/mail/mail_schema.ts";
import { REMINDERS_SCHEMA } from "../../src/reminders/reminders_schema.ts";
import { SCHEDULES_SCHEMA } from "../../src/schedules/schedules_schema.ts";
import { BASELINE_JOB_SCHEMA_VERSION, buildBaselineJobStore } from "../support/baseline_job_schema.ts";
import { startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const DATABASE_NAME = "the-intern.sqlite";
const EMAIL_JOB = "11111111-1111-4111-8111-111111111111";
const SCHEDULED_JOB = "22222222-2222-4222-8222-222222222222";
const AT = "2026-11-08T08:00:00.000Z";

// The rows as release 0.19.1 writes them: a Done job that came by email with its saved message, thread row, sent
// answer and the account's intake record, and a Done run of the entry "nightly" with two skipped fires.
const BASELINE_ROWS = `
    INSERT INTO intern_jobs (id, letter, n, title, description, definition_of_done, status, resolution_kind,
        resolution_justification, request_text, origin, lead_start, created_at, updated_at, done_at, mail_account,
        mail_message, request_mark)
    VALUES ('${EMAIL_JOB}', 'E', 1, 'Renew the certificate', '', 'renewed', 'done', 'completed', 'renewed',
        'please renew', '{"kind":"request","wayIn":"email","account":"work"}', 'null', '${AT}', '${AT}', '${AT}',
        'work', 'saved-1', 'false');
    INSERT INTO intern_jobs (id, letter, n, title, description, definition_of_done, status, resolution_kind,
        resolution_justification, request_text, origin, lead_start, created_at, updated_at, done_at, schedule_entry,
        schedule_fired_at)
    VALUES ('${SCHEDULED_JOB}', 'S', 1, 'Nightly report', '', 'sent', 'done', 'completed', 'sent', 'report',
        '{"kind":"schedule","entry":"nightly","fireTime":"2026-11-08T07:00:00.000+00:00"}', 'null', '${AT}', '${AT}',
        '${AT}', 'nightly', '2026-11-08T07:00:00.000+00:00');
    INSERT INTO intern_counters (letter, last_value) VALUES ('E', 1), ('S', 1);
    INSERT INTO intern_job_changes (job, at, kind) VALUES ('${EMAIL_JOB}', '${AT}', 'created'),
        ('${SCHEDULED_JOB}', '${AT}', 'created');
    INSERT INTO intern_mail_intake (account, uidvalidity, next_uid, identity) VALUES ('work', 7, 43, 'imap.example');
    INSERT INTO intern_mail_messages (id, account, uidvalidity, uid, message_id, in_reply_to, refs, sender, subject,
        date, raw, size, attachments, route, job, outcome)
    VALUES ('saved-1', 'work', 7, 42, '<m1@example.com>', NULL, NULL, 'ann@example.com', 'Certificate', '${AT}', NULL,
        120, '[]', 'new', '${EMAIL_JOB}', 'created');
    INSERT INTO intern_mail_thread (message_id, job, direction) VALUES ('<m1@example.com>', '${EMAIL_JOB}', 'in');
    INSERT INTO intern_mail_outbox (id, key, job, account, kind, recipients, subject, mail_text, in_reply_to, refs,
        message_id, raw, state, server_answer, copied)
    VALUES ('out-1', 'result:${EMAIL_JOB}', '${EMAIL_JOB}', 'work', 'result', '["ann@example.com"]',
        'Re: Certificate', 'It is renewed.', '<m1@example.com>', '<m1@example.com>', '<r1@example.com>', NULL, 'sent',
        NULL, 1);
    INSERT INTO intern_schedule_skips (entry, due_at, due_time, reason, open_run) VALUES
        ('nightly', '2026-11-08T07:30:00.000Z', '2026-11-08 07:30', 'S-1 is still open', 'S-1'),
        ('nightly', '2026-11-08T09:00:00.000Z', '2026-11-08 09:00', 'the folder is gone', NULL);
`;

const MAIL_TABLES = ["intern_mail_intake", "intern_mail_messages", "intern_mail_thread", "intern_mail_outbox"];
const SKIP_COLUMNS = "entry, due_at, due_time, reason, open_run";

type Snapshot = Record<string, Record<string, unknown>[]>;

async function rowsOf(db: HostDatabase, sql: string): Promise<Record<string, unknown>[]> {
    return (await db.all<Record<string, unknown>>(sql)).map((row) => ({ ...row }));
}

/** The rows the upgrade must keep: the jobs, the mail tables and the skips, whatever the skips' table is called. */
async function snapshot(db: HostDatabase, skipsTable: string): Promise<Snapshot> {
    const tables: Snapshot = {
        intern_jobs: await rowsOf(db, "SELECT * FROM intern_jobs ORDER BY id"),
        skips: await rowsOf(db, `SELECT ${SKIP_COLUMNS} FROM ${skipsTable} ORDER BY entry, due_at`),
    };
    for (const table of MAIL_TABLES) tables[table] = await rowsOf(db, `SELECT * FROM ${table} ORDER BY rowid`);
    return tables;
}

/**
 * What the upgrade adds to a row the baseline file holds: to a job, the null `hold` column of job schema version 11, the
 * null `mail_category` column of version 12 and the unset `model_error` mark of version 13; to a saved email, the
 * `account_kind` of Email's migration 6, which is `owned` for every email saved before it.
 */
const withNewColumns = (before: Snapshot): Snapshot => ({
    ...before,
    intern_jobs: (before.intern_jobs ?? []).map((row) => ({ ...row, hold: null, mail_category: null, model_error: 0 })),
    intern_mail_messages: (before.intern_mail_messages ?? []).map((row) => ({ ...row, account_kind: "owned" })),
});

async function seedBaselineFile(env: HermeticEnv): Promise<Snapshot> {
    const db = await openHostDatabase(join(env.stateDir, DATABASE_NAME));
    try {
        await buildBaselineJobStore(db);
        await db.exec(BASELINE_ROWS);
        assert.equal(await readJobSchemaVersion(db), BASELINE_JOB_SCHEMA_VERSION);
        return await snapshot(db, "intern_schedule_skips");
    } finally {
        await db.close();
    }
}

type RunItem = { kind: "run"; job: { number: string } } | { kind: "skip"; skip: { dueTime: string; reason: string } };

describe("the upgrade from a database of the baseline release", () => {
    it("keeps every job, mail row and skipped fire and reads them through Email and Schedules", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await createHermeticEnv();
        const before = await seedBaselineFile(env);

        const daemon = startDaemon({ hermetic: env, turnEndRule: false });
        await daemon.ready;

        const emailJob = (await daemon.invoke("jobs.get", { job: "E-1" })) as {
            mailAccount?: string;
            email?: { account: string; sender: string; subject: string; thread: { direction: string }[] };
        };
        assert.equal(emailJob.mailAccount, "work");
        assert.equal(emailJob.email?.account, "work");
        assert.equal(emailJob.email?.sender, "ann@example.com");
        assert.equal(emailJob.email?.subject, "Certificate");
        assert.deepEqual(
            emailJob.email?.thread.map((entry) => entry.direction),
            ["received", "sent"],
        );
        const listed = (await daemon.invoke("jobs.list", { mailAccount: "work" })) as { jobs: { number: string }[] };
        assert.deepEqual(
            listed.jobs.map((job) => job.number),
            ["E-1"],
        );
        const runs = (await daemon.invoke("schedules.runs", { name: "nightly" })) as { items: RunItem[] };
        assert.deepEqual(
            runs.items.map((item) => (item.kind === "run" ? `run ${item.job.number}` : `skip ${item.skip.dueTime}`)),
            ["skip 2026-11-08 09:00", "skip 2026-11-08 07:30", "run S-1"],
        );

        daemon.signal("SIGTERM");
        assert.equal((await daemon.exited).code, 0);

        const db = await openHostDatabase(join(env.stateDir, DATABASE_NAME), { readOnly: true });
        try {
            assert.equal(await readJobSchemaVersion(db), JOB_SCHEMA_VERSION);
            assert.deepEqual(Object.fromEntries(await readComponentSchemaVersions(db)), {
                mail: MAIL_SCHEMA.version,
                schedules: SCHEDULES_SCHEMA.version,
                reminders: REMINDERS_SCHEMA.version,
            });
            const oldSkips = await db.get("SELECT name FROM sqlite_master WHERE name = 'intern_schedule_skips'");
            assert.equal(oldSkips, undefined);
            // Email's startup drops the intake record of an account the configuration doesn't hold, as before.
            const { intern_mail_intake: _kept, ...rest } = withNewColumns(before);
            assert.deepEqual(await snapshot(db, "intern_schedules_skips"), { ...rest, intern_mail_intake: [] });
        } finally {
            await db.close();
        }
    });

    it("migrates the file in one run, keeping every row of every table, the intake record included", async () => {
        const env = await createHermeticEnv();
        const before = await seedBaselineFile(env);
        const db = await openHostDatabase(join(env.stateDir, DATABASE_NAME));
        try {
            await migrateJobStore(db, COMPONENT_SCHEMAS);

            assert.deepEqual(await snapshot(db, "intern_schedules_skips"), withNewColumns(before));
        } finally {
            await db.close();
        }
    });
});

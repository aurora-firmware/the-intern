/**
 * Email's own tables (S-009 REQ-009, REQ-021, REQ-022; ADR-017 decision 3): the intake record, the saved messages, the
 * job threads and the outbox, with their schema version in `intern_component_schema`.
 */
import type { ComponentSchema } from "../core/api/component.ts";

const MAIL_MIGRATIONS: readonly string[] = [
    // The core's migration 6 created these tables until ADR-017 decision 3. On a file it migrated, this migration
    // adopts them as they are, rows and all; on any other it creates them. Their shape is the one migration 6 gave.
    `
    CREATE TABLE IF NOT EXISTS intern_mail_intake (
        account TEXT NOT NULL,
        uidvalidity INTEGER NOT NULL,
        next_uid INTEGER NOT NULL,
        identity TEXT NOT NULL,
        PRIMARY KEY (account)
    );
    CREATE TABLE IF NOT EXISTS intern_mail_messages (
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
    CREATE TABLE IF NOT EXISTS intern_mail_thread (
        message_id TEXT NOT NULL,
        job TEXT NOT NULL,
        direction TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS intern_mail_thread_by_message ON intern_mail_thread (message_id);
    CREATE TABLE IF NOT EXISTS intern_mail_outbox (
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
    `,
    // The jobs whose account was removed while they were not Done (S-009 REQ-003, CR-011): the mail policy holds their
    // mail until a team member names an owned account.
    `
    CREATE TABLE intern_mail_removed_jobs (
        job TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        address TEXT NOT NULL
    );
    `,
    // The kind each account had at its last start, which a hand edit of `config.toml` can't change (S-009 REQ-001).
    `
    CREATE TABLE intern_mail_account_kind (
        account TEXT PRIMARY KEY,
        kind TEXT NOT NULL
    );
    `,
    // A reminder's email belongs to no job (S-009 REQ-030), and SQLite can't drop NOT NULL from `job`, so the outbox is
    // rebuilt. The `rowid` is the sending order. Intake looks a reminder's email up by its `message_id`.
    `
    CREATE TABLE intern_mail_outbox_rebuilt (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL,
        job TEXT,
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
    INSERT INTO intern_mail_outbox_rebuilt (rowid, id, key, job, account, kind, recipients, subject, mail_text,
        in_reply_to, refs, message_id, raw, state, server_answer, copied)
    SELECT rowid, id, key, job, account, kind, recipients, subject, mail_text,
        in_reply_to, refs, message_id, raw, state, server_answer, copied
    FROM intern_mail_outbox;
    DROP TABLE intern_mail_outbox;
    ALTER TABLE intern_mail_outbox_rebuilt RENAME TO intern_mail_outbox;
    CREATE INDEX intern_mail_outbox_by_message ON intern_mail_outbox (message_id);
    `,
    // The emails each account skipped because its blocked list names their sender, and the time of the last one
    // (S-009 REQ-027). A skip adds to the count in the transaction that moves the account's next UID past the email.
    `
    CREATE TABLE intern_mail_skips (
        account TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        last_at TEXT NOT NULL
    );
    `,
    // The kind of the account each email came through, written once when it is saved, so that it outlives the
    // account's removal (S-009 REQ-030). Every email saved before was an owned account's: no release before saved a
    // monitored account's email.
    `
    ALTER TABLE intern_mail_messages ADD COLUMN account_kind TEXT NOT NULL DEFAULT 'owned';
    `,
];

export const MAIL_SCHEMA: ComponentSchema = { version: MAIL_MIGRATIONS.length, migrations: MAIL_MIGRATIONS };

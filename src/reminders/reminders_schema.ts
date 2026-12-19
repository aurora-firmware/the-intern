/**
 * Reminders' own table (S-011 REQ-001; ADR-001 decision 4; ADR-017 decision 3), with its schema version in
 * `intern_component_schema`. No row is ever deleted, so no reminder number is used again.
 */
import type { ComponentSchema } from "../core/api/component.ts";

const REMINDERS_MIGRATIONS: readonly string[] = [
    `
    CREATE TABLE intern_reminders_entries (
        number INTEGER PRIMARY KEY,
        call_key TEXT NOT NULL UNIQUE,
        text TEXT NOT NULL,
        at TEXT,
        cron TEXT,
        due_at TEXT,
        state TEXT NOT NULL,
        recipient_kind TEXT NOT NULL,
        recipient_address TEXT,
        origin TEXT NOT NULL,
        origin_key TEXT,
        late_since TEXT,
        late_reason TEXT,
        last TEXT,
        created_at TEXT NOT NULL
    );
    CREATE INDEX intern_reminders_by_due ON intern_reminders_entries (state, due_at);
    `,
];

export const REMINDERS_SCHEMA: ComponentSchema = {
    version: REMINDERS_MIGRATIONS.length,
    migrations: REMINDERS_MIGRATIONS,
};

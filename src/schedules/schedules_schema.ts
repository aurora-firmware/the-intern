/**
 * Schedules' own table (S-007 REQ-006, REQ-016; ADR-017 decision 3): the skipped fires, with their schema version in
 * `intern_component_schema`.
 */
import type { ComponentSchema } from "../core/api/component.ts";

const SCHEDULES_MIGRATIONS: readonly string[] = [
    // The core's migration 3 created the skips as `intern_schedule_skips` until ADR-017 decision 3. On a file it
    // migrated, this migration keeps that table, rows and all, under Schedules' name; on any other it creates it first.
    // The rename commits with the version row, in the one transaction of the startup's migrations.
    `
    CREATE TABLE IF NOT EXISTS intern_schedule_skips (
        entry TEXT NOT NULL,
        due_at TEXT NOT NULL,
        due_time TEXT NOT NULL,
        reason TEXT NOT NULL,
        open_run TEXT,
        PRIMARY KEY (entry, due_at)
    );
    ALTER TABLE intern_schedule_skips RENAME TO intern_schedules_skips;
    `,
];

export const SCHEDULES_SCHEMA: ComponentSchema = {
    version: SCHEDULES_MIGRATIONS.length,
    migrations: SCHEDULES_MIGRATIONS,
};

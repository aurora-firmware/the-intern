/**
 * The components of this release that own tables, with their schemas, for the import step (S-004 REQ-017; ADR-017
 * decision 3), which runs without the daemon and so without the components `serve.ts` wires. Each entry is the
 * component's name and the schema its `ComponentDefinition` declares; a test keeps the two in step.
 */
import type { SchemaOwner } from "../jobs/job_store.ts";
import { MAIL_SCHEMA } from "../mail/mail_schema.ts";
import { REMINDERS_SCHEMA } from "../reminders/reminders_schema.ts";
import { SCHEDULES_SCHEMA } from "../schedules/schedules_schema.ts";

export const COMPONENT_SCHEMAS: readonly SchemaOwner[] = [
    { name: "mail", schema: MAIL_SCHEMA },
    { name: "schedules", schema: SCHEDULES_SCHEMA },
    { name: "reminders", schema: REMINDERS_SCHEMA },
];

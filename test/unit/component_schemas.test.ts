/**
 * The import step's list of the release's components with tables (ADR-017 decision 3) names the components `bob serve`
 * wires, each with the schema its definition declares, so the import step checks what startup checks.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createAccounts } from "../../src/accounts/accounts.ts";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createMailComponent } from "../../src/mail/mail_component.ts";
import { createRemindersComponent } from "../../src/reminders/reminders_component.ts";
import { createSchedulesComponent } from "../../src/schedules/schedules_component.ts";

describe("the release's component schemas", () => {
    it("are those of the mail, schedules and reminders components, by name", async () => {
        const logger = createLogger({ stream: { write: () => true } });
        const accounts = createAccounts();
        const mail = await createMailComponent({ logger, accounts });
        const schedules = await createSchedulesComponent({ logger });
        const reminders = createRemindersComponent({ logger, clock: accounts.clock, reminderMail: mail.reminderMail });
        const components = [mail.component, schedules.component, reminders.component];
        const declared = components.map(({ name, schema }) => ({ name, schema }));

        assert.deepEqual(COMPONENT_SCHEMAS, declared);
    });
});

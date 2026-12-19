/**
 * The reminders daemon component (S-011): its own table, the front desk's tools, the read operations and the look that
 * sends what is due. It reaches Email only through `reminderMail`, which the wiring passes in (ADR-017 decision 5).
 */
import type { AccountClock } from "../core/api/accounts.ts";
import type { ComponentDefinition, CoreApi } from "../core/api/component.ts";
import type { Logger } from "../core/api/daemon.ts";
import { reminderView } from "./reminder_feed.ts";
import type { ReminderMailSettings } from "./reminder_model.ts";
import { reminderOperations } from "./reminder_operations.ts";
import type { Reminder } from "./reminder_store.ts";
import { createReminderTools } from "./reminder_tools.ts";
import { REMINDERS_SCHEMA } from "./reminders_schema.ts";

/** One email of a reminder; the key names it, and a key is never sent twice. */
export type ReminderMailSend = { key: string; account: string; to: string; subject: string; text: string };

/** What Reminders needs of Email. */
export type ReminderMail = {
    settings(): ReminderMailSettings;
    /** `waiting` says that the email can't go out now, and a later call tries again. */
    send(mail: ReminderMailSend): Promise<{ kind: "sent" | "refused" | "unknown" | "waiting" }>;
};

export type RemindersComponentOptions = {
    logger: Logger;
    /** The accounts layer's clock, so one clock moves the due times and the accounts' retries. */
    clock: AccountClock;
    reminderMail: ReminderMail;
};

export type RemindersComponent = {
    component: ComponentDefinition;
    /** Test-only: resolves once no look runs. */
    settled(): Promise<void>;
};

export function createRemindersComponent(options: RemindersComponentOptions): RemindersComponent {
    const { clock, reminderMail } = options;
    let core: CoreApi | undefined;

    const settings = () => reminderMail.settings();
    const changed = (reminder: Reminder): void =>
        core?.instanceFeed.publish({ type: "reminder_changed", reminder: reminderView(reminder, settings()) });

    const component: ComponentDefinition = {
        name: "reminders",
        schema: REMINDERS_SCHEMA,
        tools: createReminderTools({ core: () => core, now: () => clock.now(), settings, changed }),
        operations: reminderOperations({ settings }),
        async start(ctx) {
            core = ctx;
        },
        async stop() {
            core = undefined;
        },
    };

    return { component, settled: async () => undefined };
}

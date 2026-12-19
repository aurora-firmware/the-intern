/**
 * What Reminders shows of a reminder (S-011 Interfaces, Contract): the one view `reminders.list`, `reminders.get` and
 * the instance feed's `reminder_changed` delta carry.
 */
import { destinationOf, type ReminderMailSettings, type ReminderState } from "./reminder_model.ts";
import type { LastOutcome, Reminder, ReminderOrigin } from "./reminder_store.ts";

/** A reminder as the service returns it; times are ISO 8601 in UTC. */
export type ReminderView = {
    number: number;
    text: string;
    at?: string;
    cron?: string;
    nextDueAt?: string;
    /** `address` is the one it would go to now, absent while none can be used. */
    recipient: { kind: "address" | "notice"; address?: string };
    origin: ReminderOrigin;
    state: ReminderState;
    last?: LastOutcome;
    createdAt: string;
};

export type ReminderChangedDelta = { type: "reminder_changed"; reminder: ReminderView };

declare module "../core/api/component.ts" {
    interface ComponentDeltas {
        reminder_changed: ReminderChangedDelta;
    }
}

export function reminderView(reminder: Reminder, settings: ReminderMailSettings): ReminderView {
    const { number, text, date, dueAt, recipient, origin, state, last, createdAt } = reminder;
    const address = destinationOf(recipient, settings)?.to;
    return {
        number,
        text,
        ...(date.cron === undefined ? { at: date.at.toISOString() } : { cron: date.cron }),
        ...(dueAt !== null && { nextDueAt: dueAt.toISOString() }),
        recipient: { kind: recipient.kind, ...(address !== undefined && { address }) },
        origin,
        state,
        ...(last !== undefined && { last }),
        createdAt,
    };
}

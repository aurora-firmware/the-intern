/**
 * What Reminders shows of a reminder (S-011 Interfaces, Contract): the one view `reminders.list`, `reminders.get` and
 * the instance feed's `reminder_changed` delta carry.
 */
import {
    destinationOf,
    nextDueAfter,
    type ReminderMailSettings,
    type ReminderRecipient,
    type ReminderState,
} from "./reminder_model.ts";
import type { EmailOrigin, LastOutcome, Reminder, ReminderOrigin } from "./reminder_store.ts";

/** Where the reminder was set; of an original email, a part it lacks is absent. */
export type ReminderOriginView =
    | { kind: "front_desk"; wayIn: string }
    | { kind: "job"; job: string; asked: boolean; email: Omit<EmailOrigin, "references"> };

/** A reminder as the service returns it; times are ISO 8601 in UTC. */
export type ReminderView = {
    number: number;
    text: string;
    at?: string;
    cron?: string;
    /** Of a late reminder, the due time still to come. */
    nextDueAt?: string;
    /** `address` is the one it would go to now, absent while none can be used. */
    recipient: { kind: ReminderRecipient["kind"]; address?: string };
    origin: ReminderOriginView;
    state: ReminderState;
    /** Present while the reminder is late: the due time it owes an email for, and why a look couldn't send it. */
    late?: { dueAt: string; reason?: string };
    last?: LastOutcome;
    createdAt: string;
};

export type ReminderChangedDelta = { type: "reminder_changed"; reminder: ReminderView };

declare module "../core/api/component.ts" {
    interface ComponentDeltas {
        reminder_changed: ReminderChangedDelta;
    }
}

function originView(origin: ReminderOrigin): ReminderOriginView {
    if (origin.kind === "front_desk") return origin;
    const { references: _references, ...email } = origin.email;
    return { kind: "job", job: origin.job, asked: origin.asked, email };
}

export function reminderView(reminder: Reminder, settings: ReminderMailSettings, now: Date): ReminderView {
    const { number, text, date, dueAt, late, recipient, origin, state, last, createdAt } = reminder;
    const address = destinationOf(recipient, settings)?.to;
    const nextDueAt = late === undefined ? dueAt : nextDueAfter(date, now);
    return {
        number,
        text,
        ...(date.cron === undefined ? { at: date.at.toISOString() } : { cron: date.cron }),
        ...(nextDueAt !== null && { nextDueAt: nextDueAt.toISOString() }),
        recipient: { kind: recipient.kind, ...(address !== undefined && { address }) },
        origin: originView(origin),
        state,
        ...(late !== undefined &&
            dueAt !== null && {
                late: { dueAt: dueAt.toISOString(), ...(late.reason !== undefined && { reason: late.reason }) },
            }),
        ...(last !== undefined && { last }),
        createdAt,
    };
}

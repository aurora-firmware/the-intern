/**
 * The look for due reminders (S-011 REQ-007, REQ-020; ADR-001 decision 4): at each whole minute of the clock, and when
 * a mail account turns ready, it asks Email to send what is due. An email that can't go out stays owed by the
 * reminder's own row, so the next look tries it again.
 */
import type { AccountClock } from "../core/api/accounts.ts";
import type { Logger } from "../core/api/daemon.ts";
import type { DaemonPhase } from "../core/api/operations.ts";
import { destinationOf, nextDueAfter, reminderEmail } from "./reminder_model.ts";
import type { Reminder, ReminderStore } from "./reminder_store.ts";
import type { ReminderMail } from "./reminders_component.ts";

const MINUTE_MS = 60_000;

export type ReminderSenderOptions = {
    clock: AccountClock;
    store: ReminderStore;
    mail: ReminderMail;
    phase(): DaemonPhase;
    /** Called after each write that ends a due time. */
    changed(reminder: Reminder): void;
    logger: Logger;
};

export type ReminderSender = {
    start(): void;
    /** Looks for due reminders now, or again after the look that runs. */
    look(): void;
    /** Ends the looks and resolves after the send in flight; the daemon bounds its whole stop. */
    stop(): Promise<void>;
    /** Resolves once no look runs. */
    settled(): Promise<void>;
};

const nextWholeMinute = (now: Date): Date => new Date((Math.floor(now.getTime() / MINUTE_MS) + 1) * MINUTE_MS);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createReminderSender(options: ReminderSenderOptions): ReminderSender {
    const { clock, store, mail, logger } = options;
    const stopping = new AbortController();
    const { signal } = stopping;
    let isLookOwed = false;
    let looking: Promise<void> | undefined;
    let minutes: Promise<void> | undefined;

    async function sendDue(reminder: Reminder, dueAt: Date): Promise<void> {
        const destination = destinationOf(reminder.recipient, mail.settings());
        if (destination === undefined) return;
        const { to, account, from } = destination;
        const due = dueAt.toISOString();
        const key = `reminder:${reminder.number}:${due}`;
        const result = await mail.send({ key, account, to, ...reminderEmail(reminder.text, dueAt) });
        if (result.kind !== "sent") return;
        const last = { dueAt: due, at: clock.now().toISOString(), outcome: "sent", to, from } as const;
        options.changed(await store.endDueTime(reminder.number, last, nextDueAfter(reminder.date, dueAt)));
    }

    async function lookOnce(): Promise<void> {
        if (options.phase() !== "ready") return;
        for (const reminder of await store.due(clock.now())) {
            if (signal.aborted) return;
            try {
                await sendDue(reminder, reminder.dueAt as Date);
            } catch (error) {
                logger.error("a reminder could not be sent", { reminder: reminder.number, cause: messageOf(error) });
            }
        }
    }

    async function runLooks(): Promise<void> {
        while (isLookOwed && !signal.aborted) {
            isLookOwed = false;
            await lookOnce().catch((error: unknown) => {
                logger.error("the look for due reminders failed", { cause: messageOf(error) });
            });
        }
        looking = undefined;
    }

    function look(): void {
        if (signal.aborted) return;
        isLookOwed = true;
        looking ??= runLooks();
    }

    async function lookEachMinute(): Promise<void> {
        while (!signal.aborted) {
            await clock.wait(nextWholeMinute(clock.now()), signal);
            look();
        }
    }

    return {
        start() {
            minutes = lookEachMinute();
        },
        look,
        async stop() {
            stopping.abort();
            await minutes;
            await looking;
        },
        settled: async () => {
            await looking;
        },
    };
}

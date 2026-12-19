/**
 * The look for due reminders (S-011 REQ-007, REQ-020; ADR-001 decision 4): at each whole minute of the clock, and when
 * a mail account turns ready, it asks Email to send what is due. An email that can't go out stays owed by the
 * reminder's own row, which is then late, so the next look tries it again. An email that began to go out is never sent
 * again: Email knows its outcome by its key (REQ-019).
 */
import type { AccountClock } from "../core/api/accounts.ts";
import type { Logger } from "../core/api/daemon.ts";
import type { DaemonPhase } from "../core/api/operations.ts";
import { destinationOf, latestDueAt, missingSetting, nextDueAfter, reminderEmail } from "./reminder_model.ts";
import type { LastOutcome, Reminder, ReminderStore, SendAddresses } from "./reminder_store.ts";
import type { ReminderMail, ReminderMailOutcome, ReminderWriteHook } from "./reminders_component.ts";

const MINUTE_MS = 60_000;
const UNKNOWN_REASON =
    "The email may or may not have gone out: the mail server's answer was never recorded, so it isn't sent again.";

export type ReminderSenderOptions = {
    clock: AccountClock;
    store: ReminderStore;
    mail: ReminderMail;
    phase(): DaemonPhase;
    /** Called after each write to a reminder. */
    changed(reminder: Reminder): void;
    logger: Logger;
    afterWrite?: ReminderWriteHook;
};

type DueReminder = Reminder & { dueAt: Date };

export type ReminderSender = {
    /** Marks late what came due while the daemon wasn't running, sending nothing, and then begins the looks. */
    start(): Promise<void>;
    /** Looks for due reminders now, or again after the look that runs. */
    look(): void;
    /** Ends the looks and resolves after the send in flight; the daemon bounds its whole stop. */
    stop(): Promise<void>;
    /** Resolves once no look runs. */
    settled(): Promise<void>;
};

const nextWholeMinute = (now: Date): Date => new Date((Math.floor(now.getTime() / MINUTE_MS) + 1) * MINUTE_MS);

const keyOf = ({ number, dueAt }: DueReminder): string => `reminder:${number}:${dueAt.toISOString()}`;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createReminderSender(options: ReminderSenderOptions): ReminderSender {
    const { clock, store, mail, logger } = options;
    const stopping = new AbortController();
    const { signal } = stopping;
    let isLookOwed = false;
    let looking: Promise<void> | undefined;
    let minutes: Promise<void> | undefined;

    async function settle(
        reminder: DueReminder,
        outcome: ReminderMailOutcome,
        { to, from }: SendAddresses,
    ): Promise<Reminder> {
        const last: LastOutcome = {
            dueAt: reminder.dueAt.toISOString(),
            at: clock.now().toISOString(),
            to,
            from,
            ...(outcome.kind === "sent"
                ? { outcome: "sent" }
                : { outcome: "not_sent", reason: outcome.kind === "refused" ? outcome.answer : UNKNOWN_REASON }),
        };
        const ended = await store.endDueTime(reminder.number, last, nextDueAfter(reminder.date, reminder.dueAt));
        options.changed(ended);
        return ended;
    }

    async function markLate({ number, late }: Reminder, reason?: string): Promise<void> {
        if (late !== undefined && late.reason === reason) return;
        const since = late?.since ?? clock.now().toISOString();
        options.changed(await store.markLate(number, { since, ...(reason !== undefined && { reason }) }));
    }

    /**
     * The reminder with the due time it owes an email for now: past one whose outcome Email knows, as after a crash
     * before it was recorded here, and at the latest one it missed. Undefined when it owes none.
     */
    async function findOwed(found: DueReminder): Promise<DueReminder | undefined> {
        const known = await mail.outcomeOf(keyOf(found));
        // Recorded before Email was first asked, so a reminder whose outcome it knows has them.
        const current = known ? await settle(found, known, found.sending as SendAddresses) : found;
        const { dueAt, date, number } = current;
        const now = clock.now();
        if (dueAt === null || dueAt > now) return undefined;
        const latest = latestDueAt(date, dueAt, now);
        if (latest.getTime() === dueAt.getTime()) return { ...current, dueAt };
        const moved = await store.moveDueTime(number, latest);
        options.changed(moved);
        return { ...moved, dueAt: latest };
    }

    async function sendOwed(found: DueReminder): Promise<void> {
        await options.afterWrite?.("reminder-due");
        const owed = await findOwed(found);
        if (owed === undefined) return;
        const settings = mail.settings();
        const destination = destinationOf(owed.recipient, settings);
        if (destination === undefined) return markLate(owed, missingSetting(settings));
        const { to, from, account } = destination;
        if (owed.sending?.to !== to || owed.sending.from !== from) await store.recordSending(owed.number, { to, from });
        const result = await mail.send({ key: keyOf(owed), account, to, ...reminderEmail(owed.text, owed.dueAt) });
        if (result.kind === "waiting") return markLate(owed, result.reason);
        await settle(owed, result, destination);
    }

    // One already late keeps the reason the last look found.
    async function markOverdue(found: DueReminder): Promise<void> {
        const owed = await findOwed(found);
        if (owed !== undefined && owed.late === undefined) await markLate(owed);
    }

    async function forEachDue(act: (reminder: DueReminder) => Promise<void>): Promise<void> {
        try {
            for (const reminder of await store.due(clock.now())) {
                if (signal.aborted) return;
                await act(reminder as DueReminder).catch((error: unknown) => {
                    const cause = messageOf(error);
                    logger.error("a reminder could not be sent", { reminder: reminder.number, cause });
                });
            }
        } catch (error) {
            logger.error("the look for due reminders failed", { cause: messageOf(error) });
        }
    }

    async function lookOnce(): Promise<void> {
        if (options.phase() === "ready") await forEachDue(sendOwed);
    }

    async function runLooks(): Promise<void> {
        while (isLookOwed && !signal.aborted) {
            isLookOwed = false;
            // Awaited also when it does nothing: `looking` must be set before this function clears it.
            await lookOnce();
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
        async start() {
            await forEachDue(markOverdue);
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

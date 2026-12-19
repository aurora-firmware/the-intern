/**
 * The look for due reminders (S-011 REQ-007, REQ-020; ADR-001 decision 4): at each whole minute of the clock, and when
 * a mail account turns ready, it asks Email to send what is due. An email that can't go out stays owed by the
 * reminder's own row, which is then late, so the next look tries it again. An email that began to go out is never sent
 * again: Email knows its outcome by its key (REQ-019).
 */
import type { AccountClock } from "../core/api/accounts.ts";
import type { Logger } from "../core/api/daemon.ts";
import type { DaemonPhase } from "../core/api/operations.ts";
import {
    type Destination,
    destinationOf,
    latestDueAt,
    missingSetting,
    nextDueAfter,
    type ReminderChange,
    type ReminderEmailParts,
    ReminderMissing,
    refuseChange,
    reminderEmail,
} from "./reminder_model.ts";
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
    /**
     * Writes a change to a waiting reminder (REQ-010). Refuses with `ReminderConflict` a reminder that doesn't wait,
     * and a one-time one whose email is being sent; with `ReminderMissing` one that doesn't exist.
     */
    change(number: number, change: ReminderChange): Promise<Reminder>;
    /** Cancels a waiting reminder as `change` refuses; no email of it begins after this returns (REQ-010). */
    cancel(number: number): Promise<Reminder>;
};

/** The reminder claimed for a send: as the row is now, and where its email goes. */
type Claim = { reminder: DueReminder; destination: Destination };

const nextWholeMinute = (now: Date): Date => new Date((Math.floor(now.getTime() / MINUTE_MS) + 1) * MINUTE_MS);

const keyOf = ({ number, dueAt }: DueReminder): string => `reminder:${number}:${dueAt.toISOString()}`;

/** The reminder's email; one set from an email replies to it when it goes to the sender (REQ-008). */
const emailOf = ({ text, dueAt, origin, recipient }: DueReminder, to: string): ReminderEmailParts => {
    if (origin.kind === "front_desk") return reminderEmail(text, dueAt);
    const isReply = recipient.kind === "sender" && recipient.address === to;
    return reminderEmail(text, dueAt, { email: origin.email, isReply });
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createReminderSender(options: ReminderSenderOptions): ReminderSender {
    const { clock, store, mail, logger } = options;
    const stopping = new AbortController();
    const { signal } = stopping;
    let isLookOwed = false;
    let looking: Promise<void> | undefined;
    let minutes: Promise<void> | undefined;
    // The one-time reminders whose email is being sent, as the sender's own record: after a crash Email's row says it.
    const beingSent = new Set<number>();
    let pendingWork: Promise<unknown> = Promise.resolve();

    /**
     * The serial section: a cancel's check and write, a change's, a send's claim and the writes of a look to a reminder
     * run one at a time, so a reminder is never written from what an earlier write has made stale (REQ-010).
     */
    function serialize<T>(work: () => Promise<T>): Promise<T> {
        const result = pendingWork.then(work);
        pendingWork = result.catch(() => undefined);
        return result;
    }

    const isOwedFor = (current: Reminder | undefined, dueAt: Date): current is DueReminder =>
        current?.state === "waiting" && current.dueAt?.getTime() === dueAt.getTime();

    /** Within the section: writes to the reminder as it is now, unless it no longer waits for this due time. */
    async function ifOwed(
        owed: Reminder & { dueAt: Date },
        write: (current: DueReminder) => Promise<Reminder | undefined>,
    ): Promise<Reminder | undefined> {
        const current = await store.get(owed.number);
        if (!isOwedFor(current, owed.dueAt)) return undefined;
        const written = await write(current);
        if (written !== undefined) options.changed(written);
        return written;
    }

    const whileOwed = (owed: DueReminder, write: (current: DueReminder) => Promise<Reminder | undefined>) =>
        serialize(() => ifOwed(owed, write));

    const lateWith = (reason?: string) => async (current: DueReminder) => {
        if (current.late !== undefined && current.late.reason === reason) return undefined;
        const since = current.late?.since ?? clock.now().toISOString();
        return store.markLate(current.number, { since, ...(reason !== undefined && { reason }) });
    };

    /** Ends the due time as the row is now: a reminder cancelled or given another due time since keeps both. */
    function settle(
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
        return serialize(async () => {
            const current = await store.get(reminder.number);
            const ended = isOwedFor(current, reminder.dueAt)
                ? await store.endDueTime(reminder.number, last, nextDueAfter(current.date, reminder.dueAt))
                : await store.recordLast(reminder.number, last);
            options.changed(ended);
            return ended;
        });
    }

    const markLate = (owed: DueReminder, reason?: string) => whileOwed(owed, lateWith(reason));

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
        const moved = await whileOwed({ ...current, dueAt }, () => store.moveDueTime(number, latest));
        return moved && { ...moved, dueAt: latest };
    }

    /**
     * Takes the reminder for a send, as the row is now, so a reminder cancelled or changed since the look found it is
     * passed over or sent as changed. A reminder with nowhere to go turns late instead. The email isn't begun by a
     * cancel that returned first, and a cancel after this is refused for a one-time reminder (REQ-010).
     */
    const claim = (owed: DueReminder): Promise<Claim | undefined> =>
        serialize(async () => {
            const current = await store.get(owed.number);
            if (!isOwedFor(current, owed.dueAt)) return undefined;
            const settings = mail.settings();
            const destination = destinationOf(current.recipient, settings);
            if (destination === undefined) {
                await ifOwed(current, lateWith(missingSetting(settings)));
                return undefined;
            }
            const { to, from } = destination;
            if (current.sending?.to !== to || current.sending.from !== from) {
                await store.recordSending(current.number, { to, from });
            }
            beingSent.add(current.number);
            return { reminder: current, destination };
        });

    async function sendOwed(found: DueReminder): Promise<void> {
        await options.afterWrite?.("reminder-due");
        const owed = await findOwed(found);
        const claimed = owed && (await claim(owed));
        if (claimed === undefined) return;
        const { reminder, destination } = claimed;
        const { account, to } = destination;
        try {
            const result = await mail.send({
                key: keyOf(reminder),
                account,
                to,
                ...emailOf(reminder, to),
            });
            if (result.kind === "waiting") await markLate(reminder, result.reason);
            else await settle(reminder, result, destination);
        } finally {
            beingSent.delete(reminder.number);
        }
    }

    // One already late keeps the reason the last look found.
    async function markOverdue(found: DueReminder): Promise<void> {
        const owed = await findOwed(found);
        if (owed !== undefined && owed.late === undefined) await markLate(owed);
    }

    /** Applies a change or a cancel to a reminder that waits, unless its one-time email is being sent (REQ-010). */
    const modify = (number: number, action: "changed" | "cancelled", write: () => Promise<Reminder>) =>
        serialize(async () => {
            const current = await store.get(number);
            if (current === undefined) throw new ReminderMissing(number);
            const isOneTimeBeingSent = beingSent.has(number) && current.date.cron === undefined;
            const refusal = refuseChange(current, action, isOneTimeBeingSent);
            if (refusal !== undefined) throw refusal;
            const written = await write();
            options.changed(written);
            return written;
        });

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
        change: (number, change) => modify(number, "changed", () => store.change(number, change)),
        cancel: (number) => modify(number, "cancelled", () => store.cancel(number)),
    };
}

/**
 * The look for due reminders (S-011 REQ-007, REQ-020; ADR-001 decision 4): at each whole minute of the clock, and when
 * a mail account turns ready, it finds what is due and hands it to a run of sends for each account. A look never waits
 * for a send, and an account's run holds up no other account. An email that can't go out stays owed by the reminder's
 * own row, which is then late, so the next look tries it again. An email that began to go out is never sent again:
 * Email knows its outcome by its key (REQ-019).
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
    ReminderRefusal,
    refuseChange,
    refuseRepeat,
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
    /** Looks for due reminders now, or once more after the look that runs. */
    look(): void;
    /** Ends the looks and resolves after the sends in flight; the daemon bounds its whole stop. */
    stop(): Promise<void>;
    /** Resolves once no look and no send runs. */
    settled(): Promise<void>;
    /**
     * Writes a change to a waiting reminder (REQ-010). Refuses with `ReminderConflict` a reminder that doesn't wait,
     * and a one-time one whose email is being sent; with `ReminderMissing` one that doesn't exist; and with
     * `ReminderRefusal` a new address for one set from an email, and a date another one from that email has (REQ-006).
     */
    change(number: number, change: ReminderChange): Promise<Reminder>;
    /** Cancels a waiting reminder as `change` refuses; no email of it begins after this returns (REQ-010). */
    cancel(number: number): Promise<Reminder>;
};

/** The reminder claimed for a send: as the row is now, and where its email goes. */
type Claim = { reminder: DueReminder; destination: Destination };

/** The sends of one account, one after another; a busy account takes no other run. */
type AccountRun = {
    /** A look found a reminder it had to leave to the next look, which starts when this run ends. */
    isLookOwed: boolean;
    ended: Promise<void>;
};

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
    // A look after a run only takes up what an earlier look left, so it asks no busy account for another one: two
    // accounts that can't send would otherwise keep each other's looks going.
    let owedLook: "look" | "after_run" | undefined;
    let looking: Promise<void> | undefined;
    let minutes: Promise<void> | undefined;
    const runs = new Map<string, AccountRun>();
    // The reminders whose email is being sent, as the sender's own record: after a crash Email's row says it.
    const beingSent = new Map<number, AccountRun>();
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

    const isDue = (current: Reminder | undefined): current is DueReminder =>
        current?.state === "waiting" && current.dueAt !== null && current.dueAt <= clock.now();

    /** Within the section: marks the reminder late, unless it is so with that reason already. */
    async function markLate(current: DueReminder, reason?: string): Promise<void> {
        if (current.late !== undefined && current.late.reason === reason) return;
        const since = current.late?.since ?? clock.now().toISOString();
        options.changed(await store.markLate(current.number, { since, ...(reason !== undefined && { reason }) }));
    }

    /** Within the section: ends the due time, but a reminder cancelled or given another due time since keeps both. */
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
        const current = await store.get(reminder.number);
        const ended = isOwedFor(current, reminder.dueAt)
            ? await store.endDueTime(reminder.number, last, nextDueAfter(current.date, reminder.dueAt))
            : await store.recordLast(reminder.number, last);
        options.changed(ended);
        return ended;
    }

    /**
     * Within the section: the reminder with the due time it owes an email for now, past one whose outcome Email knows,
     * as after a crash before it was recorded here, and at the latest one it missed. Undefined when it owes none. Not
     * for one whose email is being sent: Email can't tell that send from one a crash cut short.
     */
    async function findOwed(number: number): Promise<DueReminder | undefined> {
        let current = await store.get(number);
        if (!isDue(current)) return undefined;
        const known = await mail.outcomeOf(keyOf(current));
        // Recorded before Email was first asked, so a reminder whose outcome it knows has them.
        if (known !== undefined) current = await settle(current, known, current.sending as SendAddresses);
        if (!isDue(current)) return undefined;
        const latest = latestDueAt(current.date, current.dueAt, clock.now());
        if (latest.getTime() === current.dueAt.getTime()) return current;
        const moved = await store.moveDueTime(number, latest);
        options.changed(moved);
        return { ...moved, dueAt: latest };
    }

    /** Within the section: where the email goes as the settings are now. With nowhere to go it turns late (REQ-007). */
    async function findDestination(current: DueReminder): Promise<Destination | undefined> {
        const settings = mail.settings();
        const destination = destinationOf(current.recipient, settings);
        if (destination === undefined) await markLate(current, missingSetting(settings));
        return destination;
    }

    /**
     * Takes the reminder for a send, as the row and the settings are now, so one cancelled or changed since the look
     * found it is passed over or sent as changed. The email isn't begun by a cancel that returned first, and a cancel
     * after this is refused for a one-time reminder (REQ-010).
     */
    const claim = (owed: DueReminder, account: string, run: AccountRun): Promise<Claim | undefined> =>
        serialize(async () => {
            const current = await store.get(owed.number);
            if (!isOwedFor(current, owed.dueAt) || beingSent.has(owed.number)) return undefined;
            const destination = await findDestination(current);
            if (destination === undefined) return undefined;
            if (destination.account !== account) {
                // The settings changed since the look: the next one hands it to the account that sends it now.
                run.isLookOwed = true;
                return undefined;
            }
            const { to, from } = destination;
            if (current.sending?.to !== to || current.sending.from !== from) {
                await store.recordSending(current.number, { to, from });
            }
            beingSent.set(current.number, run);
            return { reminder: current, destination };
        });

    async function sendOwed(owed: DueReminder, account: string, run: AccountRun): Promise<void> {
        const claimed = await claim(owed, account, run);
        if (claimed === undefined) return;
        const { reminder, destination } = claimed;
        const { to } = destination;
        try {
            const result = await mail.send({ key: keyOf(reminder), account, to, ...emailOf(reminder, to) });
            await serialize(async () => {
                if (result.kind !== "waiting") return settle(reminder, result, destination);
                const current = await store.get(reminder.number);
                if (isOwedFor(current, reminder.dueAt)) await markLate(current, result.reason);
            });
        } finally {
            beingSent.delete(reminder.number);
        }
    }

    const logFailure =
        ({ number }: Reminder) =>
        (error: unknown): void =>
            logger.error("a reminder could not be sent", { reminder: number, cause: messageOf(error) });

    function startRun(account: string, owed: DueReminder[]): void {
        const run: AccountRun = { isLookOwed: false, ended: Promise.resolve() };
        runs.set(account, run);
        run.ended = (async () => {
            for (const reminder of owed) {
                if (signal.aborted) break;
                await sendOwed(reminder, account, run).catch(logFailure(reminder));
            }
            runs.delete(account);
            if (run.isLookOwed) requestLook("after_run");
        })();
    }

    async function forEachDue(act: (reminder: Reminder) => Promise<void>): Promise<void> {
        try {
            for (const reminder of await store.due(clock.now())) {
                if (signal.aborted) return;
                await act(reminder).catch(logFailure(reminder));
            }
        } catch (error) {
            logger.error("the look for due reminders failed", { cause: messageOf(error) });
        }
    }

    // One already late keeps the reason the last look found.
    const markOverdue = ({ number }: Reminder): Promise<void> =>
        serialize(async () => {
            const owed = await findOwed(number);
            if (owed !== undefined && owed.late === undefined) await markLate(owed);
        });

    async function lookOnce(isAfterRun: boolean): Promise<void> {
        if (options.phase() !== "ready") return;
        const passOver = (run: AccountRun): void => {
            if (!isAfterRun) run.isLookOwed = true;
        };
        const owedBy = new Map<string, DueReminder[]>();
        await forEachDue(async ({ number }) => {
            await options.afterWrite?.("reminder-due");
            await serialize(async () => {
                const sending = beingSent.get(number);
                if (sending !== undefined) return passOver(sending);
                const owed = await findOwed(number);
                const destination = owed && (await findDestination(owed));
                if (destination === undefined) return;
                const { account } = destination;
                owedBy.set(account, [...(owedBy.get(account) ?? []), owed as DueReminder]);
            });
        });
        if (signal.aborted) return;
        for (const [account, owed] of owedBy) {
            const busy = runs.get(account);
            if (busy === undefined) startRun(account, owed);
            else passOver(busy);
        }
    }

    async function runLooks(): Promise<void> {
        while (owedLook !== undefined && !signal.aborted) {
            const isAfterRun = owedLook === "after_run";
            owedLook = undefined;
            // Awaited also when it does nothing: `looking` must be set before this function clears it.
            await lookOnce(isAfterRun);
        }
        looking = undefined;
    }

    function requestLook(kind: "look" | "after_run"): void {
        if (signal.aborted) return;
        if (owedLook !== "look") owedLook = kind;
        looking ??= runLooks();
    }

    const look = (): void => requestLook("look");

    async function lookEachMinute(): Promise<void> {
        while (!signal.aborted) {
            await clock.wait(nextWholeMinute(clock.now()), signal);
            look();
        }
    }

    const runsEnded = () => Promise.all([...runs.values()].map(({ ended }) => ended));

    /** Applies a change or a cancel to a reminder that waits, unless its one-time email is being sent (REQ-010). */
    const modify = (number: number, action: "changed" | "cancelled", write: (current: Reminder) => Promise<Reminder>) =>
        serialize(async () => {
            const current = await store.get(number);
            if (current === undefined) throw new ReminderMissing(number);
            const isOneTimeBeingSent = beingSent.has(number) && current.date.cron === undefined;
            const refusal = refuseChange(current, action, isOneTimeBeingSent);
            if (refusal !== undefined) throw refusal;
            const written = await write(current);
            options.changed(written);
            return written;
        });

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
            await runsEnded();
        },
        settled: async () => {
            while (looking !== undefined || runs.size > 0) {
                await looking;
                await runsEnded();
            }
        },
        change: (number, change) =>
            modify(number, "changed", async ({ origin }) => {
                if (change.recipient !== undefined && origin.kind === "job") {
                    throw new ReminderRefusal(
                        `Reminder ${number} was set from an email, which decides its address: only its text and its ` +
                            "date can be changed.",
                    );
                }
                const { reminder, outcome } = await store.change(number, change);
                if (outcome === "repeated") throw refuseRepeat(reminder);
                return reminder;
            }),
        cancel: (number) => modify(number, "cancelled", () => store.cancel(number)),
    };
}

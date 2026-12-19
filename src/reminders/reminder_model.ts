/**
 * The rules of reminders (S-011): when one is due (REQ-002), what setting one refuses (REQ-006), who it goes to
 * (REQ-005) and the email it sends (REQ-008). Pure: no I/O and no clock, so the time is an argument.
 */
import { CronError, nextDueTime, parseCron } from "../core/api/time.ts";

export const REMINDER_STATES = ["waiting", "sent", "not_sent", "cancelled"] as const;
export type ReminderState = (typeof REMINDER_STATES)[number];

/** A reminder that isn't set, with the reason the agent reads. */
export class ReminderRefusal extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ReminderRefusal";
    }
}

/** A change or a cancel that the reminder's state or its email in flight rules out (REQ-010). */
export class ReminderConflict extends ReminderRefusal {
    constructor(message: string) {
        super(message);
        this.name = "ReminderConflict";
    }
}

/** A change or a cancel of a reminder that doesn't exist. */
export class ReminderMissing extends ReminderRefusal {
    constructor(number: number) {
        super(`There is no reminder ${number}.`);
        this.name = "ReminderMissing";
    }
}

/** How long a not sent outcome counts in the list's `notSent` (REQ-011). */
export const NOT_SENT_COUNT_DAYS = 7;

/** When a reminder is due, as an agent names it: a date with an optional time, or a cron expression. */
export type WhenRequest = { date?: string; time?: string; cron?: string };

/** One of the two dates a reminder keeps. */
export type ReminderDate = { at: Date; cron?: never } | { cron: string; at?: never };

export type ReminderRequest = WhenRequest & { text: string; address?: string };

/** The kind of the recipient, fixed when the reminder is set, and the address it was set with. */
export type ReminderRecipient = { kind: "address"; address: string } | { kind: "notice"; address?: never };

export type ReminderDraft = {
    text: string;
    date: ReminderDate;
    dueAt: Date;
    recipient: ReminderRecipient;
};

/** What the rules read of the mail settings, as Email gives them. */
export type ReminderMailSettings = {
    accounts: readonly { name: string; address: string; kind: "owned" | "monitored"; canSend: boolean }[];
    notice?: { from: string; to: string };
    allows(account: string, address: string): boolean;
};

/** The address an email goes to, the account that sends it and that account's address. */
export type Destination = { to: string; account: string; from: string };

const DEFAULT_TIME = "09:00";
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ADDRESS_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+$/;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

const twoDigits = (value: number): string => String(value).padStart(2, "0");

/** The machine's local date, weekday and time, each as text. */
export const localClock = (at: Date): { date: string; weekday: string; time: string } => ({
    date: `${String(at.getFullYear()).padStart(4, "0")}-${twoDigits(at.getMonth() + 1)}-${twoDigits(at.getDate())}`,
    weekday: WEEKDAYS[at.getDay()] as string,
    time: `${twoDigits(at.getHours())}:${twoDigits(at.getMinutes())}`,
});

/** A due time as people read it, in local time with its weekday. */
export const dueTimeText = (at: Date): string => {
    const { weekday, time } = localClock(at);
    return `${weekday} ${at.getDate()} ${MONTHS[at.getMonth()]} ${at.getFullYear()}, ${time}`;
};

const readDate = (date: string, time: string): Date => {
    const [, year, month, day] = DATE_PATTERN.exec(date) ?? [];
    if (year === undefined) throw new ReminderRefusal(`The date "${date}" must be written as YYYY-MM-DD.`);
    const [, hour, minute] = TIME_PATTERN.exec(time) ?? [];
    if (hour === undefined) throw new ReminderRefusal(`The time "${time}" must be written as HH:MM, 00:00 to 23:59.`);
    // Takes the first of a repeated local time, and moves one that doesn't exist, which reading it back shows.
    const at = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute));
    const local = localClock(at);
    if (local.date !== date) throw new ReminderRefusal(`There is no date ${date}.`);
    if (local.time !== time) {
        throw new ReminderRefusal(`The time ${time} doesn't exist on ${date}, because the clocks change.`);
    }
    return at;
};

const readCron = (text: string, now: Date): { cron: string; dueAt: Date } => {
    const cron = text.trim().replace(/ +/g, " ");
    try {
        const parsed = parseCron(cron);
        if (!cron.split(" ", 2).every((field) => /^\d+$/.test(field))) {
            throw new ReminderRefusal(
                `A reminder is due at most once a day, so the minute and hour fields must each be one number, and ` +
                    `"${cron}" has others.`,
            );
        }
        return { cron, dueAt: nextDueTime(parsed, now) };
    } catch (error) {
        if (error instanceof CronError) throw new ReminderRefusal(error.message);
        throw error;
    }
};

/** Reads when a reminder is due, with its first due time after `now` (REQ-002). */
export const readDueTime = ({ date, time, cron }: WhenRequest, now: Date): ReminderDate & { dueAt: Date } => {
    if (cron !== undefined) {
        if (date !== undefined) throw new ReminderRefusal("Name a date or a cron expression, not both.");
        if (time !== undefined) throw new ReminderRefusal("A time goes with a date; a cron expression holds its own.");
        return readCron(cron, now);
    }
    if (date === undefined) throw new ReminderRefusal("Name when it is due: a date or a cron expression.");
    const at = readDate(date, time ?? DEFAULT_TIME);
    if (at.getTime() <= now.getTime()) {
        throw new ReminderRefusal(`${dueTimeText(at)} isn't later than now, ${dueTimeText(now)}.`);
    }
    return { at, dueAt: at };
};

/** The first due time after the one that ended; null for a one-time reminder, which has no other. */
export const nextDueAfter = (date: ReminderDate, ended: Date): Date | null =>
    date.cron === undefined ? null : nextDueTime(parseCron(date.cron), ended);

/** The latest due time that has passed by `now`, from the one owed on; a recurring reminder owes only that (REQ-007). */
export const latestDueAt = (date: ReminderDate, owed: Date, now: Date): Date => {
    let latest = owed;
    for (let next = nextDueAfter(date, owed); next !== null && next <= now; next = nextDueAfter(date, next)) {
        latest = next;
    }
    return latest;
};

const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

const isOwnedAddress = (settings: ReminderMailSettings, address: string): boolean =>
    settings.accounts.some((account) => account.kind === "owned" && sameAddress(account.address, address));

// The allowlist always allows the notice address (S-009 REQ-012).
const isAllowed = (settings: ReminderMailSettings, account: string, address: string): boolean =>
    (settings.notice !== undefined && sameAddress(address, settings.notice.to)) || settings.allows(account, address);

/**
 * Where an email for the recipient goes now, or undefined while no email can be sent for it. A named address that the
 * settings no longer let through falls back to the notice address (REQ-005).
 */
export const destinationOf = (
    recipient: ReminderRecipient,
    settings: ReminderMailSettings,
): Destination | undefined => {
    const { notice } = settings;
    const account = settings.accounts.find(({ name, canSend }) => canSend && name === notice?.from);
    if (notice === undefined || account === undefined) return undefined;
    const isUsable =
        recipient.kind === "address" &&
        isAllowed(settings, account.name, recipient.address) &&
        !isOwnedAddress(settings, recipient.address);
    return { to: isUsable ? recipient.address : notice.to, account: account.name, from: account.address };
};

/** Why `destinationOf` has no destination, naming the setting that is missing. */
export const missingSetting = (settings: ReminderMailSettings): string =>
    settings.accounts.some((account) => account.canSend)
        ? "No email can be sent: the notice settings notice_from and notice_to of [mail] aren't set."
        : "No email can be sent: no mail account can send. It needs an owned mail account with an SMTP host " +
          "(smtp_host), and the notice settings notice_from and notice_to of [mail].";

const readRecipient = (
    address: string | undefined,
    account: string,
    settings: ReminderMailSettings,
): ReminderRecipient => {
    if (address === undefined) return { kind: "notice" };
    const trimmed = address.trim();
    if (!ADDRESS_PATTERN.test(trimmed)) throw new ReminderRefusal(`"${address}" isn't one email address.`);
    if (isOwnedAddress(settings, trimmed)) {
        throw new ReminderRefusal(`${trimmed} is the address of an owned mail account.`);
    }
    if (!isAllowed(settings, account, trimmed)) {
        throw new ReminderRefusal(`The allowlist of the mail account ${account} doesn't allow ${trimmed}.`);
    }
    return { kind: "address", address: trimmed };
};

/** What a team member asks to change of a waiting reminder: any of the text, the date and the address. */
export type ReminderChangeRequest = WhenRequest & { text?: string; address?: string };

/** What a change writes. The due time and its date go together, because a new date has a new due time (REQ-010). */
export type ReminderChange = {
    text?: string;
    due?: ReminderDate & { dueAt: Date };
    recipient?: ReminderRecipient;
};

/** The change a request of the front desk makes, under the rules of setting one, or a `ReminderRefusal` (REQ-010). */
export const draftChange = (
    { text, address, ...when }: ReminderChangeRequest,
    settings: ReminderMailSettings,
    now: Date,
): ReminderChange => {
    const isDateNamed = when.date !== undefined || when.time !== undefined || when.cron !== undefined;
    if (text === undefined && address === undefined && !isDateNamed) {
        throw new ReminderRefusal("Name what to change: the text, the date or the address.");
    }
    if (text !== undefined && text.trim() === "") throw new ReminderRefusal("The text is empty.");
    const sender = address === undefined ? undefined : destinationOf({ kind: "notice" }, settings);
    if (address !== undefined && sender === undefined) throw new ReminderRefusal(missingSetting(settings));
    return {
        ...(text !== undefined && { text }),
        ...(isDateNamed && { due: readDueTime(when, now) }),
        ...(address !== undefined &&
            sender !== undefined && { recipient: readRecipient(address, sender.account, settings) }),
    };
};

/** The refusal of a change or a cancel of this reminder, or undefined when it can be (REQ-010). */
export const refuseChange = (
    reminder: { number: number; state: ReminderState },
    action: "changed" | "cancelled",
    isEmailBeingSent: boolean,
): ReminderConflict | undefined => {
    const { number, state } = reminder;
    if (state !== "waiting") {
        return new ReminderConflict(
            `Reminder ${number} is ${state.replace("_", " ")}, and only a waiting reminder can be ${action}.`,
        );
    }
    return isEmailBeingSent
        ? new ReminderConflict(`Reminder ${number} is waiting, and its email is being sent.`)
        : undefined;
};

/** The reminder a request of the front desk sets, or a `ReminderRefusal` (REQ-002, REQ-006). */
export const draftReminder = (
    { text, address, ...when }: ReminderRequest,
    settings: ReminderMailSettings,
    now: Date,
): ReminderDraft => {
    if (text.trim() === "") throw new ReminderRefusal("The text is empty.");
    const { dueAt, ...date } = readDueTime(when, now);
    const sender = destinationOf({ kind: "notice" }, settings);
    if (sender === undefined) throw new ReminderRefusal(missingSetting(settings));
    return { text, date, dueAt, recipient: readRecipient(address, sender.account, settings) };
};

/** The email of a reminder in a thread of its own, for the due time (REQ-008). */
export const reminderEmail = (text: string, dueAt: Date): { subject: string; text: string } => {
    const body = text.trim();
    const firstLine = (body.split(/\r\n|\r|\n/, 1)[0] as string).trimEnd();
    return { subject: `Reminder: ${firstLine}`, text: `${body}\n\nDue: ${dueTimeText(dueAt)}` };
};

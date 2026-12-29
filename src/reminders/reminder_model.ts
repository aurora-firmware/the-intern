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

/** What an email says of itself; a part it lacks is absent. */
export type EmailParts = {
    messageId?: string;
    references?: string[];
    sender?: string;
    subject?: string;
    date?: string;
};

/** The email a reminder is set from, as Email reads it. */
export type OriginalEmail = EmailParts & {
    /** The account it came through; a monitored one has the address of its mailbox, absent when the account is gone. */
    account: { name: string; kind: "owned" } | { name: string; kind: "monitored"; address?: string };
    /** It is an automatic email, such as an out-of-office reply. */
    isAutomatic: boolean;
    isReminderEmail: boolean;
    answersReminderEmail: boolean;
};

export type EmailReminderRequest = WhenRequest & {
    text: string;
    /** Whether the email's sender asked for the reminder; otherwise the agent decided on it. */
    isAsked: boolean;
};

/**
 * The kind of the recipient, fixed when the reminder is set, and the address it was set with: a `sender` has none when
 * the email names none. `account` is the one the original email came through, which sends the reminder while it can.
 */
export type ReminderRecipient =
    | { kind: "address" | "mailbox"; address: string; account?: never }
    | { kind: "sender"; address?: string; account: string }
    | { kind: "notice"; address?: never; account?: string };

export type ReminderDraft = {
    text: string;
    date: ReminderDate;
    dueAt: Date;
    recipient: ReminderRecipient;
};

/** What the rules read of the mail settings, as Email gives them. */
export type ReminderMailSettings = {
    accounts: readonly {
        name: string;
        address: string;
        kind: "owned" | "monitored";
        canSend: boolean;
        /** An owned account's trusted senders (S-009 REQ-027): addresses and `@domain` entries; absent when none. */
        trusted?: readonly string[];
    }[];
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

// A trusted list entry names one address, or every address at a domain when it starts with `@` (S-009 REQ-027).
const isNamedIn = (entries: readonly string[], address: string): boolean => {
    const domain = address.slice(address.lastIndexOf("@"));
    return entries.some((entry) => sameAddress(entry, entry.startsWith("@") ? domain : address));
};

/**
 * Whether the sender a `sender` reminder names may have it: anyone while the trusted list of the owned account the email
 * came through is empty or gone, else a sender the list names (REQ-005).
 */
const isTrusted = (settings: ReminderMailSettings, recipient: ReminderRecipient, address: string): boolean => {
    if (recipient.kind !== "sender") return true;
    const account = settings.accounts.find(({ name, kind }) => name === recipient.account && kind === "owned");
    const trusted = account?.trusted ?? [];
    return trusted.length === 0 || isNamedIn(trusted, address);
};

// The allowlist always allows the notice address (S-009 REQ-012).
const isAllowed = (settings: ReminderMailSettings, account: string, address: string): boolean =>
    (settings.notice !== undefined && sameAddress(address, settings.notice.to)) || settings.allows(account, address);

/**
 * Who a reminder set from an email goes to (REQ-005): the one place that picks the kind, from the facts of the email.
 * An email in a monitored account never leads to its sender: it leads to the mailbox, or to the notice address from
 * the notice account once that account is gone.
 */
export const recipientOf = ({ account, sender }: OriginalEmail, isAsked: boolean): ReminderRecipient => {
    if (account.kind === "monitored") {
        return account.address === undefined ? { kind: "notice" } : { kind: "mailbox", address: account.address };
    }
    if (!isAsked) return { kind: "notice", account: account.name };
    return { kind: "sender", ...(sender !== undefined && { address: sender }), account: account.name };
};

/**
 * Where an email for the recipient goes now, or undefined while no email can be sent for it. An address that is
 * missing, that the settings don't let through, or a sender the trusted list doesn't name, falls back to the notice
 * address; the account stays (REQ-005).
 */
export const destinationOf = (
    recipient: ReminderRecipient,
    settings: ReminderMailSettings,
): Destination | undefined => {
    const { notice } = settings;
    const { address } = recipient;
    const sending = settings.accounts.filter(({ canSend }) => canSend);
    const account =
        sending.find(({ name }) => name === recipient.account) ?? sending.find(({ name }) => name === notice?.from);
    if (account === undefined) return undefined;
    const isUsable =
        address !== undefined &&
        isAllowed(settings, account.name, address) &&
        !isOwnedAddress(settings, address) &&
        isTrusted(settings, recipient, address);
    const to = isUsable ? address : notice?.to;
    return to === undefined ? undefined : { to, account: account.name, from: account.address };
};

/** Why `destinationOf` has no destination, naming the setting that is missing. */
export const missingSetting = (settings: ReminderMailSettings): string =>
    settings.accounts.some((account) => account.canSend)
        ? "No email can be sent: the notice settings notice_from and notice_to of [mail] aren't set."
        : "No email can be sent: no mail account can send. It needs an owned mail account with an SMTP host " +
          "(smtp_host), and the notice settings notice_from and notice_to of [mail].";

const refuseOwnedAddress = (address: string, settings: ReminderMailSettings): void => {
    if (isOwnedAddress(settings, address)) {
        throw new ReminderRefusal(`${address} is the address of an owned mail account.`);
    }
};

const readRecipient = (
    address: string | undefined,
    account: string,
    settings: ReminderMailSettings,
): ReminderRecipient => {
    if (address === undefined) return { kind: "notice" };
    const trimmed = address.trim();
    if (!ADDRESS_PATTERN.test(trimmed)) throw new ReminderRefusal(`"${address}" isn't one email address.`);
    refuseOwnedAddress(trimmed, settings);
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

/** The refusal of a second reminder from one email for the same date, which names the first (REQ-006). */
export const refuseRepeat = ({ number, state }: { number: number; state: ReminderState }): ReminderRefusal =>
    new ReminderRefusal(
        `Reminder ${number}, which is ${state.replace("_", " ")}, was already set from this email for the same date.`,
    );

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

/**
 * Refuses a reminder from a reminder email, from an automatic reply to one, and from any other automatic email when the
 * sender asked for it; an agent may still decide on one from that (REQ-015). A person's reply to a reminder email is
 * ordinary mail.
 */
const refuseAutomaticMail = (
    { isAutomatic, isReminderEmail, answersReminderEmail }: OriginalEmail,
    isAsked: boolean,
) => {
    if (isReminderEmail) {
        throw new ReminderRefusal("The email is a reminder email The Intern sent, so no reminder is set from it.");
    }
    if (isAutomatic && answersReminderEmail) {
        throw new ReminderRefusal(
            "The email is an automatic reply to a reminder email, so no reminder is set from it.",
        );
    }
    if (isAutomatic && isAsked) {
        throw new ReminderRefusal(
            "The email is an automatic email, so its sender didn't ask for a reminder. Set one only as your own decision.",
        );
    }
};

/** The reminder an agent's request sets from the email, or a `ReminderRefusal` (REQ-002, REQ-005, REQ-006, REQ-015). */
export const draftEmailReminder = (
    { text, isAsked, ...when }: EmailReminderRequest,
    email: OriginalEmail,
    settings: ReminderMailSettings,
    now: Date,
): ReminderDraft => {
    if (text.trim() === "") throw new ReminderRefusal("The text is empty.");
    refuseAutomaticMail(email, isAsked);
    const { dueAt, ...date } = readDueTime(when, now);
    const recipient = recipientOf(email, isAsked);
    if (recipient.address !== undefined) refuseOwnedAddress(recipient.address, settings);
    if (destinationOf(recipient, settings) === undefined) throw new ReminderRefusal(missingSetting(settings));
    return { text, date, dueAt, recipient };
};

/** What names an original email: no second reminder is set from it for the same date (REQ-006). */
export const originKeyOf = ({ account, messageId, sender, subject, date }: OriginalEmail): string =>
    JSON.stringify(
        messageId === undefined
            ? [account.name, sender ?? null, subject ?? null, date ?? null]
            : [account.name, messageId],
    );

/** A reminder's email; one in a thread names the emails before it. */
export type ReminderEmailParts = { subject: string; text: string; inReplyTo?: string; references?: string[] };

const emailDateText = (date: string): string => {
    const at = new Date(date);
    return Number.isNaN(at.getTime()) ? date : dueTimeText(at);
};

const aboutOriginal = ({ subject, sender, date }: EmailParts): string => {
    const parts = [
        ...(subject === undefined ? [] : [`Subject: ${subject}`]),
        ...(sender === undefined ? [] : [`From: ${sender}`]),
        ...(date === undefined ? [] : [`Date: ${emailDateText(date)}`]),
    ];
    return parts.length === 0 ? "" : `\n\nOriginal email:\n${parts.join("\n")}`;
};

/**
 * The email of a reminder for the due time (REQ-008). One set from an email also shows that email, and is a reply to it
 * when it goes to its sender; every other one starts a thread of its own.
 */
export const reminderEmail = (
    text: string,
    dueAt: Date,
    original?: { email: EmailParts; isReply: boolean },
): ReminderEmailParts => {
    const body = text.trim();
    const firstLine = (body.split(/\r\n|\r|\n/, 1)[0] as string).trimEnd();
    const { messageId, references = [], subject } = original?.isReply ? original.email : {};
    return {
        subject: subject ?? `Reminder: ${firstLine}`,
        text: `${body}\n\nDue: ${dueTimeText(dueAt)}${original ? aboutOriginal(original.email) : ""}`,
        ...(messageId !== undefined && { inReplyTo: messageId, references: [...references, messageId] }),
    };
};

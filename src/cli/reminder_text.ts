/**
 * The text the `bob reminders` commands print (S-011 REQ-012). Pure: each function turns service answers into text,
 * with every time in the machine's local time zone. Every value a reminder holds goes through `terminal_text.ts`: a
 * one-line format takes it with `flat`, and a value that may hold several lines (the text, a reason) takes `continued`.
 * Imports types only, so no daemon code loads.
 */
import type { ReminderView } from "../reminders/reminder_feed.ts";
import { continued, flat } from "./terminal_text.ts";

const NOTHING = "(none)";
const NO_ADDRESS = "(no address)";
const STATE_LABELS = { waiting: "waiting", sent: "sent", not_sent: "not sent", cancelled: "cancelled" } as const;

/** What `reminders.list` answers. */
export type ReminderListView = { reminders: readonly ReminderView[]; cursor?: string; late: number; notSent: number };

const twoDigits = (value: number): string => String(value).padStart(2, "0");

/** A time as `YYYY-MM-DD HH:MM` in the machine's local time zone; a value that is no time is printed as it came. */
export function localTime(iso: string): string {
    const time = new Date(iso);
    if (Number.isNaN(time.getTime())) return flat(iso);
    const date = `${time.getFullYear()}-${twoDigits(time.getMonth() + 1)}-${twoDigits(time.getDate())}`;
    return `${date} ${twoDigits(time.getHours())}:${twoDigits(time.getMinutes())}`;
}

function firstLine(text: string): string {
    return flat(text.split(/\r?\n/).find((line) => line.trim() !== "") ?? "");
}

const addressOf = (reminder: ReminderView): string =>
    reminder.recipient.address === undefined ? NO_ADDRESS : flat(reminder.recipient.address);

const nextDueOf = (reminder: ReminderView): string =>
    reminder.nextDueAt === undefined ? NOTHING : localTime(reminder.nextDueAt);

/** The state, with late and the reason where it applies, on one line. */
function stateLine(reminder: ReminderView): string {
    const { late, last, state } = reminder;
    const reason = state === "not_sent" && last?.outcome === "not_sent" ? last.reason : late?.reason;
    const suffix = reason === undefined ? "" : `: ${flat(reason)}`;
    if (state === "waiting" && late !== undefined) return `waiting, late since ${localTime(late.dueAt)}${suffix}`;
    return `${STATE_LABELS[state]}${suffix}`;
}

/** One line per reminder: number, the first line of its text, recipient, next due time and state. */
export function remindersText({ reminders }: Pick<ReminderListView, "reminders">): string {
    return reminders
        .map(
            (reminder) =>
                `${reminder.number}  ${firstLine(reminder.text)}  to ${addressOf(reminder)}  ` +
                `next ${nextDueOf(reminder)}  ${stateLine(reminder)}`,
        )
        .join("\n");
}

function originLines({ origin }: ReminderView): string[] {
    if (origin.kind === "front_desk") return [`Origin: front desk, way in ${flat(origin.wayIn)}`];
    const { email } = origin;
    const who = origin.asked ? "the sender asked" : "the agent decided";
    const lines = [`Origin: job ${flat(origin.job)}, set because ${who}`];
    const parts = [
        email.subject === undefined ? undefined : `"${flat(email.subject)}"`,
        email.sender === undefined ? undefined : `from ${flat(email.sender)}`,
        email.date === undefined ? undefined : `on ${localTime(email.date)}`,
    ].filter((part) => part !== undefined);
    if (parts.length > 0) lines.push(`Email: ${parts.join(" ")}`);
    if (email.messageId !== undefined) lines.push(`Message-ID: ${flat(email.messageId)}`);
    lines.push(`Mail account: ${flat(email.account)}`);
    return lines;
}

function lastLine({ last }: ReminderView): string[] {
    if (last === undefined) return [];
    const outcome = last.outcome === "sent" ? "sent" : "not sent";
    const where = `to ${flat(last.to)} from ${flat(last.from)}`;
    const reason = last.outcome === "not_sent" ? ` - ${continued(last.reason)}` : "";
    return [`Last: ${outcome} for ${localTime(last.dueAt)} at ${localTime(last.at)}, ${where}${reason}`];
}

/** Everything of one reminder: its whole text, schedule, recipient, state, origin and last outcome. */
export function reminderText(reminder: ReminderView): string {
    const when =
        reminder.cron === undefined ? `once, ${localTime(reminder.at ?? "")}` : `recurring, ${flat(reminder.cron)}`;
    const state =
        reminder.late === undefined || reminder.state !== "waiting" ? STATE_LABELS[reminder.state] : "waiting, late";
    const late =
        reminder.late === undefined
            ? []
            : [
                  `Late: since ${localTime(reminder.late.dueAt)}` +
                      (reminder.late.reason === undefined ? "" : ` - ${continued(reminder.late.reason)}`),
              ];
    return [
        `Reminder ${reminder.number}`,
        `Text: ${continued(reminder.text)}`,
        `Recipient: ${addressOf(reminder)} (${reminder.recipient.kind})`,
        `When: ${when}`,
        `Next due: ${nextDueOf(reminder)}`,
        `State: ${state}`,
        ...late,
        ...originLines(reminder),
        ...lastLine(reminder),
        `Set: ${localTime(reminder.createdAt)}`,
    ].join("\n");
}

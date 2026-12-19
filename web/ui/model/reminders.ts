/**
 * The decision logic of the Reminders page and of the Front desk's reminders card (S-011 REQ-013, REQ-014): which feed
 * deltas make them read again, how many reminders the next read asks for, and the words each reminder is shown in. It
 * reads no clock: the page passes the time in, and it imports only the time text, so Node tests it without a DOM.
 */
import { timeText } from "./time_text.ts";

/** A reminder as `reminders.list` returns it; times are ISO 8601 in UTC. */
export type ReminderItem = {
    number: number;
    text: string;
    at?: string;
    cron?: string;
    nextDueAt?: string;
    recipient: { kind: string; address?: string };
    origin:
        | { kind: "front_desk"; wayIn: string }
        | {
              kind: "job";
              job: string;
              asked: boolean;
              email: { account: string; subject?: string; sender?: string; date?: string };
          };
    state: "waiting" | "sent" | "not_sent" | "cancelled";
    late?: { dueAt: string; reason?: string };
    last?: { dueAt: string; at: string; outcome: "sent" | "not_sent"; to: string; from: string; reason?: string };
    createdAt: string;
};

/** What `reminders.list` answers: one page of reminders and the two counts of all of them. */
export type ReminderList = { reminders: ReminderItem[]; cursor?: string; late: number; notSent: number };

/** How many reminders the page shows at first, and how many more each request for more adds. */
export const PAGE_SIZE = 20;
/** The most `reminders.list` returns in one answer. */
const MAX_LIMIT = 500;

/** Whether the delta is one after which the page and the card read `reminders.list` again. */
export const shouldReadReminders = (delta: { type: string }): boolean => delta.type === "reminder_changed";

/** The limit of the next read: one page, or every reminder already shown, so a read keeps what was loaded on request. */
export const limitToRead = (shown: number): number => Math.min(Math.max(shown, PAGE_SIZE), MAX_LIMIT);

/** What the card and the page say of the two counts, each only when it is not 0. */
export const countsText = ({ late, notSent }: Pick<ReminderList, "late" | "notSent">): string[] => [
    ...(late > 0 ? [`${late} late`] : []),
    ...(notSent > 0 ? [`${notSent} not sent in the last 7 days`] : []),
];

/** The first line of the text that holds something. */
export const firstLine = (text: string): string => text.split(/\r?\n/).find((line) => line.trim() !== "") ?? "";

export const kindText = ({ cron }: ReminderItem): string => (cron === undefined ? "One-time" : `Recurring, ${cron}`);

export const recipientText = ({ recipient }: ReminderItem): string => recipient.address ?? "No address can be used";

export const stateText = ({ state, late }: ReminderItem): string => {
    switch (state) {
        case "waiting":
            return late === undefined ? "Waiting" : "Waiting, late";
        case "sent":
            return "Sent";
        case "not_sent":
            return "Not sent";
        case "cancelled":
            return "Cancelled";
    }
};

/** The due time that comes next; a one-time reminder that is late, sent or cancelled has none. */
export const nextDueText = ({ nextDueAt }: ReminderItem, now: Date): string =>
    nextDueAt === undefined ? "None" : timeText(nextDueAt, now);

/** When the card says the reminder is due: the time owed while it is late, the next due time otherwise. */
export const dueOnCardText = ({ late, nextDueAt }: ReminderItem, now: Date): string => {
    if (late !== undefined) return `Late since ${timeText(late.dueAt, now)}`;
    return nextDueAt === undefined ? "" : timeText(nextDueAt, now);
};

/** Why the reminder is late, or why it was not sent; nothing for one that is neither. */
export const reasonText = ({ late, state, last }: ReminderItem, now: Date): string | undefined => {
    if (late !== undefined) {
        const since = `Late since ${timeText(late.dueAt, now)}`;
        return late.reason === undefined ? since : `${since}: ${late.reason}`;
    }
    return state === "not_sent" ? last?.reason : undefined;
};

/** The last due time that ended, and where its email went. */
export const lastOutcomeText = ({ last }: ReminderItem, now: Date): string => {
    if (last === undefined) return "None yet";
    const outcome = last.outcome === "sent" ? "Sent" : "Not sent";
    return `${outcome} for ${timeText(last.dueAt, now)} to ${last.to} from ${last.from}`;
};

/** Where the reminder was set: the sentence, and the job to link when an email in a job set it. */
export const originOf = ({ origin }: ReminderItem, now: Date): { text: string; job?: string } => {
    if (origin.kind === "front_desk") return { text: `Front desk, by ${origin.wayIn}` };
    const { email } = origin;
    const emailParts = [
        email.subject === undefined ? undefined : `"${email.subject}"`,
        email.sender === undefined ? undefined : `from ${email.sender}`,
        email.date === undefined ? undefined : `on ${timeText(email.date, now)}`,
    ].filter((part) => part !== undefined);
    const who = origin.asked ? "the sender asked" : "the agent decided";
    const where = emailParts.length === 0 ? "" : `, in the email ${emailParts.join(" ")}`;
    return { job: origin.job, text: `Set because ${who}${where}` };
};

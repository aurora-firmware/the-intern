import { timeText } from "./time_text.ts";

/**
 * The text for the date of an email of a job thread (S-006 REQ-005): a date the mail parser read shows in the
 * browser's time zone, no date shows "no date", and the header's own text, which names no time to convert, shows as it
 * came.
 */
export const emailDateText = (date: string | null, now: Date, timeZone?: string): string => {
    if (date === null) return "no date";
    if (Number.isNaN(Date.parse(date))) return date;
    return timeText(date, now, timeZone);
};

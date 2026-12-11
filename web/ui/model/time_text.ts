/** The readable text for a time a page shows (S-006 REQ-002, REQ-005, REQ-025); never an ISO 8601 string. */

const dayParts = (date: Date, timeZone: string | undefined): string =>
    new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);

const yearOf = (date: Date, timeZone: string | undefined): string =>
    new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric" }).format(date);

const MINUTE_MS = 60_000;
const HOUR_MINUTES = 60;
const DAY_MINUTES = 24 * HOUR_MINUTES;

/** How long from `now` until `at` (an ISO 8601 string), as "in 2 d 18 h"; nothing once `at` has come. */
export const untilText = (at: string, now: Date): string | undefined => {
    const left = Date.parse(at) - now.getTime();
    if (!(left > 0)) return undefined;
    const minutes = Math.floor(left / MINUTE_MS);
    if (minutes === 0) return "in less than a minute";
    if (minutes < HOUR_MINUTES) return `in ${minutes} min`;
    if (minutes < DAY_MINUTES) return `in ${Math.floor(minutes / HOUR_MINUTES)} h ${minutes % HOUR_MINUTES} min`;
    return `in ${Math.floor(minutes / DAY_MINUTES)} d ${Math.floor((minutes % DAY_MINUTES) / HOUR_MINUTES)} h`;
};

/**
 * Shows `at` (an ISO 8601 string) in `timeZone`, or the browser's own zone when none is given: the time alone for a
 * time on the same local day as `now`, the date and time otherwise, with the year only when it is not the current one.
 */
export const timeText = (at: string, now: Date, timeZone?: string): string => {
    const date = new Date(at);
    if (dayParts(date, timeZone) === dayParts(now, timeZone)) {
        return new Intl.DateTimeFormat(undefined, { timeZone, hour: "numeric", minute: "2-digit" }).format(date);
    }
    const isOtherYear = yearOf(date, timeZone) !== yearOf(now, timeZone);
    return new Intl.DateTimeFormat(undefined, {
        timeZone,
        ...(isOtherYear ? { year: "numeric" } : {}),
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
    }).format(date);
};

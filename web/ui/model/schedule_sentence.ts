/**
 * A schedule entry's cron expression as the Schedules page reads it out (S-007 REQ-012), and the crons its presets
 * write. Only the common shapes get a sentence; any other expression gets none, so the page shows the cron itself and
 * never a sentence that says something the cron doesn't. The page computes no due time: the service gives those
 * (S-006 REQ-017). Pure, so Node tests it without a DOM.
 */

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** Days in the order a week is read out, Monday first. */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
const WEEKDAYS = "1,2,3,4,5";
/** The last day of the month that every month has: a later one would make "every month" untrue. */
const LAST_DAY_IN_EVERY_MONTH = 28;
const PLAIN_NUMBER = /^\d+$/;
const DAY_RANGE = /^(\d+)-(\d+)$/;

type Fields = { minute: string; hour: string; dayOfMonth: string; month: string; dayOfWeek: string };

const fieldsOf = (cron: string): Fields | undefined => {
    const parts = cron.trim().split(/ +/);
    if (parts.length !== 5) return undefined;
    const [minute, hour, dayOfMonth, month, dayOfWeek] = parts as [string, string, string, string, string];
    return { minute, hour, dayOfMonth, month, dayOfWeek };
};

/** The field's one number when it is a plain number from `min` to `max`. */
const numberIn = (field: string, min: number, max: number): number | undefined => {
    if (!PLAIN_NUMBER.test(field)) return undefined;
    const value = Number(field);
    return value >= min && value <= max ? value : undefined;
};

const twoDigits = (value: number): string => String(value).padStart(2, "0");

/** The days of the week a field of numbers and ranges names, Sunday as 0; none for a step or anything else. */
const daysOf = (field: string): Set<number> | undefined => {
    const days = new Set<number>();
    for (const item of field.split(",")) {
        const range = DAY_RANGE.exec(item);
        const from = range === null ? numberIn(item, 0, 7) : numberIn(range[1] as string, 0, 7);
        const to = range === null ? from : numberIn(range[2] as string, 0, 7);
        if (from === undefined || to === undefined || from > to) return undefined;
        for (let day = from; day <= to; day++) days.add(day % 7);
    }
    return days;
};

const listText = (words: string[]): string =>
    words.length === 1 ? (words[0] as string) : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;

const daysText = (days: Set<number>): string => {
    if (days.size === 7) return "Every day";
    const ordered = WEEK_ORDER.filter((day) => days.has(day));
    if (ordered.join(",") === WEEKDAYS) return "Every weekday";
    return `Every ${listText(ordered.map((day) => DAY_NAMES[day] as string))}`;
};

const ordinal = (day: number): string => {
    const tens = Math.floor(day / 10) % 10;
    const suffix = tens === 1 ? "th" : (["th", "st", "nd", "rd"][day % 10] ?? "th");
    return `${day}${suffix}`;
};

const hourlyText = (minute: number): string =>
    minute === 0 ? "Every hour, on the hour" : `Every hour at ${minute} minutes past`;

/** The cron as a sentence, such as "Every Monday at 07:30", or nothing when it has no plain one. */
export const cronSentence = (cron: string): string | undefined => {
    const fields = fieldsOf(cron);
    if (fields === undefined || fields.month !== "*") return undefined;
    const minute = numberIn(fields.minute, 0, 59);
    if (minute === undefined) return undefined;
    if (fields.hour === "*") {
        return fields.dayOfMonth === "*" && fields.dayOfWeek === "*" ? hourlyText(minute) : undefined;
    }
    const hour = numberIn(fields.hour, 0, 23);
    if (hour === undefined) return undefined;
    const time = `at ${twoDigits(hour)}:${twoDigits(minute)}`;
    if (fields.dayOfMonth !== "*") {
        const day = numberIn(fields.dayOfMonth, 1, LAST_DAY_IN_EVERY_MONTH);
        return day === undefined || fields.dayOfWeek !== "*" ? undefined : `Every month on the ${ordinal(day)} ${time}`;
    }
    const days = fields.dayOfWeek === "*" ? new Set(WEEK_ORDER) : daysOf(fields.dayOfWeek);
    return days === undefined ? undefined : `${daysText(days)} ${time}`;
};

/** The presets of the entry form: each writes a cron that keeps the time the cron holds. */
export const PRESETS = ["Every hour", "Every day", "Weekdays", "Every week", "Every month"] as const;
export type Preset = (typeof PRESETS)[number];

const DEFAULT_HOUR = 9;

/** The cron a preset writes, keeping the minute and hour of `cron` when it has plain ones, else 09:00. */
export const presetCron = (preset: Preset, cron: string): string => {
    const fields = fieldsOf(cron);
    const minute = fields === undefined ? undefined : numberIn(fields.minute, 0, 59);
    const hour = fields === undefined ? undefined : numberIn(fields.hour, 0, 23);
    const isPlainTime = minute !== undefined && hour !== undefined;
    const at = isPlainTime ? `${minute} ${hour}` : `0 ${DEFAULT_HOUR}`;
    switch (preset) {
        case "Every hour":
            return `${minute ?? 0} * * * *`;
        case "Every day":
            return `${at} * * *`;
        case "Weekdays":
            return `${at} * * 1-5`;
        case "Every week":
            return `${at} * * 1`;
        case "Every month":
            return `${at} 1 * *`;
    }
};

const OFFSET = /(?:Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Whether the service machine's clock, whose offset the service writes in `at`, differs from the browser's at that
 * time (`browserOffsetMinutes`, east of UTC). A cron's times are the service machine's (S-007 REQ-005), so a sentence
 * then says so. A time with no offset counts as differing.
 */
export const isServiceClockElsewhere = (at: string, browserOffsetMinutes: number): boolean => {
    const match = OFFSET.exec(at);
    if (match === null) return true;
    const [, sign, hours, minutes] = match;
    const offset = sign === undefined ? 0 : (sign === "-" ? -1 : 1) * (Number(hours) * 60 + Number(minutes));
    return offset !== browserOffsetMinutes;
};

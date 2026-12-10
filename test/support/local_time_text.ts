/**
 * The text the web interface gives for a time on a day before today, as a browser set to the en-US locale shows it in
 * `timeZone`. It formats with an explicit locale, so a test does not depend on the host's own (S-006 REQ-005).
 */
export const pastTimeText = (at: string, timeZone: string): string => {
    const date = new Date(at);
    const yearIn = (value: Date) => new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric" }).format(value);
    const isOtherYear = yearIn(date) !== yearIn(new Date());
    return new Intl.DateTimeFormat("en-US", {
        timeZone,
        ...(isOtherYear ? { year: "numeric" } : {}),
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
    }).format(date);
};

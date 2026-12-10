/** The readable text for a cost and a token count a page shows (CR-006, Presentation decisions, Numbers). */

/** Shows `usd` as a US dollar amount with two decimals, in `locale` or the browser's own when none is given. */
export const costText = (usd: number, locale?: string): string =>
    new Intl.NumberFormat(locale, { style: "currency", currency: "USD" }).format(usd);

/** Shows `count` with the thousands separators of `locale`, or of the browser's own when none is given. */
export const tokenText = (count: number, locale?: string): string => new Intl.NumberFormat(locale).format(count);

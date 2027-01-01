/**
 * What the theme in `web/ui/theme/` gives a page, read from the page itself, so that a browser test compares with the
 * theme in the folder and never with one business's values (S-006 REQ-016).
 */
import type { Page } from "playwright-core";

/** The colour of a theme property such as `--color-danger`, as the browser reports a computed colour. */
export const themeColor = (page: Page, property: string): Promise<string> =>
    page.evaluate((name) => {
        const probe = document.createElement("span");
        probe.style.color = `var(${name})`;
        document.body.append(probe);
        const colour = getComputedStyle(probe).color;
        probe.remove();
        return colour;
    }, property);

/** The families of a theme font property such as `--font-display`, as the browser reports a computed font family. */
export const themeFont = (page: Page, property: string): Promise<string> =>
    page.evaluate((name) => {
        const probe = document.createElement("span");
        probe.style.fontFamily = `var(${name})`;
        document.body.append(probe);
        const family = getComputedStyle(probe).fontFamily;
        probe.remove();
        return family;
    }, property);

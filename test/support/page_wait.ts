/**
 * The wait of a browser test for a state of the page. It is the page-side counterpart of `until` in
 * `test/support/wait.ts`: Playwright's `waitForFunction`, run in the page, with the timeout of the other waits.
 */
import type { Page } from "playwright-core";
import { scaled } from "./time_scale.ts";
import type { UntilOptions } from "./wait.ts";

/** How often the page runs the condition when the caller gives no `pollMs`. A page's work costs more than a poll of the service. */
export const DEFAULT_PAGE_POLL_MS = 100;

/** What the page runs: a function, which `test/AGENTS.md` rule 6 asks for, or a string, which Playwright evaluates. */
export type PageCondition = Parameters<Page["waitForFunction"]>[0];

/**
 * Waits until `condition` answers a truthy value in the page, and answers its handle. `argument` is passed to the
 * condition. `timeoutMs` is already scaled by the caller, as for `until`; without it, `scaled(30_000)`.
 */
export function pageUntil<Argument = unknown>(
    page: Page,
    condition: string | ((argument: Argument) => unknown),
    argument?: Argument,
    options: UntilOptions = {},
) {
    // Playwright types a function predicate's argument as its own `Unboxed` form of the value, which a type parameter
    // can't name; the argument is passed as given.
    return page.waitForFunction(condition as PageCondition, argument, {
        timeout: options.timeoutMs ?? scaled(30_000),
        polling: options.pollMs ?? DEFAULT_PAGE_POLL_MS,
    });
}

/** Waits until the trimmed text of the first element `selector` matches is `text`. */
export const untilText = (page: Page, selector: string, text: string, options: UntilOptions = {}) =>
    pageUntil(
        page,
        ([target, wanted]: [string, string]) => document.querySelector(target)?.textContent?.trim() === wanted,
        [selector, text],
        options,
    );

/** Waits until the value of the first form field `selector` matches is `value`. */
export const untilValue = (page: Page, selector: string, value: string, options: UntilOptions = {}) =>
    pageUntil(
        page,
        ([target, wanted]: [string, string]) =>
            document.querySelector<HTMLInputElement | HTMLTextAreaElement>(target)?.value === wanted,
        [selector, value],
        options,
    );

/** Waits until the element that has the focus matches `selector`. */
export const untilFocused = (page: Page, selector: string, options: UntilOptions = {}) =>
    pageUntil(page, (css: string) => document.activeElement?.matches(css) === true, selector, options);

/** Waits until `selector` matches exactly `count` elements. */
export const untilCount = (page: Page, selector: string, count: number, options: UntilOptions = {}) =>
    pageUntil(
        page,
        ([target, wanted]: [string, number]) => document.querySelectorAll(target).length === wanted,
        [selector, count],
        options,
    );

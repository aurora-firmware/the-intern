import { test } from "node:test";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { withScaledDefaultTimeout } from "../support/browser.ts";
import { scaled } from "../support/time_scale.ts";

/** A browser that makes contexts and pages and records each default timeout set on a context. */
function fakeBrowser() {
    const timeouts: number[] = [];
    const makeContext = () => ({ setDefaultTimeout: (ms: number) => timeouts.push(ms) }) as unknown as BrowserContext;
    const browser = {
        newContext: async () => makeContext(),
        newPage: async () => {
            const context = makeContext();
            return { context: () => context } as unknown as Page;
        },
    } as unknown as Browser;
    return { browser, timeouts };
}

test("a context of the browser waits the scaled 30 s by default when a test passes no timeout", async (t) => {
    const { browser, timeouts } = fakeBrowser();
    await withScaledDefaultTimeout(browser).newContext();
    t.assert.deepEqual(timeouts, [scaled(30_000)]);
});

test("a page of the browser waits the scaled 30 s by default when a test passes no timeout", async (t) => {
    const { browser, timeouts } = fakeBrowser();
    await withScaledDefaultTimeout(browser).newPage();
    t.assert.deepEqual(timeouts, [scaled(30_000)]);
});

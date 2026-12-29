import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { sep } from "node:path";
import type { TestContext } from "node:test";
import {
    type Browser,
    type BrowserType,
    chromium,
    type Frame,
    firefox,
    type LaunchOptions,
    type Page,
    type Request,
} from "playwright-core";
import { deferCleanup } from "./cleanup.ts";
import { scaled } from "./time_scale.ts";

export type BrowserName = "chrome" | "msedge" | "firefox";

export interface LaunchBrowserOptions {
    /** The port of a forward proxy on the loopback address that every request of the browser goes through. */
    proxyPort?: number;
    /**
     * The network error a page's load is repeated for, in place of a network change. The tests of the reload set one
     * that they can produce.
     */
    reloadOn?: string;
}

/** The name the pages are opened at: not loopback, so a page is no secure context, as on a team's network. */
const PAGE_HOST = "intern.test";
const LOOPBACK = "127.0.0.1";

/** Playwright's messages for a browser that is not installed. */
const MISSING_BROWSER = /Executable doesn't exist|is not found at/;

/** What `launchBrowser` does with a launch error: throw it, fail the test with the install command, or skip the test. */
export type LaunchFailureAction = "rethrow" | "fail" | "skip";

/**
 * Decides what a failed launch means. An error that is not a missing browser is rethrown, for any browser, so an
 * installed browser that fails still fails. A missing Chrome or Firefox fails the test when `allBrowsers` is true, and
 * is skipped otherwise. A missing Edge is always skipped: Edge is good to have, not required.
 */
export function launchFailureAction(name: BrowserName, message: string, allBrowsers: boolean): LaunchFailureAction {
    if (!MISSING_BROWSER.test(message)) {
        return "rethrow";
    }
    return allBrowsers && name !== "msedge" ? "fail" : "skip";
}

/** A request that failed while a page was loading. */
export interface RequestFailure {
    resourceType: string;
    errorText: string;
}

/**
 * Chrome aborts the requests in flight when the host's network interfaces change, as when a container starts beside the
 * tests. The page then counts as loaded, but its app never starts.
 */
const NETWORK_CHANGED = "net::ERR_NETWORK_CHANGED";
/** The requests a page can't start without. */
const PAGE_RESOURCES = new Set(["document", "script", "stylesheet"]);
const MAX_PAGE_LOADS = 3;
/** The address of the page Chrome puts in place of a document it could not load. */
const ERROR_PAGE = "chrome-error:";

/** Decides what the failed requests of a page's `load`th load (from 1) mean. */
export function pageLoadAction(
    failures: RequestFailure[],
    load: number,
    reloadOn = NETWORK_CHANGED,
): "keep" | "reload" | "fail" {
    const isLost = failures.some(
        ({ resourceType, errorText }) => PAGE_RESOURCES.has(resourceType) && errorText.includes(reloadOn),
    );
    if (!isLost) {
        return "keep";
    }
    return load < MAX_PAGE_LOADS ? "reload" : "fail";
}

/** The address of a path on the daemon's listener, as the browser tests open it. */
export function pageUrl(port: number, path: string): string {
    return `http://${PAGE_HOST}:${port}${path}`;
}

/**
 * Makes every context and page the browser hands out wait `scaled(30_000)` where a test passes no timeout, in place of
 * Playwright's unscaled 30 s, so a wait for a page on a loaded machine is as permissive as the other waits
 * (`test/AGENTS.md`, rule 8). A call that passes its own `timeout` keeps it. Answers the same browser.
 */
export function withScaledDefaultTimeout(browser: Browser): Browser {
    const newContext = browser.newContext.bind(browser);
    const newPage = browser.newPage.bind(browser);
    browser.newContext = async (...args) => {
        const context = await newContext(...args);
        context.setDefaultTimeout(scaled(30_000));
        return context;
    };
    browser.newPage = async (...args) => {
        const page = await newPage(...args);
        page.context().setDefaultTimeout(scaled(30_000));
        return page;
    };
    return browser;
}

/** Makes the page's `goto` load the page again while `pageLoadAction` says so. */
function reloadOnNetworkChange(page: Page, reloadOn: string): void {
    const goto = page.goto.bind(page);
    const reload = page.reload.bind(page);
    page.goto = async (url, options) => {
        let visit = () => goto(url, options);
        for (let load = 1; ; load += 1) {
            const failures: (RequestFailure & { url: string })[] = [];
            const record = (request: Request) => {
                const errorText = request.failure()?.errorText ?? "";
                failures.push({ resourceType: request.resourceType(), errorText, url: request.url() });
            };
            let response: Awaited<ReturnType<typeof goto>> = null;
            const errorPage = Promise.withResolvers<void>();
            const watch = (frame: Frame) => {
                if (frame === page.mainFrame() && frame.url().startsWith(ERROR_PAGE)) errorPage.resolve();
            };
            page.on("requestfailed", record);
            page.on("framenavigated", watch);
            try {
                response = await visit();
                visit = () => reload(options);
            } catch (error) {
                const errorText = error instanceof Error ? error.message : String(error);
                if (!errorText.includes(reloadOn)) {
                    throw error;
                }
                failures.push({ resourceType: "document", errorText, url });
                // Chrome rejects the `goto` before it shows its error page, which would interrupt the next one.
                await errorPage.promise;
                visit = () => goto(url, options);
            } finally {
                page.off("requestfailed", record);
                page.off("framenavigated", watch);
            }
            const action = pageLoadAction(failures, load, reloadOn);
            if (action === "keep") {
                return response;
            }
            if (action === "fail") {
                const lost = failures.filter(({ errorText }) => errorText.includes(reloadOn));
                throw new Error(
                    `${load} loads of ${url} failed with ${reloadOn}; ` +
                        `the last one lost ${[...new Set(lost.map((failure) => failure.url))].join(", ")}`,
                );
            }
        }
    };
}

/**
 * Makes every page of the browser's contexts load again when a network change on the host took what it can't start
 * without. `browser.newPage` makes its page through `newContext`, so its pages are covered too. Answers the same
 * browser.
 */
export function withReloadOnNetworkChange(browser: Browser, reloadOn = NETWORK_CHANGED): Browser {
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...args) => {
        const context = await newContext(...args);
        const newPage = context.newPage.bind(context);
        context.newPage = async () => {
            const page = await newPage();
            reloadOnNetworkChange(page, reloadOn);
            return page;
        };
        return context;
    };
    return browser;
}

function launchOptions(name: BrowserName, options: LaunchBrowserOptions, temporary: string): LaunchOptions {
    const launch: LaunchOptions = { env: { ...process.env, TMPDIR: temporary } };
    if (name === "firefox") {
        launch.firefoxUserPrefs = { "network.dns.localDomains": PAGE_HOST };
    } else {
        launch.channel = name;
        launch.args = [`--host-resolver-rules=MAP ${PAGE_HOST} ${LOOPBACK}`];
    }
    if (options.proxyPort !== undefined) {
        launch.proxy = { server: `http://${LOOPBACK}:${options.proxyPort}` };
    }
    return launch;
}

/**
 * Runs a launch with `TMPDIR` set to `temporary`, so that what Playwright creates before a launch fails goes there. The
 * previous value is restored when the launch ends.
 */
async function launchInTemporaryDirectory(type: BrowserType, launch: LaunchOptions, temporary: string) {
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = temporary;
    try {
        return await type.launch(launch);
    } finally {
        if (previous === undefined) {
            delete process.env.TMPDIR;
        } else {
            process.env.TMPDIR = previous;
        }
    }
}

/**
 * Launches a browser that maps `intern.test` to the loopback address, and closes it when the test ends, before the
 * daemon and the directories made earlier are undone (`cleanup.ts`). A missing
 * Chrome or Firefox fails the test when `BOB_WEB_ALL_BROWSERS=1`. Any other missing browser, and a missing Edge always,
 * skips the test with a diagnostic and answers `undefined`, so the caller returns at once. A Chrome or Edge page loads
 * again when a network change on the host took its files (`withReloadOnNetworkChange`).
 *
 * The browser runs with its own temporary directory, which this function removes by name when the test ends or the test
 * is skipped, so a run leaves nothing of the browser in `TMPDIR`. Chrome leaves a `url_fetcher` directory there, and
 * Playwright leaves its artifacts and profile directories when a launch fails.
 *
 * The directory has no prefix, only the 6 characters `mkdtemp` adds, and that is deliberate. Chrome refuses a socket
 * path of more than 107 characters, and its path is `<TMPDIR>/com.google.Chrome.XXXXXX/SingletonSocket`, 41 characters
 * after the directory it runs in. This directory adds 7 characters (the separator and 6), so Chrome needs a `TMPDIR` of
 * at most 59 characters, where without it 66 would do.
 */
export async function launchBrowser(
    t: TestContext,
    name: BrowserName,
    options: LaunchBrowserOptions = {},
): Promise<Browser | undefined> {
    const type = name === "firefox" ? firefox : chromium;
    const temporary = await mkdtemp(`${tmpdir()}${sep}`);
    let browser: Browser;
    try {
        browser = await launchInTemporaryDirectory(type, launchOptions(name, options, temporary), temporary);
    } catch (error) {
        await rm(temporary, { recursive: true, force: true });
        const message = error instanceof Error ? error.message : String(error);
        const action = launchFailureAction(name, message, process.env.BOB_WEB_ALL_BROWSERS === "1");
        if (action === "rethrow") {
            throw error;
        }
        if (action === "fail") {
            throw new Error(
                `Browser ${name} is not installed, and BOB_WEB_ALL_BROWSERS=1 requires Chrome and Firefox. ` +
                    `Install it with "playwright-core install ${name}". ${message}`,
            );
        }
        t.skip(`browser ${name} is not installed; install it with "playwright-core install ${name}". ${message}`);
        return undefined;
    }
    const close = async () => {
        try {
            await browser.close();
        } finally {
            await rm(temporary, { recursive: true, force: true });
        }
    };
    // Outside node:test the caller's stand-in context runs it.
    if (!deferCleanup(close)) t.after(close);
    // Only Chromium reports a network change, so a Firefox page is never loaded again.
    return withReloadOnNetworkChange(withScaledDefaultTimeout(browser), options.reloadOn);
}

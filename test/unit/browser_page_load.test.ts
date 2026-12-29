import { test } from "node:test";
import type { Browser, BrowserContext, Page, Request } from "playwright-core";
import { pageLoadAction, withReloadOnNetworkChange } from "../support/browser.ts";

const CHANGED = "net::ERR_NETWORK_CHANGED";
const ADDRESS = "http://intern.test/ui/";
const SCRIPT = `${ADDRESS}app.ts`;

/** What one load of the fake page does: a script request that fails with `lost`, or a navigation that rejects. */
type Load = { lost?: string; rejects?: string };

/** A page whose loads go as `loads` says, one after the other, and which records how each one was asked for. */
async function fakePage(loads: Load[]) {
    const asked: string[] = [];
    const listeners = new Map<string, (argument: unknown) => void>();
    const errorPage = { url: () => "chrome-error://chromewebdata/" };
    const load = async (how: string) => {
        asked.push(how);
        const { lost, rejects } = loads.shift() ?? {};
        if (lost !== undefined) {
            const request = { resourceType: () => "script", url: () => SCRIPT, failure: () => ({ errorText: lost }) };
            listeners.get("requestfailed")?.(request as unknown as Request);
        }
        if (rejects !== undefined) {
            // As Chrome does, the fake shows its error page only after the navigation has rejected.
            setImmediate(() => {
                asked.push("error page");
                listeners.get("framenavigated")?.(errorPage);
            });
            throw new Error(`page.goto: ${rejects} at ${ADDRESS}`);
        }
        return how;
    };
    const page = {
        goto: (url: string) => load(`goto ${url}`),
        reload: () => load("reload"),
        mainFrame: () => errorPage,
        on: (event: string, listener: (argument: unknown) => void) => listeners.set(event, listener),
        off: (event: string) => listeners.delete(event),
    } as unknown as Page;
    const browser = { newContext: async () => ({ newPage: async () => page }) as unknown as BrowserContext };
    const context = await withReloadOnNetworkChange(browser as unknown as Browser).newContext();
    return { page: await context.newPage(), asked, listeners };
}

for (const resourceType of ["document", "script", "stylesheet"]) {
    test(`a page load that lost a ${resourceType} to a network change is loaded again, twice at most`, (t) => {
        const failures = [{ resourceType, errorText: CHANGED }];
        t.assert.deepEqual(
            [1, 2, 3].map((load) => pageLoadAction(failures, load)),
            ["reload", "reload", "fail"],
        );
    });
}

test("a page load with no failed request, another error or another kind of request is kept", (t) => {
    t.assert.equal(pageLoadAction([], 1), "keep");
    t.assert.equal(pageLoadAction([{ resourceType: "script", errorText: "net::ERR_CONNECTION_REFUSED" }], 1), "keep");
    t.assert.equal(pageLoadAction([{ resourceType: "fetch", errorText: CHANGED }], 1), "keep");
});

test("goto reloads a page that lost a script to a network change, and stops listening", async (t) => {
    const { page, asked, listeners } = await fakePage([{ lost: CHANGED }, {}]);
    await page.goto(ADDRESS);
    t.assert.deepEqual(asked, [`goto ${ADDRESS}`, "reload"]);
    t.assert.equal(listeners.size, 0);
});

test("goto goes to the address again, after Chrome's error page, when the navigation is lost", async (t) => {
    const { page, asked } = await fakePage([{ rejects: CHANGED }, {}]);
    await page.goto(ADDRESS);
    t.assert.deepEqual(asked, [`goto ${ADDRESS}`, "error page", `goto ${ADDRESS}`]);
});

test("goto leaves another error alone", async (t) => {
    const { page, asked } = await fakePage([{ rejects: "net::ERR_CONNECTION_REFUSED" }]);
    await t.assert.rejects(page.goto(ADDRESS), /ERR_CONNECTION_REFUSED/);
    t.assert.deepEqual(asked, [`goto ${ADDRESS}`]);
});

test("goto fails, naming the error and the lost file, when every load loses one", async (t) => {
    const { page, asked } = await fakePage([{ lost: CHANGED }, { lost: CHANGED }, { lost: CHANGED }]);
    await t.assert.rejects(page.goto(ADDRESS), {
        message: `3 loads of ${ADDRESS} failed with ${CHANGED}; the last one lost ${SCRIPT}`,
    });
    t.assert.equal(asked.length, 3);
});

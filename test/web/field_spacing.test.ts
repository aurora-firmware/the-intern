import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { reminderFormPages, startRemindersWorld } from "../support/opened_forms.ts";
import { pageUntil } from "../support/page_wait.ts";
import { scaled } from "../support/time_scale.ts";

const TEST_TIMEOUT_MS = scaled(120_000);

/** One control that sits too close to the one before it. */
type Crowding = { control: string; before: string; gapPx: number };

/**
 * The smallest gap, in pixels, a label keeps from the control above it (0.75 of the 1rem the pages put between
 * fields) and a button keeps from the control above or beside it (S-006 REQ-016 "generous whitespace", B-089).
 */
const MIN_FIELD_GAP_PX = 12;
const MIN_BUTTON_GAP_PX = 6;
/** Cancel ends the job without its result, so it sits further from Complete than two buttons usually do. */
const MIN_FINISH_GAP_PX = 14;

/**
 * Runs in the page. For every shown label and button of `main`, finds the shown element before it (a button also the
 * one after it), going up to the parent's neighbour when the control is the first or last of its block, and reports
 * it when that element sits above (labels and buttons) or beside (buttons) with less than the minimum gap.
 */
function findCrowding(limits: { field: number; button: number }): Crowding[] {
    const isShown = (element: Element) => {
        const box = element.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && element.closest("dialog:not([open])") === null;
    };
    const neighbour = (control: Element, side: "previousElementSibling" | "nextElementSibling"): Element | null => {
        for (let at: Element | null = control; at !== null && at.tagName !== "MAIN"; at = at.parentElement) {
            for (let near = at[side]; near !== null; near = near[side]) {
                if (isShown(near)) return near;
            }
        }
        return null;
    };
    /** The shown element at the edge of a block that faces the control: its first child after the control, its last before. */
    const edge = (block: Element, side: "previousElementSibling" | "nextElementSibling"): Element => {
        const shown = [...block.children].filter(isShown);
        const inner = side === "previousElementSibling" ? shown[shown.length - 1] : shown[0];
        return inner === undefined ? block : edge(inner, side);
    };
    const describe = (element: Element) =>
        `${element.tagName.toLowerCase()}${element.className ? `.${String(element.className).trim().split(/\s+/).join(".")}` : ""} "${(element.textContent ?? "").trim().slice(0, 30)}"`;
    const found: Crowding[] = [];
    for (const control of document.querySelectorAll("main label, main button")) {
        if (!isShown(control)) continue;
        const isLabel = control.tagName === "LABEL";
        for (const side of isLabel
            ? (["previousElementSibling"] as const)
            : (["previousElementSibling", "nextElementSibling"] as const)) {
            const block = neighbour(control, side);
            if (block === null) continue;
            const near = edge(block, side);
            if (/^H[1-6]$/.test(near.tagName)) continue;
            const mine = control.getBoundingClientRect();
            const theirs = near.getBoundingClientRect();
            const [first, second] = side === "previousElementSibling" ? [theirs, mine] : [mine, theirs];
            const isOverlappingColumns = first.left < second.right && first.right > second.left;
            const isOverlappingRows = first.top < second.bottom && first.bottom > second.top;
            const gapPx = isOverlappingColumns
                ? second.top - first.bottom
                : isOverlappingRows && !isLabel
                  ? second.left - first.right
                  : Infinity;
            if (gapPx >= 0 && gapPx < (isLabel ? limits.field : limits.button)) {
                found.push({ control: describe(control), before: describe(near), gapPx });
            }
        }
    }
    return found;
}

const crowdingOn = (page: Page): Promise<Crowding[]> =>
    page.evaluate(findCrowding, { field: MIN_FIELD_GAP_PX, button: MIN_BUTTON_GAP_PX });

async function openPage(
    t: Parameters<typeof launchBrowser>[0],
    path: (job: { number: string }) => string,
    ready: string,
): Promise<Page | undefined> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({ hermetic: env, script: "gated", networkListener: true });
    await daemon.ready;
    const job = (await daemon.invoke("jobs.create", { text: "measure the gaps" })) as { number: string };
    const port = await daemon.networkPort();
    const browser = await launchBrowser(t, "chrome");
    if (browser === undefined) return undefined;
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(pageUrl(port, path(job)));
    await pageUntil(page, `document.querySelector(${JSON.stringify(ready)}) !== null`);
    return page;
}

describe("space between labels, fields and buttons in chrome (B-089, S-006 REQ-016)", () => {
    it("keeps the Job page's fields, labels and buttons apart", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const page = await openPage(t, (job) => `/ui/#/jobs/${job.number}`, "main .job-text .job-edit-open");
        if (page === undefined) return;
        await page.click("main .job-text .job-edit-open");
        await pageUntil(page, () => document.querySelector("main .job-edit .job-save") !== null);
        await pageUntil(page, () => document.querySelector("main .job-relate button") !== null);
        await page.getByText("Lead conversation settings", { exact: true }).click();
        await pageUntil(page, () => document.querySelector("main .settings-actions .button") !== null);

        t.assert.deepEqual(await crowdingOn(page), []);
    });

    it("sets Cancel apart from Complete on the Job page", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const page = await openPage(t, (job) => `/ui/#/jobs/${job.number}`, "main .job-finish .job-cancel");
        if (page === undefined) return;

        const gapPx = await page.evaluate(() => {
            const complete = document.querySelector("main .job-complete")?.getBoundingClientRect();
            const cancel = document.querySelector("main .job-cancel")?.getBoundingClientRect();
            return complete === undefined || cancel === undefined ? -1 : cancel.left - complete.right;
        });
        t.assert.equal(gapPx >= MIN_FINISH_GAP_PX, true, `Cancel is ${gapPx}px from Complete`);
    });

    it("keeps the Reminders page's buttons apart, with the question Cancel asks open", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const port = await startRemindersWorld();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        await page.goto(pageUrl(port, "/ui/#/reminders"));
        const [asking] = reminderFormPages();
        await pageUntil(page, `document.querySelector(${JSON.stringify(asking?.ready)}) !== null`);
        await asking?.open(page);

        t.assert.deepEqual(await crowdingOn(page), []);
    });

    // A page whose form opens on request names the button that opens it and the form's button to wait for.
    for (const [name, path, ready, opening] of [
        [
            "Front desk",
            "/ui/#/desk",
            "main .desk-create > summary",
            ["main .desk-create > summary", "main .create-job button"],
        ],
        ["Roles page", "/ui/#/roles", "main .search-paths-form button"],
        [
            "Schedules page",
            "/ui/#/schedules",
            "main .schedule-new",
            ["main .schedule-new", "main .schedule-create button"],
        ],
        ["Workspaces page", "/ui/#/workspaces", "main .workspace-register button"],
        ["Mail page", "/ui/#/mail", "main .mail-notice button", ["main .mail-notice-change", "main .mail-notice-save"]],
        [
            "Mail page's add sequence",
            "/ui/#/mail/new",
            "main .mail-kind-choice",
            ["main .mail-kind-choice", "main .mail-create .mail-add-next"],
        ],
    ] as const) {
        it(`keeps the ${name}'s fields, labels and buttons apart`, { timeout: TEST_TIMEOUT_MS }, async (t) => {
            const page = await openPage(t, () => path, ready);
            if (page === undefined) return;
            if (opening !== undefined) {
                await page.click(opening[0]);
                await pageUntil(page, `document.querySelector(${JSON.stringify(opening[1])}) !== null`);
            }

            t.assert.deepEqual(await crowdingOn(page), []);
        });
    }
});

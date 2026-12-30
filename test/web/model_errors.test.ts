/**
 * Pi agent errors in the web interface (S-006 REQ-001, REQ-011, REQ-023; ADR-019): the red light on the sidebar's
 * Status entry, the condition and the check button on the Status page, and the notice of an unknown model. A daemon on
 * the fake model, whose answers the test switches and holds.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import type { DaemonStatus } from "../../src/service/status_operation.ts";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type AnswerSwitch, type DaemonProcess, startDaemon, stepsInput } from "../support/daemon_process.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { waitForJobStatus } from "../support/job_status.ts";
import { type JobView, jobOf } from "../support/jobs_crash_support.ts";
import { pageUntil, untilCount, untilText } from "../support/page_wait.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(180_000);
const FAUX_1 = "faux/faux-1";
const FAUX_2 = "faux/faux-2";
const FIRST = "the session of this account ended";
const SECOND = "this account has no access to the model";
const LATER = "the usage limit of this account is reached";
const REFUSED = "the check is refused for this test";
const LIGHT = '.sidebar a[href="#/status"] .sidebar-light';
const PAGES = ["#/", "#/desk", "#/roles", "#/workspaces", "#/schedules", "#/mail", "#/models", "#/status"];

type Rig = { daemon: DaemonProcess; port: number };

async function startRig(): Promise<Rig> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({
        hermetic: env,
        script: "steps",
        moreModels: ["faux-2"],
        networkListener: true,
        turnEndRule: true,
        // A check ends only when the test lets its requests through, not at the product's own bound.
        timings: { modelCheckTimeoutMs: 3_600_000 },
    });
    await daemon.ready;
    return { daemon, port: await daemon.networkPort() };
}

/** A job whose lead's request on `model` fails with `message`, once it is Blocked. */
async function blockedJob(daemon: DaemonProcess, message: string, model = FAUX_1) {
    const created = (await daemon.invoke("jobs.create", {
        text: stepsInput({ modelError: message }),
        model,
    })) as JobView;
    await waitForJobStatus(async () => (await jobOf(daemon, created.id)).status, "blocked");
    return (await jobOf(daemon, created.id)) as JobView & { number: string };
}

/** Clears every error whose model answers again, as the check of the connection does. */
const clearByCheck = (daemon: DaemonProcess) => daemon.invoke("models.check", {});

async function openPage(page: Page, port: number, hash: string): Promise<void> {
    await page.goto(pageUrl(port, `/ui/${hash}`));
    await untilCount(page, ".sidebar a", PAGES.length, { timeoutMs: WAIT_MS });
}

const show = (page: Page, hash: string) =>
    page.evaluate((target) => {
        location.hash = target;
    }, hash);

/** A mark the page loses when it loads again. */
const markLoaded = (page: Page) => page.evaluate(() => void Object.assign(globalThis, { notReloaded: true }));
const isStillLoaded = (page: Page) => page.evaluate(() => (globalThis as { notReloaded?: boolean }).notReloaded);

describe("the light on the sidebar's Status entry", () => {
    it("appears on the open page with no reload, shows on every page opened, and goes once cleared (AC-001.4)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startRig();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openPage(page, port, "#/");
        await markLoaded(page);
        assert.equal(await page.locator(LIGHT).count(), 0, "a light with no pi agent error");

        const job = await blockedJob(daemon, FIRST);

        await untilCount(page, LIGHT, 1, { timeoutMs: WAIT_MS });
        assert.equal(await page.locator(LIGHT).getAttribute("aria-label"), "A model can't be used");
        for (const hash of PAGES) {
            await show(page, hash);
            await untilCount(page, `.sidebar a[aria-current="page"][href="${hash}"]`, 1, { timeoutMs: WAIT_MS });
            assert.equal(await page.locator(LIGHT).count(), 1, hash);
        }
        await show(page, `#/jobs/${job.number}`);
        await untilCount(page, "main .job", 1, { timeoutMs: WAIT_MS });
        assert.equal(await page.locator(LIGHT).count(), 1, "the Job page");
        const fresh = await browser.newPage();
        await openPage(fresh, port, "#/roles");
        await untilCount(fresh, LIGHT, 1, { timeoutMs: WAIT_MS });
        assert.equal(await isStillLoaded(page), true);

        await show(page, "#/");
        await clearByCheck(daemon);

        await untilCount(page, LIGHT, 0, { timeoutMs: WAIT_MS });
        assert.equal(await isStillLoaded(page), true);
    });
});

const STATUS_PAGE = "main .status";
const VERDICT = `${STATUS_PAGE} .status-verdict`;
const CONDITION = `${STATUS_PAGE} .status-model-error`;

const untilVerdict = (page: Page, verdict: string) => untilText(page, VERDICT, verdict, { timeoutMs: WAIT_MS });

const textOf = async (page: Page, selector: string) => ((await page.locator(selector).textContent()) ?? "").trim();

describe("a pi agent error on the Status page", () => {
    it("is a blocking condition with its facts, and goes with no reload once cleared (AC-011.6)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startRig();
        const job = await blockedJob(daemon, FIRST);
        const [error] = ((await daemon.invoke("daemon.status", {})) as DaemonStatus).modelErrors;
        assert.ok(error);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await openPage(page, port, "#/status");

        await untilCount(page, CONDITION, 1, { timeoutMs: WAIT_MS });
        await untilVerdict(page, "Needs a team member");
        assert.equal(await page.locator(`${STATUS_PAGE} .status-verdict-row.status-mark-blocking`).count(), 1);
        const fact = (name: string) => textOf(page, `${CONDITION} [data-field="${name}"]`);
        assert.equal(await textOf(page, `${CONDITION} h4 code`), FAUX_1);
        assert.equal(await fact("message"), FIRST);
        assert.equal(await page.locator(`${CONDITION} time`).getAttribute("datetime"), error.since);
        assert.notEqual(await fact("since"), "");
        assert.equal(await fact("jobs"), job.number);
        assert.equal(
            await page.locator(`${CONDITION} [data-field="jobs"] a`).getAttribute("href"),
            `#/jobs/${job.number}`,
        );
        const conversations = await page.locator(`${CONDITION} [data-field="conversations"] li`).allTextContents();
        assert.ok(
            conversations.includes(`${job.number}, bob (conversation ${job.leadConversation})`),
            conversations.join("; "),
        );
        assert.equal(await fact("whatToDo"), error.whatToDo);

        await markLoaded(page);
        await clearByCheck(daemon);

        await untilCount(page, CONDITION, 0, { timeoutMs: WAIT_MS });
        await untilVerdict(page, "Everything is up");
        assert.equal(await isStillLoaded(page), true);
    });
});

const BUTTON = `${STATUS_PAGE} .status-check-button`;
const RESULT = `${STATUS_PAGE} .status-check-result`;

const setAnswers = (daemon: DaemonProcess, answers: AnswerSwitch) => daemon.invoke("test.setAnswers", answers);

const untilButtonOffered = (page: Page) => untilCount(page, `${BUTTON}:not([disabled])`, 1, { timeoutMs: WAIT_MS });

const untilContains = (page: Page, selector: string, text: string) =>
    pageUntil(
        page,
        ([target, wanted]: [string, string]) => document.querySelector(target)?.textContent?.includes(wanted),
        [selector, text],
        { timeoutMs: WAIT_MS },
    );

describe("the check of the connection on the Status page", () => {
    it("shows that it runs, then what cleared and what stays, and lists only what stays (AC-011.7)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startRig();
        await blockedJob(daemon, FIRST);
        await blockedJob(daemon, SECOND, FAUX_2);
        await setAnswers(daemon, { model: "faux-1", requests: "checks", isHeld: true });
        await setAnswers(daemon, { model: "faux-2", requests: "checks", isHeld: true });
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openPage(page, port, "#/status");
        await untilCount(page, CONDITION, 2, { timeoutMs: WAIT_MS });
        await markLoaded(page);

        await page.click(BUTTON);

        await untilContains(page, RESULT, "Checking the connection");
        assert.equal(await page.locator(BUTTON).isDisabled(), true);
        await setAnswers(daemon, { model: "faux-1", requests: "checks" });
        await setAnswers(daemon, { model: "faux-2", requests: "checks", error: LATER });

        await untilContains(page, `${RESULT} [data-result="cleared"]`, FAUX_1);
        await untilCount(page, CONDITION, 1, { timeoutMs: WAIT_MS });
        assert.equal(await textOf(page, `${CONDITION} h4 code`), FAUX_2);
        assert.equal(await textOf(page, `${CONDITION} [data-field="message"]`), LATER);
        const kept = await textOf(page, `${RESULT} [data-result="kept"]`);
        assert.ok(kept.includes(FAUX_2) && kept.includes(LATER) && !kept.includes(FAUX_1), kept);
        assert.ok(!(await textOf(page, `${RESULT} [data-result="cleared"]`)).includes(FAUX_2));
        await untilButtonOffered(page);
        assert.equal(await isStillLoaded(page), true);
    });

    it("says that nothing needed checking, and shows why a check failed and offers it again (REQ-011)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startRig();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openPage(page, port, "#/status");
        await untilButtonOffered(page);
        const alert = `${STATUS_PAGE} .status-connection [role="alert"]`;

        await page.click(BUTTON);
        await untilContains(page, RESULT, "Nothing needed checking");

        const operation = "**/operations/models.check";
        await page.route(operation, (route) =>
            route.fulfill({ status: 400, json: { error: { code: "invalid_input", message: REFUSED } } }),
        );
        await page.click(BUTTON);
        await untilContains(page, alert, REFUSED);
        await untilButtonOffered(page);

        await page.unroute(operation);
        await page.route(operation, (route) => route.abort());
        await page.click(BUTTON);
        await untilContains(page, alert, "No daemon answered");
        await untilButtonOffered(page);

        await page.unroute(operation);
        await page.click(BUTTON);
        await untilContains(page, RESULT, "Nothing needed checking");
        assert.equal(await page.locator(alert).count(), 0);
    });
});

const DESK_ENTRY = "main .activity-entry";
const UNKNOWN_MODEL = "faux/not-there";

/** A daemon whose pi agent folder names an unknown model as the default, with no model configured for any role. */
async function startUnknownDefaultRig(): Promise<Rig> {
    const env = await createHermeticEnv();
    const settings = { defaultProvider: "faux", defaultModel: "not-there" };
    await writeFile(join(env.piAgentDir, "settings.json"), JSON.stringify(settings));
    const daemon = startDaemon({ hermetic: env, script: "echo", networkListener: true });
    await daemon.ready;
    return { daemon, port: await daemon.networkPort() };
}

describe("a message that waits for an unknown default model", () => {
    it("shows on the Front desk page with a notice naming the model, and no page shows the banner (AC-023.3)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startUnknownDefaultRig();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openPage(page, port, "#/desk");
        await untilCount(page, "main .desk .desk-send:not([disabled])", 1, { timeoutMs: WAIT_MS });

        await page.fill("main .desk textarea", "hello desk");
        await page.click("main .desk .desk-send");

        // The Front desk lists the newest entry first.
        await untilCount(page, DESK_ENTRY, 2, { timeoutMs: WAIT_MS });
        const [notice, message] = [page.locator(DESK_ENTRY).first(), page.locator(DESK_ENTRY).last()];
        assert.equal(await notice.getAttribute("data-kind"), "intern.notice");
        assert.ok(((await message.textContent()) ?? "").includes("hello desk"));
        const text = (await notice.textContent()) ?? "";
        assert.ok(text.includes(UNKNOWN_MODEL), text);
        assert.doesNotMatch(text, /no default model/i);
        for (const hash of PAGES) {
            await show(page, hash);
            await untilCount(page, `.sidebar a[aria-current="page"][href="${hash}"]`, 1, { timeoutMs: WAIT_MS });
            // The light says the worker's status, which the banner reads too, has reached the page.
            await untilCount(page, LIGHT, 1, { timeoutMs: WAIT_MS });
            assert.equal(await page.locator(".no-model-banner").count(), 0, hash);
        }
    });
});

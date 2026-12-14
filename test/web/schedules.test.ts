import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, freeLoopbackPort, startDaemon } from "../support/daemon_process.ts";
import { declareHelperRole, HELPER_ROLE } from "../support/helper_role.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { holdNextRead, refuseOperations, trackOperations } from "../support/hold_read.ts";
import { pastTimeText } from "../support/local_time_text.ts";
import { pageUntil } from "../support/page_wait.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";
import { startWebProxy } from "../support/web_proxy.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const TEST_TIMEOUT_MS = scaled(120_000);
const ENTRY = "nightly";
const TIME_ZONE = "Asia/Kolkata";
const REQUEST_TEXT = "Run nightly.";
const at = (day: number, hour: number, minute = 0): string => new Date(2026, 10, day, hour, minute, 0).toISOString();

type RunItem =
    | { kind: "run"; firedAt: string; job: { number: string } }
    | { kind: "skip"; skip: { reason: string; openRun: string; dueTime: string } };

const entryCard = `main .schedule[data-entry="${ENTRY}"]`;
const RUN_LINKS = `${entryCard} .schedule-run a`;
const CREATE_FORM = "main .schedule-create";
const BANNER = ".connection-banner";
const cardOf = (name: string) => `main .schedule[data-entry="${name}"]`;
const SKIPS = `${entryCard} .schedule-skip`;
const NEW_SCHEDULE = "main .schedule-new";
const editOf = (card: string) => `${card} .schedule-edit`;

/**
 * A daemon whose schedules run on the test clock, with the entry `nightly` due at 02:00 each day, and the team role
 * `helper`.
 */
async function startServer(): Promise<{ daemon: DaemonProcess; port: number }> {
    const env = await createHermeticEnv();
    await writeFile(
        join(env.configDir, "config.toml"),
        `[[schedule]]\nname = "${ENTRY}"\ncron = "0 2 * * *"\nrequest = "${REQUEST_TEXT}"\n`,
    );
    await declareHelperRole(env);
    const daemon = startDaemon({
        hermetic: env,
        script: "echo",
        turnEndRule: false,
        networkListener: true,
        scheduleClock: at(8, 1, 59),
    });
    await daemon.ready;
    return { daemon, port: await daemon.networkPort() };
}

const itemsOf = async (daemon: DaemonProcess, name = ENTRY): Promise<RunItem[]> =>
    ((await daemon.invoke("schedules.runs", { name })) as { items: RunItem[] }).items;

/** Finds the run by its kind: the order of items across UTC offsets is not what these tests check (B-034). */
const runNumberOf = async (daemon: DaemonProcess, name = ENTRY): Promise<string | undefined> => {
    const run = (await itemsOf(daemon, name)).find((item) => item.kind === "run");
    return run?.kind === "run" ? run.job.number : undefined;
};

async function untilRun(daemon: DaemonProcess, name = ENTRY): Promise<string> {
    return until(
        "the entry to start a scheduled run",
        async () => {
            const number = await runNumberOf(daemon, name);
            if (number !== undefined) return number;
            return undefined;
        },
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
}

const setClock = (daemon: DaemonProcess, time: string) => daemon.invoke("test.setClock", { time });

describe("the Schedules page in chrome", () => {
    it("opens at its address, keeps it through a reload and lists the entry with its next due time", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(entryCard, { timeout: WAIT_MS });
        t.assert.notEqual(((await page.locator(`${entryCard} .schedule-next`).textContent()) ?? "").trim(), "");

        await page.reload();
        await page.waitForSelector(entryCard, { timeout: WAIT_MS });
        t.assert.equal(new URL(page.url()).hash, "#/schedules");
    });

    it("shows the entry's name as its main text and the cadence as secondary text (S-007 REQ-001, REQ-012)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(entryCard, { timeout: WAIT_MS });

        t.assert.equal(((await page.locator(`${entryCard} h3`).textContent()) ?? "").trim(), ENTRY);
        t.assert.match(
            (await page.locator(`${entryCard} .schedule-cadence`).textContent()) ?? "",
            /Every day at 02:00/,
        );
    });

    it("shows a scheduled run, linked to its Job page, when it starts without a reload", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(entryCard, { timeout: WAIT_MS });
        t.assert.equal(await page.locator(RUN_LINKS).count(), 0);
        const nextBefore = await page.locator(`${entryCard} .schedule-next`).textContent();

        await setClock(daemon, at(8, 2));
        const number = await untilRun(daemon);

        await page.waitForSelector(`${RUN_LINKS}[href="#/jobs/${number}"]`, { timeout: WAIT_MS });
        await pageUntil(
            page,
            `document.querySelector('${entryCard} .schedule-next')?.textContent !== ${JSON.stringify(nextBefore)}`,
        );
    });

    it("shows the next due time, a run and a skipped fire in the browser's time zone (S-006 AC-005.6)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await (await browser.newContext({ timezoneId: TIME_ZONE, locale: "en-US" })).newPage();
        await setClock(daemon, at(8, 2));
        const number = await untilRun(daemon);
        await setClock(daemon, at(9, 2));
        await until(
            "the entry to hold a skipped fire",
            async () => (await itemsOf(daemon)).some((item) => item.kind === "skip"),
            { timeoutMs: WAIT_MS, pollMs: POLL_MS },
        );
        const items = await itemsOf(daemon);
        const run = items.find((item) => item.kind === "run");
        const skip = items.find((item) => item.kind === "skip");
        assert.ok(run?.kind === "run" && skip?.kind === "skip" && number === run.job.number);
        const listed = (await daemon.invoke("schedules.list", {})) as {
            schedules: { name: string; nextDueTime: string }[];
        };
        const nextDueTime = listed.schedules.find((entry) => entry.name === ENTRY)?.nextDueTime;
        assert.ok(nextDueTime !== undefined);

        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(SKIPS, { timeout: WAIT_MS });

        const shown = (iso: string) => pastTimeText(iso, TIME_ZONE);
        t.assert.equal(
            ((await page.locator(`${entryCard} .schedule-next`).textContent()) ?? "").trim(),
            shown(nextDueTime),
        );
        assert.ok(
            ((await page.locator(`${entryCard} .schedule-run`).first().textContent()) ?? "").startsWith(
                `${shown(run.firedAt)} `,
            ),
        );
        assert.ok(
            ((await page.locator(SKIPS).first().textContent()) ?? "").startsWith(`${shown(skip.skip.dueTime)} skipped`),
        );
    });

    it("keeps the newer entries when an older read finishes last", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(entryCard, { timeout: WAIT_MS });
        const calls = trackOperations(page);
        const held = await holdNextRead(page, port, "schedules.list");

        await daemon.invoke("schedules.create", { name: "before", cron: "0 3 * * *", request: "Starts the read." });
        await held.isRead;
        await daemon.invoke("schedules.create", { name: "elsewhere", cron: "0 4 * * *", request: "Made meanwhile." });
        await page.waitForSelector(cardOf("elsewhere"), { timeout: WAIT_MS });
        held.release();
        await calls.settled();

        t.assert.equal(await page.locator(cardOf("elsewhere")).count(), 1);
    });

    it("keeps the newer entries when an older read is refused last", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(entryCard, { timeout: WAIT_MS });
        const calls = trackOperations(page);
        const held = await holdNextRead(page, port, "schedules.list", "The older read is refused.");

        await daemon.invoke("schedules.create", { name: "before", cron: "0 3 * * *", request: "Starts the read." });
        await held.isRead;
        await daemon.invoke("schedules.create", { name: "elsewhere", cron: "0 4 * * *", request: "Made meanwhile." });
        await page.waitForSelector(cardOf("elsewhere"), { timeout: WAIT_MS });
        held.release();
        await calls.settled();

        t.assert.equal(await page.locator("main .refusal").count(), 0);
        t.assert.equal(await page.locator(cardOf("elsewhere")).count(), 1);
    });

    it("keeps the refusal of a newer read when an older read succeeds last", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(entryCard, { timeout: WAIT_MS });
        const calls = trackOperations(page);
        const held = await holdNextRead(page, port, "schedules.list");

        await daemon.invoke("schedules.create", { name: "before", cron: "0 3 * * *", request: "Starts the read." });
        await held.isRead;
        const liftRefusal = await refuseOperations(page, "The newer read is refused.");
        await daemon.invoke("schedules.create", { name: "elsewhere", cron: "0 4 * * *", request: "Made meanwhile." });
        await page.waitForSelector("main .refusal", { timeout: WAIT_MS });
        await liftRefusal();
        held.release();
        await calls.settled();

        t.assert.equal(await page.locator("main .refusal").count(), 1);
    });

    it("shows a skipped fire with its reason and the open run's link when the next due time arrives", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await setClock(daemon, at(8, 2));
        const number = await untilRun(daemon);
        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(`${RUN_LINKS}[href="#/jobs/${number}"]`, { timeout: WAIT_MS });
        t.assert.equal(await page.locator(SKIPS).count(), 0);

        await setClock(daemon, at(9, 2));

        await page.waitForSelector(SKIPS, { timeout: WAIT_MS });
        const skip = (await itemsOf(daemon)).find((item) => item.kind === "skip");
        assert.ok(skip?.kind === "skip");
        t.assert.equal(await page.locator(`${SKIPS} .schedule-skip-reason`).textContent(), skip.skip.reason);
        t.assert.equal(await page.getAttribute(`${SKIPS} a`, "href"), `#/jobs/${number}`);

        const nextBefore = await page.locator(`${entryCard} .schedule-next`).textContent();
        await daemon.invoke("schedules.change", { name: ENTRY, cron: "0 5 * * *" });
        await pageUntil(
            page,
            `document.querySelector('${entryCard} .schedule-next')?.textContent !== ${JSON.stringify(nextBefore)}`,
        );
        t.assert.equal(await page.locator(SKIPS).count(), 1);
    });

    it("updates the list without a reload when an entry is added, changed and removed", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(entryCard, { timeout: WAIT_MS });
        const added = 'main .schedule[data-entry="weekly"]';

        await daemon.invoke("schedules.create", { name: "weekly", cron: "0 3 * * *", request: "Run weekly." });
        await page.waitForSelector(added, { timeout: WAIT_MS });
        const nextBefore = await page.locator(`${added} .schedule-next`).textContent();

        await daemon.invoke("schedules.change", { name: "weekly", cron: "0 5 * * *" });
        await pageUntil(
            page,
            `document.querySelector('${added} .schedule-next')?.textContent !== ${JSON.stringify(nextBefore)}`,
        );

        await daemon.invoke("schedules.remove", { name: "weekly" });
        await pageUntil(page, `document.querySelector('${added}') === null`);
        t.assert.equal(await page.locator(entryCard).count(), 1);
    });

    it("adds, runs, changes and removes an entry, each shown on a second browser's page", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        const watcher = await launchBrowser(t, "chrome");
        if (browser === undefined || watcher === undefined) return;
        const page = await browser.newPage();
        const other = await watcher.newPage();
        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await other.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(entryCard, { timeout: WAIT_MS });
        await other.waitForSelector(entryCard, { timeout: WAIT_MS });
        const added = cardOf("weekly");

        await page.click(NEW_SCHEDULE);
        await page.fill(`${CREATE_FORM} input[name="name"]`, "weekly");
        await page.fill(`${CREATE_FORM} input[name="cron"]`, "0 3 * * *");
        await page.fill(`${CREATE_FORM} textarea[name="request"]`, "Run weekly.");
        await page.click(`${CREATE_FORM} .schedule-create-submit`);
        await page.waitForSelector(added, { timeout: WAIT_MS });
        await other.waitForSelector(added, { timeout: WAIT_MS });
        const nextBefore = await other.locator(`${added} .schedule-next`).textContent();

        await page.click(`${added} .schedule-run-now`);
        const number = await untilRun(daemon, "weekly");
        for (const each of [page, other]) {
            await each.waitForSelector(`${added} .schedule-run a[href="#/jobs/${number}"]`, { timeout: WAIT_MS });
        }

        await page.click(editOf(added));
        await page.fill(`${added} input[name="cron"]`, "0 5 * * *");
        await page.click(`${added} .schedule-save`);
        await pageUntil(
            other,
            `document.querySelector('${added} .schedule-next')?.textContent !== ${JSON.stringify(nextBefore)}`,
        );

        await page.click(`${added} .schedule-remove`);
        await page.click(`${added} .schedule-remove-confirm`);
        for (const each of [page, other]) await pageUntil(each, `document.querySelector('${added}') === null`);
        t.assert.equal(await page.locator(entryCard).count(), 1);
    });

    it("keeps what a team member typed in an entry's form when a reread changes only its latest run", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(entryCard, { timeout: WAIT_MS });
        await page.click(`${entryCard} .schedule-run-now`);
        const number = await untilRun(daemon);
        await page.waitForSelector(`${RUN_LINKS}[href="#/jobs/${number}"]`, { timeout: WAIT_MS });
        const cron = `${entryCard} input[name="cron"]`;
        await page.click(editOf(entryCard));
        await page.fill(cron, "0 5 * * *");

        await daemon.invoke("jobs.cancel", { job: number, justification: "Ends the run the form is open beside." });
        // This entry's read starts after the cancellation, so the card appearing shows that a read saw the changed run.
        await daemon.invoke("schedules.create", { name: "after", cron: "0 3 * * *", request: "Follows the cancel." });
        await page.waitForSelector(cardOf("after"), { timeout: WAIT_MS });

        t.assert.equal(await page.inputValue(cron), "0 5 * * *");
        await page.click(`${entryCard} .schedule-save`);
        await until(
            "the service to hold the typed cron",
            async () => {
                const listed = (await daemon.invoke("schedules.list", {})) as {
                    schedules: { name: string; cron: string }[];
                };
                return listed.schedules.find((entry) => entry.name === ENTRY)?.cron === "0 5 * * *" ? true : undefined;
            },
            { timeoutMs: WAIT_MS, pollMs: POLL_MS },
        );
    });

    it("shows the service's reason when it refuses a new entry or a change, and keeps the entry as it was", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(entryCard, { timeout: WAIT_MS });

        await page.click(NEW_SCHEDULE);
        await page.fill(`${CREATE_FORM} input[name="name"]`, "broken");
        await page.fill(`${CREATE_FORM} input[name="cron"]`, "not a cron");
        await page.fill(`${CREATE_FORM} textarea[name="request"]`, "Never runs.");
        await page.click(`${CREATE_FORM} .schedule-create-submit`);
        await page.waitForSelector(`${CREATE_FORM} .refusal`, { timeout: WAIT_MS });
        t.assert.notEqual(((await page.locator(`${CREATE_FORM} .refusal`).textContent()) ?? "").trim(), "");
        t.assert.equal(await page.inputValue(`${CREATE_FORM} input[name="cron"]`), "not a cron");

        await page.click(editOf(entryCard));
        await page.fill(`${entryCard} input[name="cron"]`, "also not a cron");
        await page.click(`${entryCard} .schedule-save`);
        await page.waitForSelector(`${entryCard} .refusal`, { timeout: WAIT_MS });
        const listed = (await daemon.invoke("schedules.list", {})) as { schedules: { name: string; cron: string }[] };
        t.assert.deepEqual(
            listed.schedules.map((entry) => [entry.name, entry.cron]),
            [[ENTRY, "0 2 * * *"]],
        );
    });

    it("clears an optional value when the form is saved with it unset", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        await daemon.invoke("schedules.create", {
            name: "seated",
            cron: "0 3 * * *",
            request: "Go.",
            role: HELPER_ROLE,
        });
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/schedules"));
        const card = cardOf("seated");
        await page.click(editOf(card));
        await pageUntil(page, `document.querySelector('${card} select[name="role"]')?.value === "${HELPER_ROLE}"`);

        await page.selectOption(`${card} select[name="role"]`, "");
        await page.click(`${card} .schedule-save`);

        await until(
            "the role to be cleared",
            async () => {
                const { schedule } = (await daemon.invoke("schedules.get", { name: "seated" })) as {
                    schedule: { role?: string };
                };
                return schedule.role === undefined;
            },
            { timeoutMs: WAIT_MS, pollMs: POLL_MS },
        );
    });
});

describe("removing a schedule entry in chrome", () => {
    it("asks once before it removes an entry, and keeps the entry when the team member keeps it", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        let removeCalls = 0;
        page.on("request", (request) => {
            if (request.url().endsWith("/operations/schedules.remove")) removeCalls++;
        });
        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(entryCard, { timeout: WAIT_MS });
        const question = `${entryCard} dialog.schedule-remove-dialog`;

        await page.click(`${entryCard} .schedule-remove`);
        await page.waitForSelector(`${question}[open]`, { timeout: WAIT_MS });
        await page.click(`${question} .schedule-remove-keep`);
        await pageUntil(page, `document.querySelector('${question}[open]') === null`);
        await page.click(`${entryCard} .schedule-remove`);
        await page.click(`${question} .schedule-remove-confirm`);
        await pageUntil(page, `document.querySelector('${entryCard}') === null`);

        // Only the confirmed Remove reached the service: the first Remove and Keep it called nothing.
        t.assert.equal(removeCalls, 1);
        const listed = (await daemon.invoke("schedules.list", {})) as { schedules: unknown[] };
        t.assert.deepEqual(listed.schedules, []);
    });
});

describe("the Skills panel of a schedule entry in chrome", () => {
    type Listing = { skills: { name: string; enabled: boolean }[] };
    const enabledSet = async (daemon: DaemonProcess, role: string): Promise<Map<string, boolean>> =>
        new Map(
            ((await daemon.invoke("skills.list", { role })) as Listing).skills.map((skill) => [
                skill.name,
                skill.enabled,
            ]),
        );

    /** A skill bob has enabled and `helper` has not, so that the two roles' panels differ. */
    async function skillOnlyBobHas(daemon: DaemonProcess): Promise<string> {
        const helper = await enabledSet(daemon, HELPER_ROLE);
        const bob = await enabledSet(daemon, "bob");
        const name = [...bob].find(([skill, isEnabled]) => isEnabled && helper.get(skill) === false)?.[0];
        if (name === undefined) throw new Error("bob has no enabled skill that helper has disabled");
        return name;
    }

    const boxOf = (page: Page, entry: string, skill: string) =>
        page.locator(`${cardOf(entry)} .entry-skills .skill-row[data-skill="${skill}"] input[type=checkbox]`);

    it("shows the skills of the role the entry names", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        await daemon.invoke("schedules.create", {
            name: "seated",
            cron: "0 3 * * *",
            request: "Go.",
            role: HELPER_ROLE,
        });
        const skill = await skillOnlyBobHas(daemon);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(cardOf("seated"), { timeout: WAIT_MS });

        await page.click(`${cardOf("seated")} .entry-skills > summary`);

        await boxOf(page, "seated", skill).waitFor({ timeout: WAIT_MS });
        t.assert.equal(await boxOf(page, "seated", skill).isChecked(), false);
    });

    it("shows bob's skills when the entry names no role", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        const skill = await skillOnlyBobHas(daemon);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(entryCard, { timeout: WAIT_MS });

        await page.click(`${entryCard} .entry-skills > summary`);

        await boxOf(page, ENTRY, skill).waitFor({ timeout: WAIT_MS });
        t.assert.equal(await boxOf(page, ENTRY, skill).isChecked(), true);
    });
});

describe("a scheduled run's Job page in chrome", () => {
    const ORIGIN = 'main [data-field="origin"] .job-value';

    it("shows the entry and the fire time of a run started by a fire", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await (await browser.newContext({ timezoneId: TIME_ZONE, locale: "en-US" })).newPage();
        await setClock(daemon, at(8, 2));
        const number = await untilRun(daemon);

        await page.goto(pageUrl(port, `/ui/#/jobs/${number}`));
        await page.waitForSelector(ORIGIN, { timeout: WAIT_MS });

        const text = (await page.locator(ORIGIN).textContent()) ?? "";
        t.assert.match(text, new RegExp(`${ENTRY}`));
        t.assert.match(text, new RegExp(`fire time ${pastTimeText(at(8, 2), TIME_ZONE)}`));
        t.assert.doesNotMatch(text, /\d{4}-\d{2}-\d{2}T/);
        t.assert.doesNotMatch(text, /on demand/);
    });

    it("also shows on demand with its way in for a run started from a browser", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(entryCard, { timeout: WAIT_MS });
        await page.click(`${entryCard} .schedule-run-now`);
        const number = await untilRun(daemon);

        await page.goto(pageUrl(port, `/ui/#/jobs/${number}`));
        await page.waitForSelector(ORIGIN, { timeout: WAIT_MS });

        const text = (await page.locator(ORIGIN).textContent()) ?? "";
        t.assert.match(text, new RegExp(ENTRY));
        t.assert.match(text, /on demand by web interface from /);
    });
});

describe("the Schedules page when the connection is lost, in chrome", () => {
    it("disables its actions and keeps typed text, then loads fresh data when the service returns", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const env = await createHermeticEnv();
        await writeFile(
            join(env.configDir, "config.toml"),
            `[[schedule]]\nname = "${ENTRY}"\ncron = "0 2 * * *"\nrequest = "${REQUEST_TEXT}"\n`,
        );
        const port = await freeLoopbackPort();
        const start = async (): Promise<DaemonProcess> => {
            const daemon = startDaemon({
                hermetic: env,
                script: "echo",
                turnEndRule: false,
                networkListener: true,
                fixedPort: port,
                scheduleClock: at(8, 1, 59),
            });
            await daemon.ready;
            return daemon;
        };
        const first = await start();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/schedules"));
        await page.waitForSelector(entryCard, { timeout: WAIT_MS });
        await page.click(NEW_SCHEDULE);
        await page.click(editOf(entryCard));
        await page.fill(`${CREATE_FORM} input[name="name"]`, "typed-name");
        const actions = [
            `${CREATE_FORM} .schedule-create-submit`,
            `${entryCard} .schedule-save`,
            `${entryCard} .schedule-run-now`,
            `${entryCard} .schedule-remove`,
        ];

        first.kill9();
        await first.exited;

        await pageUntil(page, `document.querySelector(${JSON.stringify(BANNER)}) !== null`);
        for (const selector of actions) t.assert.equal(await page.locator(selector).isDisabled(), true, selector);
        t.assert.equal(await page.inputValue(`${CREATE_FORM} input[name="name"]`), "typed-name");

        const second = await start();
        await second.invoke("schedules.create", { name: "while-away", cron: "0 4 * * *", request: "Back." });
        await pageUntil(page, `document.querySelector(${JSON.stringify(BANNER)}) === null`);
        await page.waitForSelector(cardOf("while-away"), { timeout: WAIT_MS });
        for (const selector of actions) t.assert.equal(await page.locator(selector).isDisabled(), false, selector);
        t.assert.equal(await page.inputValue(`${CREATE_FORM} input[name="name"]`), "typed-name");
    });

    it("shows the entries once the service answers again after the first read was unavailable (B-085, S-006 REQ-014)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer();
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();

        proxy.forceUnavailable("schedules.list");
        await page.goto(pageUrl(port, "/ui/#/schedules"));

        await page.waitForSelector(entryCard, { timeout: WAIT_MS });
    });
});

import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { composeMessage } from "../../src/mail/mime.ts";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { TEST_CA_FILE } from "../support/fake_mail_server.ts";
import { createFakeSignInProviders } from "../support/fake_sign_in_provider.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { startMailRig } from "../support/mail_rig.ts";
import {
    deskFormPages,
    jobFormPages,
    mailFormPages,
    reminderFormPages,
    reminderPages,
    roleFormPages,
    scheduleFormPages,
    startRemindersWorld,
} from "../support/opened_forms.ts";
import { pageUntil, untilFocused } from "../support/page_wait.ts";
import { themeColor, themeFont } from "../support/theme.ts";
import { scaled } from "../support/time_scale.ts";
import { until, within } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(120_000);
const MOST_TABS = 60;
const BANNER = ".connection-banner";
const REFUSAL = "main .job-actions .refusal";
const AXE_FILE = createRequire(import.meta.url).resolve("axe-core/axe.min.js");

type Job = { id: string; number: string };
type Violation = { id: string; nodes: { target: unknown; failureSummary?: string }[] };
type AxeResult = { violations: Violation[] };

async function startBlockedJob(): Promise<{ daemon: DaemonProcess; port: number; job: Job }> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({
        hermetic: env,
        script: "block-with-reason",
        turnEndRule: true,
        networkListener: true,
    });
    await daemon.ready;
    const job = (await daemon.invoke("jobs.create", { text: "which colour" })) as Job;
    await daemon.invoke("schedules.create", { name: "weekly", cron: "0 3 * * *", request: "Run the weekly review." });
    return { daemon, port: await daemon.networkPort(), job };
}

/** A page of the web interface: where it is, and the element that shows it has drawn. */
type PageToOpen = { name: string; path: string; ready: string; open?: (page: Page) => Promise<void> };

/** Opens the Skills panel inside `scope`, then the editor of its first instruction file. */
async function openPanelAndEditor(page: Page, scope: string, panel: string): Promise<void> {
    await page.locator(`${scope} ${panel} > summary`).first().click({ timeout: WAIT_MS });
    await page.locator(`${scope} ${panel} .skill-row`).first().waitFor({ timeout: WAIT_MS });
    await page.locator(`${scope} ${panel} .instruction-row .file-open`).first().click({ timeout: WAIT_MS });
    await page.locator(`${scope} ${panel} .file-editor .file-view`).waitFor({ timeout: WAIT_MS });
}

/** Opens the Skills panel of a role's page and its first file, drawn to read. */
const openRoleEditor = (page: Page) => openPanelAndEditor(page, "main .role", ".role-skills");

/** Opens the common prompt on the Roles page and presses Edit, so its text box shows. */
async function openCommonPromptEditing(page: Page): Promise<void> {
    await page.locator("main .skills-instructions .common-prompt .file-open").click({ timeout: WAIT_MS });
    await page.locator("main .skills-instructions .common-prompt .file-edit").click({ timeout: WAIT_MS });
    await page.locator("main .skills-instructions .file-editor textarea").waitFor({ timeout: WAIT_MS });
}

/** Opens the first instruction file of the lead's Skills panel, which is open in the Job page's side column. */
async function openJobEditors(page: Page): Promise<void> {
    await page.locator("main .job-skills .skill-row").first().waitFor({ timeout: WAIT_MS });
    await page.locator("main .job-skills .instruction-row .file-open").first().click({ timeout: WAIT_MS });
    await page.locator("main .job-skills .file-editor .file-view").waitFor({ timeout: WAIT_MS });
}

const pagesToOpen = (job: Job): PageToOpen[] => [
    { name: "Board", path: "/ui/#/", ready: "main .board-column .card" },
    { name: "Job", path: `/ui/#/jobs/${job.number}`, ready: 'main .job-field[data-field="blocked-reason"]' },
    { name: "Front desk", path: "/ui/#/desk", ready: "main .activity-chat" },
    { name: "Roles", path: "/ui/#/roles", ready: "main .role-card" },
    { name: "Role", path: "/ui/#/roles/bob", ready: "main .role" },
    { name: "Workspaces", path: "/ui/#/workspaces", ready: "main .workspace-register" },
    { name: "Models on an external folder", path: "/ui/#/models", ready: "main .models .models-folder" },
    { name: "Status", path: "/ui/#/status", ready: "main .status" },
    { name: "Usage report", path: "/ui/#/usage", ready: "main .usage-row" },
    { name: "Schedules", path: "/ui/#/schedules", ready: "main .schedule" },
    {
        name: "Role with the Skills panel and a file open",
        path: "/ui/#/roles/bob",
        ready: "main .role",
        open: openRoleEditor,
    },
    {
        name: "Roles with the common prompt being edited",
        path: "/ui/#/roles",
        ready: "main .role-card",
        open: openCommonPromptEditing,
    },
    {
        name: "Job with the Skills panel and the editor open",
        path: `/ui/#/jobs/${job.number}`,
        ready: "main details.activity",
        open: openJobEditors,
    },
    ...roleFormPages("bob"),
    ...deskFormPages(),
    ...jobFormPages(job.number),
    ...scheduleFormPages(),
];

/** A daemon on The Intern's own pi agent folder with a signed-in fake provider, so the Models page offers its actions. */
async function startOwnFolder(): Promise<number> {
    const env = await createHermeticEnv();
    const fake = createFakeSignInProviders();
    const folder = join(env.stateDir, "pi-agent");
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, "auth.json"), JSON.stringify({ [fake.ids.apiKey]: { type: "api_key", key: "k" } }), {
        mode: 0o600,
    });
    const daemon = startDaemon({
        hermetic: env,
        turnEndRule: false,
        networkListener: true,
        signInProviders: true,
        ownPiAgentFolder: true,
    });
    await daemon.ready;
    return daemon.networkPort();
}

/** Presses Change, so the default model's form shows. */
const openDefaultModelForm = (page: Page) => page.locator("main .models .models-change").click({ timeout: WAIT_MS });

const MAIL_ACCOUNT = { name: "work", address: "work@example.test", password: "work-secret" };
const MAIL_CLOCK = "2026-03-02T09:00:00.000Z";
const STOP_TIMEOUT_MS = scaled(20_000);
const POLL_MS = 100;

/**
 * A daemon with a network listener, an owned mail account that is ready and one job that came by email with an
 * attachment. The rig's own daemon has no listener, so another takes its directories, as `mail_page` does.
 */
async function startMailJob(): Promise<{ port: number; job: Job }> {
    const rig = await startMailRig({ accounts: [MAIL_ACCOUNT], clockStart: new Date(MAIL_CLOCK) });
    const first = rig.process();
    first.signal("SIGTERM");
    await within(first.exited, STOP_TIMEOUT_MS, "the rig's daemon to stop").catch(() => undefined);
    const daemon = startDaemon({
        hermetic: { ...rig.env, env: { ...rig.env.env, NODE_EXTRA_CA_CERTS: TEST_CA_FILE } },
        mailClock: MAIL_CLOCK,
        oauthEndpoints: rig.oauth.endpoints,
        networkListener: true,
    });
    await daemon.ready;
    await until(
        "intake to watch the inbox",
        async () => (daemon.stderr().includes("mail intake watching") ? true : undefined),
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
    const sent = await composeMessage({
        from: "ann@example.test",
        to: [MAIL_ACCOUNT.address],
        subject: "Files for you",
        text: "please look",
        attachments: [{ filename: "report.pdf", contentType: "application/pdf", content: Buffer.alloc(1024, 7) }],
    });
    rig.deliver(MAIL_ACCOUNT.address, sent.raw);
    const job = await until(
        "the job of the email",
        async () => {
            const { jobs } = (await daemon.invoke("jobs.list", {})) as { jobs: Job[] };
            return jobs[0];
        },
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
    return { port: await daemon.networkPort(), job };
}

const mailPagesToOpen = (job: Job): PageToOpen[] => [
    { name: "Mail", path: "/ui/#/mail", ready: "main .mail-account" },
    { name: "Job that came by email", path: `/ui/#/jobs/${job.number}`, ready: "main .job-email" },
    ...mailFormPages(MAIL_ACCOUNT.name),
];

/** The contrast violations axe-core finds on the page as drawn now. */
async function contrastViolations(page: Page): Promise<string[]> {
    await page.addScriptTag({ path: AXE_FILE });
    const result = (await page.evaluate(() =>
        (globalThis as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<unknown> } }).axe.run(document, {
            runOnly: { type: "rule", values: ["color-contrast"] },
        }),
    )) as AxeResult;
    return result.violations.flatMap((violation) =>
        violation.nodes.map((node) => `${violation.id} ${JSON.stringify(node.target)}: ${node.failureSummary ?? ""}`),
    );
}

/** The contrast violations of each page, with the page's name. */
async function contrastFound(page: Page, port: number, targets: PageToOpen[]): Promise<string[]> {
    const found: string[] = [];
    for (const target of targets) {
        await page.goto(pageUrl(port, target.path));
        await page.waitForSelector(target.ready, { timeout: WAIT_MS });
        await target.open?.(page);
        await page.evaluate(() => document.fonts.ready);
        found.push(...(await contrastViolations(page)).map((line) => `${target.name}: ${line}`));
    }
    return found;
}

/** What the focused element looks like: a drawn outline, or none. */
const focusedOutline = (page: Page) =>
    page.evaluate(() => {
        const element = document.activeElement;
        if (element === null || element === document.body) return "nothing is focused";
        const style = getComputedStyle(element);
        const drawn = style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0;
        return drawn ? "visible" : `no outline on ${element.tagName.toLowerCase()}`;
    });

/** Presses `key` until the element matching `selector` has focus, and lists each stop where the focus was not visible. */
async function pressUntilFocused(page: Page, key: "Tab" | "Shift+Tab", selector: string): Promise<string[]> {
    const faults: string[] = [];
    for (let presses = 0; presses < MOST_TABS; presses++) {
        await page.keyboard.press(key);
        const outline = await focusedOutline(page);
        if (outline !== "visible") faults.push(outline);
        if (await page.evaluate((css) => document.activeElement?.matches(css) === true, selector)) return faults;
    }
    throw new Error(`${key} did not reach ${selector} within ${MOST_TABS} presses`);
}

const tabTo = (page: Page, selector: string) => pressUntilFocused(page, "Tab", selector);
const tabBackTo = (page: Page, selector: string) => pressUntilFocused(page, "Shift+Tab", selector);

describe("contrast and keyboard use in chrome", () => {
    it("reaches 4.5:1 on the Reminders page, its question and the card (S-006 REQ-020)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const port = await startRemindersWorld();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        t.assert.deepEqual(await contrastFound(page, port, [...reminderPages(), ...reminderFormPages()]), []);
    });

    it("reaches 4.5:1 on every page", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { port, job } = await startBlockedJob();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        t.assert.deepEqual(await contrastFound(page, port, pagesToOpen(job)), []);
    });

    it("draws every link of a page in a brand colour, underlined unless it is a card or a button", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port, job } = await startBlockedJob();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        const strays: string[] = [];
        let colours: { light: string; dark: string; muted: string } | undefined;

        for (const target of pagesToOpen(job).filter((one) => one.open === undefined)) {
            await page.goto(pageUrl(port, target.path));
            await page.waitForSelector(target.ready, { timeout: WAIT_MS });
            // The Front desk shows the Blocked jobs in its side panel instead of the banner.
            await pageUntil(page, () => document.querySelector("main :is(.needs-me, .desk-needs) a") !== null);
            colours ??= {
                light: await themeColor(page, "--color-light"),
                dark: await themeColor(page, "--color-dark"),
                muted: await themeColor(page, "--color-text-muted"),
            };
            const links = await page.evaluate(() =>
                [...document.querySelectorAll("a")]
                    .filter((a) => a.closest(".sidebar") === null)
                    .map((a) => ({
                        text: (a.textContent ?? "").slice(0, 30),
                        isCard: a.matches(".role-card, .board-card-title, .board-tile, .desk-needs-job"),
                        isButton: a.classList.contains("needs-open"),
                        color: getComputedStyle(a).color,
                        decoration: getComputedStyle(a).textDecorationLine,
                    })),
            );
            for (const link of links) {
                // A link drawn as a dark button has the theme's light text, as a button has.
                const isBrandColour = link.isButton
                    ? link.color === colours.light
                    : link.color === colours.dark || link.color === colours.muted;
                const isPlain = !link.isCard && !link.isButton;
                if (!isBrandColour || (isPlain && link.decoration !== "underline")) {
                    strays.push(`${target.name}: "${link.text}" is ${link.color}, ${link.decoration}`);
                }
            }
        }

        t.assert.deepEqual(strays, []);
    });

    it("reaches 4.5:1 on the Models page of the own folder, with the default model's form open", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const port = await startOwnFolder();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        const own = {
            name: "Models",
            path: "/ui/#/models",
            ready: "main .models .models-change",
            open: openDefaultModelForm,
        };

        t.assert.deepEqual(await contrastFound(page, port, [own]), []);
    });

    it("reaches each control of the Models page of the own folder with the keyboard alone, the focus visible", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const port = await startOwnFolder();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/models"));
        await page.waitForSelector("main .models .models-change", { timeout: WAIT_MS });
        const faults: string[] = [];

        faults.push(...(await tabTo(page, "main .models .models-change")));
        await page.keyboard.press("Enter");
        faults.push(...(await tabTo(page, 'main .models select[name="model"]')));
        faults.push(...(await tabTo(page, 'main .models select[name="thinkingLevel"]')));
        faults.push(...(await tabTo(page, 'main .models .models-change-form [type="submit"]')));
        faults.push(...(await tabTo(page, "main .models .models-signout")));
        faults.push(...(await tabTo(page, "main .models .models-search")));
        faults.push(...(await tabTo(page, "main .models .models-signin")));

        t.assert.deepEqual(faults, []);
    });

    it("reaches 4.5:1 on the Mail page and a job that came by email", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { port, job } = await startMailJob();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        t.assert.deepEqual(await contrastFound(page, port, mailPagesToOpen(job)), []);
    });

    it("reaches each control of the Mail page with the keyboard alone, the focus visible throughout", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startMailJob();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/mail"));
        await page.waitForSelector("main .mail-account", { timeout: WAIT_MS });
        const faults: string[] = [];

        // The list: the way to the add sequence, each account's row and the notice settings.
        faults.push(...(await tabTo(page, "main .mail-add")));
        faults.push(...(await tabTo(page, "main a.mail-account")));
        faults.push(...(await tabTo(page, "main .mail-notice-change")));
        await page.keyboard.press("Enter");
        faults.push(...(await tabTo(page, "main .mail-notice-save")));

        // The account's page: its tabs, then the controls of the tab shown. A new document starts the walk at its top.
        await page.goto(pageUrl(port, `/ui/#/mail/${MAIL_ACCOUNT.name}/triage`));
        await page.reload();
        await page.waitForSelector("main .mail-category", { timeout: WAIT_MS });
        faults.push(...(await tabTo(page, "main #tab-triage")));
        faults.push(...(await tabTo(page, "main .mail-triage-settings select")));
        faults.push(...(await tabTo(page, "main .mail-instructions textarea")));
        faults.push(...(await tabTo(page, "main .mail-category-edit")));
        await page.keyboard.press("Enter");
        faults.push(...(await tabTo(page, "main .mail-category-form input[name='folder']")));
        faults.push(...(await tabTo(page, "main .mail-category-add")));
        faults.push(...(await tabBackTo(page, "main #tab-triage")));
        // An arrow key shows the next tab through the page's address, so the walk waits until the tab is shown.
        await page.keyboard.press("ArrowRight");
        await page.waitForSelector("main #tab-senders[aria-selected='true']", { timeout: WAIT_MS });
        faults.push(...(await tabTo(page, "main .mail-entries[data-list='trusted'] .mail-entry-submit")));
        faults.push(...(await tabBackTo(page, "main #tab-senders")));
        await page.keyboard.press("End");
        await page.waitForSelector("main #tab-connection[aria-selected='true']", { timeout: WAIT_MS });
        faults.push(...(await tabTo(page, "main .mail-connection .mail-edit")));
        await page.keyboard.press("Enter");
        // Change hands the focus to the form's first field; Save follows the fields.
        await page.waitForFunction(() => document.activeElement?.closest(".mail-account-form") != null, null, {
            timeout: WAIT_MS,
        });
        faults.push(...(await tabTo(page, "main .mail-connection .mail-save")));
        faults.push(...(await tabTo(page, "main .mail-remove")));

        // The add sequence, step by step.
        await page.goto(pageUrl(port, "/ui/#/mail/new"));
        await page.reload();
        await page.waitForSelector("main .mail-kind-choice", { timeout: WAIT_MS });
        // Each step hands the focus to its first control, in a late effect: the walk goes on from there.
        const stepFocus = (first: string) => untilFocused(page, first, { timeoutMs: WAIT_MS });
        faults.push(...(await tabTo(page, "main .mail-kind-choice")));
        await page.keyboard.press("Enter");
        await stepFocus(".mail-create input[name='provider']");
        faults.push(...(await tabTo(page, "main .mail-create input[name='imapHost']")));
        faults.push(...(await tabTo(page, "main .mail-add-next")));
        await page.keyboard.press("Enter");
        await stepFocus(".mail-create select[name='auth']");
        faults.push(...(await tabTo(page, "main .mail-add-next")));
        await page.keyboard.press("Enter");
        await stepFocus(".mail-create .mail-add-back");
        faults.push(...(await tabTo(page, "main .mail-create-submit")));
        faults.push(...(await tabTo(page, "main .mail-add-cancel")));

        t.assert.deepEqual(faults, []);
    });

    it("reaches 4.5:1 on the connection banner, drawn in the theme's dark colour on its danger colour", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startBlockedJob();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/"));
        await page.waitForSelector("main .board-column .card", { timeout: WAIT_MS });

        daemon.kill9();
        await page.waitForSelector(BANNER, { timeout: WAIT_MS });
        await page.evaluate(() => document.fonts.ready);

        const drawn = await page.locator(BANNER).evaluate((el) => ({
            background: getComputedStyle(el).backgroundColor,
            color: getComputedStyle(el).color,
        }));
        t.assert.deepEqual(drawn, {
            background: await themeColor(page, "--color-danger"),
            color: await themeColor(page, "--color-dark"),
        });
        t.assert.deepEqual(await contrastViolations(page), []);
    });

    it("reaches 4.5:1 on the error box of a refused cancel", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { port, job } = await startBlockedJob();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, `/ui/#/jobs/${job.number}`));
        await page.waitForSelector("main .job-actions .job-cancel", { timeout: WAIT_MS });

        await page.click("main .job-actions .job-cancel");
        await page.getByRole("dialog").getByRole("button", { name: "Cancel job", exact: true }).click();
        await page.waitForSelector(REFUSAL, { timeout: WAIT_MS });
        await page.evaluate(() => document.fonts.ready);

        t.assert.deepEqual(await contrastViolations(page), []);
    });

    it("draws the agent names of the activity sections in the theme's display font", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port, job } = await startBlockedJob();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, `/ui/#/jobs/${job.number}`));
        await page.waitForSelector("main details.activity > summary", { timeout: WAIT_MS });

        const families = await page
            .locator("main details.activity > summary")
            .evaluateAll((names) => names.map((name) => getComputedStyle(name).fontFamily));

        const display = await themeFont(page, "--font-display");
        t.assert.notEqual(display, "");
        t.assert.notEqual(families.length, 0);
        t.assert.deepEqual(
            families.filter((family) => !family.startsWith(display)),
            [],
        );
    });

    it("draws the Status page's verdict in the theme's body font at 600, like its section headings (S-006 REQ-016)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startBlockedJob();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/status"));
        await page.waitForSelector("main .status-verdict", { timeout: WAIT_MS });
        await pageUntil(page, () => document.fonts.status === "loaded");

        const fonts = await page.locator("main h3").evaluateAll((headings) =>
            headings.map((heading) => ({
                text: heading.textContent?.trim(),
                family: getComputedStyle(heading).fontFamily,
                weight: getComputedStyle(heading).fontWeight,
            })),
        );

        const body = await themeFont(page, "--font-body");
        t.assert.notEqual(body, "");
        t.assert.notEqual(fonts.length, 0);
        t.assert.deepEqual(
            fonts.filter((font) => !font.family.startsWith(body) || font.weight !== "600"),
            [],
        );
    });

    it("draws the Mail account headings in the theme's body font at 600, like the page's other section headings (S-006 REQ-016)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startMailJob();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/mail"));
        await page.waitForSelector("main .mail-account-heading h3", { timeout: WAIT_MS });
        await pageUntil(page, () => document.fonts.status === "loaded");

        const fonts = await page.locator("main h3").evaluateAll((headings) =>
            headings.map((heading) => ({
                text: heading.textContent?.trim(),
                family: getComputedStyle(heading).fontFamily,
                weight: getComputedStyle(heading).fontWeight,
            })),
        );

        const body = await themeFont(page, "--font-body");
        t.assert.notEqual(body, "");
        t.assert.notEqual(fonts.length, 0);
        t.assert.deepEqual(
            fonts.filter((font) => !font.family.startsWith(body) || font.weight !== "600"),
            [],
        );
    });

    it("opens a Blocked job, answers it and goes back with the keyboard alone, the focus visible throughout", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, job } = await startBlockedJob();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.goto(pageUrl(port, "/ui/#/"));
        await page.waitForSelector("main .board-column .card", { timeout: WAIT_MS });
        const faults: string[] = [];

        faults.push(...(await tabTo(page, `main .card a[href='#/jobs/${job.number}']`)));
        await page.keyboard.press("Enter");
        await page.waitForSelector("main .answer textarea", { timeout: WAIT_MS });
        faults.push(...(await tabTo(page, "main .answer textarea")));
        await page.keyboard.type("blue");
        faults.push(...(await tabTo(page, "main .answer button")));
        await page.keyboard.press("Enter");
        await page.waitForFunction(
            () =>
                document.querySelector('main .job-field[data-field="status"] .job-value')?.textContent ===
                "In progress",
            undefined,
            { timeout: WAIT_MS },
        );
        faults.push(...(await tabBackTo(page, ".sidebar a[href='#/']")));
        await page.keyboard.press("Enter");
        await page.waitForSelector("main .board-column .card", { timeout: WAIT_MS });

        t.assert.deepEqual(faults, []);
        t.assert.match(page.url(), /#\/$/);
        daemon.releaseRuns();
    });
});

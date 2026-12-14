import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { DEFAULT_SHIPPED_ROOT, shippedFileStates } from "../../src/skills/internal_folder.ts";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { holdNextRead } from "../support/hold_read.ts";
import { pageUntil } from "../support/page_wait.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";
import { startWebProxy } from "../support/web_proxy.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const TEST_TIMEOUT_MS = scaled(120_000);
const NOTE = "main .roles-note";
const CREATE_FORM = "main .role-create";
const CHANGE_PATH = "/operations/roles.change";
const BANNER = ".connection-banner";
/** A shipped role other than `bob`, which the seating test changes: it has tools, a default skill and its own file. */
const SHIPPED_ROLE = "triage";

type Role = {
    name: string;
    instructions: string;
    instructionsVersion?: string;
    tools: string[];
    skills: string[];
    shipped: boolean;
    changed: boolean;
};

/** A role's own page, `#/roles/<name>`. */
const roleCard = (name: string) => `main .role[data-role="${name}"]`;
/** A role's card on the Roles page. */
const roleTile = (name: string) => `main .role-card[data-role="${name}"]`;

async function startServer(): Promise<{ daemon: DaemonProcess; port: number; env: HermeticEnv }> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({ hermetic: env, script: "echo", turnEndRule: false, networkListener: true });
    await daemon.ready;
    return { daemon, port: await daemon.networkPort(), env };
}

const rolesOf = async (daemon: DaemonProcess): Promise<Role[]> =>
    ((await daemon.invoke("roles.list", {})) as { roles: Role[] }).roles;

const roleOf = async (daemon: DaemonProcess, name: string): Promise<Role | undefined> =>
    (await rolesOf(daemon)).find((role) => role.name === name);

type Entry = { kind: string };

/** The text of the system entry a new job's lead stores when it is seated, which holds the role's instructions. */
async function seatedInstructions(daemon: DaemonProcess, text: string): Promise<string> {
    const job = (await daemon.invoke("jobs.create", { text })) as { id: string };
    return until(
        "the new lead to store a system entry",
        async () => {
            const detail = (await daemon.invoke("jobs.get", { job: job.id })) as { leadConversation?: string };
            if (detail.leadConversation !== undefined) {
                const { entries } = (await daemon.invoke("conversations.entries", {
                    conversationId: detail.leadConversation,
                    limit: 50,
                })) as { entries: Entry[] };
                const system = entries.find((entry) => entry.kind === "pi.system");
                if (system !== undefined) return JSON.stringify(system);
            }
            return undefined;
        },
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
}

async function openRoles(page: Page, port: number): Promise<void> {
    await page.goto(pageUrl(port, "/ui/#/roles"));
    await page.waitForSelector(roleTile(SHIPPED_ROLE), { timeout: WAIT_MS });
}

/** Opens a role's own page, which shows the role to read. */
async function openRole(page: Page, port: number, name: string): Promise<void> {
    await page.goto(pageUrl(port, `/ui/#/roles/${encodeURIComponent(name)}`));
    await page.waitForSelector(roleCard(name), { timeout: WAIT_MS });
}

/** Presses Edit on the role's page, which turns it into the form. */
async function editRole(page: Page, name: string): Promise<void> {
    await page.click(`${roleCard(name)} .role-edit`);
    await page.waitForSelector(`${roleCard(name)} textarea[name="instructions"]`, { timeout: WAIT_MS });
}

describe("the Roles page in chrome", () => {
    it("changes a shipped role's instructions and restores the shipped ones", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRole(page, port, SHIPPED_ROLE);
        const shipped = (await roleOf(daemon, SHIPPED_ROLE))?.instructions;

        await editRole(page, SHIPPED_ROLE);
        await page.fill(`${roleCard(SHIPPED_ROLE)} textarea[name="instructions"]`, "Do it my way.");
        await page.click(`${roleCard(SHIPPED_ROLE)} .role-save`);
        await pageUntil(page, `document.querySelector('${roleCard(SHIPPED_ROLE)}')?.dataset.changed === "true"`);
        t.assert.equal((await roleOf(daemon, SHIPPED_ROLE))?.instructions, "Do it my way.");

        await page.click(`${roleCard(SHIPPED_ROLE)} .role-restore`);
        await pageUntil(page, `document.querySelector('${roleCard(SHIPPED_ROLE)}')?.dataset.changed === "false"`);
        const restored = await roleOf(daemon, SHIPPED_ROLE);
        t.assert.equal(restored?.instructions, shipped);
        t.assert.equal(restored?.changed, false);
        await editRole(page, SHIPPED_ROLE);
        t.assert.equal(await page.inputValue(`${roleCard(SHIPPED_ROLE)} textarea[name="instructions"]`), shipped);
    });

    it("shows a role's instructions drawn as Markdown, with no text box until Edit, and Cancel drops what was typed", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        await daemon.invoke("roles.create", {
            name: "reader",
            instructions: "# Reader\n\nYou **read** files.\n\n- one\n- two\n",
            tools: ["read"],
        });
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRoles(page, port);

        await page.click(roleTile("reader"));
        await page.waitForSelector(`${roleCard("reader")} .role-instructions strong`, { timeout: WAIT_MS });
        t.assert.equal(await page.locator(`${roleCard("reader")} .role-instructions li`).count(), 2);
        t.assert.equal(await page.locator(`${roleCard("reader")} textarea`).count(), 0);

        await editRole(page, "reader");
        // Edit hands the focus to the form, and Cancel hands it back to Edit.
        await pageUntil(page, `document.activeElement?.closest('${roleCard("reader")} .role-form') != null`);
        await page.fill(`${roleCard("reader")} textarea[name="instructions"]`, "Dropped.");
        await page.click(`${roleCard("reader")} .role-cancel`);

        await page.waitForSelector(`${roleCard("reader")} .role-instructions strong`, { timeout: WAIT_MS });
        await pageUntil(page, `document.activeElement?.matches('${roleCard("reader")} .role-edit') === true`);
        t.assert.equal(await page.locator(`${roleCard("reader")} textarea`).count(), 0);
        t.assert.match((await roleOf(daemon, "reader"))?.instructions ?? "", /You \*\*read\*\* files/);
    });

    it("seats a new agent with the changed instructions, then with the shipped ones after a restore", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRole(page, port, "bob");
        const bob = roleCard("bob");
        const shipped = (await roleOf(daemon, "bob"))?.instructions ?? "";

        await editRole(page, "bob");
        await page.fill(`${bob} textarea[name="instructions"]`, "SEATING-MARKER-7431");
        await page.click(`${bob} .role-save`);
        await pageUntil(page, `document.querySelector('${bob}')?.dataset.changed === "true"`);
        t.assert.match(await seatedInstructions(daemon, "first job"), /SEATING-MARKER-7431/);

        await page.click(`${bob} .role-restore`);
        await pageUntil(page, `document.querySelector('${bob}')?.dataset.changed === "false"`);
        const afterRestore = await seatedInstructions(daemon, "second job");
        t.assert.doesNotMatch(afterRestore, /SEATING-MARKER-7431/);
        t.assert.equal(afterRestore.includes(JSON.stringify(shipped.slice(0, 40)).slice(1, -1)), true);
    });

    it("shows the service's refusal when desk is removed, and the role stays", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRole(page, port, "desk");

        await page.click(`${roleCard("desk")} .role-remove`);

        await page.waitForSelector(`${roleCard("desk")} .refusal`, { timeout: WAIT_MS });
        t.assert.notEqual((await page.locator(`${roleCard("desk")} .refusal`).textContent()) ?? "", "");
        t.assert.notEqual(await roleOf(daemon, "desk"), undefined);
        t.assert.equal(await page.locator(roleCard("desk")).count(), 1);
    });

    it("creates a role and removes it", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRoles(page, port);

        await page.click("main .role-new");
        await page.fill(`${CREATE_FORM} input[name="name"]`, "reviewer");
        await page.fill(`${CREATE_FORM} textarea[name="instructions"]`, "Review the work.");
        await page.click(`${CREATE_FORM} .role-create-submit`);
        await page.waitForSelector(roleTile("reviewer"), { timeout: WAIT_MS });
        t.assert.equal((await roleOf(daemon, "reviewer"))?.instructions, "Review the work.");

        await page.click(roleTile("reviewer"));
        await page.click(`${roleCard("reviewer")} .role-remove`);
        await page.waitForSelector(roleTile(SHIPPED_ROLE), { timeout: WAIT_MS });
        await pageUntil(page, `document.querySelector('${roleTile("reviewer")}') === null`);
        t.assert.equal(await roleOf(daemon, "reviewer"), undefined);
    });

    it("states that a change affects only agents seated afterwards", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRoles(page, port);

        t.assert.match((await page.locator(NOTE).textContent()) ?? "", /only agents seated afterwards/);
    });

    it("states that instructions reach running agents from their next model request", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRoles(page, port);

        const note = (await page.locator(NOTE).textContent()) ?? "";
        t.assert.match(note, /tools, default skills, default model, thinking level or workspace/);
        t.assert.match(note, /running agents from their next model request/);
    });

    it("sends the instructions token with changed instructions and shows the new text", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRole(page, port, SHIPPED_ROLE);
        const token = (await roleOf(daemon, SHIPPED_ROLE))?.instructionsVersion;
        const bodies: Record<string, unknown>[] = [];
        page.on("request", (request) => {
            if (new URL(request.url()).pathname === CHANGE_PATH) bodies.push(request.postDataJSON());
        });

        await editRole(page, SHIPPED_ROLE);
        await page.fill(`${roleCard(SHIPPED_ROLE)} textarea[name="instructions"]`, "Do it my way.");
        await page.click(`${roleCard(SHIPPED_ROLE)} .role-save`);
        await pageUntil(page, `document.querySelector('${roleCard(SHIPPED_ROLE)}')?.dataset.changed === "true"`);

        t.assert.equal(typeof token, "string");
        t.assert.equal(bodies[0]?.instructionsVersion, token);
        await pageUntil(
            page,
            `document.querySelector('${roleCard(SHIPPED_ROLE)} .role-instructions')` +
                `?.textContent.includes("Do it my way.") === true`,
        );
    });

    it("leaves instructions and the token out of a save that changes only the tools", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRole(page, port, SHIPPED_ROLE);
        const bodies: Record<string, unknown>[] = [];
        page.on("request", (request) => {
            if (new URL(request.url()).pathname === CHANGE_PATH) bodies.push(request.postDataJSON());
        });

        await editRole(page, SHIPPED_ROLE);
        await page.fill(`${roleCard(SHIPPED_ROLE)} textarea[name="tools"]`, "read");
        await page.click(`${roleCard(SHIPPED_ROLE)} .role-save`);
        await pageUntil(page, `document.querySelector('${roleCard(SHIPPED_ROLE)}')?.dataset.changed === "true"`);

        t.assert.equal("instructions" in (bodies[0] ?? {}), false);
        t.assert.equal("instructionsVersion" in (bodies[0] ?? {}), false);
    });

    it("shows the conflict and keeps the typed text when the file was edited by hand", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, env } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRole(page, port, SHIPPED_ROLE);

        await writeFile(join(env.dataDir, "instructions", "roles", `${SHIPPED_ROLE}.md`), "Edited by hand.");
        await editRole(page, SHIPPED_ROLE);
        await page.fill(`${roleCard(SHIPPED_ROLE)} textarea[name="instructions"]`, "My typed text.");
        await page.click(`${roleCard(SHIPPED_ROLE)} .role-save`);

        await page.waitForSelector(`${roleCard(SHIPPED_ROLE)} .refusal`, { timeout: WAIT_MS });
        t.assert.equal(
            await page.inputValue(`${roleCard(SHIPPED_ROLE)} textarea[name="instructions"]`),
            "My typed text.",
        );
        t.assert.notEqual((await roleOf(daemon, SHIPPED_ROLE))?.instructions, "My typed text.");
    });

    it("shows that a role's instruction file is missing", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port, env } = await startServer();
        await daemon.invoke("roles.create", { name: "ghost", instructions: "Haunt.", tools: [] });
        await rm(join(env.dataDir, "instructions", "roles", "ghost.md"));
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRoles(page, port);
        await page.waitForSelector(`${roleTile("ghost")} .instructions-missing-mark`, { timeout: WAIT_MS });
        t.assert.equal(await page.locator(`${roleTile(SHIPPED_ROLE)} .instructions-missing-mark`).count(), 0);

        await openRole(page, port, "ghost");
        await page.waitForSelector(`${roleCard("ghost")} .instructions-missing`, { timeout: WAIT_MS });
        await openRole(page, port, SHIPPED_ROLE);
        t.assert.equal(await page.locator(`${roleCard(SHIPPED_ROLE)} .instructions-missing`).count(), 0);
        await editRole(page, SHIPPED_ROLE);
        t.assert.equal(
            await page.locator(`${roleCard(SHIPPED_ROLE)} textarea[name="instructions"]`).isDisabled(),
            false,
        );
    });

    it("tells a team role's missing file to be created again by hand", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port, env } = await startServer();
        await daemon.invoke("roles.create", { name: "ghost", instructions: "Haunt.", tools: [] });
        await rm(join(env.dataDir, "instructions", "roles", "ghost.md"));
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRole(page, port, "ghost");

        const notice = await page.locator(`${roleCard("ghost")} .instructions-missing`).textContent({
            timeout: WAIT_MS,
        });

        t.assert.match(notice ?? "", /instructions\/roles\/ghost\.md/);
        t.assert.match(notice ?? "", /create the file again by hand, or remove the role and create it again/);
        t.assert.doesNotMatch(notice ?? "", /writes it again/);
    });

    it("tells a shipped role's missing file to be restored from the command line", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port, env } = await startServer();
        await rm(join(env.dataDir, "instructions", "roles", `${SHIPPED_ROLE}.md`));
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRole(page, port, SHIPPED_ROLE);

        const notice = await page.locator(`${roleCard(SHIPPED_ROLE)} .instructions-missing`).textContent({
            timeout: WAIT_MS,
        });

        t.assert.match(notice ?? "", /instructions\/roles\/triage\.md/);
        t.assert.match(notice ?? "", /bob instructions restore triage/);
    });

    it("disables the Instructions box of a role whose file is missing", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port, env } = await startServer();
        await daemon.invoke("roles.create", { name: "ghost", instructions: "Haunt.", tools: [] });
        await rm(join(env.dataDir, "instructions", "roles", "ghost.md"));
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRole(page, port, "ghost");

        await page.waitForSelector(`${roleCard("ghost")} .instructions-missing`, { timeout: WAIT_MS });
        await page.click(`${roleCard("ghost")} .role-edit`);

        t.assert.equal(await page.locator(`${roleCard("ghost")} textarea[name="instructions"]`).isDisabled(), true);
    });

    it("saves the tools of a role whose file is missing and leaves the file missing", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, env } = await startServer();
        await daemon.invoke("roles.create", { name: "ghost", instructions: "Haunt.", tools: [] });
        const file = join(env.dataDir, "instructions", "roles", "ghost.md");
        await rm(file);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRole(page, port, "ghost");
        await page.waitForSelector(`${roleCard("ghost")} .instructions-missing`, { timeout: WAIT_MS });
        await page.click(`${roleCard("ghost")} .role-edit`);
        const bodies: Record<string, unknown>[] = [];
        page.on("request", (request) => {
            if (new URL(request.url()).pathname === CHANGE_PATH) bodies.push(request.postDataJSON());
        });

        await page.fill(`${roleCard("ghost")} textarea[name="tools"]`, "read");
        const saved = page.waitForResponse((response) => new URL(response.url()).pathname === CHANGE_PATH, {
            timeout: WAIT_MS,
        });
        await page.click(`${roleCard("ghost")} .role-save`);
        await saved;

        t.assert.deepEqual((await roleOf(daemon, "ghost"))?.tools, ["read"]);
        t.assert.equal("instructions" in (bodies[0] ?? {}), false);
        t.assert.equal("instructionsVersion" in (bodies[0] ?? {}), false);
        t.assert.equal(existsSync(file), false);
    });

    it("takes skills as names", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRole(page, port, SHIPPED_ROLE);
        await editRole(page, SHIPPED_ROLE);

        const label = await page.locator(`${roleCard(SHIPPED_ROLE)} label:has(textarea[name="skills"])`).textContent();

        t.assert.match(label ?? "", /Skills \(names, one per line\)/);
    });

    it("lists a role created elsewhere after a settings change", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRoles(page, port);

        await daemon.invoke("roles.create", {
            name: "elsewhere",
            instructions: "Made on the command line.",
            tools: [],
        });

        await page.waitForSelector(roleTile("elsewhere"), { timeout: WAIT_MS });
    });

    it("keeps a role created elsewhere when an older read of the roles finishes last", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRoles(page, port);
        const held = await holdNextRead(page, port, "roles.list");

        await daemon.invoke("roles.create", { name: "before", instructions: "Starts the read.", tools: [] });
        await held.isRead;
        await daemon.invoke("roles.create", { name: "elsewhere", instructions: "Made meanwhile.", tools: [] });
        await page.waitForSelector(roleTile("elsewhere"), { timeout: WAIT_MS });
        const finished = page.waitForResponse((response) => response.url().endsWith("/operations/instructions.list"), {
            timeout: WAIT_MS,
        });
        held.release();
        await finished;
        await page.evaluate(
            () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );

        t.assert.equal(await page.locator(roleTile("elsewhere")).count(), 1);
    });

    it("reads the roles again on a new instance snapshot", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRoles(page, port);

        proxy.dropFeedEvents();
        await daemon.invoke("roles.create", { name: "missed", instructions: "Made while events dropped.", tools: [] });
        proxy.forceFeedEnd("lagging");

        await page.waitForSelector(roleTile("missed"), { timeout: WAIT_MS });
    });

    it("disables creating, changing, restoring and removing while the service can't be reached", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRole(page, port, SHIPPED_ROLE);
        await editRole(page, SHIPPED_ROLE);

        daemon.kill9();
        await daemon.exited;

        await pageUntil(page, `document.querySelector(${JSON.stringify(BANNER)}) !== null`);
        for (const selector of [
            `${roleCard(SHIPPED_ROLE)} .role-save`,
            `${roleCard(SHIPPED_ROLE)} .role-restore`,
            `${roleCard(SHIPPED_ROLE)} .role-remove`,
        ]) {
            t.assert.equal(await page.locator(selector).isDisabled(), true, selector);
        }
        // The page keeps what it read, so the Roles page shows without the service.
        await page.evaluate(() => {
            window.location.hash = "#/roles";
        });
        await page.click("main .role-new");
        t.assert.equal(await page.locator(`${CREATE_FORM} .role-create-submit`).isDisabled(), true);
    });
});

const SECTION = "main .skills-instructions";
const SKILL = "bob-command-line";
const shippedSkill = `${SECTION} .shipped-skill[data-skill="${SKILL}"]`;

type PathEntry = { path: string };
type SkillEntry = { name: string; path: string; edited: boolean };

async function skillFolder(root: string, name: string): Promise<string> {
    const folder = join(root, name);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await chmod(root, 0o700);
    await writeFile(join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: a skill\n---\n\nBody.\n`);
    return root;
}

const searchPathsOf = async (daemon: DaemonProcess): Promise<string[]> =>
    ((await daemon.invoke("skills.paths.list", {})) as PathEntry[]).map((entry) => entry.path);

describe("the Skills and instructions section of the Roles page in chrome", () => {
    it("lists an added search path last, and shows the reason next to a refused one", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { daemon, port, env } = await startServer();
        const first = await skillFolder(join(env.root, "first-skills"), "first");
        const second = await skillFolder(join(env.root, "second-skills"), "second");
        await daemon.invoke("skills.paths.add", { path: first });
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRoles(page, port);
        await page.waitForSelector(`${SECTION} .search-path`, { timeout: WAIT_MS });

        await page.fill(`${SECTION} input[name="searchPath"]`, second);
        await page.click(`${SECTION} .search-path-add`);
        await pageUntil(page, `document.querySelectorAll(${JSON.stringify(`${SECTION} .search-path`)}).length === 2`);
        const shown = await page
            .locator(`${SECTION} .search-path`)
            .evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.path));
        t.assert.deepEqual(shown, [first, second]);
        t.assert.deepEqual(await searchPathsOf(daemon), [first, second]);

        await page.fill(`${SECTION} input[name="searchPath"]`, join(env.root, "no-such-folder"));
        await page.click(`${SECTION} .search-path-add`);
        await page.waitForSelector(`${SECTION} .search-paths-form .refusal`, { timeout: WAIT_MS });
        t.assert.deepEqual(await searchPathsOf(daemon), [first, second]);
    });

    it("shows a restored shipped skill as not edited", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        const listed = (await daemon.invoke("skills.list", { role: "bob" })) as { skills: SkillEntry[] };
        const skill = listed.skills.find((entry) => entry.name === SKILL);
        if (skill === undefined) throw new Error(`${SKILL} is not shipped`);
        await writeFile(join(skill.path, "SKILL.md"), `---\nname: ${SKILL}\ndescription: mine\n---\n\nMine.\n`);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRoles(page, port);
        await pageUntil(page, `document.querySelector(${JSON.stringify(shippedSkill)})?.dataset.edited === "true"`);

        await page.click(`${shippedSkill} .skill-restore`);

        await pageUntil(page, `document.querySelector(${JSON.stringify(shippedSkill)})?.dataset.edited === "false"`);
        const after = (await daemon.invoke("skills.list", { role: "bob" })) as { skills: SkillEntry[] };
        t.assert.equal(after.skills.find((entry) => entry.name === SKILL)?.edited, false);
    });

    it("changes a role's default skills from its Skills panel", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        const listed = (await daemon.invoke("skills.list", { role: SHIPPED_ROLE })) as {
            skills: { name: string; enabled: boolean }[];
        };
        const checked = listed.skills.find((entry) => entry.enabled)?.name;
        if (checked === undefined) throw new Error(`${SHIPPED_ROLE} has no skill enabled`);
        await daemon.invoke("skills.disable", { role: SHIPPED_ROLE, name: checked });
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRole(page, port, SHIPPED_ROLE);
        const panel = `${roleCard(SHIPPED_ROLE)} .role-skills`;
        await page.click(`${panel} > summary`);
        const box = page.locator(`${panel} .skill-row[data-skill="${checked}"] input[type=checkbox]`);
        await box.waitFor({ timeout: WAIT_MS });

        await box.check({ timeout: WAIT_MS });

        await until(
            `the role to list ${checked}`,
            async () => ((await roleOf(daemon, SHIPPED_ROLE))?.skills ?? []).includes(checked),
            { timeoutMs: WAIT_MS, pollMs: POLL_MS },
        );
    });

    it("shows the common prompt in the editor", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const { daemon, port } = await startServer();
        const listing = (await daemon.invoke("instructions.list", { role: "bob" })) as {
            files: { kind: string; path: string }[];
        };
        const common = listing.files.find((file) => file.kind === "common");
        if (common === undefined) throw new Error("the instructions list holds no common prompt");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRoles(page, port);

        await page.click(`${SECTION} .common-prompt .file-open`);
        await page.click(`${SECTION} .common-prompt .file-edit`);

        const editor = `${SECTION} .common-prompt .file-editor textarea`;
        await page.waitForSelector(editor, { timeout: WAIT_MS });
        t.assert.equal(await page.inputValue(editor), await readFile(common.path, "utf8"));
    });

    it("opens the common prompt to read, with no text box until Edit, and Cancel goes back to it", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openRoles(page, port);
        const editor = `${SECTION} .common-prompt .file-editor`;

        await page.click(`${SECTION} .common-prompt .file-open`);
        await page.waitForSelector(`${editor} .file-view`, { timeout: WAIT_MS });
        t.assert.equal(await page.locator(`${editor} textarea`).count(), 0);

        await page.click(`${editor} .file-edit`);
        // Edit hands the focus to the text box, and Cancel hands it back to Edit.
        await pageUntil(page, `document.activeElement?.matches('${editor} textarea') === true`);
        await page.fill(`${editor} textarea`, "Typed and dropped.");
        await page.click(`${editor} .file-cancel`);

        await page.waitForSelector(`${editor} .file-view`, { timeout: WAIT_MS });
        await pageUntil(page, `document.activeElement?.matches('${editor} .file-edit') === true`);
        t.assert.equal(await page.locator(`${editor} textarea`).count(), 0);
        t.assert.doesNotMatch((await page.locator(`${editor} .file-view`).textContent()) ?? "", /Typed and dropped/);
    });

    describe("the job-lifecycle instructions", () => {
        const LIFECYCLE = `${SECTION} .job-lifecycle`;
        const fileBox = (name: string) => `${LIFECYCLE} .lifecycle-file[data-file="${name}"]`;

        /** The data folder of the daemon, read from where `instructions.list` puts the common prompt. */
        async function dataFolderOf(daemon: DaemonProcess): Promise<string> {
            const listing = (await daemon.invoke("instructions.list", { role: "bob" })) as {
                files: { kind: string; path: string }[];
            };
            const common = listing.files.find((file) => file.kind === "common");
            if (common === undefined) throw new Error("the instructions list holds no common prompt");
            return dirname(dirname(common.path));
        }

        const lifecycleState = async (dataDir: string, name: string) =>
            (await shippedFileStates({ dataDir, shippedRoot: DEFAULT_SHIPPED_ROOT }))[
                `instructions/job-lifecycle/${name}`
            ];

        it("saves an edited lead.md to the job-lifecycle folder and restores it, not edited (S-008 AC-013.4)", {
            timeout: TEST_TIMEOUT_MS,
        }, async (t) => {
            const { daemon, port } = await startServer();
            const dataDir = await dataFolderOf(daemon);
            const leadPath = join(dataDir, "instructions", "job-lifecycle", "lead.md");
            const shipped = await readFile(leadPath, "utf8");
            const browser = await launchBrowser(t, "chrome");
            if (browser === undefined) return;
            const page = await browser.newPage();
            await openRoles(page, port);

            await page.click(`${fileBox("lead.md")} .file-open`);
            await page.click(`${fileBox("lead.md")} .file-edit`);
            await page.fill(`${fileBox("lead.md")} textarea`, "LEAD-EDIT-5521\n");
            await page.click(`${fileBox("lead.md")} .file-save`);

            await until(
                "lead.md to hold the saved text",
                async () => (await readFile(leadPath, "utf8")) === "LEAD-EDIT-5521\n",
                {
                    timeoutMs: WAIT_MS,
                    pollMs: POLL_MS,
                },
            );
            t.assert.equal((await lifecycleState(dataDir, "lead.md"))?.edited, true);

            await page.click(`${LIFECYCLE} .restore-job-lifecycle`);

            await until(
                "lead.md to hold the shipped text",
                async () => (await readFile(leadPath, "utf8")) === shipped,
                {
                    timeoutMs: WAIT_MS,
                    pollMs: POLL_MS,
                },
            );
            t.assert.equal((await lifecycleState(dataDir, "lead.md"))?.edited, false);
        });

        it("offers part.md with an Open button that shows the file (S-008 REQ-013)", {
            timeout: TEST_TIMEOUT_MS,
        }, async (t) => {
            const { daemon, port } = await startServer();
            const dataDir = await dataFolderOf(daemon);
            const partPath = join(dataDir, "instructions", "job-lifecycle", "part.md");
            const browser = await launchBrowser(t, "chrome");
            if (browser === undefined) return;
            const page = await browser.newPage();
            await openRoles(page, port);

            await page.click(`${fileBox("part.md")} .file-open`);

            await page.waitForSelector(
                `${fileBox("part.md")} .file-editor[data-path=${JSON.stringify(partPath)}] .file-view`,
                {
                    timeout: WAIT_MS,
                },
            );
        });
    });

    it("shows the roles once the service answers again after the first read was unavailable (B-086, S-006 REQ-014)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const { port } = await startServer();
        const proxy = await startWebProxy();
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();

        proxy.forceUnavailable("roles.list");
        await page.goto(pageUrl(port, "/ui/#/roles"));

        await page.waitForSelector("main .role-card", { timeout: WAIT_MS });
    });
});

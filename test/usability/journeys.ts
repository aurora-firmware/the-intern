/**
 * The steps of S-006's journeys 1 to 9 for the usability review. Each step drives the pages as a team member would,
 * finding controls by their text or role, and ends with one screenshot. Nothing here judges a page: the agent running
 * the usability-review skill reads the screenshots.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { pageUrl } from "../support/browser.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(30_000);

export type SeededJobs = {
    /** In progress, its run held: the job the walk follows and steers. */
    running: { id: string; number: string };
    blocked: { id: string; number: string };
};

export type World = {
    browser: Browser;
    port: number;
    jobs: SeededJobs;
    /** The folder of the run, where the workspace the walk registers is made. */
    runFolder: string;
    /** Stops the daemon and starts it again on the same instance and address. */
    restart(): Promise<void>;
    /** Starts a daemon with no default model, and answers the port of its pages. */
    startWithoutModel(): Promise<number>;
};

/** Saves a screenshot of the whole page as the next numbered file, and prints its step and file. */
export type Shoot = (page: Page, step: string) => Promise<void>;

const visible = { state: "visible", timeout: WAIT_MS } as const;

const open = (page: Page, port: number, hash: string) => page.goto(pageUrl(port, `/ui/#/${hash}`));

async function newPage(world: World): Promise<Page> {
    return (await world.browser.newContext()).newPage();
}

async function journeyOne(world: World, shoot: Shoot): Promise<void> {
    const page = await newPage(world);
    await open(page, world.port, "");
    await page.getByText("1 Blocked", { exact: true }).waitFor(visible);
    await page.getByRole("region", { name: "Recent changes" }).waitFor(visible);
    await shoot(page, "j1-board-and-overview");
    await page.getByRole("link", { name: "Status", exact: true }).click();
    await page.getByText("1 Blocked", { exact: true }).waitFor(visible);
    await shoot(page, "j1-blocked-count-on-another-page");
    await page.getByRole("link", { name: `Open ${world.jobs.blocked.number}`, exact: true }).click();
    await page.getByRole("textbox", { name: "Your answer" }).waitFor(visible);
    await shoot(page, "j1-blocked-link-leads-to-the-job");
}

async function journeyTwo(world: World, shoot: Shoot): Promise<void> {
    const page = await newPage(world);
    await open(page, world.port, `jobs/${world.jobs.blocked.number}`);
    const answer = page.getByRole("textbox", { name: "Your answer" });
    await answer.waitFor(visible);
    await shoot(page, "j2-blocked-job-and-reason");
    await answer.fill("Blue, the one from the second sample.");
    await shoot(page, "j2-answer-typed");
    await page.getByRole("button", { name: "Send answer and resume", exact: true }).click();
    await page.getByText("Nothing is blocked", { exact: true }).waitFor(visible);
    await shoot(page, "j2-after-the-answer");
}

async function journeyThree(world: World, shoot: Shoot): Promise<void> {
    const page = await newPage(world);
    await open(page, world.port, `jobs/${world.jobs.running.number}`);
    const stop = page.getByRole("button", { name: "Stop", exact: true });
    await stop.waitFor(visible);
    await shoot(page, "j3-live-activity");
    await page.getByLabel("Redirect").fill("Use the smaller brush.");
    await shoot(page, "j3-redirect-typed");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByLabel("Redirect").waitFor(visible);
    await shoot(page, "j3-after-redirect");
    await stop.click();
    await shoot(page, "j3-stop-confirmation");
    await page.getByRole("dialog").getByRole("button", { name: "Stop", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden", timeout: WAIT_MS });
    await shoot(page, "j3-after-stop");
}

async function journeyFour(world: World, shoot: Shoot): Promise<void> {
    const page = await newPage(world);
    await open(page, world.port, "desk");
    const message = page.getByLabel("Message");
    await message.waitFor(visible);
    await shoot(page, "j4-front-desk");
    await message.fill("Please find out what the printer needs.");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await shoot(page, "j4-message-sent");
    await page.getByText("+ Create a job directly", { exact: true }).click();
    await page.getByLabel("Title (optional)").fill("Order printer toner");
    await page.getByLabel("What should be done", { exact: true }).fill("Order black toner for the office printer.");
    await shoot(page, "j4-create-job-form");
    await page.getByRole("button", { name: "Create job", exact: true }).click();
    await page.waitForURL(/#\/jobs\/[^/]+$/, { timeout: WAIT_MS });
    await page.getByText("Order printer toner").first().waitFor(visible);
    await shoot(page, "j4-new-job");
}

async function journeyFive(world: World, shoot: Shoot): Promise<void> {
    const colleague = await newPage(world);
    await open(colleague, world.port, `jobs/${world.jobs.running.number}`);
    await colleague.getByText(world.jobs.running.number).first().waitFor(visible);
    await shoot(colleague, "j5-job-opened-from-a-link-in-another-browser");
}

async function journeySix(world: World, shoot: Shoot): Promise<void> {
    const page = await newPage(world);
    await open(page, world.port, "roles");
    await page.getByRole("button", { name: "+ New role" }).waitFor(visible);
    await shoot(page, "j6-roles");
    await page.getByRole("link", { name: /^bob/ }).click();
    await page.getByRole("heading", { name: "Instructions", exact: true }).waitFor(visible);
    await shoot(page, "j6-role-read");
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByRole("textbox", { name: "Instructions" }).waitFor(visible);
    await shoot(page, "j6-role-editing");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("link", { name: "← All roles" }).click();
    await page.getByRole("button", { name: "+ New role" }).click();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("reviewer");
    await page.getByRole("textbox", { name: "Instructions" }).fill("You review the work of other agents.");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await page.getByRole("link", { name: /^reviewer/ }).waitFor(visible);
    await shoot(page, "j6-role-created");
    await open(page, world.port, "workspaces");
    const folder = join(world.runFolder, "workspace");
    await mkdir(folder, { mode: 0o700, recursive: true });
    await page.getByLabel("Absolute path of an existing directory").fill(folder);
    await shoot(page, "j6-register-workspace-typed");
    await page.getByRole("button", { name: "Register", exact: true }).click();
    await page.getByText(folder).first().waitFor(visible);
    await shoot(page, "j6-workspace-registered");
}

async function journeySeven(world: World, shoot: Shoot): Promise<void> {
    const page = await newPage(world);
    await open(page, world.port, "status");
    await page.getByText(/^(Everything is up|Up, with a warning|Needs a team member)$/).waitFor(visible);
    await shoot(page, "j7-status-health");
    await page.getByRole("link", { name: "Usage per conversation", exact: true }).click();
    const row = page.locator(".usage-row").first();
    await row.or(page.getByText("No usage yet", { exact: true })).waitFor(visible);
    if ((await row.count()) > 0) await row.locator("summary").click();
    await shoot(page, "j7-usage-report");
    await page.locator("main").getByRole("link", { name: "Status", exact: true }).click();
    await page.getByRole("heading", { name: "Export the-intern data", exact: true }).waitFor(visible);
    const download = page.getByRole("button", { name: "Download", exact: true });
    await download.waitFor(visible);
    await download.click();
    await shoot(page, "j7-export-confirmation");
    await page.getByRole("dialog").getByRole("button", { name: "Download", exact: true }).click();
    await page.getByText(/The copy is being made/).waitFor(visible);
    await shoot(page, "j7-export-started");
}

async function journeyEight(world: World, shoot: Shoot): Promise<void> {
    const page = await newPage(world);
    await open(page, world.port, "desk");
    const message = page.getByLabel("Message");
    await message.waitFor(visible);
    await message.fill("A draft that a restart must not lose.");
    await shoot(page, "j8-draft-before-the-restart");
    const restarted = world.restart();
    const banner = page.getByRole("alert").filter({ hasText: "can't be reached" });
    await banner.waitFor(visible);
    await shoot(page, "j8-connection-lost");
    await restarted;
    await banner.waitFor({ state: "hidden", timeout: WAIT_MS });
    await shoot(page, "j8-recovered-with-the-draft");
}

async function journeyNine(world: World, shoot: Shoot): Promise<void> {
    const port = await world.startWithoutModel();
    const page = await newPage(world);
    await open(page, port, "");
    await page
        .getByText(/no default model/i)
        .first()
        .waitFor(visible);
    await shoot(page, "j9-board-with-no-model-banner");
    await open(page, port, "desk");
    const message = page.getByLabel("Message");
    await message.waitFor(visible);
    await message.fill("Is anyone there?");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await shoot(page, "j9-message-waiting-for-a-model");
    await open(page, port, "status");
    await page.getByText(/no default model in the pi agent folder/).waitFor(visible);
    await shoot(page, "j9-status-says-no-default-model");
}

/** Walks journeys 1 to 9 in order. Journey 8 restarts the daemon, so it comes after the others that use it. */
export async function walkJourneys(world: World, shoot: Shoot): Promise<void> {
    await journeyOne(world, shoot);
    await journeyTwo(world, shoot);
    await journeyThree(world, shoot);
    await journeyFour(world, shoot);
    await journeyFive(world, shoot);
    await journeySix(world, shoot);
    await journeySeven(world, shoot);
    await journeyEight(world, shoot);
    await journeyNine(world, shoot);
}

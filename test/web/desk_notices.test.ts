/**
 * The front desk's notices on the Front desk page (S-006 REQ-008, AC-008.4 and AC-008.5): a notice for each block and
 * each end of a job the front desk created, with the job's answer and files, live and after a reload, once, and none
 * for a job created directly. The daemon runs in this process, with a scripted model that leads the jobs.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
    type FauxProviderRegistration,
    type FauxResponseFactory,
    fauxAssistantMessage,
    fauxToolCall,
} from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import type { Page } from "playwright-core";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { RunningDaemon } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createDeskComponent } from "../../src/desk/desk_component.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createNetworkListenerComponent } from "../../src/listeners/network_listener.ts";
import { networkSection } from "../../src/listeners/network_section.ts";
import { createSchedulesComponent } from "../../src/schedules/schedules_component.ts";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { trackOperations } from "../support/hold_read.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { waitForJobStatus } from "../support/job_status.ts";
import { createTestClock } from "../support/schedule_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 20;
const TEST_TIMEOUT_MS = scaled(120_000);
const UNUSED_CONFIGURED_PORT = 1;
const GATED = "gated job";
const ANSWERED = "answered job";
const BLOCKING = "blocking job";
const REASON = "Which certificate should be renewed?";
const ANSWER_TEXT = "The certificate is renewed, and the file holds the details.";
const ENTRY = "nightly";
const ASK_FOR_RUN = "please run the nightly entry";
const FILE_CONTENT = Buffer.from("the file, as it was at completion\n");
// The entry is due at 02:00 and the test clock stands at 01:59 for the whole test, so no entry fires.
const CLOCK_START = new Date(2026, 10, 8, 1, 59, 0);

type Job = { id: string; number: string; status: string };
type Run = { kind: "run"; job: { id: string; number: string } } | { kind: "skip" };
type World = {
    daemon: RunningDaemon;
    port: number;
    file: string;
    desk: string;
    releaseLead(): void;
};

const textOf = (content: unknown): string =>
    typeof content === "string"
        ? content
        : (content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("");

/**
 * The lead's script, by the marker in its first message. The gated job waits for the gate, blocks with the reason and
 * completes with an answer and the file once it is answered; the answered job completes at once with them; the
 * blocking job blocks and stays so; any other job answers "done". The front desk answers "done" too, but runs the
 * schedule entry when its latest message asks for it. The entry's request is the answered job's marker.
 */
function modelScript(fake: FauxProviderRegistration, file: string, gate: Promise<void>): FauxResponseFactory {
    const respond: FauxResponseFactory = async (context) => {
        fake.appendResponses([respond]);
        const first = context.messages.find((message) => message.role === "user");
        const opening = first === undefined ? "" : textOf(first.content);
        const results = context.messages.filter((message) => message.role === "toolResult").length;
        const lastUser = context.messages.findLast((message) => message.role === "user");
        if (lastUser !== undefined && textOf(lastUser.content).includes(ASK_FOR_RUN)) {
            const after = context.messages.slice(context.messages.indexOf(lastUser));
            return after.some((message) => message.role === "toolResult")
                ? fauxAssistantMessage("done")
                : fauxAssistantMessage([fauxToolCall("run_schedule", { name: ENTRY }, { id: "run" })], {
                      stopReason: "toolUse",
                  });
        }
        const update = fauxToolCall("update_job", { definitionOfDone: "The certificate is renewed" }, { id: "update" });
        const block = fauxToolCall("block_job", { reason: REASON }, { id: "block" });
        const complete = fauxToolCall(
            "complete_job",
            { justification: "renewed", answer: ANSWER_TEXT, files: [file] },
            { id: "complete" },
        );
        let calls: ReturnType<typeof fauxToolCall>[] = [];
        if (opening.includes(GATED)) {
            if (results === 0) await gate;
            calls = [update, block, complete];
        } else if (opening.includes(ANSWERED)) {
            calls = [update, complete];
        } else if (opening.includes(BLOCKING)) {
            calls = [update, block];
        }
        const call = calls[results];
        return call === undefined
            ? fauxAssistantMessage("done")
            : fauxAssistantMessage([call], { stopReason: "toolUse" });
    };
    return respond;
}

const asTeamMember = { actor: { kind: "team_member", wayIn: "command line" } } as const;

/** The front desk's conversation, asked until the daemon is ready to answer. */
async function deskConversation(daemon: RunningDaemon): Promise<string> {
    const desk = await until(
        "the daemon to answer desk.get",
        async () => (await daemon.catalogue.invoke("desk.get", {}, asTeamMember)) as { conversationId: string },
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
    return desk.conversationId;
}

async function startWorld(): Promise<World> {
    const env: HermeticEnv = await createHermeticEnv();
    // The folder name ends in "s-2", which a case-insensitive match of the job number S-2 would find in every file path.
    const folder = await mkdtemp(join(tmpdir(), "bob-desk-notices-s-2-"));
    deferCleanup(() => rm(folder, { recursive: true, force: true }));
    const file = join(folder, "report.txt");
    await writeFile(file, FILE_CONTENT);
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    const gate = Promise.withResolvers<void>();
    fake.setResponses([modelScript(fake, file, gate.promise)]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    await writeFile(
        join(env.configDir, "config.toml"),
        `[network]\naddress = "127.0.0.1"\nport = ${UNUSED_CONFIGURED_PORT}\n\n` +
            `[[schedule]]\nname = "${ENTRY}"\ncron = "0 2 * * *"\nrequest = "${ANSWERED} of the schedule"\n`,
    );
    const logger = createLogger({ stream: { write: () => true } });
    const agents = await createAgentsComponent({ logger });
    const jobs = await createJobsComponent({ agents, logger, turnEndRule: false });
    const desk = await createDeskComponent({ agents, jobs, logger });
    const schedules = await createSchedulesComponent({ logger, clock: createTestClock(CLOCK_START) });
    const network = createNetworkListenerComponent({ freePort: true });
    const daemon = runTestDaemon({
        agents,
        jobs,
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger,
        sections: [...agents.sections, networkSection],
        components: [agents.component, jobs.component, desk.component, schedules.component, network],
        operations: [...agents.operations, ...jobs.operations, ...desk.operations],
        prepareModels: (runtime) => {
            const implementation = getApiProvider(fake.api);
            if (!implementation) throw new Error("the fake model's api is not registered");
            runtime.models.registerNativeProvider(
                createProvider({
                    id: provider,
                    auth: { apiKey: { name: "Fake", resolve: async () => ({ auth: {} }) } },
                    models: fake.models,
                    api: { stream: implementation.stream, streamSimple: implementation.streamSimple },
                }),
            );
            return runtime.models;
        },
    });
    const port = await until("the network listener", () => network.address()?.port, {
        timeoutMs: WAIT_MS,
        pollMs: POLL_MS,
    });
    return { daemon, port, file, desk: await deskConversation(daemon), releaseLead: gate.resolve };
}

const invoke = (world: World, name: string, input: unknown) => world.daemon.catalogue.invoke(name, input, asTeamMember);

const statusOf = async (world: World, job: Job) => ((await invoke(world, "jobs.get", { job: job.id })) as Job).status;

/** A job as the front desk creates it, in the conversation of the front desk. */
const createByFrontDesk = (world: World, text: string): Promise<Job> =>
    world.daemon.catalogue.invoke(
        "jobs.create",
        { text },
        { actor: { kind: "front_desk", conversationId: world.desk, wayIn: "web interface" } },
    ) as Promise<Job>;

const createDirectly = (world: World, text: string): Promise<Job> =>
    invoke(world, "jobs.create", { text }) as Promise<Job>;

const runsOfEntry = async (world: World): Promise<Job[]> =>
    ((await invoke(world, "schedules.runs", { name: ENTRY })) as { items: Run[] }).items.flatMap((item) =>
        item.kind === "run" ? [item.job as Job] : [],
    );

/** Asks the front desk to run the entry and returns the run it started, once the job exists. */
async function askForRun(world: World): Promise<Job> {
    await sendToFrontDesk(world, ASK_FOR_RUN);
    const runs = await until(
        "the front desk's run of the entry",
        async () => {
            const found = await runsOfEntry(world);
            return found.length === 1 ? found : undefined;
        },
        { timeoutMs: WAIT_MS },
    );
    return runs[0] as Job;
}

/** Waits until the clock has passed the job's last change, so what happens next has a later time than it. */
async function passLastChange(world: World, job: Job): Promise<void> {
    const { history } = (await invoke(world, "jobs.get", { job: job.id })) as { history: { at: string }[] };
    const lastChange = Math.max(...history.map((entry) => Date.parse(entry.at)));
    await until("the clock to pass the job's last change", () => Date.now() > lastChange, { pollMs: 1 });
}

async function sendToFrontDesk(world: World, content: string): Promise<void> {
    const sent = (await invoke(world, "conversations.submit", {
        conversationId: world.desk,
        content,
        requestId: content,
    })) as { submissionId: string };
    let state = "unknown";
    await until(
        () => `the front desk to answer ${content}; state ${state}`,
        async () => {
            ({ state } = (await invoke(world, "submissions.get", { submissionId: sent.submissionId })) as {
                state: string;
            });
            return state === "done";
        },
        { timeoutMs: WAIT_MS },
    );
}

async function openDesk(page: Page, port: number): Promise<void> {
    await page.goto(pageUrl(port, "/ui/#/desk"));
    // Attached, not visible: a test that holds the read of the entries opens a chat that draws nothing yet.
    await page.waitForSelector("main .activity-chat", { state: "attached" });
}

/**
 * Holds the answer to every call the page makes to `operation`, each asked of the service at once, until the returned
 * function releases them. The page then goes on from what it asked before what happened meanwhile.
 */
async function holdReads(page: Page, port: number, operation: string): Promise<() => void> {
    const released = Promise.withResolvers<void>();
    await page.route(`**/operations/${operation}`, async (route) => {
        const body = route.request().postData() ?? "{}";
        const answer = await fetch(`http://127.0.0.1:${port}/operations/${operation}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
        });
        const text = await answer.text();
        await released.promise;
        await route.fulfill({ status: answer.status, contentType: "application/json", body: text });
    });
    return released.resolve;
}

const noticeOf = (page: Page, text: string) => page.getByRole("listitem").filter({ hasText: text });

/** The list items that name the job number as a whole word, with its case: `S-2` is not in `notices-2` or `S-20`. */
const noticesNaming = (page: Page, number: string) =>
    page.getByRole("listitem").filter({ hasText: new RegExp(`(?<![\\w-])${number}(?![\\w-])`) });

describe("the front desk's notices on the Front desk page in chrome", () => {
    it("shows a Blocked notice and then a Done notice with the answer and file, and downloads the file", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        const calls = trackOperations(page);
        await openDesk(page, world.port);
        await calls.settled();
        const job = await createByFrontDesk(world, GATED);
        await waitForJobStatus(() => statusOf(world, job), "in_progress");

        world.releaseLead();
        await noticeOf(page, `${job.number} blocked`).filter({ hasText: REASON }).waitFor({ timeout: WAIT_MS });
        await invoke(world, "jobs.resume", { job: job.id, text: "The one on the web server." });
        const done = noticeOf(page, `${job.number} completed`);
        await done.waitFor({ timeout: WAIT_MS });

        t.assert.equal(await done.getByText(ANSWER_TEXT).count(), 1);
        const row = done.getByRole("listitem").filter({ hasText: world.file });
        t.assert.match((await row.textContent()) ?? "", new RegExp(`${FILE_CONTENT.length} bytes`));
        await row.getByRole("button", { name: "Copy path" }).waitFor({ timeout: WAIT_MS });
        await writeFile(world.file, "changed after completion");
        const download = page.waitForEvent("download", { timeout: WAIT_MS });
        await row.getByRole("button", { name: "Download" }).click();
        const saved = join(await mkdtemp(join(tmpdir(), "bob-desk-notice-saved-")), "saved");
        deferCleanup(() => rm(join(saved, ".."), { recursive: true, force: true }));
        await (await download).saveAs(saved);
        t.assert.deepEqual(await readFile(saved), FILE_CONTENT);
    });

    it("shows no notice for a job created directly, and holds none in the front desk's transcript", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        const direct = await createDirectly(world, "plain job");
        await waitForJobStatus(() => statusOf(world, direct), "in_progress");
        const answered = await createByFrontDesk(world, ANSWERED);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        const calls = trackOperations(page);
        await openDesk(page, world.port);
        await calls.settled();

        await invoke(world, "jobs.update", { job: direct.id, definitionOfDone: "it is finished" });
        await invoke(world, "jobs.complete", { job: direct.id, justification: "finished by hand" });
        await waitForJobStatus(() => statusOf(world, answered), "done");
        await noticeOf(page, `${answered.number} completed`).waitFor({ timeout: WAIT_MS });

        t.assert.equal(await noticesNaming(page, direct.number).count(), 0);
        const { entries } = (await invoke(world, "conversations.entries", {
            conversationId: world.desk,
            limit: 500,
        })) as { entries: unknown[] };
        t.assert.equal(JSON.stringify(entries).includes(ANSWER_TEXT), false);
    });
    it("shows a Done notice for the run the front desk started, and none for a team member's run of the entry", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        const calls = trackOperations(page);
        await openDesk(page, world.port);
        await calls.settled();

        const run = await askForRun(world);
        const done = noticeOf(page, `${run.number} completed`);
        await done.waitFor({ timeout: WAIT_MS });
        t.assert.equal(await done.getByText(ANSWER_TEXT).count(), 1);
        const { entries } = (await invoke(world, "conversations.entries", {
            conversationId: world.desk,
            limit: 500,
        })) as { entries: unknown[] };
        t.assert.equal(JSON.stringify(entries).includes(ANSWER_TEXT), false);

        const byTeamMember = (await invoke(world, "schedules.run", { name: ENTRY })) as Job;
        await waitForJobStatus(() => statusOf(world, byTeamMember), "done");
        // A job the front desk creates later ends after the team member's run, so its notice shows the run was passed.
        const later = await createByFrontDesk(world, ANSWERED);
        await noticeOf(page, `${later.number} completed`).waitFor({ timeout: WAIT_MS });
        t.assert.notEqual(byTeamMember.number, run.number);
        t.assert.equal(await noticesNaming(page, byTeamMember.number).count(), 0);
        t.assert.equal(await noticeOf(page, `${run.number} completed`).count(), 1);
    });

    it("shows each notice in its place by time among the front desk's entries after a reload", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        await sendToFrontDesk(world, "message one");
        const answered = await createByFrontDesk(world, ANSWERED);
        await waitForJobStatus(() => statusOf(world, answered), "done");
        await passLastChange(world, answered);
        await sendToFrontDesk(world, "message two");
        const cancelled = await createByFrontDesk(world, "cancelled job");
        await waitForJobStatus(() => statusOf(world, cancelled), "in_progress");
        await invoke(world, "jobs.cancel", { job: cancelled.id, justification: "no longer needed" });
        await passLastChange(world, cancelled);
        await sendToFrontDesk(world, "message three");
        const plain = await createByFrontDesk(world, "plain job");
        await waitForJobStatus(() => statusOf(world, plain), "in_progress");
        await invoke(world, "jobs.update", { job: plain.id, definitionOfDone: "it is finished" });
        await invoke(world, "jobs.complete", { job: plain.id, justification: "finished by hand" });
        await passLastChange(world, plain);
        await sendToFrontDesk(world, "message four");
        const blocked = await createByFrontDesk(world, BLOCKING);
        await waitForJobStatus(() => statusOf(world, blocked), "blocked");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openDesk(page, world.port);
        await noticeOf(page, `${blocked.number} blocked`).waitFor({ timeout: WAIT_MS });
        await page.reload();
        await page.waitForSelector("main .activity-chat");

        await noticeOf(page, `${blocked.number} blocked`).waitFor({ timeout: WAIT_MS });
        await noticeOf(page, `${plain.number} completed`).waitFor({ timeout: WAIT_MS });
        await noticeOf(page, `${cancelled.number} cancelled`).waitFor({ timeout: WAIT_MS });
        await noticeOf(page, `${answered.number} completed`).waitFor({ timeout: WAIT_MS });
        const text = (await page.locator("main").textContent()) ?? "";
        const places = [
            "message one",
            `${answered.number} completed`,
            "message two",
            `${cancelled.number} cancelled`,
            "message three",
            `${plain.number} completed`,
            "message four",
            `${blocked.number} blocked`,
        ].map((words) => text.indexOf(words));
        t.assert.equal(Math.min(...places) >= 0, true, `a text is missing from the page: ${places}`);
        t.assert.deepEqual(
            places,
            [...places].sort((a, b) => b - a),
        );
        t.assert.equal(await page.getByText(ANSWER_TEXT).count(), 1);
        t.assert.equal(await noticeOf(page, `${cancelled.number} cancelled`).getByText("Answer").count(), 0);
        t.assert.equal(await noticeOf(page, `${plain.number} completed`).getByText("Answer").count(), 0);
    });

    it("shows the run the front desk started in its place after a reload, beside a job it created", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        await sendToFrontDesk(world, "message one");
        const answered = await createByFrontDesk(world, ANSWERED);
        await waitForJobStatus(() => statusOf(world, answered), "done");
        await passLastChange(world, answered);
        const run = await askForRun(world);
        await waitForJobStatus(() => statusOf(world, run), "done");
        await passLastChange(world, run);
        await sendToFrontDesk(world, "message three");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openDesk(page, world.port);
        await page.reload();
        await page.waitForSelector("main .activity-chat");

        await noticeOf(page, `${run.number} completed`).waitFor({ timeout: WAIT_MS });
        await noticeOf(page, `${answered.number} completed`).waitFor({ timeout: WAIT_MS });
        const text = (await page.locator("main").textContent()) ?? "";
        const places = [
            "message one",
            `${answered.number} completed`,
            ASK_FOR_RUN,
            `${run.number} completed`,
            "message three",
        ].map((words) => text.indexOf(words));
        t.assert.equal(Math.min(...places) >= 0, true, `a text is missing from the page: ${places}`);
        t.assert.deepEqual(
            places,
            [...places].sort((a, b) => b - a),
        );
        t.assert.equal(await noticeOf(page, `${run.number} completed`).getByText(ANSWER_TEXT).count(), 1);
    });

    it("leaves out the notices from before the conversation was cleared, also after a reload", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        const before = await createByFrontDesk(world, ANSWERED);
        await waitForJobStatus(() => statusOf(world, before), "done");
        await passLastChange(world, before);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openDesk(page, world.port);
        await noticeOf(page, `${before.number} completed`).waitFor({ timeout: WAIT_MS });

        await page.click("main .desk-clear");
        await page.click("main .desk-clear-confirm");
        await noticeOf(page, `${before.number} completed`).waitFor({ state: "detached", timeout: WAIT_MS });
        const after = await createByFrontDesk(world, ANSWERED);
        await noticeOf(page, `${after.number} completed`).waitFor({ timeout: WAIT_MS });
        await page.reload();

        await noticeOf(page, `${after.number} completed`).waitFor({ timeout: WAIT_MS });
        t.assert.equal(await noticeOf(page, `${before.number} completed`).count(), 0);
    });

    it("shows a notice once when a rebuild and a delta both give it", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const world = await startWorld();
        const job = await createByFrontDesk(world, GATED);
        await waitForJobStatus(() => statusOf(world, job), "in_progress");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        const calls = trackOperations(page);
        let readsOfJob = 0;
        page.on("request", (request) => {
            if (request.url().endsWith("/operations/jobs.get")) readsOfJob++;
        });
        // The rebuild starts with its read of the entries, so holding it keeps the rebuild behind the watcher.
        const releaseRebuild = await holdReads(page, world.port, "conversations.entries");
        await openDesk(page, world.port);

        world.releaseLead();
        await noticeOf(page, `${job.number} blocked`).waitFor({ timeout: WAIT_MS });
        t.assert.equal(readsOfJob, 1);
        releaseRebuild();
        await until("the rebuild's read of the job", async () => readsOfJob >= 2, { timeoutMs: WAIT_MS });
        await calls.settled();

        t.assert.equal(await noticeOf(page, `${job.number} blocked`).count(), 1);
    });
});

/**
 * The job's answer on the Job page (S-006 REQ-003, AC-003.2 and AC-003.3): a Done job's answer and its files read before
 * the justification, the worklog and the history; Download saves the kept copy; Copy path puts the original path on the
 * clipboard on a page that is no secure context, or shows it selected when the copy command fails. The daemon runs in
 * this process, with a scripted lead that completes the job with an answer attaching two files.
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
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createNetworkListenerComponent } from "../../src/listeners/network_listener.ts";
import { networkSection } from "../../src/listeners/network_section.ts";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { waitForJobStatus } from "../support/job_status.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(120_000);
const UNUSED_CONFIGURED_PORT = 1;
const ANSWER_MARKER = "answer with files";
const ANSWER_TEXT = "The certificate is renewed, and the two files hold the details.";
const JUSTIFICATION = "The certificate renewed on the server";
const WORKLOG_TEXT = "checked the expiry date";
const FIRST_CONTENT = Buffer.from("first file, as it was at completion\n");
const SECOND_CONTENT = Buffer.from("second file, a little longer than the first one\n");

type Job = { id: string; number: string; status: string };
type World = {
    daemon: RunningDaemon;
    port: number;
    first: string;
    second: string;
    releaseLead(): void;
};

const textOf = (content: unknown): string =>
    typeof content === "string"
        ? content
        : (content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("");

/** A job whose first message holds the marker is set up and completed with the answer and files; others answer "done". */
function leadScript(fake: FauxProviderRegistration, files: string[], gate: Promise<void>): FauxResponseFactory {
    const respond: FauxResponseFactory = async (context) => {
        fake.appendResponses([respond]);
        const first = context.messages.find((message) => message.role === "user");
        if (first === undefined || !textOf(first.content).includes(ANSWER_MARKER)) return fauxAssistantMessage("done");
        const results = context.messages.filter((message) => message.role === "toolResult").length;
        if (results === 0) await gate;
        const calls = [
            fauxToolCall("update_job", { definitionOfDone: "The certificate is renewed" }, { id: "call-update" }),
            fauxToolCall(
                "complete_job",
                { justification: JUSTIFICATION, answer: ANSWER_TEXT, files },
                { id: "call-complete" },
            ),
        ];
        const call = calls[results];
        return call === undefined
            ? fauxAssistantMessage("done")
            : fauxAssistantMessage([call], { stopReason: "toolUse" });
    };
    return respond;
}

const asTeamMember = { actor: { kind: "team_member", wayIn: "command line" } } as const;

async function startWorld(): Promise<World> {
    const env: HermeticEnv = await createHermeticEnv();
    const folder = await mkdtemp(join(tmpdir(), "bob-answer-files-"));
    deferCleanup(() => rm(folder, { recursive: true, force: true }));
    const first = join(folder, "report.txt");
    const second = join(folder, "details.txt");
    await writeFile(first, FIRST_CONTENT);
    await writeFile(second, SECOND_CONTENT);
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    const gate = Promise.withResolvers<void>();
    fake.setResponses([leadScript(fake, [first, second], gate.promise)]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    await writeFile(
        join(env.configDir, "config.toml"),
        `[network]\naddress = "127.0.0.1"\nport = ${UNUSED_CONFIGURED_PORT}\n`,
    );
    const logger = createLogger({ stream: { write: () => true } });
    const agents = await createAgentsComponent({ logger });
    const jobs = await createJobsComponent({ agents, logger, turnEndRule: false });
    const network = createNetworkListenerComponent({ freePort: true });
    const daemon = runTestDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger,
        sections: [...agents.sections, networkSection],
        components: [agents.component, jobs.component, network],
        operations: [...agents.operations, ...jobs.operations],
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
    // The listener binds before the daemon is ready, and the operations of the ready phase refuse until then.
    await until(`the daemon to be ready (${daemon.phase()})`, () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });
    const port = network.address()?.port;
    if (port === undefined) throw new Error("the daemon is ready but the network listener has no port");
    return { daemon, port, first, second, releaseLead: gate.resolve };
}

const invoke = (world: World, name: string, input: unknown) => world.daemon.catalogue.invoke(name, input, asTeamMember);

const statusOf = async (world: World, job: Job) => ((await invoke(world, "jobs.get", { job: job.id })) as Job).status;

/** A job completed with the answer and the two files, with a worklog entry added before its lead completes it. */
async function completedJob(world: World): Promise<Job> {
    const job = (await invoke(world, "jobs.create", { text: ANSWER_MARKER })) as Job;
    await waitForJobStatus(() => statusOf(world, job), "in_progress");
    await invoke(world, "jobs.worklog.add", { job: job.id, text: WORKLOG_TEXT });
    world.releaseLead();
    await waitForJobStatus(() => statusOf(world, job), "done");
    return job;
}

async function openJob(page: Page, port: number, number: string): Promise<void> {
    await page.goto(pageUrl(port, `/ui/#/jobs/${number}`));
    await page.waitForSelector("main .job-field");
}

const fileRow = (page: Page, path: string) => page.getByRole("listitem").filter({ hasText: path });

describe("the job's answer on the Job page in chrome", () => {
    it("shows the answer and each file's path and size before the justification, the worklog and the history", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        const job = await completedJob(world);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await openJob(page, world.port, job.number);

        await page.getByText(ANSWER_TEXT).waitFor({ timeout: WAIT_MS });
        // The worklog sits in a tab not shown at first, so its text is there but hidden.
        await page.getByText(WORKLOG_TEXT).waitFor({ state: "attached", timeout: WAIT_MS });
        const text = (await page.locator("main").textContent()) ?? "";
        const positions = [
            text.indexOf(ANSWER_TEXT),
            text.indexOf(`${world.first}`),
            text.indexOf(`${world.second}`),
            text.indexOf(JUSTIFICATION),
            text.indexOf(WORKLOG_TEXT),
            text.indexOf("Resolution: none → "),
        ];
        t.assert.equal(Math.min(...positions) >= 0, true, `a text is missing from the page: ${positions}`);
        t.assert.deepEqual(
            positions,
            [...positions].sort((a, b) => a - b),
        );
        t.assert.match(
            (await fileRow(page, world.first).textContent()) ?? "",
            new RegExp(`${FIRST_CONTENT.length} bytes`),
        );
        t.assert.match(
            (await fileRow(page, world.second).textContent()) ?? "",
            new RegExp(`${SECOND_CONTENT.length} bytes`),
        );
    });

    it("downloads the first file as it was at completion", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const world = await startWorld();
        const job = await completedJob(world);
        await writeFile(world.first, "changed after completion");
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openJob(page, world.port, job.number);
        const row = fileRow(page, world.first);
        await row.waitFor({ timeout: WAIT_MS });

        const download = page.waitForEvent("download", { timeout: WAIT_MS });
        await row.getByRole("button", { name: "Download" }).click();
        const saved = join(await mkdtemp(join(tmpdir(), "bob-answer-saved-")), "saved");
        deferCleanup(() => rm(join(saved, ".."), { recursive: true, force: true }));
        await (await download).saveAs(saved);

        t.assert.deepEqual(await readFile(saved), FIRST_CONTENT);
    });

    it("puts the second file's original path on the clipboard of a page that is no secure context", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        const job = await completedJob(world);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openJob(page, world.port, job.number);
        t.assert.equal(await page.evaluate(() => window.isSecureContext), false);
        const row = fileRow(page, world.second);
        await row.waitFor({ timeout: WAIT_MS });

        const textAreas = await page.locator("textarea").count();
        await row.getByRole("button", { name: "Copy path" }).click();
        await page.evaluate(() => {
            const field = document.createElement("input");
            field.id = "paste-target";
            document.body.append(field);
            field.focus();
        });
        await page.keyboard.press("ControlOrMeta+V");

        t.assert.equal(await page.locator("#paste-target").inputValue(), world.second);
        t.assert.equal(await page.locator("textarea").count(), textAreas);
    });

    it("shows the path selected in a read-only field with the shortcut when the copy command fails", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        const job = await completedJob(world);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await page.addInitScript(() => {
            document.execCommand = () => false;
        });
        await openJob(page, world.port, job.number);
        const row = fileRow(page, world.second);
        await row.waitFor({ timeout: WAIT_MS });

        await row.getByRole("button", { name: "Copy path" }).click();

        const field = row.getByRole("textbox", { name: "Path to copy" });
        await field.waitFor({ timeout: WAIT_MS });
        t.assert.equal(await field.inputValue(), world.second);
        t.assert.equal(await field.getAttribute("readonly"), "");
        // The page selects the path in an effect after paint, so the field can show before its selection is set.
        await field.evaluate(
            (input: HTMLInputElement, expected: string) =>
                new Promise<void>((resolve) => {
                    const check = () =>
                        input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0) === expected
                            ? resolve()
                            : // biome-ignore lint/style/noRestrictedGlobals: this runs in the page, not in the test process
                              setTimeout(check, 10);
                    check();
                }),
            world.second,
            { timeout: WAIT_MS },
        );
        t.assert.match((await row.textContent()) ?? "", /Ctrl\+C|Cmd\+C/);

        await page.evaluate(() => (document.activeElement as HTMLElement).blur());

        t.assert.equal(await field.count(), 0);
    });

    it("shows the service's refusal of a download in place", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const world = await startWorld();
        const job = await completedJob(world);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        const refusal = "The answer file can't be read now";
        await page.route("**/jobs/*/answer/1", (route) =>
            route.fulfill({
                status: 409,
                contentType: "application/json; charset=utf-8",
                body: JSON.stringify({ error: { code: "busy", message: refusal } }),
            }),
        );
        await openJob(page, world.port, job.number);
        const row = fileRow(page, world.first);
        await row.waitFor({ timeout: WAIT_MS });

        await row.getByRole("button", { name: "Download" }).click();

        await row.getByRole("alert").waitFor({ timeout: WAIT_MS });
        t.assert.equal(await row.getByRole("alert").textContent(), refusal);
    });

    it("shows the resolution and justification and no answer for a cancelled job and one completed without an answer", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        const cancelled = (await invoke(world, "jobs.create", { text: "plain job" })) as Job;
        await waitForJobStatus(() => statusOf(world, cancelled), "in_progress");
        await invoke(world, "jobs.cancel", { job: cancelled.id, justification: "no longer needed" });
        const completed = (await invoke(world, "jobs.create", { text: "another plain job" })) as Job;
        await waitForJobStatus(() => statusOf(world, completed), "in_progress");
        await invoke(world, "jobs.update", { job: completed.id, definitionOfDone: "it is finished" });
        await invoke(world, "jobs.complete", { job: completed.id, justification: "finished by hand" });
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        const expected: [Job, string, string][] = [
            [cancelled, "cancelled", "no longer needed"],
            [completed, "completed", "finished by hand"],
        ];
        for (const [job, resolution, justification] of expected) {
            await openJob(page, world.port, job.number);
            // The justification is folded, so it is there but hidden until opened.
            await page
                .locator('main .job-field[data-field="justification"] .job-value')
                .waitFor({ state: "attached", timeout: WAIT_MS });
            t.assert.equal(
                await page.locator('main .job-field[data-field="resolution"] .job-value').textContent(),
                resolution,
            );
            t.assert.equal(
                await page.locator('main .job-field[data-field="justification"] .job-value').textContent(),
                justification,
            );
            t.assert.equal(await page.locator("main [data-section='answer']").count(), 0);
            t.assert.equal(await page.locator(".error").count(), 0);
        }
    });
});

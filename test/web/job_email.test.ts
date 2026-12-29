/**
 * The email section of the Job page (S-009 REQ-018, AC-018.1; S-006 REQ-003): a job that came by email shows its
 * account, sender, subject, saved message, attachments, job thread, request mark and mail category, and offers no
 * download. The Board's search finds such a job by its mail category (S-006 AC-002.6). The daemon runs in this
 * process, with a scripted lead, so the test sets the request mark and the category when it chooses.
 */
import { writeFile } from "node:fs/promises";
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
import { createAccounts } from "../../src/accounts/accounts.ts";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { RunningDaemon } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createNetworkListenerComponent } from "../../src/listeners/network_listener.ts";
import { createMailComponent } from "../../src/mail/mail_component.ts";
import { composeMessage } from "../../src/mail/mime.ts";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { type FakeMailServer, startFakeMailServer } from "../support/fake_mail_server.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { pastTimeText } from "../support/local_time_text.ts";
import { createTestClock } from "../support/schedule_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(120_000);
const ADDRESS = "bob@example.test";
const SENDER = "ann@example.test";
const PASSWORD = "s3cret";
const CLOCK_START = "2026-03-02T11:00:00.000Z";
const UNUSED_CONFIGURED_PORT = 1;
const HOLD_MARKER = "hold the mark";
const SORT_MARKER = "sort this one";
const CATEGORY = "Invoices";
const REPORT = { filename: "report.pdf", contentType: "application/pdf", content: Buffer.alloc(10_240, 7) };
const TIME_ZONE = "Asia/Kolkata";
const DATE_HEADER = "Thu, 05 Mar 2026 10:09:00 +0000";
const DATE_ISO = "2026-03-05T10:09:00.000Z";
const NOTE = { filename: "note.txt", contentType: "text/plain", content: Buffer.from("remember the milk") };

type Job = { id: string; number: string };
type World = { daemon: RunningDaemon; server: FakeMailServer; port: number; markRequest(): void };

const textOf = (content: unknown): string =>
    typeof content === "string"
        ? content
        : (content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("");

/**
 * Answers "done", except for a job whose first message holds a marker: its lead waits, then marks the request, or
 * records the category for the other marker.
 */
function leadScript(fake: FauxProviderRegistration, gate: Promise<void>): FauxResponseFactory {
    const respond: FauxResponseFactory = async (context) => {
        fake.appendResponses([respond]);
        const first = context.messages.find((message) => message.role === "user");
        const request = first === undefined ? "" : textOf(first.content);
        const isSorted = request.includes(SORT_MARKER);
        const isHeld = isSorted || request.includes(HOLD_MARKER);
        const hasAnswered = context.messages.some((message) => message.role === "assistant");
        if (!isHeld || hasAnswered) return fauxAssistantMessage("done");
        await gate;
        const call = isSorted
            ? fauxToolCall("set_category", { category: CATEGORY }, { id: "call-category" })
            : fauxToolCall("mark_request", { marked: true }, { id: "call-mark" });
        return fauxAssistantMessage([call], { stopReason: "toolUse" });
    };
    return respond;
}

async function writeConfig(env: HermeticEnv, fake: FauxProviderRegistration, server: FakeMailServer): Promise<void> {
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: fake.getModel().provider, defaultModel: "model-one" }),
    );
    await writeFile(
        join(env.configDir, "config.toml"),
        [
            `[network]\naddress = "127.0.0.1"\nport = ${UNUSED_CONFIGURED_PORT}\n`,
            "[[mail_account]]",
            'name = "work"',
            'kind = "owned"',
            `address = "${ADDRESS}"`,
            `login = "${ADDRESS}"`,
            'imap_host = "127.0.0.1"',
            `imap_port = ${server.imapPort}`,
            'imap_security = "none"',
            'auth = "password_command"',
            `password_command = ["printf", "%s", "${PASSWORD}"]`,
            "[[mail_account.categories]]",
            `name = "${CATEGORY}"`,
            'description = "Bills to pay."',
            'action = "record"',
            "",
        ].join("\n"),
    );
}

/** The agents, jobs, mail and network listener components in this process, watching the account's inbox. */
async function startWorld(): Promise<World> {
    const env = await createHermeticEnv();
    const server = await startFakeMailServer();
    server.addAccount({ address: ADDRESS, login: ADDRESS, password: PASSWORD });
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    const gate = Promise.withResolvers<void>();
    fake.setResponses([leadScript(fake, gate.promise)]);
    await writeConfig(env, fake, server);

    const log: string[] = [];
    const logger = createLogger({ verbose: true, stream: { write: (line) => log.push(String(line)) > 0 } });
    const agents = await createAgentsComponent({ logger });
    const jobs = await createJobsComponent({ agents, logger, turnEndRule: false });
    const accounts = createAccounts({ clock: createTestClock(new Date(CLOCK_START)) });
    const mail = await createMailComponent({ logger, accounts });
    const network = createNetworkListenerComponent({ freePort: true });
    const provider = fake.getModel().provider;
    const daemon = runTestDaemon({
        agents,
        jobs,
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger,
        sections: agents.sections,
        components: [agents.component, jobs.component, mail.component, network],
        operations: [...agents.operations, ...jobs.operations],
        accounts,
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
    await until("intake to watch the inbox", () => (log.join("").includes("mail intake watching") ? true : undefined), {
        timeoutMs: WAIT_MS,
    });
    const port = await until("the network listener", () => network.address()?.port, { timeoutMs: WAIT_MS });
    return { daemon, server, port, markRequest: gate.resolve };
}

const asTeamMember = { actor: { kind: "team_member", wayIn: "command line" } } as const;

async function deliver(
    world: World,
    subject: string,
    attachments: (typeof REPORT)[] = [],
    dateHeader?: string,
): Promise<Job> {
    const sent = await composeMessage({ from: SENDER, to: [ADDRESS], subject, text: "please look", attachments });
    const raw =
        dateHeader === undefined
            ? sent.raw
            : Buffer.from(sent.raw.toString().replace(/^Date: .*$/m, `Date: ${dateHeader}`));
    world.server.deliver(ADDRESS, raw);
    return until(
        "the job of the email",
        async () => {
            const { jobs } = (await world.daemon.catalogue.invoke("jobs.list", {}, asTeamMember)) as {
                jobs: (Job & { request: { text: string } })[];
            };
            return jobs.find((job) => job.request.text.includes(`Subject: ${subject}`));
        },
        { timeoutMs: WAIT_MS },
    );
}

async function openJob(page: Page, port: number, number: string): Promise<void> {
    await page.goto(pageUrl(port, `/ui/#/jobs/${number}`));
    await page.waitForSelector("main .job-field");
}

/** A field of the job's email: the email card's, or the mail account and request mark in the details card. */
const emailField = (page: Page, name: string) =>
    page.locator(`main :is(.job-email, .job-details) [data-field="${name}"]`);

describe("the Job page's email section in chrome", () => {
    it("shows the account, sender, subject, saved message, attachments, thread and request mark", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        const job = await deliver(world, "Files for you", [REPORT, NOTE]);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await openJob(page, world.port, job.number);

        await page.waitForSelector("main .job-email");
        t.assert.equal(await emailField(page, "account").locator(".job-value").textContent(), "work");
        t.assert.equal(await emailField(page, "sender").locator(".job-value").textContent(), SENDER);
        t.assert.equal(await emailField(page, "subject").locator(".job-value").textContent(), "Files for you");
        t.assert.match((await emailField(page, "message").locator(".job-value").textContent()) ?? "", /please look/);
        t.assert.deepEqual(await page.locator("main .job-email .job-attachment").allTextContents(), [
            "report.pdf, 10240 bytes",
            "note.txt, 17 bytes",
        ]);
        const thread = await page.locator("main .job-email .job-thread-entry").allTextContents();
        t.assert.equal(thread.length, 1);
        t.assert.match(thread[0] ?? "", /received/);
        t.assert.match(thread[0] ?? "", /ann@example\.test/);
        t.assert.match(thread[0] ?? "", /bob@example\.test/);
        t.assert.match(thread[0] ?? "", /Files for you/);
        t.assert.equal(await emailField(page, "request-mark").locator(".job-value").textContent(), "Not set");
        t.assert.equal(await emailField(page, "category").locator(".job-value").textContent(), "None");
    });

    it("shows the mail category without a reload once the lead records it, ac_018_1", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        const job = await deliver(world, `A bill, ${SORT_MARKER}`);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openJob(page, world.port, job.number);
        await page.waitForSelector("main .job-email");
        t.assert.equal(await emailField(page, "category").locator(".job-value").textContent(), "None");

        world.markRequest();

        await page.waitForFunction(
            (wanted) =>
                document.querySelector('main .job-details [data-field="category"] .job-value')?.textContent === wanted,
            CATEGORY,
            { timeout: WAIT_MS },
        );
        await page.reload();
        await page.waitForSelector("main .job-email");
        t.assert.equal(await emailField(page, "category").locator(".job-value").textContent(), CATEGORY);
    });

    it("finds a job on the Board by its mail category, and shows every job again once the text is cleared (S-006 AC-002.6)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        const sorted = await deliver(world, `A bill, ${SORT_MARKER}`);
        const plain = await deliver(world, "Lunch on Friday");
        const typed = (await world.daemon.catalogue.invoke("jobs.create", { text: "tidy up" }, asTeamMember)) as Job;
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        const shown = async () =>
            (
                await page
                    .locator("main .board-column .board-card a[href^='#/jobs/']")
                    .evaluateAll((links) => links.map((link) => link.getAttribute("href")))
            ).sort();
        const every = [sorted, plain, typed].map((job) => `#/jobs/${job.number}`).sort();
        const waitForCards = (wanted: number) =>
            page.waitForFunction(
                (count) => document.querySelectorAll("main .board-column .board-card").length === count,
                wanted,
                { timeout: WAIT_MS },
            );
        await page.goto(pageUrl(world.port, "/ui/#/board"));
        await waitForCards(every.length);
        const find = page.getByRole("searchbox", { name: "Find a job" });

        // The Board holds the job before its lead records the category: the search matches what the feed brought.
        await find.fill("Invoic");
        await waitForCards(0);
        world.markRequest();
        await waitForCards(1);
        t.assert.deepEqual(await shown(), [`#/jobs/${sorted.number}`]);

        await find.fill("");
        await waitForCards(every.length);
        t.assert.deepEqual(await shown(), every);
    });

    it("shows an email's date in the browser's time zone, not as an ISO string (S-006 AC-005.6)", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        const job = await deliver(world, "Dated", [], DATE_HEADER);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await (await browser.newContext({ timezoneId: TIME_ZONE, locale: "en-US" })).newPage();

        await openJob(page, world.port, job.number);

        await page.waitForSelector("main .job-email .job-thread-entry");
        const entry = (await page.locator("main .job-email .job-thread-entry").textContent()) ?? "";
        t.assert.equal(entry.endsWith(`, ${pastTimeText(DATE_ISO, TIME_ZONE)}`), true, entry);
        t.assert.doesNotMatch(entry, /\d{4}-\d{2}-\d{2}T/);
    });

    it("offers no link or button that fetches an attachment", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const world = await startWorld();
        const job = await deliver(world, "Files for you", [REPORT]);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await openJob(page, world.port, job.number);

        await page.waitForSelector("main .job-email .job-attachment");
        t.assert.equal(await page.locator("main .job-email a, main .job-email button").count(), 0);
    });

    it("shows no email section for a job that did not come by email", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const world = await startWorld();
        const job = (await world.daemon.catalogue.invoke("jobs.create", { text: "tidy up" }, asTeamMember)) as Job;
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();

        await openJob(page, world.port, job.number);

        t.assert.equal(await page.locator("main .job-email").count(), 0);
    });

    it("shows the request mark without a reload once the lead sets it", { timeout: TEST_TIMEOUT_MS }, async (t) => {
        const world = await startWorld();
        const job = await deliver(world, `Mark this, ${HOLD_MARKER}`);
        const browser = await launchBrowser(t, "chrome");
        if (browser === undefined) return;
        const page = await browser.newPage();
        await openJob(page, world.port, job.number);
        await page.waitForSelector("main .job-email");
        t.assert.equal(await emailField(page, "request-mark").locator(".job-value").textContent(), "Not set");

        world.markRequest();

        await page.waitForFunction(
            () =>
                document.querySelector('main .job-details [data-field="request-mark"] .job-value')?.textContent ===
                "Set",
            undefined,
            { timeout: WAIT_MS },
        );
    });
});

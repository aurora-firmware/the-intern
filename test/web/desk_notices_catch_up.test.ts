/**
 * The front desk's missed notices on the Front desk page (S-006 REQ-014, AC-014.4): after the instance feed ends with
 * `lagging`, the page shows, once it has subscribed again, the notices of the jobs it missed, with no reload and no
 * banner, and none twice; a page opened while the feed can't be reached shows none from before the history it shows.
 * The daemon runs in this process, with a scripted model that leads the jobs; the browser goes through the test proxy,
 * which forces the feed's end.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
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
import { type RunningDaemon, runDaemon } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createDeskComponent } from "../../src/desk/desk_component.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createNetworkListenerComponent } from "../../src/listeners/network_listener.ts";
import { networkSection } from "../../src/listeners/network_section.ts";
import { launchBrowser, pageUrl } from "../support/browser.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { trackOperations } from "../support/hold_read.ts";
import { waitForJobStatus } from "../support/job_status.ts";
import { scaled } from "../support/time_scale.ts";
import { startWebProxy, type WebProxy } from "../support/web_proxy.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 20;
const TEST_TIMEOUT_MS = scaled(120_000);
const UNUSED_CONFIGURED_PORT = 1;
const ANSWERED = "answered job";
const BLOCKING = "blocking job";
const REASON = "Which certificate should be renewed?";
const ANSWER_TEXT = "The certificate is renewed.";

type Job = { id: string; number: string; status: string };
type World = { daemon: RunningDaemon; port: number; desk: string };

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const textOf = (content: unknown): string =>
    typeof content === "string"
        ? content
        : (content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("");

/** The lead's script, by the marker in its first message: the answered job completes with an answer, the blocking job blocks. */
function modelScript(fake: FauxProviderRegistration): FauxResponseFactory {
    const respond: FauxResponseFactory = async (context) => {
        fake.appendResponses([respond]);
        const first = context.messages.find((message) => message.role === "user");
        const opening = first === undefined ? "" : textOf(first.content);
        const results = context.messages.filter((message) => message.role === "toolResult").length;
        const update = fauxToolCall("update_job", { definitionOfDone: "The certificate is renewed" }, { id: "update" });
        const block = fauxToolCall("block_job", { reason: REASON }, { id: "block" });
        const complete = fauxToolCall(
            "complete_job",
            { justification: "renewed", answer: ANSWER_TEXT },
            { id: "complete" },
        );
        let calls: ReturnType<typeof fauxToolCall>[] = [];
        if (opening.includes(ANSWERED)) calls = [update, complete];
        else if (opening.includes(BLOCKING)) calls = [update, block];
        const call = calls[results];
        return call === undefined
            ? fauxAssistantMessage("done")
            : fauxAssistantMessage([call], { stopReason: "toolUse" });
    };
    return respond;
}

const asTeamMember = { actor: { kind: "team_member", wayIn: "command line" } } as const;

/** The front desk's conversation, asked until the daemon is ready to answer. */
async function deskConversation(daemon: RunningDaemon, deadline: number): Promise<string> {
    for (;;) {
        try {
            const desk = (await daemon.catalogue.invoke("desk.get", {}, asTeamMember)) as { conversationId: string };
            return desk.conversationId;
        } catch (error) {
            if ((error as { code?: string }).code !== "unavailable" || Date.now() > deadline) throw error;
            await sleep(POLL_MS);
        }
    }
}

async function startWorld(): Promise<World> {
    const env = await createHermeticEnv();
    cleanups.push(() => env.dispose());
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    cleanups.push(async () => fake.unregister());
    fake.setResponses([modelScript(fake)]);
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
    const desk = await createDeskComponent({ agents, jobs, logger });
    const network = createNetworkListenerComponent({ freePort: true });
    const daemon = runDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger,
        sections: [...agents.sections, networkSection],
        components: [agents.component, jobs.component, desk.component, network],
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
    cleanups.push(() => daemon.stop());
    const deadline = Date.now() + WAIT_MS;
    let port = network.address()?.port;
    while (port === undefined) {
        if (Date.now() > deadline) throw new Error("timed out waiting for the network listener");
        await sleep(POLL_MS);
        port = network.address()?.port;
    }
    return { daemon, port, desk: await deskConversation(daemon, deadline) };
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

/** Creates an answered job and a blocking one, and waits until they are Done and Blocked. */
async function finishOneAndBlockOne(world: World): Promise<{ answered: Job; blocked: Job }> {
    const answered = await createByFrontDesk(world, ANSWERED);
    const blocked = await createByFrontDesk(world, BLOCKING);
    await waitForJobStatus(() => statusOf(world, answered), "done");
    await waitForJobStatus(() => statusOf(world, blocked), "blocked");
    return { answered, blocked };
}

async function openDesk(page: Page, port: number): Promise<void> {
    await page.goto(pageUrl(port, "/ui/#/desk"));
    await page.waitForSelector("main details.activity");
}

const noticeOf = (page: Page, text: string) => page.getByRole("listitem").filter({ hasText: text });

const callsTo = (proxy: WebProxy, operation: string) =>
    proxy.requests().filter((request) => request.url.endsWith(`/operations/${operation}`)).length;

async function until(wanted: string, isTrue: () => boolean): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (!isTrue()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${wanted}`);
        await sleep(POLL_MS);
    }
}

/** Ends the feed with `lagging` and waits until the page has read the jobs again, which is how it catches up. */
async function endFeedAndWaitForReads(proxy: WebProxy, page: Page, calls: { settled(): Promise<void> }) {
    const before = callsTo(proxy, "jobs.list");
    proxy.forceFeedEnd("lagging");
    await until("the page's read of the jobs after the new snapshot", () => callsTo(proxy, "jobs.list") > before);
    await calls.settled();
    await page.evaluate(() => undefined);
}

describe("the front desk's missed notices on the Front desk page in chrome", () => {
    it("shows the Done and Blocked notices of jobs it missed once, with no banner, when the feed ends lagging", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        const proxy = await startWebProxy();
        cleanups.push(() => proxy.stop());
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();
        const calls = trackOperations(page);
        await openDesk(page, world.port);
        await calls.settled();

        proxy.dropFeedEvents();
        const { answered, blocked } = await finishOneAndBlockOne(world);
        t.assert.equal(await noticeOf(page, answered.number).count(), 0);
        proxy.forceFeedEnd("lagging");

        const done = noticeOf(page, `${answered.number} completed`);
        await done.waitFor({ timeout: WAIT_MS });
        await noticeOf(page, `${blocked.number} blocked`).filter({ hasText: REASON }).waitFor({ timeout: WAIT_MS });
        t.assert.equal(await done.getByText(ANSWER_TEXT).count(), 1);
        t.assert.equal(await page.locator(".connection-banner").count(), 0);
    });

    it("shows no notice twice once it has caught up and the feed ends lagging again", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        const proxy = await startWebProxy();
        cleanups.push(() => proxy.stop());
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();
        const calls = trackOperations(page);
        await openDesk(page, world.port);
        await calls.settled();
        proxy.dropFeedEvents();
        const { answered, blocked } = await finishOneAndBlockOne(world);
        proxy.forceFeedEnd("lagging");
        await noticeOf(page, `${answered.number} completed`).waitFor({ timeout: WAIT_MS });
        await noticeOf(page, `${blocked.number} blocked`).waitFor({ timeout: WAIT_MS });
        await calls.settled();

        await endFeedAndWaitForReads(proxy, page, calls);

        t.assert.equal(await noticeOf(page, `${answered.number} completed`).count(), 1);
        t.assert.equal(await noticeOf(page, `${blocked.number} blocked`).count(), 1);
    });

    it("shows no notice from before the history it shows, and the later ones, when the page opened while the feed couldn't be reached", {
        timeout: TEST_TIMEOUT_MS,
    }, async (t) => {
        const world = await startWorld();
        const earlier = await createByFrontDesk(world, ANSWERED);
        await waitForJobStatus(() => statusOf(world, earlier), "done");
        const proxy = await startWebProxy();
        cleanups.push(() => proxy.stop());
        const browser = await launchBrowser(t, "chrome", { proxyPort: proxy.port });
        if (browser === undefined) return;
        const page = await browser.newPage();
        const calls = trackOperations(page);
        const release = proxy.holdUnavailable("jobs.list");
        await openDesk(page, world.port);
        await calls.settled();
        release();
        await endFeedAndWaitForReads(proxy, page, calls);

        proxy.dropFeedEvents();
        const { answered, blocked } = await finishOneAndBlockOne(world);
        proxy.forceFeedEnd("lagging");

        await noticeOf(page, `${answered.number} completed`).waitFor({ timeout: WAIT_MS });
        await noticeOf(page, `${blocked.number} blocked`).waitFor({ timeout: WAIT_MS });
        t.assert.equal(await noticeOf(page, earlier.number).count(), 0);
    });
});

import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type FauxProviderRegistration, fauxAssistantMessage, type Message, type Models } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createLogger } from "../../src/daemon/logger.ts";
import { submitInput, waitForSubmission } from "../../src/host/conversation_control.ts";
import { type HarnessHost, internalHarness, openHarnessHost } from "../../src/host/harness_host.ts";
import { continueWithHeld, createInvokedConversations, parkConversation } from "../../src/host/invocation.ts";
import { REPORT_KIND, startReportDelivery } from "../../src/host/reports.ts";
import {
    createSeatedConversation,
    type ParkedState,
    readConversationMeta,
    type SeatActor,
} from "../../src/host/seating.ts";
import { STEER_RECORD_KIND, steerConversation } from "../../src/host/steering.ts";
import type { Seat } from "../../src/roles/role_model.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(10_000);
const POLL_MS = 20;
const logger = createLogger({ stream: { write: () => true } });
const STEERER: SeatActor = { kind: "team_member", wayIn: "command line" };

const fakes: FauxProviderRegistration[] = [];
const envs: HermeticEnv[] = [];
const hosts: HarnessHost[] = [];
const deliveries: { stop(): void }[] = [];
const releases: (() => void)[] = [];

afterEach(async () => {
    for (const release of releases.splice(0)) release();
    for (const delivery of deliveries.splice(0)) delivery.stop();
    for (const host of hosts.splice(0)) await host.close();
    for (const fake of fakes.splice(0)) fake.unregister();
    for (const env of envs.splice(0)) await env.dispose();
});

function modelsFor(fake: FauxProviderRegistration): Models {
    const implementation = getApiProvider(fake.api);
    assert.ok(implementation, "the fake model's api is registered");
    const models = createModels();
    models.setProvider(
        createProvider({
            id: fake.getModel().provider,
            auth: { apiKey: { name: "Fake", resolve: async () => ({ auth: {} }) } },
            models: fake.models,
            api: { stream: implementation.stream, streamSimple: implementation.streamSimple },
        }),
    );
    return models;
}

const textOf = (message: Message): string =>
    typeof message.content === "string"
        ? message.content
        : message.content.map((block) => ("text" in block ? block.text : "")).join("");

async function createFixture() {
    const env = await createHermeticEnv();
    envs.push(env);
    const fake = registerFauxProvider({ models: [{ id: "model-one" }] });
    fakes.push(fake);
    const holds = new Map<string, Promise<void>>();
    const answer = async (context: { messages: Message[] }) => {
        fake.appendResponses([answer]);
        const lastUser = context.messages.filter((message) => message.role === "user").at(-1);
        const prompt = lastUser === undefined ? "" : textOf(lastUser);
        await holds.get(prompt);
        return fauxAssistantMessage(prompt.startsWith("job") ? `report of ${prompt}` : "invoker answer");
    };
    fake.setResponses([answer]);
    const host = await openHarnessHost({
        databaseFile: join(env.root, "state.sqlite"),
        models: modelsFor(fake),
        harnessSettings: {},
        extensions: [],
        defaultCwd: process.cwd(),
        logger,
    });
    hosts.push(host);
    const seat: Seat = {
        role: "developer",
        model: `${fake.getModel().provider}/model-one`,
        workspace: env.root,
        instructions: "Write code.",
        tools: ["read"],
        skills: [],
    };
    const actor: SeatActor = { kind: "agent", conversationId: "1", role: "lead" };
    const startInvoker = async (): Promise<string> => {
        const { conversationId } = await createSeatedConversation(host, {
            scope: "start-job",
            key: "invoker",
            job: { jobId: "job-1", isLead: true, origin: { kind: "request", wayIn: "cli" }, depth: 0 },
            seat,
            actor,
        });
        const { submissionId } = await submitInput(host, conversationId, {
            content: "the earlier input",
            requestId: "earlier",
            busyMode: "followUp",
        });
        await waitForSubmission(host, submissionId, WAIT_MS);
        return conversationId;
    };
    const holdAnswerTo = (prompt: string): (() => void) => {
        let release: () => void = () => {};
        holds.set(prompt, new Promise<void>((resolve) => (release = resolve)));
        releases.push(() => release());
        return release;
    };
    const invoke = (invokingId: string, prompts: string[], parked?: ParkedState) =>
        createInvokedConversations(host, {
            invokingId,
            callId: "call-1",
            agents: prompts.map((jobPrompt) => ({ seat, contextMode: "clean", jobPrompt })),
            actor,
            ...(parked !== undefined && { parked }),
        });
    const startDelivery = async () => {
        deliveries.push(await startReportDelivery(host, { logger }));
    };
    return { host, startInvoker, holdAnswerTo, invoke, startDelivery };
}

type Data = { at?: unknown; content?: string };

async function dataOfKind(host: HarnessHost, conversationId: string, kind: string): Promise<Data[]> {
    const conversation = await internalHarness(host).conversation(
        Number(conversationId) as ConversationId,
        BACKGROUND_CONTEXT,
    );
    const page = await conversation?.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT);
    return (page?.items ?? []).filter((entry) => entry.kind === kind).map((entry) => entry.data as Data);
}

async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (!(await condition())) {
        if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
}

// The Harness runs on its default clock, `Date.now`, because the host passes no `HarnessOptions.now`.
function assertWithin(data: Data, bounds: { before: number; after: number }): void {
    assert.equal(typeof data.at, "number", "the entry's data carries a number `at`");
    const at = data.at as number;
    assert.ok(at >= bounds.before && at <= bounds.after, `${at} is within ${bounds.before} and ${bounds.after}`);
}

const steerInput = (content: string) => ({ content, mode: "followUp" as const, actor: STEERER, requestId: content });

describe("the time on a steer and a report the host writes", () => {
    it("stamps a steer placed as input", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();

        const before = Date.now();
        const result = await steerConversation(fixture.host, invokerId, steerInput("placed steer"));
        const after = Date.now();

        assert.equal(result.held, false);
        const [placed] = (await dataOfKind(fixture.host, invokerId, STEER_RECORD_KIND)).filter(
            (data) => data.content === "placed steer",
        );
        assertWithin(placed as Data, { before, after });
    });

    it("stamps a steer held for a parked lead", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await parkConversation(fixture.host, invokerId, { waitingFor: "reports", continueOn: "each" });

        const before = Date.now();
        const result = await steerConversation(fixture.host, invokerId, steerInput("held steer"));
        const after = Date.now();

        assert.equal(result.held, true);
        const [held] = await dataOfKind(fixture.host, invokerId, STEER_RECORD_KIND);
        assertWithin(held as Data, { before, after });
    });

    it("stamps a held steer when it is delivered after the park", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await parkConversation(fixture.host, invokerId, { waitingFor: "reports", continueOn: "each" });
        await steerConversation(fixture.host, invokerId, steerInput("held steer"));

        const before = Date.now();
        await continueWithHeld(fixture.host, invokerId);
        const delivered = async () =>
            (await dataOfKind(fixture.host, invokerId, STEER_RECORD_KIND)).filter((data) => data.content !== undefined);
        await until(async () => (await delivered()).length === 1, "the held steer to be placed");
        const after = Date.now();

        assertWithin((await delivered())[0] as Data, { before, after });
    });

    it("stamps a report delivered to an invoker", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await fixture.startDelivery();

        const before = Date.now();
        await fixture.invoke(invokerId, ["job A"]);
        const reports = () => dataOfKind(fixture.host, invokerId, REPORT_KIND);
        await until(async () => (await reports()).length === 1, "the report to be placed");
        const after = Date.now();

        assertWithin((await reports())[0] as Data, { before, after });
    });

    it("stamps each held report when it is delivered after the last report", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await fixture.startDelivery();
        const releaseB = fixture.holdAnswerTo("job B");
        const parked: ParkedState = { waitingFor: "reports", continueOn: "all" };
        await fixture.invoke(invokerId, ["job A", "job B"], parked);
        await parkConversation(fixture.host, invokerId, parked);
        const heldReports = async () =>
            ((await readConversationMeta(fixture.host, invokerId))?.held ?? []).filter(
                (message) => message.kind === REPORT_KIND,
            );
        await until(async () => (await heldReports()).length === 1, "the first report to be held");
        assert.equal((await dataOfKind(fixture.host, invokerId, REPORT_KIND)).length, 0, "no report is placed yet");

        const before = Date.now();
        releaseB();
        const reports = () => dataOfKind(fixture.host, invokerId, REPORT_KIND);
        await until(async () => (await reports()).length === 2, "both reports to be placed");
        const after = Date.now();

        for (const report of await reports()) assertWithin(report, { before, after });
    });
});

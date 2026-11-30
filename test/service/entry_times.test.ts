import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { type ConversationId, defineEntry } from "@earendil-works/pi-durable";
import { createLogger } from "../../src/daemon/logger.ts";
import {
    type ConversationDelta,
    createObservationFeed,
    type ObservationFeed,
} from "../../src/feed/observation_feed.ts";
import { submitInput, waitForSubmission } from "../../src/host/conversation_control.ts";
import { type HarnessHost, type HostEntry, internalHarness, openHarnessHost } from "../../src/host/harness_host.ts";
import { STEER_RECORD_KIND, steerConversation } from "../../src/host/steering.ts";
import { readEntriesPage } from "../../src/service/conversation_entries.ts";
import { createFakeModel } from "../support/fake_model.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { withoutTime } from "../support/without_time.ts";

const SUBMISSION_TIMEOUT_MS = scaled(10_000);
const NEXT_TIMEOUT_MS = scaled(5000);

type FakeModel = ReturnType<typeof createFakeModel>;

const fakes: FakeModel[] = [];
const envs: HermeticEnv[] = [];
const hosts: HarnessHost[] = [];
const feeds: ObservationFeed[] = [];

afterEach(async () => {
    for (const feed of feeds.splice(0)) feed.close();
    for (const host of hosts.splice(0)) await host.close();
    for (const fake of fakes.splice(0)) fake.unregister();
    for (const env of envs.splice(0)) await env.dispose();
});

function modelsFor(fake: FakeModel): Models {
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

async function openFixture() {
    const env = await createHermeticEnv();
    envs.push(env);
    const fake = createFakeModel(() => "ok");
    fakes.push(fake);
    const host = await openHarnessHost({
        databaseFile: join(env.root, "state.sqlite"),
        models: modelsFor(fake),
        harnessSettings: {},
        extensions: [],
        defaultCwd: process.cwd(),
        logger: createLogger({ stream: { write: () => true } }),
    });
    hosts.push(host);
    const feed = createObservationFeed({ host });
    feeds.push(feed);
    const agentModel = `${fake.getModel().provider}/${fake.getModel().id}`;
    const conversationId = await host.createConversation({ agent: { model: agentModel } });
    return { host, feed, conversationId };
}

const DATA_TIME = 1_700_000_000_000;
const FIRST_MESSAGE_TIME = 1_600_000_000_000;
const SECOND_MESSAGE_TIME = 1_600_000_005_000;

const timedNote = defineEntry<{ at: number; text: string }>("intern.test-timed");
const untimedNote = defineEntry<{ text: string }>("intern.test-untimed");
const messageNote = defineEntry<{ at?: number; text: string }>("test.message-note");

const userMessage = (timestamp: unknown) => ({ role: "user", content: "hello", timestamp });

async function append(
    host: HarnessHost,
    conversationId: string,
    write: (tx: never, id: ConversationId) => Promise<unknown>,
) {
    const id = Number(conversationId) as ConversationId;
    await internalHarness(host).commit(async (tx) => {
        await write(tx as never, id);
    }, BACKGROUND_CONTEXT);
}

async function entriesOf(host: HarnessHost, conversationId: string): Promise<HostEntry[]> {
    return (await readEntriesPage(host, { conversationId, limit: 500, order: "ascending" })).entries;
}

async function deltaEntriesUntil(
    fixture: Awaited<ReturnType<typeof openFixture>>,
    write: () => Promise<void>,
    count: number,
): Promise<HostEntry[]> {
    const subscription = await fixture.feed.subscribeConversation(fixture.conversationId);
    await write();
    const seen: ConversationDelta[] = [];
    const entries = () => seen.flatMap((delta) => delta.entries);
    while (entries().length < count) {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("timed out waiting for the next delta")), NEXT_TIMEOUT_MS);
        });
        try {
            const result = await Promise.race([subscription.next(), timeout]);
            assert.ok("delta" in result, "the subscription stays open");
            seen.push(result.delta);
        } finally {
            clearTimeout(timer);
        }
    }
    subscription.close();
    return entries();
}

const byKind = (entries: readonly HostEntry[], kind: string) => entries.find((entry) => entry.kind === kind);

async function writeTimedEntries(host: HarnessHost, conversationId: string): Promise<void> {
    await append(host, conversationId, async (tx: never, id) => {
        const transaction = tx as { appendEntry: (...args: unknown[]) => Promise<unknown> };
        await transaction.appendEntry(messageNote, id, {
            data: { at: DATA_TIME, text: "both" },
            model: [userMessage(FIRST_MESSAGE_TIME), userMessage(SECOND_MESSAGE_TIME)],
        });
        await transaction.appendEntry(timedNote, id, { data: { at: DATA_TIME, text: "timed" } });
        await transaction.appendEntry(untimedNote, id, { data: { text: "untimed" } });
    });
}

describe("the entry time every shown entry carries", () => {
    it("returns the first model message timestamp as at, ahead of an at in the data", async () => {
        const { host, conversationId } = await openFixture();
        await writeTimedEntries(host, conversationId);

        const shown = byKind(await entriesOf(host, conversationId), "test.message-note");

        assert.equal(shown?.at, FIRST_MESSAGE_TIME);
    });

    it("returns the same at in the feed's entry deltas", async () => {
        const fixture = await openFixture();
        const entries = await deltaEntriesUntil(
            fixture,
            () => writeTimedEntries(fixture.host, fixture.conversationId),
            3,
        );

        assert.equal(byKind(entries, "test.message-note")?.at, FIRST_MESSAGE_TIME);
    });

    it("returns a number at from the data when the entry has no model message timestamp", async () => {
        const { host, conversationId } = await openFixture();
        await writeTimedEntries(host, conversationId);

        const shown = byKind(await entriesOf(host, conversationId), "intern.test-timed");

        assert.equal(shown?.at, DATA_TIME);
        assert.deepEqual(shown?.data, { at: DATA_TIME, text: "timed" });
    });

    it("returns the data at in the feed's entry deltas", async () => {
        const fixture = await openFixture();
        const entries = await deltaEntriesUntil(
            fixture,
            () => writeTimedEntries(fixture.host, fixture.conversationId),
            3,
        );

        assert.equal(byKind(entries, "intern.test-timed")?.at, DATA_TIME);
    });

    it("returns the entry without an at property when it has no time", async () => {
        const { host, conversationId } = await openFixture();
        await writeTimedEntries(host, conversationId);

        const shown = byKind(await entriesOf(host, conversationId), "intern.test-untimed");

        assert.ok(shown);
        assert.equal(Object.hasOwn(shown, "at"), false);
    });

    it("returns the entry without an at property in the feed when it has no time", async () => {
        const fixture = await openFixture();
        const entries = await deltaEntriesUntil(
            fixture,
            () => writeTimedEntries(fixture.host, fixture.conversationId),
            3,
        );

        const shown = byKind(entries, "intern.test-untimed");
        assert.ok(shown);
        assert.equal(Object.hasOwn(shown, "at"), false);
    });

    it("omits at when the model message timestamp is not a number and the data has no number at", async () => {
        const { host, conversationId } = await openFixture();
        await append(host, conversationId, async (tx, id) => {
            await (tx as { appendEntry: (...args: unknown[]) => Promise<unknown> }).appendEntry(messageNote, id, {
                data: { at: "noon", text: "odd" },
                model: [userMessage("noon")],
            });
        });

        const shown = byKind(await entriesOf(host, conversationId), "test.message-note");

        assert.ok(shown);
        assert.equal(Object.hasOwn(shown, "at"), false);
    });

    it("shows a steer placed as input by its own data with at from its model message", async () => {
        const { host, conversationId } = await openFixture();
        const placed = await steerConversation(host, conversationId, {
            content: "use the other approach",
            mode: "followUp",
            actor: { kind: "team_member", wayIn: "cli" },
            requestId: "steer-request",
        });
        await waitForSubmission(host, placed.submissionId as string, SUBMISSION_TIMEOUT_MS);

        const entries = await entriesOf(host, conversationId);
        const steer = byKind(entries, STEER_RECORD_KIND);
        const user = entries.find((entry) => entry.kind === "pi.user");

        assert.deepEqual(withoutTime(steer?.data as object), {
            actor: { kind: "team_member", wayIn: "cli" },
            mode: "followUp",
            content: "use the other approach",
        });
        assert.equal(typeof steer?.at, "number");
        assert.ok(user === undefined || typeof user.at === "number");
    });

    it("returns at for a pi.user entry", async () => {
        const { host, conversationId } = await openFixture();
        const { submissionId } = await submitInput(host, conversationId, {
            content: "hello",
            requestId: "req-hello",
            busyMode: "followUp",
        });
        await waitForSubmission(host, submissionId, SUBMISSION_TIMEOUT_MS);

        const shown = byKind(await entriesOf(host, conversationId), "pi.user");

        assert.equal(typeof shown?.at, "number");
    });
});

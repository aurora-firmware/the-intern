import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { defineEntry, defineExtension, defineTool, LiveDoc } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { Type } from "typebox";
import { createLogger } from "../../src/daemon/logger.ts";
import {
    type Extension,
    type HarnessHost,
    type HostDatabase,
    hostDatabase,
    internalDatabase,
    internalHarness,
    openHarnessHost,
    openHostDatabase,
    resolveHarnessSettings,
    type SqliteDatabase,
    type Storage,
} from "../../src/host/harness_host.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createFakeModel, type FakeReply, type FakeTranscript } from "../support/fake_model.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { until } from "../support/wait.ts";

const ctx = BACKGROUND_CONTEXT;
const OWNER_ONLY_FILE_MODE = 0o600;

type FakeModel = ReturnType<typeof createFakeModel>;

const fakes: FakeModel[] = [];

afterEach(async () => {
    for (const fake of fakes.splice(0)) fake.unregister();
});

async function makeEnv(): Promise<HermeticEnv> {
    const env = await createHermeticEnv();
    return env;
}

function makeFake(reply: (transcript: FakeTranscript) => FakeReply, delayMs?: () => number): FakeModel {
    const fake = createFakeModel(reply, delayMs ? { delayMs } : undefined);
    fakes.push(fake);
    return fake;
}

// createFakeModel registers the fake in pi-ai's global registry; the harness needs it inside a Models collection.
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

const modelNameOf = (fake: FakeModel): string => `${fake.getModel().provider}/${fake.getModel().id}`;

const silentLogger = createLogger({ stream: { write: () => true } });

const whereTool = defineTool({
    name: "where",
    description: "Reports the directory the call runs in",
    parameters: Type.Object({}),
    execute: async (_args, api, context) => {
        const resolved = await api.env?.absolutePath(".", context);
        return { output: [{ type: "text", text: `cwd=${resolved?.ok ? resolved.value : "none"}` }] };
    },
});
const probeExtension = defineExtension({ name: "probe", tools: [whereTool] });

type OpenOptions = {
    databaseFile: string;
    fake: FakeModel;
    defaultCwd?: string;
    extensions?: readonly Extension[];
    openStorage?: (database: SqliteDatabase) => Promise<Storage>;
    beforeStorageOpen?: (database: HostDatabase) => Promise<void>;
};

async function openHost(options: OpenOptions): Promise<HarnessHost> {
    const host = await openHarnessHost({
        databaseFile: options.databaseFile,
        models: modelsFor(options.fake),
        harnessSettings: {},
        extensions: options.extensions ?? [],
        defaultCwd: options.defaultCwd ?? process.cwd(),
        logger: silentLogger,
        ...(options.openStorage ? { openStorage: options.openStorage } : {}),
        ...(options.beforeStorageOpen ? { beforeStorageOpen: options.beforeStorageOpen } : {}),
    });
    deferCleanup(() => host.close());
    return host;
}

async function answer(host: HarnessHost, id: string, text: string): Promise<void> {
    const conversation = await internalHarness(host).conversation(Number(id) as never, ctx);
    assert.ok(conversation, "conversation exists");
    const submission = await conversation.submit({ type: "input", content: text }, ctx);
    const settled = await submission.wait(ctx);
    assert.equal(settled.status, "done");
}

async function allEntries(host: HarnessHost, id: string, limit = 100) {
    const entries = [];
    let after: string | undefined;
    do {
        const page = await host.readEntries(id, after === undefined ? { limit } : { after, limit });
        entries.push(...page.entries);
        after = page.next;
    } while (after !== undefined);
    return entries;
}

describe("resolveHarnessSettings", () => {
    it("resolves restartLimit to Infinity and keeps the mapped settings and the extensions", () => {
        const settings = resolveHarnessSettings({ retry: { maxRetries: 2 } }, [probeExtension]);

        assert.equal(settings.restartLimit, Number.POSITIVE_INFINITY);
        assert.deepEqual(settings.retry, { maxRetries: 2 });
        assert.deepEqual(settings.extensions, [probeExtension]);
    });

    it("resolves restartLimit to Infinity even when the mapping carries another limit", () => {
        const mappingWithLimit = { restartLimit: 3 } as Record<string, unknown>;

        assert.equal(resolveHarnessSettings(mappingWithLimit, []).restartLimit, Number.POSITIVE_INFINITY);
    });
});

describe("openHarnessHost", () => {
    it("makes the database file and its wal and shm files owner-only", async () => {
        const env = await makeEnv();
        const databaseFile = join(env.root, "state.sqlite");
        const host = await openHost({ databaseFile, fake: makeFake(() => "hello") });
        const id = await host.createConversation({ agent: { model: modelNameOf(fakes[0] as FakeModel) } });
        await answer(host, id, "hi");

        for (const file of [databaseFile, `${databaseFile}-wal`, `${databaseFile}-shm`]) {
            assert.equal((await stat(file)).mode & 0o777, OWNER_ONLY_FILE_MODE, file);
        }
    });

    it("shares one connection: a table written through hostDatabase sits beside pi-durable's tables", async () => {
        const env = await makeEnv();
        const databaseFile = join(env.root, "state.sqlite");
        const host = await openHost({ databaseFile, fake: makeFake(() => "hello") });
        const database = hostDatabase(host);

        await database.exec("CREATE TABLE intern_probe (name TEXT NOT NULL)");
        await database.run("INSERT INTO intern_probe (name) VALUES (?)", "alpha");

        assert.deepEqual(plain(await database.all("SELECT name FROM intern_probe")), [{ name: "alpha" }]);
        const tables = internalDatabase(host)
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .all() as { name: string }[];
        assert.ok(tables.some((table) => table.name === "intern_probe"));
        assert.ok(tables.some((table) => table.name !== "intern_probe" && !table.name.startsWith("sqlite_")));
    });

    it("calls beforeStorageOpen with the database before pi-durable creates its tables", async () => {
        const env = await makeEnv();
        const seen: string[][] = [];
        const host = await openHost({
            databaseFile: join(env.root, "state.sqlite"),
            fake: makeFake(() => "hello"),
            beforeStorageOpen: async (database) => {
                seen.push((await database.all<{ name: string }>("SELECT name FROM sqlite_master")).map((r) => r.name));
                await database.exec("CREATE TABLE intern_early (id INTEGER)");
            },
        });

        assert.deepEqual(seen, [[]]);
        assert.deepEqual(await hostDatabase(host).all("SELECT id FROM intern_early"), []);
    });

    it("rejects the open with the beforeStorageOpen error and leaves no pi-durable table in a new file", async () => {
        const env = await makeEnv();
        const databaseFile = join(env.root, "state.sqlite");

        await assert.rejects(
            openHost({
                databaseFile,
                fake: makeFake(() => "hello"),
                beforeStorageOpen: async () => {
                    throw new Error("import refused");
                },
            }),
            /import refused/,
        );

        const database = await openHostDatabase(databaseFile, { readOnly: true });
        try {
            assert.deepEqual(await database.all("SELECT name FROM sqlite_master WHERE type = 'table'"), []);
        } finally {
            await database.close();
        }
    });

    it("installs every given extension into the default selection", async () => {
        const env = await makeEnv();
        const fake = makeFake(() => "hello");
        const host = await openHost({
            databaseFile: join(env.root, "state.sqlite"),
            fake,
            extensions: [probeExtension],
        });
        const id = await host.createConversation({ agent: { model: modelNameOf(fake) } });

        const conversation = await internalHarness(host).conversation(Number(id) as never, ctx);
        const agent = await conversation?.agent(ctx);
        assert.deepEqual(
            agent?.extensions.map((extension) => extension.name),
            ["probe"],
        );
    });

    it("resumes nothing until resume is called and resumes a run three crashes cut off, then ends it at the fourth", async () => {
        const env = await makeEnv();
        const databaseFile = join(env.root, "state.sqlite");
        let requestCount = 0;
        const fake = makeFake(
            () => "hello",
            () => {
                requestCount++;
                return 60_000;
            },
        );
        // pi-durable counts a crash during a model request as a failed attempt, and its default is 3 retries.
        const crashCount = 4;
        let conversationId = "";

        for (let round = 0; round < crashCount; round++) {
            const failing = { isFailing: false };
            const host = await openHost({
                databaseFile,
                fake,
                openStorage: async (database) => failingOnDemand(await SqliteStorage.open(database), failing),
            });
            const harness = internalHarness(host);
            if (round === 0) {
                conversationId = await host.createConversation({ agent: { model: modelNameOf(fake) } });
                const conversation = await harness.conversation(Number(conversationId) as never, ctx);
                await conversation?.submit({ type: "input", content: "hi" }, ctx);
            } else {
                assert.equal((await harness.inspect(ctx)).scheduling, "paused", `round ${round} before resume`);
            }

            host.resume();
            // The crash counts as a failed attempt only once the model request is under way.
            await until("the model request", () => requestCount > round);

            failing.isFailing = true;
            await host.createConversation({ agent: { model: "faux/faux-1" } }).catch(() => undefined);
            assert.equal((await host.closed).kind, "failed");
        }

        const final = await openHost({ databaseFile, fake });
        const { tasks } = await internalHarness(final).inspect(ctx);
        assert.equal(tasks.length, 1);
        assert.notEqual(tasks[0]?.state.kind, "blocked");

        final.resume();
        const conversation = await internalHarness(final).conversation(Number(conversationId) as never, ctx);
        await conversation?.waitForIdle(ctx);
        const live = await internalHarness(final).snapshot(LiveDoc, Number(conversationId) as never, ctx);
        assert.equal(live?.runFailure?.reason, "interrupted");
    });

    it("settles closed as failed with the error when the storage fails a commit", async () => {
        const env = await makeEnv();
        const failing = { isFailing: true };
        const host = await openHost({
            databaseFile: join(env.root, "state.sqlite"),
            fake: makeFake(() => "hello"),
            openStorage: async (database) => failingOnDemand(await SqliteStorage.open(database), failing),
        });

        await assert.rejects(host.createConversation({ agent: { model: "faux/faux-1" } }));

        const end = await host.closed;
        assert.equal(end.kind, "failed");
        assert.match(String((end as { error: unknown }).error), /storage commit refused/);
    });

    it("settles closed as closed after close", async () => {
        const env = await makeEnv();
        const host = await openHost({
            databaseFile: join(env.root, "state.sqlite"),
            fake: makeFake(() => "hello"),
        });

        await host.close();

        assert.deepEqual(await host.closed, { kind: "closed" });
    });
});

function failingOnDemand(storage: Storage, switchBox: { isFailing: boolean }): Storage {
    return new Proxy(storage, {
        get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver);
            if (typeof value !== "function") return value;
            if (property === "commit") {
                return (...args: unknown[]) =>
                    switchBox.isFailing
                        ? Promise.reject(new Error("storage commit refused"))
                        : value.apply(target, args);
            }
            return value.bind(target);
        },
    });
}

describe("openHostDatabase", () => {
    it("creates an absent file owner-only and runs, rolls back and closes a transaction", async () => {
        const env = await makeEnv();
        const file = join(env.root, "job.sqlite");
        const database = await openHostDatabase(file);
        await database.exec("CREATE TABLE intern_t (n INTEGER)");

        await database.transaction(async (tx) => tx.run("INSERT INTO intern_t (n) VALUES (?)", 1));
        await assert.rejects(
            database.transaction(async (tx) => {
                await tx.run("INSERT INTO intern_t (n) VALUES (?)", 2);
                throw new Error("callback failed");
            }),
            /callback failed/,
        );

        assert.deepEqual(plain(await database.all("SELECT n FROM intern_t")), [{ n: 1 }]);
        await database.close();
        for (const path of [file, `${file}-wal`, `${file}-shm`]) {
            try {
                assert.equal((await stat(path)).mode & 0o777, OWNER_ONLY_FILE_MODE, path);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
        }
    });

    it("opens an existing file read-only without changing it, and does not create an absent one", async () => {
        const env = await makeEnv();
        const file = join(env.root, "existing.sqlite");
        const writer = await openHostDatabase(file);
        await writer.exec("CREATE TABLE intern_t (n INTEGER)");
        await writer.close();
        const before = await stat(file);

        const reader = await openHostDatabase(file, { readOnly: true });
        assert.deepEqual(await reader.all("SELECT n FROM intern_t"), []);
        await assert.rejects(reader.exec("CREATE TABLE intern_u (n INTEGER)"));
        await reader.close();

        assert.equal((await stat(file)).mtimeMs, before.mtimeMs);
        await assert.rejects(openHostDatabase(join(env.root, "absent.sqlite"), { readOnly: true }));
        await assert.rejects(stat(join(env.root, "absent.sqlite")));
    });
});

describe("conversations", () => {
    it("lists the same conversation with the same entries after the host is closed and opened again", async () => {
        const env = await makeEnv();
        const databaseFile = join(env.root, "state.sqlite");
        const fake = makeFake(() => "hello");
        const first = await openHost({ databaseFile, fake });
        const id = await first.createConversation({ agent: { model: modelNameOf(fake) } });
        await answer(first, id, "hi");
        const entriesBefore = await allEntries(first, id);
        await first.close();

        const second = await openHost({ databaseFile, fake });

        assert.deepEqual(await second.listConversations(), [{ id, busy: false }]);
        assert.deepEqual(await second.conversationInfo(id), { id, busy: false });
        assert.deepEqual(await allEntries(second, id), entriesBefore);
        assert.deepEqual(
            entriesBefore.map((entry) => entry.kind),
            ["pi.user", "pi.assistant"],
        );
    });

    it("returns no info for a conversation that does not exist", async () => {
        const env = await makeEnv();
        const host = await openHost({ databaseFile: join(env.root, "state.sqlite"), fake: makeFake(() => "hello") });

        assert.equal(await host.conversationInfo("424242"), undefined);
        assert.equal(await host.conversationInfo("not-a-number"), undefined);
    });

    it("reports a conversation as busy while its run is in progress", async () => {
        const env = await makeEnv();
        const fake = makeFake(
            () => "hello",
            () => 60_000,
        );
        const host = await openHost({ databaseFile: join(env.root, "state.sqlite"), fake });
        const id = await host.createConversation({ agent: { model: modelNameOf(fake) } });
        const conversation = await internalHarness(host).conversation(Number(id) as never, ctx);

        await conversation?.submit({ type: "input", content: "hi" }, ctx);

        await until("the conversation to be busy", async () => (await host.conversationInfo(id))?.busy === true);
        assert.deepEqual(await host.listConversations(), [{ id, busy: true }]);
    });

    it("reads entries oldest first in pages", async () => {
        const env = await makeEnv();
        const fake = makeFake(() => "hello");
        const host = await openHost({ databaseFile: join(env.root, "state.sqlite"), fake });
        const id = await host.createConversation({ agent: { model: modelNameOf(fake) } });
        await answer(host, id, "one");
        await answer(host, id, "two");

        const firstPage = await host.readEntries(id, { limit: 3 });

        assert.equal(firstPage.entries.length, 3);
        assert.notEqual(firstPage.next, undefined);
        const paged = await allEntries(host, id, 3);
        const whole = await allEntries(host, id, 100);
        assert.deepEqual(paged, whole);
        assert.deepEqual(
            paged.map((entry) => entry.id),
            [...paged.map((entry) => entry.id)].sort((a, b) => Number(a) - Number(b)),
        );
    });

    it("keeps entries from before a reset in readEntries and leaves them out of readContext", async () => {
        const env = await makeEnv();
        const fake = makeFake(() => "hello");
        const host = await openHost({ databaseFile: join(env.root, "state.sqlite"), fake });
        const id = await host.createConversation({ agent: { model: modelNameOf(fake) } });
        await answer(host, id, "before the reset");
        const idsBeforeReset = (await allEntries(host, id)).map((entry) => entry.id);
        const conversation = await internalHarness(host).conversation(Number(id) as never, ctx);
        await conversation?.reset(undefined, ctx);
        await answer(host, id, "after the reset");

        const readEntryIds = (await allEntries(host, id)).map((entry) => entry.id);
        const contextIds = (await host.readContext(id)).map((entry) => entry.id);

        for (const earlier of idsBeforeReset) {
            assert.ok(readEntryIds.includes(earlier), `readEntries keeps entry ${earlier}`);
            assert.ok(!contextIds.includes(earlier), `readContext leaves out entry ${earlier}`);
        }
        assert.ok(contextIds.length > 0);
    });
});

const fillerEntry = defineEntry<Record<string, never>>("test.filler");
const PAGE_OVERFLOW = 510;

// Appends entries that contribute no model message, so they carry no timestamp.
async function appendFiller(host: HarnessHost, id: string, count: number): Promise<void> {
    await internalHarness(host).commit(async (tx) => {
        for (let index = 0; index < count; index++)
            await tx.appendEntry(fillerEntry, Number(id) as never, { data: {} });
    }, ctx);
}

async function appendMessage(host: HarnessHost, id: string, message: Record<string, unknown>): Promise<void> {
    await internalHarness(host).commit(async (tx) => {
        await tx.appendEntry(fillerEntry, Number(id) as never, { data: {}, model: [message] as never });
    }, ctx);
}

function countingStorage(counter: { scans: number }): (database: SqliteDatabase) => Promise<Storage> {
    return async (database) => {
        const storage = await SqliteStorage.open(database);
        return new Proxy(storage, {
            get(target, property) {
                const value = Reflect.get(target, property, target);
                if (property !== "scanEntries" || typeof value !== "function") return value;
                return (...args: unknown[]) => {
                    counter.scans += 1;
                    return value.apply(target, args);
                };
            },
        });
    };
}

async function newestAssistantTime(host: HarnessHost, id: string): Promise<number> {
    const entries = await allEntries(host, id);
    const messages = entries.flatMap((entry) => (Array.isArray(entry.data) ? entry.data : []));
    return Math.max(...messages.map((message: { timestamp: number }) => message.timestamp));
}

describe("readLastMessageTime", () => {
    it("returns null for a conversation with no entries", async () => {
        const env = await makeEnv();
        const fake = makeFake(() => "hello");
        const host = await openHost({ databaseFile: join(env.root, "state.sqlite"), fake });
        const id = await host.createConversation({ agent: { model: modelNameOf(fake) } });

        assert.equal(await host.readLastMessageTime(id), null);
    });

    it("returns null for a multi-page conversation with no model message", async () => {
        const env = await makeEnv();
        const fake = makeFake(() => "hello");
        const host = await openHost({ databaseFile: join(env.root, "state.sqlite"), fake });
        const id = await host.createConversation({ agent: { model: modelNameOf(fake) } });
        await appendFiller(host, id, PAGE_OVERFLOW);

        assert.equal(await host.readLastMessageTime(id), null);
    });

    it("finds the newest model message when it sits in the oldest page of a multi-page conversation", async () => {
        const env = await makeEnv();
        const fake = makeFake(() => "hello");
        const host = await openHost({ databaseFile: join(env.root, "state.sqlite"), fake });
        const id = await host.createConversation({ agent: { model: modelNameOf(fake) } });
        await answer(host, id, "hi");
        await appendFiller(host, id, PAGE_OVERFLOW);

        assert.equal(await host.readLastMessageTime(id), await newestAssistantTime(host, id));
    });

    it("keeps reading past a page whose newest message is an assistant message stamped before an older entry", async () => {
        const env = await makeEnv();
        const fake = makeFake(() => "hello");
        const host = await openHost({ databaseFile: join(env.root, "state.sqlite"), fake });
        const id = await host.createConversation({ agent: { model: modelNameOf(fake) } });
        const STEER_TIME = 2_000;
        const STREAM_START_TIME = 1_000;
        // A steer entry placed while a reply streams sits before that reply's entry but carries a later timestamp.
        await appendMessage(host, id, { role: "user", content: "steer", timestamp: STEER_TIME });
        await appendFiller(host, id, PAGE_OVERFLOW);
        await appendMessage(host, id, { role: "assistant", content: [], timestamp: STREAM_START_TIME });

        assert.equal(await host.readLastMessageTime(id), STEER_TIME);
    });

    it("reads only the newest page when it holds a model message", async () => {
        const env = await makeEnv();
        const counter = { scans: 0 };
        const fake = makeFake(() => "hello");
        const host = await openHost({
            databaseFile: join(env.root, "state.sqlite"),
            fake,
            openStorage: countingStorage(counter),
        });
        const id = await host.createConversation({ agent: { model: modelNameOf(fake) } });
        await appendFiller(host, id, PAGE_OVERFLOW);
        await answer(host, id, "hi");
        counter.scans = 0;

        const time = await host.readLastMessageTime(id);
        const scans = counter.scans;

        assert.equal(time, await newestAssistantTime(host, id));
        assert.equal(scans, 1);
    });
});

describe("tool calls", () => {
    const callWhereOnce = (transcript: FakeTranscript): FakeReply =>
        transcript.some((turn) => turn.role === "toolResult") ? "done" : { toolCall: { name: "where", arguments: {} } };

    async function toolResultText(host: HarnessHost, id: string): Promise<string> {
        const entries = await allEntries(host, id);
        const result = entries.find((entry) => entry.kind === "pi.tool-result");
        assert.ok(result, "the conversation holds a tool result");
        return JSON.stringify(result.data);
    }

    it("runs a tool call in the conversation's cwd", async () => {
        const env = await makeEnv();
        const fake = makeFake(callWhereOnce);
        const host = await openHost({
            databaseFile: join(env.root, "state.sqlite"),
            fake,
            extensions: [probeExtension],
            defaultCwd: env.stateDir,
        });
        const id = await host.createConversation({ agent: { model: modelNameOf(fake), cwd: env.dataDir } });

        await answer(host, id, "where are you");

        assert.match(await toolResultText(host, id), new RegExp(`cwd=${env.dataDir}`));
    });

    it("runs a tool call in the default cwd when the conversation has none", async () => {
        const env = await makeEnv();
        const fake = makeFake(callWhereOnce);
        const host = await openHost({
            databaseFile: join(env.root, "state.sqlite"),
            fake,
            extensions: [probeExtension],
            defaultCwd: env.stateDir,
        });
        const id = await host.createConversation({ agent: { model: modelNameOf(fake) } });

        await answer(host, id, "where are you");

        assert.match(await toolResultText(host, id), new RegExp(`cwd=${env.stateDir}`));
    });
});

// node:sqlite returns rows with a null prototype, which deepEqual tells apart from plain objects.
function plain(rows: object[]): object[] {
    return rows.map((row) => ({ ...row }));
}

import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { defineExtension, defineTask, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { createLogger } from "../../src/daemon/logger.ts";
import { abortConversation, HostNotFoundError, submitInput } from "../../src/host/conversation_control.ts";
import { type HarnessHost, internalHarness, openHarnessHost } from "../../src/host/harness_host.ts";
import { conversationUsage, listUsage, liveTasks, totalUsage } from "../../src/host/host_inspection.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createFakeModel, type FakeReply } from "../support/fake_model.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const ctx = BACKGROUND_CONTEXT;

type FakeModel = ReturnType<typeof createFakeModel>;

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

// Holds a tool call open until the abort reaches it, so the tool task stays live.
const waitTool = defineTool({
    name: "wait",
    description: "Waits until aborted",
    parameters: Type.Object({}),
    execute: async (_args, _api, toolContext) => {
        await new Promise<void>((resolve) => {
            if (toolContext.abortSignal?.aborted) resolve();
            toolContext.abortSignal?.addEventListener("abort", () => resolve());
        });
        return { output: [{ type: "text", text: "stopped" }] };
    },
});
const waitExtension = defineExtension({ name: "wait", tools: [waitTool] });

type Fixture = { host: HarnessHost; modelId: string; newConversation(): Promise<string> };

async function openFixture(reply: FakeReply = "ok"): Promise<Fixture> {
    const env = await createHermeticEnv();
    const fake = createFakeModel(() => reply);
    const host = await openHarnessHost({
        databaseFile: join(env.root, "state.sqlite"),
        models: modelsFor(fake),
        harnessSettings: {},
        extensions: [waitExtension],
        defaultCwd: process.cwd(),
        logger: createLogger({ stream: { write: () => true } }),
    });
    deferCleanup(() => host.close());
    const modelId = `${fake.getModel().provider}/${fake.getModel().id}`;
    return { host, modelId, newConversation: () => host.createConversation({ agent: { model: modelId } }) };
}

async function answer(host: HarnessHost, conversationId: string, requestId: string): Promise<void> {
    const { submissionId } = await submitInput(host, conversationId, {
        content: "hello",
        requestId,
        busyMode: "followUp",
    });
    const submission = await internalHarness(host).submission(Number(submissionId) as never, ctx);
    assert.ok(submission, "submission exists");
    await submission.wait(ctx);
}

async function pollUntil<T>(read: () => Promise<T>, isDone: (value: T) => boolean): Promise<T> {
    return until(
        "the expected condition to hold",
        async () => {
            const value = await read();
            if (isDone(value)) return value;
            return undefined;
        },
        { timeoutMs: scaled(5_000) },
    );
}

describe("conversationUsage and totalUsage", () => {
    it("reports usage per model for an answered conversation", async () => {
        const { host, modelId, newConversation } = await openFixture();
        const id = await newConversation();
        await answer(host, id, "req-1");

        const report = await conversationUsage(host, id);

        assert.deepEqual(Object.keys(report.models), [modelId]);
        assert.deepEqual(report.tools, {});
        for (const field of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
            assert.equal(typeof report.models[modelId]?.[field], "number", field);
        }
        assert.equal(typeof report.models[modelId]?.cost.total, "number");
    });

    it("sums the usage of every conversation in the total", async () => {
        const { host, modelId, newConversation } = await openFixture();
        const first = await newConversation();
        const second = await newConversation();
        await answer(host, first, "req-1");
        await answer(host, second, "req-2");

        const [firstReport, secondReport, total] = await Promise.all([
            conversationUsage(host, first),
            conversationUsage(host, second),
            totalUsage(host),
        ]);

        const parts = [firstReport, secondReport].map((report) => report.models[modelId]);
        assert.ok(parts.every((part) => part !== undefined));
        assert.equal(total.models[modelId]?.input, (parts[0]?.input ?? 0) + (parts[1]?.input ?? 0));
        assert.equal(total.models[modelId]?.totalTokens, (parts[0]?.totalTokens ?? 0) + (parts[1]?.totalTokens ?? 0));
        assert.ok((total.models[modelId]?.totalTokens ?? 0) > 0, "the fake model reports tokens");
    });

    it("returns empty buckets for a conversation that was never answered", async () => {
        const { host, newConversation } = await openFixture();
        const id = await newConversation();

        assert.deepEqual(await conversationUsage(host, id), { models: {}, tools: {} });
    });
});

type PricedModel = { cost?: { input: number; output: number; cacheRead: number; cacheWrite: number }; reply: string };
type UsageFixture = { host: HarnessHost; conversationOn(model: string): Promise<string> };

// Each priced model is a fake model of its own; a conversation names the one it runs on.
async function openUsageFixture(priced: Record<string, PricedModel>): Promise<UsageFixture> {
    const env = await createHermeticEnv();
    const models = createModels();
    const modelIds: Record<string, string> = {};
    for (const [name, { cost, reply }] of Object.entries(priced)) {
        const fake = createFakeModel(() => reply, cost ? { cost } : {});
        const implementation = getApiProvider(fake.api);
        assert.ok(implementation, "the fake model's api is registered");
        models.setProvider(
            createProvider({
                id: fake.getModel().provider,
                auth: { apiKey: { name: "Fake", resolve: async () => ({ auth: {} }) } },
                models: fake.models,
                api: { stream: implementation.stream, streamSimple: implementation.streamSimple },
            }),
        );
        modelIds[name] = `${fake.getModel().provider}/${fake.getModel().id}`;
    }
    const host = await openHarnessHost({
        databaseFile: join(env.root, "state.sqlite"),
        models,
        harnessSettings: {},
        extensions: [],
        defaultCwd: process.cwd(),
        logger: createLogger({ stream: { write: () => true } }),
    });
    deferCleanup(() => host.close());
    return {
        host,
        conversationOn: (model) => host.createConversation({ agent: { model: modelIds[model] as string } }),
    };
}

const PER_MILLION_TOKENS = 1_000_000;
const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const CHEAP = { input: PER_MILLION_TOKENS, output: PER_MILLION_TOKENS, cacheRead: 0, cacheWrite: 0 };
const DEAR = { input: 5 * PER_MILLION_TOKENS, output: 5 * PER_MILLION_TOKENS, cacheRead: 0, cacheWrite: 0 };

describe("listUsage", () => {
    it("orders conversations by cost highest first, and leaves one with no usage out, ac_1 ac_3", async () => {
        const { host, conversationOn } = await openUsageFixture({
            cheap: { cost: CHEAP, reply: "ok" },
            dear: { cost: DEAR, reply: "ok" },
        });
        const cheap = await conversationOn("cheap");
        const idle = await conversationOn("cheap");
        const dear = await conversationOn("dear");
        await answer(host, cheap, "req-1");
        await answer(host, dear, "req-2");

        const list = await listUsage(host, 10);

        assert.deepEqual(
            list.conversations.map((entry) => entry.conversationId),
            [dear, cheap],
        );
        assert.notEqual(list.conversations[0]?.conversationId, idle);
        assert.ok(
            (list.conversations[0]?.models && Object.values(list.conversations[0].models)[0]?.cost.total) !== 0,
            "the priced model spends",
        );
    });

    it("orders equal costs by total tokens highest first, ac_1", async () => {
        const { host, conversationOn } = await openUsageFixture({
            short: { cost: FREE, reply: "ok" },
            long: { cost: FREE, reply: "a much longer answer ".repeat(40) },
        });
        const short = await conversationOn("short");
        const long = await conversationOn("long");
        await answer(host, short, "req-1");
        await answer(host, long, "req-2");

        const list = await listUsage(host, 10);

        assert.deepEqual(
            list.conversations.map((entry) => entry.conversationId),
            [long, short],
        );
    });

    it("orders equal costs and tokens by conversation id as a number, ac_1", async () => {
        const { host, conversationOn } = await openUsageFixture({ same: { reply: "ok" } });
        const ids: string[] = [];
        while (ids.length < 2 || Number(ids.at(-1)) < 10) ids.push(await conversationOn("same"));
        // The first id with one digit and the first with two: a text comparison puts "10" before "8".
        const oneDigit = ids.filter((id) => id.length === 1).at(-1) as string;
        const twoDigits = ids.find((id) => id.length === 2) as string;
        await answer(host, twoDigits, "req-1");
        await answer(host, oneDigit, "req-2");
        const [oneUsage, twoUsage] = await Promise.all([
            conversationUsage(host, oneDigit),
            conversationUsage(host, twoDigits),
        ]);
        assert.deepEqual(oneUsage, twoUsage, "the two conversations are equal in cost and tokens");

        const list = await listUsage(host, 10);

        assert.deepEqual(
            list.conversations.map((entry) => entry.conversationId),
            [oneDigit, twoDigits],
        );
    });

    it("returns at most limit conversations and counts every one with usage, ac_1 ac_2", async () => {
        const { host, conversationOn } = await openUsageFixture({ dear: { cost: DEAR, reply: "ok" } });
        const ids = [await conversationOn("dear"), await conversationOn("dear"), await conversationOn("dear")];
        await conversationOn("dear");
        for (const [index, id] of ids.entries()) await answer(host, id, `req-${index}`);

        const below = await listUsage(host, 2);
        const above = await listUsage(host, 50);

        assert.equal(below.conversations.length, 2);
        assert.equal(below.count, 3);
        assert.equal(above.conversations.length, 3);
        assert.equal(above.count, 3);
        assert.deepEqual(below.conversations, above.conversations.slice(0, 2));
    });

    it("gives each conversation the models and tools usage.get gives, ac_5", async () => {
        const { host, conversationOn } = await openUsageFixture({ dear: { cost: DEAR, reply: "ok" } });
        const id = await conversationOn("dear");
        await answer(host, id, "req-1");

        const list = await listUsage(host, 10);

        assert.deepEqual(list.conversations, [{ conversationId: id, ...(await conversationUsage(host, id)) }]);
    });

    it("returns the same answer twice with no run in between, ac_4", async () => {
        const { host, conversationOn } = await openUsageFixture({
            cheap: { cost: CHEAP, reply: "ok" },
            dear: { cost: DEAR, reply: "ok" },
        });
        await answer(host, await conversationOn("cheap"), "req-1");
        await answer(host, await conversationOn("dear"), "req-2");

        assert.deepEqual(await listUsage(host, 10), await listUsage(host, 10));
    });
});

describe("liveTasks", () => {
    it("lists the generation task and the tool task with their states while a tool call runs", async () => {
        const { host, newConversation } = await openFixture({ toolCall: { name: "wait", arguments: {} } });
        const id = await newConversation();
        await submitInput(host, id, { content: "go", requestId: "req-1", busyMode: "followUp" });

        const tasks = await pollUntil(
            () => liveTasks(host, id),
            (list) => list.some((task) => task.kind === "pi.tool"),
        );

        const generation = tasks.find((task) => task.kind === "pi.generation");
        const tool = tasks.find((task) => task.kind === "pi.tool");
        assert.ok(generation, `a generation task is listed: ${JSON.stringify(tasks)}`);
        assert.ok(tool);
        assert.ok(generation.taskId.length > 0 && generation.state.length > 0);
        assert.ok(tool.taskId.length > 0 && tool.state.length > 0);
        assert.equal(tool.blockedReason, undefined);
        await abortConversation(host, id);
    });

    it("returns no task while the conversation is idle", async () => {
        const { host, newConversation } = await openFixture();
        const id = await newConversation();
        await answer(host, id, "req-1");

        assert.deepEqual(await liveTasks(host, id), []);
    });
});

// A task of an extension: once the extension is not installed, nothing can run the task and the graph blocks it.
const parkedTask = defineTask<null, { phase: "idle" }, null>({
    name: "test.parked",
    version: 1,
    initial: () => ({ phase: "idle" }),
    phases: { idle: async () => undefined },
    abort: (_task, runtime, taskContext) =>
        runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), taskContext),
});
const parkedExtension = defineExtension({ name: "parked", tasks: [parkedTask] });

describe("liveTasks of a task that cannot run", () => {
    it("names the missing definition as the blocked reason after a restart without the task's extension", async () => {
        const env = await createHermeticEnv();
        const fake = createFakeModel(() => "ok");
        const open = (extensions: Parameters<typeof openHarnessHost>[0]["extensions"]) =>
            openHarnessHost({
                databaseFile: join(env.root, "state.sqlite"),
                models: modelsFor(fake),
                harnessSettings: {},
                extensions,
                defaultCwd: process.cwd(),
                logger: createLogger({ stream: { write: () => true } }),
            });
        const first = await open([parkedExtension]);
        const id = await first.createConversation({
            agent: { model: `${fake.getModel().provider}/${fake.getModel().id}` },
        });
        const conversation = await internalHarness(first).conversation(Number(id) as never, ctx);
        assert.ok(conversation, "conversation exists");
        await conversation.commit(
            (tx) =>
                tx.createTask(parkedTask, null, {
                    ownership: { kind: "conversation" },
                }),
            ctx,
        );
        assert.equal((await liveTasks(first, id))[0]?.blockedReason, undefined);
        await first.close();

        const second = await open([]);
        deferCleanup(() => second.close());
        const tasks = await liveTasks(second, id);

        assert.equal(tasks.length, 1);
        assert.equal(tasks[0]?.kind, "test.parked");
        assert.equal(tasks[0]?.blockedReason, "missing_task");
    });
});

describe("unknown conversation ids", () => {
    it("throws HostNotFoundError from conversationUsage and liveTasks", async () => {
        const { host } = await openFixture();

        await assert.rejects(conversationUsage(host, "999"), HostNotFoundError);
        await assert.rejects(liveTasks(host, "999"), HostNotFoundError);
        await assert.rejects(conversationUsage(host, "not-a-number"), HostNotFoundError);
    });
});

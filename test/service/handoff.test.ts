import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type JsonObject, type Message } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { DaemonComponent, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { readConversationMeta, SEAT_RECORD_KIND } from "../../src/host/seating.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import type { Caller } from "../../src/service/operations.ts";
import { jobLifecyclePath } from "../../src/skills/internal_folder.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { requestTextOf } from "../support/part_text.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const quietLogger = createLogger({ stream: { write: () => true } });
const caller: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
const SUMMARY_TEXT = "SUMMARY-OF-THE-EARLIER-WORK";

type Request = { messages: readonly Message[] };
type HandoffArguments = Record<string, unknown>;

const textOf = (message: Message | undefined): string => {
    const content = message?.content;
    if (typeof content === "string") return content;
    return (content ?? []).map((block) => ("text" in block ? block.text : "")).join("");
};
const userTexts = (request: Request): string[] =>
    request.messages.filter((message) => message.role === "user").map(textOf);
// Later system messages replace the sections of the leading one by name, so the prompt in effect merges them in order.
const systemText = (request: Request): string => {
    const sections: Record<string, string | null> = {};
    let base = "";
    for (const message of request.messages) {
        if (message.role !== "system") continue;
        base += textOf(message);
        Object.assign(sections, message.sections);
    }
    return [base, ...Object.values(sections)].join("\n");
};

const isSummarization = (request: Request): boolean => systemText(request).includes("context summarization assistant");

type Started = {
    ctx: ServiceContext;
    dataDir: string;
    requests: Request[];
    /** Creates a job with `jobs.create` and returns its lead conversation. */
    createLead(text: string): Promise<string>;
    status(): Promise<{ workerThreads: { inUse: number; waiting: { conversationId: string }[] } }>;
    entries(conversationId: string): Promise<{ kind: string; data: unknown }[]>;
    context(conversationId: string): Promise<{ kind: string; data: unknown }[]>;
};

type StartOptions = {
    /** The handoff the lead's first request makes; a request holding `holdFor` waits for `release()`. */
    handoff: HandoffArguments;
    workerThreadCount?: number;
};

async function start(options: StartOptions): Promise<Started & { release(): void }> {
    const env = await createHermeticEnv({ helperRole: true });
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    const requests: Request[] = [];
    let release = (): void => {};
    const isHeld = new Promise<void>((resolve) => {
        release = resolve;
    });
    const answer = async (context: { messages: Message[] }) => {
        fake.appendResponses([answer]);
        const request = { messages: context.messages };
        requests.push(request);
        if (isSummarization(request)) return fauxAssistantMessage(SUMMARY_TEXT);
        const users = userTexts(request);
        const hasToolResult = request.messages.some((message) => message.role === "toolResult");
        if (users.at(-1)?.includes("first input") && !hasToolResult) {
            if (users.at(-1)?.includes("held")) await isHeld;
            return fauxAssistantMessage([fauxToolCall("handoff", options.handoff as JsonObject)], {
                stopReason: "toolUse",
            });
        }
        return fauxAssistantMessage("done");
    };
    fake.setResponses([answer]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({
            defaultProvider: provider,
            defaultModel: "model-one",
            compaction: { keepRecentTokens: 1 },
        }),
    );
    const agents = await createAgentsComponent({ logger: quietLogger });
    const jobs = await createJobsComponent({ agents, logger: quietLogger, turnEndRule: false });
    let captured: ServiceContext | undefined;
    const probe: DaemonComponent = {
        name: "probe",
        start: async (ctx) => {
            captured = ctx;
        },
    };
    const daemon = runTestDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: quietLogger,
        sections: agents.sections,
        components: [agents.component, jobs.component, probe],
        operations: [...agents.operations, ...jobs.operations],
        ...(options.workerThreadCount !== undefined && { workerThreadCount: options.workerThreadCount }),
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
    await until("the daemon to become ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });
    const ctx = captured as ServiceContext;
    const readAll = async (conversationId: string) =>
        (await ctx.host.readEntries(conversationId, { limit: 200 })).entries;
    return {
        ctx,
        dataDir: env.dataDir,
        requests,
        release,
        createLead: async (text) =>
            (
                (await daemon.catalogue.invoke("jobs.create", { text }, caller)) as {
                    leadConversation: string;
                }
            ).leadConversation,
        status: () => daemon.catalogue.invoke("daemon.status", {}, caller) as never,
        entries: readAll,
        context: (conversationId) => ctx.host.readContext(conversationId),
    };
}

const startAndWaitForNewAgent = async (started: Started) => {
    const conversationId = await started.createLead("first input");
    await until(
        "the seat to change",
        async () => (await readConversationMeta(started.ctx.host, conversationId))?.seat.role !== "bob",
        { timeoutMs: WAIT_MS },
    );
    return conversationId;
};

describe("the handoff tool", () => {
    it("runs the next turn in the same conversation with the new seat, the full context and no new input", async () => {
        const started = await start({ handoff: { role: "helper", contextMode: "full" } });

        const conversationId = await startAndWaitForNewAgent(started);
        await until("the new agent's request", () => started.requests.length >= 2, { timeoutMs: WAIT_MS });

        const request = started.requests[1] as Request;
        assert.match(systemText(request), /You are `helper`/);
        assert.deepEqual(userTexts(request).length, 1);
        assert.match(userTexts(request)[0] ?? "", /first input/);
        const inputs = (await started.entries(conversationId)).filter((entry) => entry.kind === "pi.user");
        assert.equal(inputs.length, 1);
        const records = (await started.entries(conversationId)).filter((entry) => entry.kind === SEAT_RECORD_KIND);
        const last = records.at(-1)?.data as { actor: unknown; contextMode: string; next: { role: string } };
        assert.deepEqual(last.actor, { kind: "agent", conversationId, role: "bob" });
        assert.equal(last.contextMode, "full");
        assert.equal(last.next.role, "helper");
    });

    it("compacts the context guided by the note before the new seat's first request", async () => {
        const started = await start({ handoff: { role: "helper", contextMode: "compact", note: "KEEP-THE-PLAN" } });

        const conversationId = await startAndWaitForNewAgent(started);
        await until(
            "the new seat",
            () => started.requests.some((request) => systemText(request).includes("`helper`")),
            {
                timeoutMs: WAIT_MS,
            },
        );

        const summaryIndex = started.requests.findIndex(isSummarization);
        const newSeatIndex = started.requests.findIndex((request) => systemText(request).includes("`helper`"));
        assert.ok(summaryIndex >= 0, "a summarization request was made");
        assert.ok(summaryIndex < newSeatIndex, "the compaction finished before the new seat's first request");
        assert.match(userTexts(started.requests[summaryIndex] as Request).join("\n"), /KEEP-THE-PLAN/);
        assert.ok(userTexts(started.requests[newSeatIndex] as Request).some((text) => text.includes(SUMMARY_TEXT)));
        const records = (await started.entries(conversationId)).filter((entry) => entry.kind === SEAT_RECORD_KIND);
        const last = records.at(-1)?.data as { contextMode: string; note: string };
        assert.equal(last.contextMode, "compact");
        assert.equal(last.note, "KEEP-THE-PLAN");
    });

    it("continues a clean handoff with only the note as input and keeps every earlier entry", async () => {
        const started = await start({ handoff: { role: "helper", contextMode: "clean", note: "CLEAN-NOTE" } });

        const conversationId = await startAndWaitForNewAgent(started);
        await until("the new agent's request", () => started.requests.length >= 2, { timeoutMs: WAIT_MS });

        const request = started.requests[1] as Request;
        assert.match(systemText(request), /You are `helper`/);
        assert.deepEqual(userTexts(request), ["CLEAN-NOTE"]);
        await until(
            "answer",
            async () => (await started.context(conversationId)).some((e) => e.kind === "pi.assistant"),
            { timeoutMs: WAIT_MS },
        );
        // Only the inputs: the system prompt of a lead holds lead.md, whose text also speaks of a "first input".
        const inputTexts = (entries: { kind: string; data: unknown }[]) =>
            JSON.stringify(entries.filter((entry) => entry.kind === "pi.user"));
        assert.ok(!inputTexts(await started.context(conversationId)).includes("first input"));
        assert.ok(inputTexts(await started.entries(conversationId)).includes("first input"));
        const records = (await started.entries(conversationId)).filter((entry) => entry.kind === SEAT_RECORD_KIND);
        const last = records.at(-1)?.data as { contextMode: string; note: string };
        assert.equal(last.contextMode, "clean");
        assert.equal(last.note, "CLEAN-NOTE");
    });

    it("holds lead.md in the system prompt of the new lead's first request after a clean handoff (AC-006.3)", async () => {
        const started = await start({ handoff: { role: "helper", contextMode: "clean", note: "CLEAN-NOTE" } });
        const leadText = (await readFile(jobLifecyclePath(started.dataDir, "lead"), "utf8")).trim();
        assert.ok(leadText.length > 0, "the shipped lead.md has text");

        await startAndWaitForNewAgent(started);
        await until("the new lead's request", () => started.requests.length >= 2, { timeoutMs: WAIT_MS });

        const request = started.requests[1] as Request;
        assert.match(systemText(request), /You are `helper`/);
        assert.deepEqual(userTexts(request), ["CLEAN-NOTE"]);
        assert.ok(systemText(request).includes(leadText), "the new lead's system prompt holds lead.md");
    });

    it("runs the clean handoff's new agent before a waiting conversation and keeps the depth", async () => {
        const started = await start({
            handoff: { role: "helper", contextMode: "clean", note: "CLEAN-NOTE" },
            workerThreadCount: 1,
        });
        const first = await started.createLead("first input held");
        await until("the first request", () => started.requests.length >= 1, { timeoutMs: WAIT_MS });
        const second = await started.createLead("second");
        await until("the second to wait", async () => (await started.status()).workerThreads.waiting.length === 1, {
            timeoutMs: WAIT_MS,
        });

        started.release();
        await until(
            "second",
            () => started.requests.some((request) => userTexts(request).map(requestTextOf).includes("second")),
            { timeoutMs: WAIT_MS },
        );

        const order = started.requests.map((request) => requestTextOf(userTexts(request).at(-1)));
        assert.ok(order.indexOf("CLEAN-NOTE") >= 0, "the new agent ran");
        assert.ok(order.indexOf("CLEAN-NOTE") < order.indexOf("second"), `the new agent ran first: ${order}`);
        assert.equal((await readConversationMeta(started.ctx.host, first))?.depth, 0);
        assert.equal((await readConversationMeta(started.ctx.host, second))?.seat.role, "bob");
    });

    for (const [title, handoff] of [
        ["an unknown role", { role: "nobody", contextMode: "full" }],
        ["a model that does not resolve", { role: "helper", model: "nope/none", contextMode: "full" }],
        ["a workspace that is not registered", { role: "helper", workspace: "/not/registered", contextMode: "full" }],
        ["a compact handoff without a note", { role: "helper", contextMode: "compact" }],
        ["a clean handoff without a note", { role: "helper", contextMode: "clean" }],
    ] as const) {
        it(`returns an error result and leaves the seat unchanged for ${title}`, async () => {
            const started = await start({ handoff });

            const conversationId = await started.createLead("first input");
            await until("the run to continue after the error", () => started.requests.length >= 2, {
                timeoutMs: WAIT_MS,
            });

            const result = started.requests[1]?.messages.find((message) => message.role === "toolResult");
            assert.equal(result?.role === "toolResult" && result.isError, true);
            assert.match(textOf(result), /The handoff was refused/);
            if (title === "an unknown role") {
                assert.match(textOf(result), /"nobody"/);
                assert.match(textOf(result), /The roles are: .*\bbob\b.*\bhelper\b/);
            }
            assert.equal((await readConversationMeta(started.ctx.host, conversationId))?.seat.role, "bob");
            const records = (await started.entries(conversationId)).filter((entry) => entry.kind === SEAT_RECORD_KIND);
            assert.equal(records.length, 1);
        });
    }
});

/**
 * The steering tools aimed at the lead of a held job (S-001 v0.23 REQ-020 and REQ-022, S-009 REQ-003): an agent's
 * `steer` tool and the front desk's `send_to_conversation` return an error result naming the held mail, add nothing to
 * the lead's transcript, and the caller's run goes on. A test component's status-change hook holds the completion, as
 * the mail component does for a removed account.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createDeskComponent } from "../../src/desk/desk_component.ts";
import { readConversationMeta } from "../../src/host/seating.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const TEST_TIMEOUT_MS = scaled(60_000);
const LINE = "The mail account was removed: name another one.";
const HELD_REQUEST = "hold me";
const STEERER_REQUEST = "steer the held one";
const DESK_INPUT = "desk-steer-script";
const quietLogger = createLogger({ stream: { write: () => true } });
const webCaller: Caller = { actor: { kind: "team_member", wayIn: "web interface" } };

type Call = { name: string; arguments: Record<string, unknown> };
type Seen = { text: string; isError: boolean };
type ModelContext = Parameters<FauxResponseFactory>[0];
type CreatedJob = { id: string; leadConversation: string };

const textOf = (content: unknown): string =>
    typeof content === "string"
        ? content
        : (content as { type: string; text?: string }[]).map((block) => block.text ?? "").join("");

/** A daemon whose conversations follow the script whose key their user messages contain, one call per model reply. */
async function start() {
    const env = await createHermeticEnv({ helperRole: true });
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    const scripts: Record<string, Call[]> = {
        [HELD_REQUEST]: [
            { name: "update_job", arguments: { definitionOfDone: "the report is filed" } },
            { name: "complete_job", arguments: { answer: "done", justification: "all done" } },
        ],
    };
    const resultsSeen: Record<string, Seen[]> = {};
    const respond: FauxResponseFactory = async (context: ModelContext) => {
        fake.appendResponses([respond]);
        const users = context.messages.filter((m) => m.role === "user").map((m) => textOf(m.content));
        const key = Object.keys(scripts).find((candidate) => users.some((user) => user.includes(candidate)));
        if (key === undefined) return fauxAssistantMessage("done");
        resultsSeen[key] = context.messages.flatMap((m) =>
            m.role === "toolResult" ? [{ text: textOf(m.content), isError: m.isError }] : [],
        );
        const next = scripts[key]?.[context.messages.filter((m) => m.role === "assistant").length];
        if (next === undefined) return fauxAssistantMessage("finished");
        return fauxAssistantMessage([fauxToolCall(next.name, next.arguments as never)], { stopReason: "toolUse" });
    };
    fake.setResponses([respond]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    const agents = await createAgentsComponent({ logger: quietLogger });
    const jobs = await createJobsComponent({ agents, logger: quietLogger, turnEndRule: false });
    const desk = await createDeskComponent({ agents, jobs, logger: quietLogger });
    let captured: ServiceContext | undefined;
    const daemon = runTestDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: quietLogger,
        sections: agents.sections,
        components: [
            agents.component,
            jobs.component,
            desk.component,
            {
                name: "probe",
                start: async (ctx) => {
                    captured = ctx;
                },
            },
        ],
        operations: [...agents.operations, ...jobs.operations, ...desk.operations],
        prepareModels: (runtime) => {
            const implementation = getApiProvider(fake.api);
            assert.ok(implementation, "the fake model's api is registered");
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
    await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });
    const ctx = captured as ServiceContext;
    ctx.jobStore.onStatusChange(async (change) =>
        change.action === "complete" ? { hold: { line: LINE } } : undefined,
    );
    const invoke = (name: string, input: unknown) => daemon.catalogue.invoke(name, input, webCaller);
    const entryCount = async (conversationId: string) =>
        (await ctx.host.readEntries(conversationId, { limit: 500 })).entries.length;

    /** A job whose lead completes it while the hook holds the completion: Blocked with a hold, the lead parked. */
    async function createHeldJob(): Promise<CreatedJob> {
        const job = (await invoke("jobs.create", { text: HELD_REQUEST })) as CreatedJob;
        await until("the job to be Blocked", async () => (await ctx.jobStore.getJob(job.id)).status === "blocked", {
            timeoutMs: WAIT_MS,
        });
        await until(
            "the lead to park for an answer",
            async () => (await readConversationMeta(ctx.host, job.leadConversation))?.parked != null,
            { timeoutMs: WAIT_MS },
        );
        assert.equal((await ctx.jobStore.getJob(job.id)).hold?.line, LINE);
        return job;
    }
    return { ctx, scripts, resultsSeen, invoke, entryCount, createHeldJob, daemon };
}

describe("the steering tools aimed at the lead of a held job", { timeout: TEST_TIMEOUT_MS }, () => {
    it("returns an error result from an agent's steer tool naming the hold, and the agent's run goes on, ac_1", async () => {
        const fixture = await start();
        const held = await fixture.createHeldJob();
        fixture.scripts[STEERER_REQUEST] = [
            {
                name: "steer",
                arguments: { conversationId: held.leadConversation, message: "carry on", mode: "followUp" },
            },
        ];
        const before = await fixture.entryCount(held.leadConversation);

        const steerer = (await fixture.invoke("jobs.create", { text: STEERER_REQUEST })) as CreatedJob;

        // The run's next model call carries the tool result: seeing it proves the run went on after the refusal.
        await until(
            "the steerer's run to go on after the steer",
            () => (fixture.resultsSeen[STEERER_REQUEST]?.length ?? 0) > 0,
            { timeoutMs: WAIT_MS },
        );
        const [result] = fixture.resultsSeen[STEERER_REQUEST] ?? [];
        assert.equal(result?.isError, true);
        assert.ok(result?.text.startsWith("The steer was refused:"), result?.text);
        assert.ok(result?.text.includes(LINE), result?.text);
        assert.equal(await fixture.entryCount(held.leadConversation), before);
        await until(
            "the steerer's lead to end its run",
            async () => (await fixture.ctx.host.conversationInfo(steerer.leadConversation))?.busy === false,
            { timeoutMs: WAIT_MS },
        );
        assert.equal(await fixture.entryCount(held.leadConversation), before);
    });

    it("returns an error result from the front desk's steering tool naming the hold, and its run goes on, ac_2", async () => {
        const fixture = await start();
        const held = await fixture.createHeldJob();
        fixture.scripts[DESK_INPUT] = [
            {
                name: "send_to_conversation",
                arguments: { conversationId: held.leadConversation, message: "carry on", mode: "followUp" },
            },
        ];
        const before = await fixture.entryCount(held.leadConversation);
        const { conversationId: deskId } = (await fixture.invoke("desk.get", {})) as { conversationId: string };

        const { submissionId } = (await fixture.invoke("conversations.submit", {
            conversationId: deskId,
            content: DESK_INPUT,
            requestId: "desk-held",
        })) as { submissionId: string };
        const waited = (await fixture.invoke("submissions.wait", { submissionId, timeoutMs: WAIT_MS })) as {
            state: string;
        };

        assert.equal(waited.state, "done");
        const [result] = fixture.resultsSeen[DESK_INPUT] ?? [];
        assert.equal(result?.isError, true);
        assert.ok(result?.text.startsWith("send_to_conversation was refused:"), result?.text);
        assert.ok(result?.text.includes(LINE), result?.text);
        assert.equal(await fixture.entryCount(held.leadConversation), before);
    });
});

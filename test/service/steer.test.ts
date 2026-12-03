import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    type AssistantMessage,
    fauxAssistantMessage,
    fauxToolCall,
    type JsonObject,
    type Message,
} from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { DaemonComponent, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { internalHarness } from "../../src/host/harness_host.ts";
import { parkConversation } from "../../src/host/invocation.ts";
import { readConversationMeta, type SeatActor } from "../../src/host/seating.ts";
import { STEER_RECORD_KIND, steerConversation } from "../../src/host/steering.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const POLL_MS = 10;
const UNKNOWN_ID = "9999";
const quietLogger = createLogger({ stream: { write: () => true } });
const teamMember: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
const CLI_ACTOR: SeatActor = { kind: "team_member", wayIn: "command line" };

const textOf = (message: Message | undefined): string => {
    const content = message?.content;
    if (typeof content === "string") return content;
    return (content ?? []).map((block) => ("text" in block ? block.text : "")).join("");
};

type ModelCall = { first: string; nth: number; messages: Message[]; results: Message[] };
type Script = (call: ModelCall) => Promise<AssistantMessage | undefined> | AssistantMessage | undefined;

const usersOf = (messages: Message[]): string[] => messages.filter((m) => m.role === "user").map(textOf);

// A lead's first input is the job's number, the Request text and the lead's duty, in separate paragraphs. The scripts
// key a run by its Request text, which an invoked agent's job prompt (its whole first input) also is.
const requestKeyOf = (firstInput: string): string => firstInput.split("\n\n")[1] ?? firstInput;

function toolNamesOf(messages: Message[]): string[] {
    const inEffect = new Set<string>();
    for (const message of messages) {
        if (message.role !== "system") continue;
        for (const tool of message.toolsAdded ?? []) inEffect.add(tool.name);
        for (const tool of message.toolsRemoved ?? []) inEffect.delete(tool.name);
    }
    return [...inEffect];
}

async function start(script: Script) {
    const env = await createHermeticEnv();
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    const calls: ModelCall[] = [];
    const answer = async (context: { messages: Message[] }) => {
        fake.appendResponses([answer]);
        const first = requestKeyOf(usersOf(context.messages)[0] ?? "");
        const nth = calls.filter((call) => call.first === first).length;
        const call: ModelCall = {
            first,
            nth,
            messages: context.messages,
            results: context.messages.filter((m) => m.role === "toolResult"),
        };
        calls.push(call);
        return (await script(call)) ?? fauxAssistantMessage("done");
    };
    fake.setResponses([answer]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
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
    const deadline = Date.now() + WAIT_MS;
    while (daemon.phase() !== "ready") {
        if (Date.now() > deadline) throw new Error("the daemon did not become ready");
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    const ctx = captured as ServiceContext;
    return {
        ctx,
        calls,
        callsOf: (first: string) => calls.filter((call) => call.first === first),
        createLead: async (text: string, role?: string) =>
            (
                (await daemon.catalogue.invoke(
                    "jobs.create",
                    { text, ...(role !== undefined && { role }) },
                    teamMember,
                )) as { leadConversation: string }
            ).leadConversation,
        submit: (conversationId: string, content: string, requestId: string, busyMode?: string) =>
            daemon.catalogue.invoke(
                "conversations.submit",
                { conversationId, content, requestId, ...(busyMode !== undefined && { busyMode }) },
                teamMember,
            ),
    };
}

function gate() {
    let release = (): void => {};
    const opened = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { opened, release };
}

const steerCall = (conversationId: string, message: string, mode: "steer" | "followUp"): AssistantMessage =>
    fauxAssistantMessage([fauxToolCall("steer", { conversationId, message, mode } as JsonObject)], {
        stopReason: "toolUse",
    });

const noopCall = (): AssistantMessage => fauxAssistantMessage([fauxToolCall("noop", {})], { stopReason: "toolUse" });

type SteerEntry = { actor: SeatActor; mode?: string };

async function steerEntriesOf(ctx: ServiceContext, conversationId: string): Promise<SteerEntry[]> {
    const conversation = await internalHarness(ctx.host).conversation(
        Number(conversationId) as ConversationId,
        BACKGROUND_CONTEXT,
    );
    const page = await conversation?.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT);
    return (page?.items ?? [])
        .filter((entry) => entry.kind === STEER_RECORD_KIND)
        .map((entry) => {
            const { actor, mode } = entry.data as SteerEntry;
            return { actor, mode };
        });
}

// The transcript in order, as the entry kind and the text a message entry carries (empty for other entries).
async function transcriptOf(ctx: ServiceContext, conversationId: string): Promise<{ kind: string; text: string }[]> {
    const conversation = await internalHarness(ctx.host).conversation(
        Number(conversationId) as ConversationId,
        BACKGROUND_CONTEXT,
    );
    const page = await conversation?.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT);
    return (page?.items ?? []).map((entry) => ({ kind: entry.kind, text: textOf(entry.model?.[0]) }));
}

// The steered message is placed as the intern.steer entry itself, so the record and the message are one commit and
// no pi.user entry repeats it.
async function assertPlacedAsSteerEntry(ctx: ServiceContext, conversationId: string, message: string) {
    const transcript = await transcriptOf(ctx, conversationId);
    const carriers = transcript.filter((entry) => entry.text === message);
    assert.deepEqual(
        carriers.map((entry) => entry.kind),
        [STEER_RECORD_KIND],
        "the message is placed once, as the steer entry",
    );
    const placed = (await rawSteerDataOf(ctx, conversationId)).filter((data) => data.content === message);
    assert.equal(placed.length, 1, "the steer entry's data shows the message text");
}

async function rawSteerDataOf(
    ctx: ServiceContext,
    conversationId: string,
): Promise<{ content?: string; actor?: SeatActor; mode?: string }[]> {
    const conversation = await internalHarness(ctx.host).conversation(
        Number(conversationId) as ConversationId,
        BACKGROUND_CONTEXT,
    );
    const page = await conversation?.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT);
    return (page?.items ?? []).filter((entry) => entry.kind === STEER_RECORD_KIND).map((e) => e.data as never);
}

const isBusy = async (ctx: ServiceContext, id: string) => (await ctx.host.conversationInfo(id))?.busy !== false;

describe("the steer tool and steering a conversation", () => {
    it("delivers a steer after the current tool round and records the agent that steered", async () => {
        const targetGate = gate();
        const ids: { target?: string } = {};
        const started = await start(async (call) => {
            if (call.first === "target work") {
                if (call.nth === 0) {
                    await targetGate.opened;
                    return noopCall();
                }
                return undefined;
            }
            if (call.first === "steerer work" && call.nth === 0) {
                return steerCall(ids.target as string, "change course", "steer");
            }
            return undefined;
        });
        ids.target = await started.createLead("target work");
        await until("the target's first request", () => started.callsOf("target work").length === 1, {
            timeoutMs: WAIT_MS,
        });

        const steererId = await started.createLead("steerer work", "gp");
        await until("the steerer to get the tool result", () => started.callsOf("steerer work").length === 2, {
            timeoutMs: WAIT_MS,
        });
        targetGate.release();
        await until("the target's request after the tool round", () => started.callsOf("target work").length >= 2, {
            timeoutMs: WAIT_MS,
        });

        const afterRound = started.callsOf("target work")[1] as ModelCall;
        assert.ok(
            usersOf(afterRound.messages).includes("change course"),
            "the steer is in the context after the round",
        );
        assert.deepEqual(await steerEntriesOf(started.ctx, ids.target), [
            { actor: { kind: "agent", conversationId: steererId, role: "gp" }, mode: "steer" },
        ]);
        await assertPlacedAsSteerEntry(started.ctx, ids.target, "change course");
    });

    it("delivers a follow-up only after the run ends", async () => {
        const targetGate = gate();
        const ids: { target?: string } = {};
        const started = await start(async (call) => {
            if (call.first === "target work") {
                if (call.nth === 0) {
                    await targetGate.opened;
                    return noopCall();
                }
                return undefined;
            }
            if (call.first === "steerer work" && call.nth === 0) {
                return steerCall(ids.target as string, "afterwards", "followUp");
            }
            return undefined;
        });
        ids.target = await started.createLead("target work");
        await until("the target's first request", () => started.callsOf("target work").length === 1, {
            timeoutMs: WAIT_MS,
        });
        await started.createLead("steerer work", "gp");
        await until("the steerer to get the tool result", () => started.callsOf("steerer work").length === 2, {
            timeoutMs: WAIT_MS,
        });

        targetGate.release();

        await until("the target's request after the run", () => started.callsOf("target work").length >= 3, {
            timeoutMs: WAIT_MS,
        });
        const [, afterRound, afterRun] = started.callsOf("target work") as ModelCall[];
        assert.ok(!usersOf((afterRound as ModelCall).messages).includes("afterwards"));
        assert.ok(usersOf((afterRun as ModelCall).messages).includes("afterwards"));
    });

    it("offers steer, handoff and invoke to an agent of a role that lists none of them", async () => {
        const started = await start(() => undefined);

        const steererId = await started.createLead("steerer work", "gp");

        await until("the steerer's request", () => started.callsOf("steerer work").length === 1, {
            timeoutMs: WAIT_MS,
        });
        const meta = await readConversationMeta(started.ctx.host, steererId);
        assert.deepEqual(meta?.seat.tools.filter((tool) => ["handoff", "invoke", "steer"].includes(tool)).sort(), [
            "handoff",
            "invoke",
            "steer",
        ]);
        const offered = toolNamesOf((started.callsOf("steerer work")[0] as ModelCall).messages);
        for (const name of ["handoff", "invoke", "steer"]) assert.ok(offered.includes(name), `${name} is offered`);
    });

    it("returns an error result for an unknown conversation and continues the run", async () => {
        const started = await start((call) =>
            call.first === "steerer work" && call.nth === 0 ? steerCall(UNKNOWN_ID, "hello", "steer") : undefined,
        );

        await started.createLead("steerer work", "gp");

        await until("the steerer to continue", () => started.callsOf("steerer work").length === 2, {
            timeoutMs: WAIT_MS,
        });
        const result = (started.callsOf("steerer work")[1] as ModelCall).results[0];
        assert.ok(result?.role === "toolResult" && result.isError, "the tool result is an error");
        assert.match(textOf(result), new RegExp(UNKNOWN_ID));
    });

    it("records the team member and their way in when steering an idle conversation", async () => {
        const started = await start(() => undefined);
        const targetId = await started.createLead("target work");
        await until(
            "the run to end",
            async () => started.callsOf("target work").length === 1 && !(await isBusy(started.ctx, targetId)),
            { timeoutMs: WAIT_MS },
        );

        await started.submit(targetId, "one more thing", "more-1");

        await until("the run for the new input", () => started.callsOf("target work").length === 2, {
            timeoutMs: WAIT_MS,
        });
        assert.ok(usersOf((started.callsOf("target work")[1] as ModelCall).messages).includes("one more thing"));
        assert.deepEqual(await steerEntriesOf(started.ctx, targetId), [{ actor: CLI_ACTOR, mode: "followUp" }]);
        await assertPlacedAsSteerEntry(started.ctx, targetId, "one more thing");
    });

    describe("a parked conversation", () => {
        const parkedInvoke = fauxAssistantMessage(
            [
                fauxToolCall("invoke", {
                    agents: [{ role: "gp", contextMode: "clean", jobPrompt: "job A" }],
                    // biome-ignore lint/suspicious/noThenProperty: `then` is the invoke tool's parameter name
                    then: "parked",
                } as JsonObject),
            ],
            { stopReason: "toolUse" },
        );

        async function startParkedLead(extra: Script = () => undefined) {
            const invokedGate = gate();
            const ids: { lead?: string } = {};
            const started = await start(async (call) => {
                if (call.first === "lead work") return call.nth === 0 ? parkedInvoke : undefined;
                if (call.first === "job A") {
                    await invokedGate.opened;
                    return fauxAssistantMessage("report of job A");
                }
                if (call.first === "steerer work" && call.nth === 0) {
                    return steerCall(ids.lead as string, "from the agent", "followUp");
                }
                return extra(call);
            });
            ids.lead = await started.createLead("lead work");
            await until("the invoked agent to start", () => started.callsOf("job A").length === 1, {
                timeoutMs: WAIT_MS,
            });
            await until(
                "the lead to park",
                async () => (await readConversationMeta(started.ctx.host, ids.lead as string))?.parked !== null,
                { timeoutMs: WAIT_MS },
            );
            return { started, leadId: ids.lead, release: invokedGate.release };
        }

        it("holds messages from a team member and an agent without a run and delivers them when it continues", async () => {
            const { started, leadId, release } = await startParkedLead();

            await started.submit(leadId, "from the team member", "member-1", "steer");
            await started.createLead("steerer work", "gp");
            await until("the steerer to get the tool result", () => started.callsOf("steerer work").length === 2, {
                timeoutMs: WAIT_MS,
            });

            assert.equal(started.callsOf("lead work").length, 1, "no run started for the held messages");
            const held = (await readConversationMeta(started.ctx.host, leadId))?.held ?? [];
            assert.deepEqual(
                held.map((message) => message.content),
                ["from the team member", "from the agent"],
            );
            const recorded = await steerEntriesOf(started.ctx, leadId);
            assert.deepEqual(
                recorded.map((entry) => entry.actor.kind),
                ["team_member", "agent"],
            );
            assert.deepEqual(recorded[0]?.actor, CLI_ACTOR);

            release();

            await until(
                "the lead to continue with the report",
                () => started.callsOf("lead work").some((call) => usersOf(call.messages).includes("report of job A")),
                { timeoutMs: WAIT_MS },
            );
            const users = usersOf((started.callsOf("lead work").at(-1) as ModelCall).messages);
            for (const expected of ["from the team member", "from the agent", "report of job A"]) {
                assert.ok(users.includes(expected), `the lead's context holds "${expected}"`);
            }
            assert.deepEqual((await readConversationMeta(started.ctx.host, leadId))?.held, []);
        });

        it("delivers each held message as its own intern.steer entry with its sender", async () => {
            const { started, leadId, release } = await startParkedLead();
            await started.submit(leadId, "from the team member", "member-1", "steer");
            await started.createLead("steerer work", "gp");
            await until("the steerer to get the tool result", () => started.callsOf("steerer work").length === 2, {
                timeoutMs: WAIT_MS,
            });
            assert.deepEqual(
                (await rawSteerDataOf(started.ctx, leadId)).map((data) => data.content),
                [undefined, undefined],
                "the hold records carry no text",
            );

            release();

            await until(
                "the lead to continue with the report",
                () => started.callsOf("lead work").some((call) => usersOf(call.messages).includes("report of job A")),
                { timeoutMs: WAIT_MS },
            );
            const delivered = (await rawSteerDataOf(started.ctx, leadId)).filter((data) => data.content !== undefined);
            assert.deepEqual(
                delivered.map((data) => [data.actor?.kind, data.mode, data.content]),
                [
                    ["team_member", "steer", "from the team member"],
                    ["agent", "followUp", "from the agent"],
                ],
            );
            assert.deepEqual(delivered[0]?.actor, CLI_ACTOR);
            await assertPlacedAsSteerEntry(started.ctx, leadId, "from the team member");
            await assertPlacedAsSteerEntry(started.ctx, leadId, "from the agent");
            const users = usersOf((started.callsOf("lead work").at(-1) as ModelCall).messages);
            for (const expected of ["from the team member", "from the agent"]) {
                assert.ok(users.includes(expected), `the lead's model gets "${expected}"`);
            }
        });

        it("holds a message once when the same request is steered twice", async () => {
            const { started, leadId, release } = await startParkedLead();
            const message = { content: "once", mode: "steer", actor: CLI_ACTOR, requestId: "dup-1" } as const;

            const first = await steerConversation(started.ctx.host, leadId, message);
            const second = await steerConversation(started.ctx.host, leadId, message);

            assert.deepEqual([first, second], [{ held: true }, { held: true }]);
            assert.equal((await readConversationMeta(started.ctx.host, leadId))?.held.length, 1);
            assert.equal((await steerEntriesOf(started.ctx, leadId)).length, 1);
            release();
        });

        it("holds a reject input like any other message and delivers it when it continues", async () => {
            const { started, leadId, release } = await startParkedLead();

            const first = await started.submit(leadId, "rejectable", "reject-1", "reject");
            const second = await started.submit(leadId, "rejectable", "reject-1", "reject");

            assert.deepEqual([first, second], [{ held: true }, { held: true }]);
            assert.equal(started.callsOf("lead work").length, 1, "no run started for the held reject input");
            const held = (await readConversationMeta(started.ctx.host, leadId))?.held ?? [];
            assert.deepEqual(
                held.map((message) => [message.content, message.mode]),
                [["rejectable", "followUp"]],
            );
            assert.deepEqual(await steerEntriesOf(started.ctx, leadId), [{ actor: CLI_ACTOR, mode: "followUp" }]);

            release();

            await until(
                "the lead to continue with the report",
                () => started.callsOf("lead work").some((call) => usersOf(call.messages).includes("report of job A")),
                { timeoutMs: WAIT_MS },
            );
            const users = usersOf((started.callsOf("lead work").at(-1) as ModelCall).messages);
            for (const expected of ["rejectable", "report of job A"]) {
                assert.ok(users.includes(expected), `the lead's context holds "${expected}"`);
            }
            assert.deepEqual((await readConversationMeta(started.ctx.host, leadId))?.held, []);
        });
    });

    describe("a conversation parked for an answer", () => {
        async function startAnswerParked() {
            const started = await start(() => undefined);
            const leadId = await started.createLead("lead work");
            await until("the lead to go idle", async () => !(await isBusy(started.ctx, leadId)), {
                timeoutMs: WAIT_MS,
            });
            await parkConversation(started.ctx.host, leadId, { waitingFor: "answer", continueOn: "each" });
            return { started, leadId };
        }

        const continuedWith = async (started: Awaited<ReturnType<typeof start>>, text: string) =>
            until(
                `the lead to continue with "${text}"`,
                () => started.callsOf("lead work").some((call) => usersOf(call.messages).includes(text)),
                { timeoutMs: WAIT_MS },
            );

        it("continues with a team member's submit as an intern.steer entry and returns a submission id", async () => {
            const { started, leadId } = await startAnswerParked();

            const result = (await started.submit(leadId, "the answer", "answer-1", "steer")) as Record<string, unknown>;

            assert.equal(typeof result.submissionId, "string");
            assert.equal(result.held, undefined);
            await continuedWith(started, "the answer");
            const meta = await readConversationMeta(started.ctx.host, leadId);
            assert.equal(meta?.parked, null);
            assert.deepEqual(meta?.held, []);
            assert.deepEqual(await steerEntriesOf(started.ctx, leadId), [{ actor: CLI_ACTOR, mode: "steer" }]);
            await assertPlacedAsSteerEntry(started.ctx, leadId, "the answer");
        });

        it("continues with a reject input instead of refusing it busy", async () => {
            const { started, leadId } = await startAnswerParked();

            const result = (await started.submit(leadId, "rejected answer", "answer-2", "reject")) as Record<
                string,
                unknown
            >;

            assert.equal(typeof result.submissionId, "string");
            await continuedWith(started, "rejected answer");
            assert.equal((await readConversationMeta(started.ctx.host, leadId))?.parked, null);
            assert.deepEqual(await steerEntriesOf(started.ctx, leadId), [{ actor: CLI_ACTOR, mode: "followUp" }]);
        });

        it("continues with an agent's steer, naming the agent", async () => {
            const { started, leadId } = await startAnswerParked();
            const agentActor: SeatActor = { kind: "agent", conversationId: "7", role: "gp" };

            const result = await steerConversation(started.ctx.host, leadId, {
                content: "from the agent",
                mode: "followUp",
                actor: agentActor,
                requestId: "agent-1",
            });

            assert.equal(result.held, false);
            await continuedWith(started, "from the agent");
            assert.deepEqual(await steerEntriesOf(started.ctx, leadId), [{ actor: agentActor, mode: "followUp" }]);
        });

        it("takes the input once when the same request id is submitted twice", async () => {
            const { started, leadId } = await startAnswerParked();

            await started.submit(leadId, "only once", "answer-3", "steer");
            await started.submit(leadId, "only once", "answer-3", "steer");

            await continuedWith(started, "only once");
            await until("the lead to finish", async () => !(await isBusy(started.ctx, leadId)), { timeoutMs: WAIT_MS });
            const carriers = (await transcriptOf(started.ctx, leadId)).filter((entry) => entry.text === "only once");
            assert.equal(carriers.length, 1);
            assert.equal((await steerEntriesOf(started.ctx, leadId)).length, 1);
        });
    });
});

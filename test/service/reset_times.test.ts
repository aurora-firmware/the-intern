import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
    type FauxProviderRegistration,
    fauxAssistantMessage,
    fauxToolCall,
    type Message,
} from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { type DaemonComponent, type RunningDaemon, runDaemon, type ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import type { HostEntry } from "../../src/host/harness_host.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import type { Caller } from "../../src/service/operations.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(20_000);
const POLL_MS = 10;
const quietLogger = createLogger({ stream: { write: () => true } });
const caller: Caller = { actor: { kind: "team_member", wayIn: "command line" } };

const envs: HermeticEnv[] = [];
const daemons: RunningDaemon[] = [];
const fakes: FauxProviderRegistration[] = [];

afterEach(async () => {
    for (const daemon of daemons.splice(0)) await daemon.stop();
    for (const fake of fakes.splice(0)) fake.unregister();
    for (const env of envs.splice(0)) await env.dispose();
});

const textOf = (message: Message | undefined): string => {
    const content = message?.content;
    if (typeof content === "string") return content;
    return (content ?? []).map((block) => ("text" in block ? block.text : "")).join("");
};

type Started = {
    ctx: ServiceContext;
    /** Creates a job with `jobs.create` and returns its lead conversation. */
    createLead(text: string): Promise<string>;
    invoke(name: string, input: unknown): Promise<unknown>;
    entries(conversationId: string): Promise<HostEntry[]>;
    resets(conversationId: string): Promise<HostEntry[]>;
    /** The model context holds this text. */
    isInContext(conversationId: string, text: string): Promise<boolean>;
    /** Resolves once the request holding "held" has reached the model. */
    heldEntered: Promise<void>;
    release(): void;
};

// The answer to a request that holds "clean handoff" is a clean handoff to `gp`; one that holds "held" waits for
// `release()`; any other request is answered "done".
async function start(): Promise<Started> {
    const env = await createHermeticEnv();
    envs.push(env);
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    fakes.push(fake);
    let markEntered = (): void => {};
    let release = (): void => {};
    const heldEntered = new Promise<void>((resolve) => {
        markEntered = resolve;
    });
    const isReleased = new Promise<void>((resolve) => {
        release = resolve;
    });
    const answer = async (context: { messages: Message[] }) => {
        fake.appendResponses([answer]);
        const users = context.messages.filter((message) => message.role === "user").map(textOf);
        const hasToolResult = context.messages.some((message) => message.role === "toolResult");
        if (users.at(-1)?.includes("held")) {
            markEntered();
            await isReleased;
        }
        if (users.at(-1)?.includes("clean handoff") && !hasToolResult) {
            const handoff = { role: "gp", contextMode: "clean", note: "CLEAN-NOTE" };
            return fauxAssistantMessage([fauxToolCall("handoff", handoff)], { stopReason: "toolUse" });
        }
        return fauxAssistantMessage("done");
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
    const daemon = runDaemon({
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
    daemons.push(daemon);
    const deadline = Date.now() + WAIT_MS;
    while (daemon.phase() !== "ready") {
        if (Date.now() > deadline) throw new Error("the daemon did not become ready");
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    const ctx = captured as ServiceContext;
    const readAll = async (conversationId: string) =>
        (await ctx.host.readEntries(conversationId, { limit: 200 })).entries;
    return {
        ctx,
        heldEntered,
        release,
        createLead: async (text) =>
            (
                (await daemon.catalogue.invoke("jobs.create", { text }, caller)) as {
                    leadConversation: string;
                }
            ).leadConversation,
        invoke: (name, input) => daemon.catalogue.invoke(name, input, caller),
        entries: readAll,
        resets: async (conversationId) => (await readAll(conversationId)).filter((entry) => entry.kind === "pi.reset"),
        isInContext: async (conversationId, text) =>
            JSON.stringify(await ctx.host.readContext(conversationId)).includes(text),
    };
}

async function waitFor(condition: () => Promise<boolean> | boolean, what: string): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (!(await condition())) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
}

const isIdleWithAnswer = (started: Started, conversationId: string) => async () =>
    (await started.ctx.host.readContext(conversationId)).some((entry) => entry.kind === "pi.assistant");

// A reset the product writes is bounded by readings of the clock the host stamps with, taken around the call.
async function resetEntryWrittenBy(
    started: Started,
    conversationId: string,
    act: () => Promise<unknown>,
): Promise<{ entry: HostEntry; before: number; after: number }> {
    const known = (await started.resets(conversationId)).length;
    const before = Date.now();
    await act();
    const after = Date.now();
    await waitFor(async () => (await started.resets(conversationId)).length > known, "the reset entry");
    const entry = (await started.resets(conversationId)).at(-1) as HostEntry;
    return { entry, before, after };
}

function assertTimeBetween(entry: HostEntry, before: number, after: number): void {
    assert.equal(typeof entry.at, "number", "the reset entry shows when it happened");
    assert.ok((entry.at as number) >= before && (entry.at as number) <= after, `${entry.at} in ${before}..${after}`);
}

describe("the time of a plain reset", () => {
    it("shows when conversations.reset without a note wrote it, and starts a new context", async () => {
        const started = await start();
        const conversationId = await started.createLead("earlier input");
        await waitFor(isIdleWithAnswer(started, conversationId), "the first answer");

        const { entry, before, after } = await resetEntryWrittenBy(started, conversationId, () =>
            started.invoke("conversations.reset", { conversationId }),
        );

        assertTimeBetween(entry, before, after);
        assert.equal(await started.isInContext(conversationId, "earlier input"), false);
    });

    it("shows when a seat change reset without a note wrote it on an idle conversation", async () => {
        const started = await start();
        const conversationId = await started.createLead("earlier input");
        await waitFor(isIdleWithAnswer(started, conversationId), "the first answer");

        const { entry, before, after } = await resetEntryWrittenBy(started, conversationId, () =>
            started.invoke("conversations.seat", { conversationId, role: "gp", reset: {} }),
        );

        assertTimeBetween(entry, before, after);
        assert.equal(await started.isInContext(conversationId, "earlier input"), false);
    });

    it("shows when a seat change reset without a note wrote it through the inbox of a busy conversation", async () => {
        const started = await start();
        const conversationId = await started.createLead("earlier input held");
        await started.heldEntered;

        const queued = await resetEntryWrittenBy(started, conversationId, async () => {
            await started.invoke("conversations.seat", { conversationId, role: "gp", reset: {} });
            started.release();
        });

        assertTimeBetween(queued.entry, queued.before, queued.after);
    });

    it("shows when an agent's clean handoff wrote its reset", async () => {
        const started = await start();
        const before = Date.now();
        const conversationId = await started.createLead("clean handoff");
        await waitFor(async () => (await started.resets(conversationId)).length === 1, "the handoff's reset");
        const after = Date.now();

        const [entry] = await started.resets(conversationId);

        assertTimeBetween(entry as HostEntry, before, after);
    });
});

describe("the time of a reset with a handoff message", () => {
    const messageTimeOf = async (started: Started, conversationId: string): Promise<number> => {
        const [entry] = await started.resets(conversationId);
        const message = (entry?.data as { timestamp: number }[]).find((item) => item.timestamp !== undefined);
        return (message as { timestamp: number }).timestamp;
    };

    it("is the message's time for conversations.reset with a note", async () => {
        const started = await start();
        const conversationId = await started.createLead("earlier input");
        await waitFor(isIdleWithAnswer(started, conversationId), "the first answer");

        await started.invoke("conversations.reset", { conversationId, note: "fresh start" });

        const [entry] = await started.resets(conversationId);
        assert.equal(entry?.at, await messageTimeOf(started, conversationId));
    });

    it("is the message's time for a seat change reset with a note", async () => {
        const started = await start();
        const conversationId = await started.createLead("earlier input");
        await waitFor(isIdleWithAnswer(started, conversationId), "the first answer");

        await started.invoke("conversations.seat", { conversationId, role: "gp", reset: { note: "fresh start" } });

        const [entry] = await started.resets(conversationId);
        assert.equal(entry?.at, await messageTimeOf(started, conversationId));
    });
});

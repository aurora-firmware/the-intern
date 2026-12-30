/**
 * A conversation whose run ends with `no_model` (ADR-014 decisions 1, 2 and 8; S-001 REQ-027): the run-end queue of
 * `startReportDelivery` records the wait as the `waitingForModel` fact and one `intern.notice` per waiting period, and
 * delivers no report. The tests seat conversations with no model on the fake model and read the transcript, the fact
 * and the model's context.
 */
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, type Models } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantEntry, GenerationTask } from "@earendil-works/pi-durable";
import { createClient } from "../../src/client/client.ts";
import { nodeTransport } from "../../src/client/node_transport.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { requireConversation, submitInput, waitForSubmission } from "../../src/host/conversation_control.ts";
import { toConversationId } from "../../src/host/conversation_id.ts";
import { type HarnessHost, type HostEntry, internalHarness, openHarnessHost } from "../../src/host/harness_host.ts";
import { createInvokedConversations } from "../../src/host/invocation.ts";
import { handleNoModelEnd, NOTICE_KIND, recoverWaiting, releaseWaiting } from "../../src/host/model_wait.ts";
import { REPORT_KIND, startReportDelivery } from "../../src/host/reports.ts";
import { changeSeat, createSeatedConversation, readConversationMeta, type SeatActor } from "../../src/host/seating.ts";
import { localSocketPath } from "../../src/listeners/socket_path.ts";
import type { Seat } from "../../src/roles/role_model.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { startDaemon } from "../support/daemon_process.ts";
import { createFakeModel } from "../support/fake_model.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

type FakeModel = ReturnType<typeof createFakeModel>;

const WAIT_MS = scaled(30_000);
const ANSWER = "answered";
const context = BACKGROUND_CONTEXT;
const actor: SeatActor = { kind: "daemon" };
const deliveries: { stop(): void }[] = [];

afterEach(async () => {
    for (const delivery of deliveries.splice(0)) delivery.stop();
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

async function fixture(options: { isDelivering?: boolean } = {}) {
    const { isDelivering = true } = options;
    const env = await createHermeticEnv();
    const requests: string[] = [];
    const fake = createFakeModel(() => ANSWER, {
        onRequest: (transcript) => requests.push(transcript.at(-1)?.text ?? ""),
    });
    const host = await openHarnessHost({
        databaseFile: join(env.root, "state.sqlite"),
        models: modelsFor(fake),
        harnessSettings: {},
        extensions: [],
        defaultCwd: process.cwd(),
        logger: createLogger({ stream: { write: () => true } }),
    });
    deferCleanup(() => host.close());
    host.resume();
    if (isDelivering) {
        deliveries.push(await startReportDelivery(host, { logger: createLogger({ stream: { write: () => true } }) }));
    }
    const modelName = `${fake.getModel().provider}/${fake.getModel().id}`;
    const seatWith = (model: string | null): Seat => ({
        role: "developer",
        model,
        workspace: env.root,
        instructions: "Write code.",
        tools: ["read"],
        skills: [],
    });
    let created = 0;
    const seat = async (model: string | null) => {
        created += 1;
        const { conversationId } = await createSeatedConversation(host, {
            scope: "test",
            key: `conversation-${created}`,
            job: { jobId: `job-${created}`, isLead: true, origin: { kind: "request", wayIn: "cli" }, depth: 0 },
            seat: seatWith(model),
            actor,
        });
        return conversationId;
    };
    const send = async (conversationId: string, content: string): Promise<string> => {
        const { submissionId } = await submitInput(host, conversationId, {
            content,
            requestId: content,
            busyMode: "followUp",
        });
        return submissionId;
    };
    // The run-end queue is serial: once the report of a model-seated invoked conversation is delivered, every run end
    // that was queued before it has been handled.
    const drainRunEnds = async (): Promise<void> => {
        const invokerId = await seat(modelName);
        await createInvokedConversations(host, {
            invokingId: invokerId,
            callId: "drain",
            agents: [{ seat: seatWith(modelName), contextMode: "clean", jobPrompt: "drain" }],
            actor,
        });
        await until(
            "the drain report",
            async () => (await readConversationMeta(host, invokerId))?.awaiting.length === 0,
            { timeoutMs: WAIT_MS },
        );
    };
    return { host, requests, modelName, seat, send, seatWith, drainRunEnds, fake, actor };
}

const entriesOf = async (host: HarnessHost, id: string): Promise<HostEntry[]> =>
    (await host.readEntries(id, { limit: 100 })).entries;
const kindsOf = async (host: HarnessHost, id: string): Promise<string[]> =>
    (await entriesOf(host, id)).map((entry) => entry.kind);
const noticesOf = async (host: HarnessHost, id: string) =>
    (await entriesOf(host, id)).filter((entry) => entry.kind === NOTICE_KIND);

/** How many runs the conversation has had, finished or not. */
const runCountOf = (host: HarnessHost, id: string): Promise<number> =>
    internalHarness(host).commit(
        async (tx) =>
            (await tx.scanTasks({ conversationId: toConversationId(id), kind: GenerationTask.definition.name }, 100))
                .items.length,
        context,
    );

async function waitNoModel(host: HarnessHost, submissionId: string): Promise<void> {
    assert.deepEqual(await waitForSubmission(host, submissionId, WAIT_MS), { state: "unanswered", reason: "no_model" });
}

describe("a run that ends with no_model", () => {
    it("records the waiting fact with the first input's entry id and one notice after the input", async () => {
        const { host, seat, send, drainRunEnds, requests } = await fixture();
        const id = await seat(null);

        await waitNoModel(host, await send(id, "first"));
        await until("the notice", async () => (await noticesOf(host, id)).length === 1, { timeoutMs: WAIT_MS });
        await drainRunEnds();

        const meta = await readConversationMeta(host, id);
        const inputEntry = (await entriesOf(host, id)).find((entry) => entry.kind === "pi.user");
        assert.deepEqual(meta?.waitingForModel, { order: inputEntry?.id });
        assert.deepEqual(
            (await kindsOf(host, id)).filter((kind) => kind === "pi.user" || kind === NOTICE_KIND),
            ["pi.user", NOTICE_KIND],
        );
        const [notice] = await noticesOf(host, id);
        const data = notice?.data as { notice: string; text: string };
        assert.equal(data.notice, "no_default_model");
        assert.equal(typeof data.text, "string");
        assert.equal(requests.includes("first"), false);
        assert.equal((await host.conversationInfo(id))?.busy, false);
    });

    it("writes the first message, one notice and the second message, in that order", async () => {
        const { host, seat, send, drainRunEnds } = await fixture();
        const id = await seat(null);
        const first = await send(id, "first");
        await waitNoModel(host, first);
        await until("the notice", async () => (await noticesOf(host, id)).length === 1, { timeoutMs: WAIT_MS });

        const second = await send(id, "second");
        await waitNoModel(host, second);
        await drainRunEnds();

        const shown = (await entriesOf(host, id)).filter(
            (entry) => entry.kind === "pi.user" || entry.kind === NOTICE_KIND,
        );
        assert.deepEqual(
            shown.map((entry) => entry.kind),
            ["pi.user", NOTICE_KIND, "pi.user"],
        );
        const firstInput = (await entriesOf(host, id)).find((entry) => entry.kind === "pi.user");
        assert.deepEqual((await readConversationMeta(host, id))?.waitingForModel, { order: firstInput?.id });
    });

    it("takes the order from the first entry after the newest answer, not from an answered input", async () => {
        const { host, seat, send, seatWith, modelName, drainRunEnds } = await fixture();
        const id = await seat(modelName);
        await send(id, "early");
        await until("the answer", async () => (await kindsOf(host, id)).includes("pi.assistant"), {
            timeoutMs: WAIT_MS,
        });
        await (await requireConversation(host, id)).waitForIdle(context);
        await changeSeat(host, id, { seat: seatWith(null), actor });

        await waitNoModel(host, await send(id, "late"));
        await drainRunEnds();

        const inputs = (await entriesOf(host, id)).filter((entry) => entry.kind === "pi.user");
        assert.equal(inputs.length, 2);
        assert.deepEqual((await readConversationMeta(host, id))?.waitingForModel, { order: inputs[1]?.id });
    });

    it("handles a normal run end that is handled late, after a no_model end, as one waiting period with one notice", async () => {
        const { host, seat, send, seatWith, modelName } = await fixture({ isDelivering: false });
        const id = await seat(modelName);
        await send(id, "early");
        await until("the answer", async () => (await kindsOf(host, id)).includes("pi.assistant"), {
            timeoutMs: WAIT_MS,
        });
        await (await requireConversation(host, id)).waitForIdle(context);
        await changeSeat(host, id, { seat: seatWith(null), actor });
        await waitNoModel(host, await send(id, "late"));

        const handled = [await handleNoModelEnd(host, id), await handleNoModelEnd(host, id)];

        assert.deepEqual(handled, [true, true]);
        assert.equal((await noticesOf(host, id)).length, 1);
    });

    it("leaves the notice out of the model's context", async () => {
        const { host, seat, send, drainRunEnds } = await fixture();
        const id = await seat(null);
        await waitNoModel(host, await send(id, "first"));
        await drainRunEnds();

        const { messages } = await (await requireConversation(host, id)).context(context);

        assert.equal((await noticesOf(host, id)).length, 1);
        assert.deepEqual(
            messages.map((message) => message.role),
            ["user"],
        );
    });

    it("sets no fact and writes one notice when the seat names a model the registry does not resolve", async () => {
        const { host, seat, send, drainRunEnds } = await fixture();
        const id = await seat("ghost/unknown");

        await waitNoModel(host, await send(id, "first"));
        await drainRunEnds();

        assert.equal((await readConversationMeta(host, id))?.waitingForModel, undefined);
        assert.equal((await noticesOf(host, id)).length, 1);
    });

    it("writes the notice of a released run whose model is unknown by then, ac_027_12", async () => {
        const { host, seat, send, seatWith, drainRunEnds } = await fixture();
        const id = await seat(null);
        await waitNoModel(host, await send(id, "first"));
        await until("the notice", async () => (await noticesOf(host, id)).length === 1, { timeoutMs: WAIT_MS });
        await changeSeat(host, id, { seat: seatWith("ghost/unknown"), actor });

        await releaseWaiting(host, id);
        await (await requireConversation(host, id)).waitForIdle(context);
        await drainRunEnds();

        const [, notice, ...others] = await noticesOf(host, id);
        const data = notice?.data as { notice: string; model?: string; text: string } | undefined;
        assert.deepEqual([data?.notice, data?.model, others], ["unknown_model", "ghost/unknown", []]);
        assert.match(data?.text ?? "", /not answered/);
    });

    it("starts the continuation at once when the seat has a model by the time the run end is handled", async () => {
        const { host, seat, send, seatWith, modelName, requests } = await fixture({ isDelivering: false });
        const id = await seat(null);
        await waitNoModel(host, await send(id, "first"));
        await changeSeat(host, id, { seat: seatWith(modelName), actor });

        const isHandled = await handleNoModelEnd(host, id);

        assert.equal(isHandled, true);
        await until("the answer", async () => (await kindsOf(host, id)).includes("pi.assistant"), {
            timeoutMs: WAIT_MS,
        });
        assert.deepEqual(requests, ["first"]);
        assert.equal((await noticesOf(host, id)).length, 0);
        assert.equal((await readConversationMeta(host, id))?.waitingForModel, undefined);
    });

    it("runs a lead whose role has a model with no notice beside a conversation that waits", async () => {
        const { host, seat, send, modelName, drainRunEnds } = await fixture();
        const waiting = await seat(null);
        const running = await seat(modelName);

        await waitNoModel(host, await send(waiting, "first"));
        await send(running, "work");
        await until("the answer", async () => (await kindsOf(host, running)).includes("pi.assistant"), {
            timeoutMs: WAIT_MS,
        });
        await drainRunEnds();

        assert.equal((await noticesOf(host, running)).length, 0);
        assert.equal((await noticesOf(host, waiting)).length, 1);
        assert.equal((await host.conversationInfo(waiting))?.busy, false);
    });

    it("delivers no report to the invoker, which keeps awaiting the invoked conversation", async () => {
        const { host, seat, send, seatWith, modelName, drainRunEnds, actor: someActor } = await fixture();
        const invokerId = await seat(modelName);
        const [invokedId] = (await createInvokedConversations(host, {
            invokingId: invokerId,
            callId: "call-1",
            agents: [{ seat: seatWith(null), contextMode: "clean", jobPrompt: "invoked work" }],
            actor: someActor,
        })) as [string];
        await until("the notice", async () => (await noticesOf(host, invokedId)).length === 1, { timeoutMs: WAIT_MS });
        // An earlier answer gives a report something to deliver, so a missing guard shows.
        await internalHarness(host).commit(
            (tx) =>
                tx.appendEntry(AssistantEntry, toConversationId(invokedId), {
                    model: [fauxAssistantMessage("an earlier answer")],
                }),
            context,
        );

        await waitNoModel(host, await send(invokedId, "more work"));
        await drainRunEnds();

        assert.deepEqual((await readConversationMeta(host, invokerId))?.awaiting, [invokedId]);
        assert.equal((await kindsOf(host, invokerId)).includes(REPORT_KIND), false);
    });
});

type Client = ReturnType<typeof createClient>;
type WireEntry = { kind: string };

// A daemon whose pi agent folder is missing, so no default model exists and the front desk and every lead have none.
async function startDaemonWithNoModel() {
    const env = await createHermeticEnv();
    await rm(env.piAgentDir, { recursive: true });
    const child = startDaemon({ hermetic: env, realModels: true, networkListener: true });
    await child.ready;
    return {
        commandLine: createClient(nodeTransport({ socketPath: localSocketPath(env.runtimeDir) })),
        webInterface: createClient(nodeTransport({ baseUrl: `http://127.0.0.1:${await child.networkPort()}` })),
    };
}

// The entries a team member reads, without the seat record that every conversation starts with.
async function kindsAt(client: Client, conversationId: string): Promise<string[]> {
    const { entries } = (await client.invoke("conversations.entries", { conversationId, limit: 100 })) as {
        entries: WireEntry[];
    };
    return entries.map((entry) => entry.kind).filter((kind) => kind !== "intern.seat");
}

async function submitAt(client: Client, conversationId: string, content: string): Promise<string> {
    const { submissionId } = (await client.invoke("conversations.submit", {
        conversationId,
        content,
        requestId: content,
    })) as { submissionId: string };
    const settled = await client.invoke("submissions.wait", { submissionId, timeoutMs: WAIT_MS });
    assert.deepEqual(settled, { state: "unanswered", reason: "no_model" });
    return submissionId;
}

describe("the repair of a missing notice for a run that ended on an unknown model", () => {
    it("writes the notice once, also at a later start, and starts no run, ac_027_12", async () => {
        const { host, seat, send, modelName } = await fixture({ isDelivering: false });
        const known = await seat(modelName);
        await send(known, "answered");
        await (await requireConversation(host, known)).waitForIdle(context);
        const id = await seat("ghost/unknown");
        await waitNoModel(host, await send(id, "lost"));
        assert.deepEqual(await noticesOf(host, id), []);
        const runs = await runCountOf(host, id);

        await recoverWaiting(host);
        await recoverWaiting(host);

        const [notice, ...others] = await noticesOf(host, id);
        const data = notice?.data as { notice: string; model?: string; text: string };
        assert.deepEqual([data?.notice, data?.model, others], ["unknown_model", "ghost/unknown", []]);
        assert.match(data.text, /not answered/);
        assert.equal(await runCountOf(host, id), runs);
        assert.equal((await readConversationMeta(host, id))?.waitingForModel, undefined);
        assert.deepEqual(await noticesOf(host, known), []);
    });

    it("writes one for the newest run when only an earlier run has its notice, ac_027_12", async () => {
        const { host, seat, send } = await fixture({ isDelivering: false });
        const id = await seat("ghost/unknown");
        await waitNoModel(host, await send(id, "noted"));
        await handleNoModelEnd(host, id);
        await waitNoModel(host, await send(id, "lost"));

        await recoverWaiting(host);
        await recoverWaiting(host);

        assert.deepEqual(
            (await kindsOf(host, id)).filter((kind) => kind === "pi.user" || kind === NOTICE_KIND),
            ["pi.user", NOTICE_KIND, "pi.user", NOTICE_KIND],
        );
    });
});

describe("a daemon with no default model", () => {
    it("takes a front-desk message from the command line and one from the web interface with one notice between", async () => {
        const { commandLine, webInterface } = await startDaemonWithNoModel();
        const { conversationId } = (await commandLine.invoke("desk.get", {})) as { conversationId: string };

        await submitAt(commandLine, conversationId, "from the command line");
        await until(
            "the desk's notice",
            async () => (await kindsAt(commandLine, conversationId)).includes(NOTICE_KIND),
            { timeoutMs: WAIT_MS },
        );
        await submitAt(webInterface, conversationId, "from the web interface");
        // The run ends are handled in order, so the lead's notice comes after any second notice of the desk.
        const job = (await commandLine.invoke("jobs.create", { text: "drain" })) as { leadConversation: string };
        await until("the drain", async () => (await kindsAt(commandLine, job.leadConversation)).includes(NOTICE_KIND), {
            timeoutMs: WAIT_MS,
        });

        assert.deepEqual(await kindsAt(commandLine, conversationId), ["intern.steer", NOTICE_KIND, "intern.steer"]);
    });

    it("creates a job's lead with its first input followed by one notice, idle", async () => {
        const { commandLine } = await startDaemonWithNoModel();

        const job = (await commandLine.invoke("jobs.create", { text: "do it" })) as { leadConversation: string };
        await until(
            "the notice",
            async () => (await kindsAt(commandLine, job.leadConversation)).includes(NOTICE_KIND),
            { timeoutMs: WAIT_MS },
        );

        assert.deepEqual(await kindsAt(commandLine, job.leadConversation), ["pi.user", NOTICE_KIND]);
        const lead = (await commandLine.invoke("conversations.get", { conversationId: job.leadConversation })) as {
            status: string;
        };
        assert.equal(lead.status, "idle");
    });
});

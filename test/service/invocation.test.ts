import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    type FauxProviderRegistration,
    type FauxResponseFactory,
    fauxAssistantMessage,
    type Message,
    type Models,
} from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import type { ConversationId } from "@earendil-works/pi-durable";
import { INVOCATION_DEPTH_CAP } from "../../src/daemon/constants.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { compactConversation, submitInput, waitForSubmission } from "../../src/host/conversation_control.ts";
import { type HarnessHost, internalHarness, openHarnessHost } from "../../src/host/harness_host.ts";
import {
    continueParked,
    createInvokedConversations,
    InvocationDepthError,
    type InvocationRequest,
    parkConversation,
} from "../../src/host/invocation.ts";
import {
    type ContextMode,
    conversationMetaDoc,
    createSeatedConversation,
    type JobLinks,
    readConversationMeta,
    SEAT_RECORD_KIND,
    type SeatActor,
} from "../../src/host/seating.ts";
import { readPartInstructions } from "../../src/prompt/prompt_sources.ts";
import type { Seat } from "../../src/roles/role_model.ts";
import { jobLifecyclePath } from "../../src/skills/internal_folder.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const SUMMARY_TEXT = "SUMMARY-OF-THE-EARLIER-WORK";
const EARLIER_INPUT = "the earlier input";
const WAIT_MS = scaled(10_000);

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

type Fixture = {
    dataDir: string;
    host: HarnessHost;
    requests: Message[][];
    seat: Seat;
    actor: SeatActor;
    startInvoker(job?: Partial<JobLinks>): Promise<string>;
    requestsTo(prompt: string): Message[][];
};

async function createFixture(): Promise<Fixture> {
    const env = await createHermeticEnv();
    const fake = registerFauxProvider({ models: [{ id: "model-one" }] });
    deferCleanup(() => fake.unregister());
    const requests: Message[][] = [];
    const answer: FauxResponseFactory = async (context) => {
        fake.appendResponses([answer]);
        requests.push([...context.messages]);
        const isSummarization = context.messages.some(
            (message) => message.role === "system" && textOf(message).includes("context summarization assistant"),
        );
        return fauxAssistantMessage(isSummarization ? SUMMARY_TEXT : "done");
    };
    fake.setResponses([answer]);
    const host = await openHarnessHost({
        databaseFile: join(env.root, "state.sqlite"),
        models: modelsFor(fake),
        harnessSettings: { compaction: { keepRecentTokens: 1 } },
        extensions: [],
        defaultCwd: process.cwd(),
        logger: createLogger({ stream: { write: () => true } }),
    });
    deferCleanup(() => host.close());
    const seat: Seat = {
        role: "developer",
        model: `${fake.getModel().provider}/model-one`,
        workspace: env.root,
        instructions: "Write code.",
        tools: ["read"],
        skills: [],
    };
    const actor: SeatActor = { kind: "agent", conversationId: "1", role: "lead" };
    const startInvoker = async (job: Partial<JobLinks> = {}): Promise<string> => {
        const { conversationId } = await createSeatedConversation(host, {
            scope: "start-job",
            key: `k${requests.length}-${Math.random()}`,
            job: { jobId: "job-1", isLead: true, origin: { kind: "request", wayIn: "cli" }, depth: 0, ...job },
            seat,
            actor,
        });
        const { submissionId } = await submitInput(host, conversationId, {
            content: EARLIER_INPUT,
            requestId: "earlier",
            busyMode: "followUp",
        });
        await waitForSubmission(host, submissionId, WAIT_MS);
        return conversationId;
    };
    const requestsTo = (prompt: string) =>
        requests.filter((request) => request.some((message) => message.role === "user" && textOf(message) === prompt));
    return { dataDir: env.dataDir, host, requests, seat, actor, startInvoker, requestsTo };
}

const request = (fixture: Fixture, jobPrompt: string, contextMode: InvocationRequest["contextMode"] = "clean") => ({
    seat: { ...fixture.seat, role: `invoked-${jobPrompt}` },
    contextMode,
    jobPrompt,
});

const contextText = async (host: HarnessHost, conversationId: string): Promise<string> =>
    JSON.stringify(await host.readContext(conversationId));

// A fork inherits the invoker's seat records, so the invoked conversation's own record is the last one.
async function lastSeatRecord(
    host: HarnessHost,
    conversationId: string,
): Promise<{ previous: unknown; next: unknown }> {
    const page = await host.readEntries(conversationId, { limit: 100 });
    const records = page.entries.filter((entry) => entry.kind === SEAT_RECORD_KIND);
    return records.at(-1)?.data as { previous: unknown; next: unknown };
}

async function submitAndWait(host: HarnessHost, conversationId: string, content: string): Promise<void> {
    const { submissionId } = await submitInput(host, conversationId, {
        content,
        requestId: content,
        busyMode: "followUp",
    });
    await waitForSubmission(host, submissionId, WAIT_MS);
}

// The compactions a conversation holds after its own seat record: those before it were copied from the invoker.
async function compactionsAfterFork(host: HarnessHost, conversationId: string): Promise<number> {
    const page = await host.readEntries(conversationId, { limit: 1000 });
    const lastSeat = page.entries.findLastIndex((entry) => entry.kind === SEAT_RECORD_KIND);
    return page.entries.slice(lastSeat + 1).filter((entry) => entry.kind === "pi.compaction").length;
}

// Wraps the host's conversations to count their compact calls, and to fail the first submission of `crashRequestId` as
// a crash between the compaction and the submission would.
function watchConversations(host: HarnessHost, crashRequestId?: string) {
    const harness = internalHarness(host);
    const original = harness.conversation.bind(harness);
    const compactCalls: string[] = [];
    let hasCrashed = false;
    harness.conversation = (async (...args: Parameters<typeof original>) => {
        const conversation = await original(...args);
        if (conversation === undefined) return conversation;
        return new Proxy(conversation, {
            get(target, property) {
                if (property === "compact") {
                    return (...compactArgs: Parameters<typeof target.compact>) => {
                        compactCalls.push(String(target.id));
                        return target.compact(...compactArgs);
                    };
                }
                if (property === "submit") {
                    return async (...submitArgs: Parameters<typeof target.submit>) => {
                        const input = submitArgs[0] as { requestId?: string };
                        if (!hasCrashed && input.requestId === crashRequestId) {
                            hasCrashed = true;
                            throw new Error("simulated crash before the job prompt is submitted");
                        }
                        return target.submit(...submitArgs);
                    };
                }
                const value = Reflect.get(target, property, target);
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
    }) as typeof harness.conversation;
    return {
        compactCallsOn: (conversationId: string) => compactCalls.filter((id) => id === conversationId).length,
        restore: () => {
            harness.conversation = original;
        },
    };
}

describe("createInvokedConversations", () => {
    it("creates one seated conversation of the same job per request, each in the invoker's awaiting", async () => {
        const fixture = await createFixture();
        const invokingId = await fixture.startInvoker({ depth: 2 });

        const ids = await createInvokedConversations(fixture.host, {
            invokingId,
            callId: "call-1",
            agents: [request(fixture, "alpha"), request(fixture, "beta")],
            actor: fixture.actor,
        });

        assert.equal(ids.length, 2);
        assert.equal(new Set(ids).size, 2);
        const metas = await Promise.all(ids.map((id) => readConversationMeta(fixture.host, id)));
        for (const [index, meta] of metas.entries()) {
            assert.equal(meta?.jobId, "job-1");
            assert.equal(meta?.isLead, false);
            assert.equal(meta?.depth, 3);
            assert.equal(meta?.invokedBy, invokingId);
            assert.deepEqual(meta?.origin, { kind: "invocation", conversationId: invokingId });
            assert.equal(meta?.seat.role, index === 0 ? "invoked-alpha" : "invoked-beta");
            assert.deepEqual(meta?.awaiting, []);
            assert.equal(meta?.parked, null);
            assert.deepEqual(meta?.held, []);
        }
        assert.deepEqual((await readConversationMeta(fixture.host, invokingId))?.awaiting, ids);
    });

    it("gives a fork none of the invoker's isLead, awaiting, parked or held state", async () => {
        const fixture = await createFixture();
        const invokingId = await fixture.startInvoker();
        const parked = { waitingFor: "reports", continueOn: "all" } as const;
        const held = { content: "hold", mode: "steer", actor: fixture.actor, requestId: "held-1" } as const;
        const [first] = await createInvokedConversations(fixture.host, {
            invokingId,
            callId: "call-1",
            agents: [request(fixture, "alpha", "clean")],
            actor: fixture.actor,
            parked,
        });
        await internalHarness(fixture.host).commit(async (tx) => {
            (await tx.doc(conversationMetaDoc, Number(invokingId) as ConversationId)).held.push(held);
        }, BACKGROUND_CONTEXT);

        const [second] = await createInvokedConversations(fixture.host, {
            invokingId,
            callId: "call-2",
            agents: [request(fixture, "beta", "full")],
            actor: fixture.actor,
        });

        const invoker = await readConversationMeta(fixture.host, invokingId);
        assert.equal(invoker?.isLead, true);
        assert.deepEqual(invoker?.awaiting, [first, second]);
        assert.deepEqual(invoker?.parked, parked);
        assert.deepEqual(invoker?.held, [held]);
        const forked = await readConversationMeta(fixture.host, second as string);
        assert.equal(forked?.isLead, false);
        assert.deepEqual(forked?.awaiting, []);
        assert.equal(forked?.parked, null);
        assert.deepEqual(forked?.held, []);
        assert.equal(forked?.depth, 1);
    });

    it("starts a Full invoked context with a copy of the invoking context followed by the job prompt", async () => {
        const fixture = await createFixture();
        const invokingId = await fixture.startInvoker();

        const [id] = await createInvokedConversations(fixture.host, {
            invokingId,
            callId: "call-1",
            agents: [request(fixture, "job-full", "full")],
            actor: fixture.actor,
        });

        const [seen] = await waitForRequestsTo(fixture, "job-full");
        const users = seen?.filter((message) => message.role === "user").map(textOf);
        assert.deepEqual(users, [EARLIER_INPUT, "job-full"]);
        assert.ok((await contextText(fixture.host, id as string)).includes(EARLIER_INPUT));
    });

    it("starts a Compact invoked context with a compaction of the invoking context and the job prompt", async () => {
        const fixture = await createFixture();
        const invokingId = await fixture.startInvoker();

        const [id] = await createInvokedConversations(fixture.host, {
            invokingId,
            callId: "call-1",
            agents: [request(fixture, "job-compact", "compact")],
            actor: fixture.actor,
        });

        const summarizing = fixture.requests.filter((messages) =>
            messages.some((message) => message.role === "user" && textOf(message).includes("job-compact")),
        );
        assert.ok(summarizing.length > 0, "the compaction ran with the job prompt as instructions");
        await waitForRequestsTo(fixture, "job-compact");
        const text = await contextText(fixture.host, id as string);
        assert.ok(text.includes(SUMMARY_TEXT));
        assert.ok(text.includes("job-compact"));
    });

    it("starts a Clean invoked context with only the job prompt", async () => {
        const fixture = await createFixture();
        const invokingId = await fixture.startInvoker();

        const [id] = await createInvokedConversations(fixture.host, {
            invokingId,
            callId: "call-1",
            agents: [request(fixture, "job-clean", "clean")],
            actor: fixture.actor,
        });

        await waitForRequestsTo(fixture, "job-clean");
        const text = await contextText(fixture.host, id as string);
        assert.ok(text.includes("job-clean"));
        assert.equal(text.includes(EARLIER_INPUT), false);
    });

    for (const contextMode of ["full", "compact", "clean"] as const) {
        it(`records no previous seat for a ${contextMode} invoked conversation`, async () => {
            const fixture = await createFixture();
            const invokingId = await fixture.startInvoker();

            const [id] = await createInvokedConversations(fixture.host, {
                invokingId,
                callId: "call-1",
                agents: [request(fixture, "alpha", contextMode)],
                actor: fixture.actor,
            });

            const record = await lastSeatRecord(fixture.host, id as string);
            assert.equal(record.previous, null);
            assert.equal((record.next as { role: string }).role, "invoked-alpha");
        });
    }

    it("throws InvocationDepthError naming the cap and creates nothing at the depth cap", async () => {
        const fixture = await createFixture();
        const invokingId = await fixture.startInvoker({ depth: INVOCATION_DEPTH_CAP });
        const before = (await fixture.host.listConversations()).length;

        await assert.rejects(
            createInvokedConversations(fixture.host, {
                invokingId,
                callId: "call-1",
                agents: [request(fixture, "alpha")],
                actor: fixture.actor,
            }),
            (error: unknown) =>
                error instanceof InvocationDepthError &&
                error.cap === INVOCATION_DEPTH_CAP &&
                error.message.includes(String(INVOCATION_DEPTH_CAP)),
        );

        assert.equal((await fixture.host.listConversations()).length, before);
        assert.deepEqual((await readConversationMeta(fixture.host, invokingId))?.awaiting, []);
    });

    describe("when the call repeats after a crash", () => {
        const crashedInvocation = async (fixture: Fixture, invokingId: string, contextMode: ContextMode) => {
            const input = {
                invokingId,
                callId: "call-1",
                agents: [request(fixture, "job-crash", contextMode)],
                actor: fixture.actor,
            };
            const watch = watchConversations(fixture.host, `invoke:${invokingId}:call-1:0`);
            await assert.rejects(createInvokedConversations(fixture.host, input), /simulated crash/);
            const [id] = (await readConversationMeta(fixture.host, invokingId))?.awaiting ?? [];
            return { input, id: id as string, watch };
        };

        it("submits the job prompt without compacting a Compact invoked conversation again", async () => {
            const fixture = await createFixture();
            const invokingId = await fixture.startInvoker();
            const { input, id, watch } = await crashedInvocation(fixture, invokingId, "compact");
            assert.equal(watch.compactCallsOn(id), 1);

            await createInvokedConversations(fixture.host, input);

            assert.equal(watch.compactCallsOn(id), 1);
            assert.equal(await compactionsAfterFork(fixture.host, id), 1);
            await waitForRequestsTo(fixture, "job-crash");
            watch.restore();
        });

        for (const contextMode of ["full", "clean"] as const) {
            it(`does not compact a ${contextMode} invoked conversation and submits the job prompt once`, async () => {
                const fixture = await createFixture();
                const invokingId = await fixture.startInvoker();
                const { input, id, watch } = await crashedInvocation(fixture, invokingId, contextMode);

                await createInvokedConversations(fixture.host, input);

                assert.equal(watch.compactCallsOn(id), 0);
                assert.equal(await compactionsAfterFork(fixture.host, id), 0);
                const [seen] = await waitForRequestsTo(fixture, "job-crash");
                assert.equal(seen?.filter((message) => textOf(message) === "job-crash").length, 1);
                watch.restore();
            });
        }
    });

    it("compacts a Compact invoked conversation once when the invoker already holds a compaction", async () => {
        const fixture = await createFixture();
        const invokingId = await fixture.startInvoker();
        await submitAndWait(fixture.host, invokingId, "second");
        await compactConversation(fixture.host, invokingId);
        await submitAndWait(fixture.host, invokingId, "third");
        await submitAndWait(fixture.host, invokingId, "fourth");

        const [id] = await createInvokedConversations(fixture.host, {
            invokingId,
            callId: "call-1",
            agents: [request(fixture, "job-compact", "compact")],
            actor: fixture.actor,
        });

        assert.equal(await compactionsAfterFork(fixture.host, id as string), 1);
    });

    it("returns the same conversations and creates nothing when the invoking id and call id repeat", async () => {
        const fixture = await createFixture();
        const invokingId = await fixture.startInvoker();
        const input = {
            invokingId,
            callId: "call-1",
            agents: [request(fixture, "alpha"), request(fixture, "beta")],
            actor: fixture.actor,
        };

        const original = await createInvokedConversations(fixture.host, input);
        const again = await createInvokedConversations(fixture.host, input);

        assert.deepEqual(again, original);
        assert.equal((await fixture.host.listConversations()).length, 3);
        assert.deepEqual((await readConversationMeta(fixture.host, invokingId))?.awaiting, original);
    });
});

async function waitForRequestsTo(fixture: Fixture, prompt: string): Promise<Message[][]> {
    return until(
        `No model request carried "${prompt}".`,
        () => {
            const found = fixture
                .requestsTo(prompt)
                .filter((messages) => !messages.some((m) => textOf(m) === SUMMARY_TEXT));
            if (found.length > 0) return found;
            return undefined;
        },
        { timeoutMs: WAIT_MS },
    );
}

const PART_TEXT = "PART-MD-TEXT: carry out your part of the job";

async function writePart(fixture: Fixture, text: string): Promise<void> {
    const path = jobLifecyclePath(fixture.dataDir, "part");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
}

// What the invoke tool does for one call: reads part.md once, after the seats resolve, and hands its text to each request.
async function invokeWithPart(
    fixture: Fixture,
    invokingId: string,
    callId: string,
    agents: ReturnType<typeof request>[],
    diagnostics: string[][] = [],
): Promise<string[]> {
    const partText = await readPartInstructions({
        dataDir: fixture.dataDir,
        diagnostics: { report: (found) => diagnostics.push([...found]) },
    });
    return createInvokedConversations(fixture.host, {
        invokingId,
        callId,
        agents: agents.map((agent) => ({ ...agent, ...(partText !== undefined && { partText }) })),
        actor: fixture.actor,
    });
}

const userInputsOf = (messages: Message[] | undefined): string[] | undefined =>
    messages?.filter((message) => message.role === "user").map(textOf);

describe("part.md with the job prompt", () => {
    // S-001 AC-008.1, AC-008.8
    it("submits one input of the job prompt, a blank line and part.md's text in a Full context after the copy", async () => {
        const fixture = await createFixture();
        await writePart(fixture, PART_TEXT);
        const invokingId = await fixture.startInvoker();

        await invokeWithPart(fixture, invokingId, "call-1", [request(fixture, "job-full", "full")]);

        const [seen] = await waitForRequestsTo(fixture, `job-full\n\n${PART_TEXT}`);
        assert.deepEqual(userInputsOf(seen), [EARLIER_INPUT, `job-full\n\n${PART_TEXT}`]);
    });

    it("compacts a Compact context with the job prompt alone, then submits the job prompt with part.md's text", async () => {
        const fixture = await createFixture();
        await writePart(fixture, PART_TEXT);
        const invokingId = await fixture.startInvoker();

        const [id] = await invokeWithPart(fixture, invokingId, "call-1", [request(fixture, "job-compact", "compact")]);

        await waitForRequestsTo(fixture, `job-compact\n\n${PART_TEXT}`);
        const summarizations = fixture.requests.filter((messages) =>
            messages.some((message) => message.role === "system" && textOf(message).includes("context summarization")),
        );
        assert.ok(summarizations.length > 0, "the compaction ran");
        const guided = summarizations.map((messages) => messages.map(textOf).join("\n"));
        assert.ok(guided.some((text) => text.includes("job-compact")));
        assert.equal(
            guided.some((text) => text.includes(PART_TEXT)),
            false,
            "the compaction instructions hold the job prompt alone",
        );
        assert.ok((await contextText(fixture.host, id as string)).includes(SUMMARY_TEXT));
    });

    it("submits the job prompt, a blank line and part.md's text as the only input of a Clean context", async () => {
        const fixture = await createFixture();
        await writePart(fixture, PART_TEXT);
        const invokingId = await fixture.startInvoker();

        await invokeWithPart(fixture, invokingId, "call-1", [request(fixture, "job-clean", "clean")]);

        const [seen] = await waitForRequestsTo(fixture, `job-clean\n\n${PART_TEXT}`);
        assert.deepEqual(userInputsOf(seen), [`job-clean\n\n${PART_TEXT}`]);
    });

    // S-001 AC-008.8: part.md is read once per invocation
    it("gives an edit of part.md to the second invocation only", async () => {
        const fixture = await createFixture();
        await writePart(fixture, PART_TEXT);
        const invokingId = await fixture.startInvoker();
        await invokeWithPart(fixture, invokingId, "call-1", [request(fixture, "job-one")]);
        await waitForRequestsTo(fixture, `job-one\n\n${PART_TEXT}`);

        await writePart(fixture, "EDITED-PART-TEXT");
        await invokeWithPart(fixture, invokingId, "call-2", [request(fixture, "job-two")]);

        const [second] = await waitForRequestsTo(fixture, "job-two\n\nEDITED-PART-TEXT");
        assert.deepEqual(userInputsOf(second), ["job-two\n\nEDITED-PART-TEXT"]);
        assert.equal(fixture.requestsTo("job-one\n\nEDITED-PART-TEXT").length, 0);
    });

    // S-001 AC-008.8, S-008 REQ-007
    for (const [name, content] of [
        ["missing", undefined],
        ["empty", "  \n"],
    ] as const) {
        it(`submits the job prompt alone and reports a diagnostic naming the file when part.md is ${name}`, async () => {
            const fixture = await createFixture();
            if (content !== undefined) await writePart(fixture, content);
            const invokingId = await fixture.startInvoker();
            const diagnostics: string[][] = [];

            await invokeWithPart(fixture, invokingId, "call-1", [request(fixture, "job-bare")], diagnostics);

            const [seen] = await waitForRequestsTo(fixture, "job-bare");
            assert.deepEqual(userInputsOf(seen), ["job-bare"]);
            const reported = diagnostics.flat();
            assert.equal(reported.length, 1);
            assert.ok(reported[0]?.startsWith(jobLifecyclePath(fixture.dataDir, "part")));
        });
    }

    // S-001 REQ-008: the role's skills play no part
    it("submits part.md's text for a role that enables no skill", async () => {
        const fixture = await createFixture();
        await writePart(fixture, PART_TEXT);
        const invokingId = await fixture.startInvoker();
        const agent = request(fixture, "job-noskill");
        assert.deepEqual(agent.seat.skills, []);

        await invokeWithPart(fixture, invokingId, "call-1", [agent]);

        await waitForRequestsTo(fixture, `job-noskill\n\n${PART_TEXT}`);
    });
});

describe("parkConversation and continueParked", () => {
    it("clears the parked state and starts a run with the input when a parked conversation continues", async () => {
        const fixture = await createFixture();
        const invokingId = await fixture.startInvoker();
        await parkConversation(fixture.host, invokingId, { waitingFor: "answer", continueOn: "each" });
        assert.deepEqual((await readConversationMeta(fixture.host, invokingId))?.parked, {
            waitingFor: "answer",
            continueOn: "each",
        });

        const { submissionId } = await continueParked(fixture.host, invokingId, {
            content: "the answer",
            requestId: "answer-1",
        });

        assert.equal((await readConversationMeta(fixture.host, invokingId))?.parked, null);
        assert.equal((await waitForSubmission(fixture.host, submissionId, WAIT_MS)).state, "done");
        assert.ok((await contextText(fixture.host, invokingId)).includes("the answer"));
    });
});

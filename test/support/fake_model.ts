import { createHash, randomUUID } from "node:crypto";
import {
    type AssistantMessage,
    type AssistantMessageEvent,
    type AssistantMessageEventStream,
    createAssistantMessageEventStream,
    type FauxProviderRegistration,
    type FauxResponseFactory,
    fauxAssistantMessage,
    fauxToolCall,
    type JsonObject,
    type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
    getApiProvider,
    registerApiProvider,
    registerFauxProvider,
    unregisterApiProviders,
} from "@earendil-works/pi-ai/compat";
import { deferCleanup } from "./cleanup.ts";
import { startTimer } from "./wait.ts";

export type FakeTranscript = readonly { role: "user" | "assistant" | "toolResult"; text: string }[];

export type FakeReply =
    | string
    | { toolCall: { name: string; arguments: Record<string, unknown> } }
    /** The request fails with this provider message. */
    | { modelError: string };

/** How many model requests can start in the same tick. */
const PARALLEL_REQUESTS = 64;

/** The model a request goes to, and the signal that aborts it. */
export type FakeRequest = { model: string; signal: AbortSignal | undefined };

/** Starts a timer that calls `callback` after `ms`, and returns the function that stops it. */
export type FakeTimer = (callback: () => void, ms: number) => () => void;

const realTimer: FakeTimer = (callback, ms) => startTimer(callback, ms);

export type FakeModelOptions = {
    delayMs?: (transcript: FakeTranscript) => number;
    /** Starts the timer that holds an answer back for `delayMs`; a test passes its own to see if and when it is set. */
    timer?: FakeTimer;
    /** The ids of models the provider serves beside `faux-1`. Not with `cost`. */
    moreModels?: readonly string[];
    /** Called with the transcript of each model request as it starts, before any delay or gate. */
    onRequest?: (transcript: FakeTranscript) => void;
    /**
     * Asked for each model request as it starts, before any delay or gate. An answer it gives, once it settles, is the
     * request's answer, with no delay and no gate; without one, `reply` answers.
     */
    override?: (transcript: FakeTranscript, request: FakeRequest) => Promise<FakeReply | undefined>;
    /**
     * Called with the system text of each model request as it starts: the content of its system messages and their
     * prompt sections, in order. `sessionId` is the pi-durable provider session id of the requesting conversation.
     */
    onSystemPrompt?: (text: string, sessionId?: string) => void;
    /** Called with the prompt sections in force for each model request as it starts (`sectionsInForce`). */
    onSections?: (sections: Map<string, string>, sessionId?: string) => void;
    /** An answer waits until this promise settles (or the run is aborted), for a test that decides when a run ends. */
    gate?: Promise<void>;
    /** With `gate`: only the answers to the transcripts it accepts wait; all of them do when it is absent. */
    isGated?: (transcript: FakeTranscript) => boolean;
    /**
     * An answer streams its first piece of text, then waits until this promise settles (or the run is aborted) before it
     * streams the rest, so a test can look at a partial answer while the turn is still running.
     */
    streamGate?: Promise<void>;
    /**
     * The size of the pieces an answer streams in, in tokens of four characters; pi-ai's default is 3 to 5. Larger
     * pieces let an answer of megabytes stream in few events.
     */
    tokenSize?: { min: number; max: number };
    /**
     * The model's price per million tokens, so conversations on models of different cost differ in what they spend. A
     * priced model gets a provider name of its own, so two of them stay apart where one models registry holds both.
     */
    cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
};

function textOf(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function toFakeTranscript(context: TranscriptContext): FakeTranscript {
    return context.messages.flatMap((message) =>
        message.role === "system" ? [] : [{ role: message.role, text: textOf(message.content) }],
    );
}

export function systemTextOf(context: TranscriptContext): string {
    return context.messages
        .flatMap((message) =>
            message.role === "system"
                ? [textOf(message.content), ...Object.values(message.sections ?? {}).filter((text) => text != null)]
                : [],
        )
        .join("\n\n");
}

/**
 * The prompt sections in force for a model request, by key and in order: the request's system messages replayed as
 * pi-durable replays them. A later message sets a section in place, `null` removes it, and a section added again goes
 * to the end.
 */
export function sectionsInForce(context: TranscriptContext): Map<string, string> {
    const sections = new Map<string, string>();
    for (const message of context.messages) {
        if (message.role !== "system") continue;
        for (const [key, text] of Object.entries(message.sections ?? {})) {
            if (text == null) sections.delete(key);
            else sections.set(key, text);
        }
    }
    return sections;
}

function waitUnlessAborted(delayMs: number, signal: AbortSignal | undefined, timer: FakeTimer): Promise<void> {
    if (delayMs <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        const finish = (): void => {
            stopTimer();
            signal?.removeEventListener("abort", finish);
            resolve();
        };
        const stopTimer = timer(finish, delayMs);
        signal?.addEventListener("abort", finish, { once: true });
    });
}

/** Settles once the gate does, or the request is aborted. */
export function untilOrAborted(gate: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        const finish = (): void => {
            signal?.removeEventListener("abort", finish);
            resolve();
        };
        void gate.then(finish);
        signal?.addEventListener("abort", finish, { once: true });
    });
}

// pi-ai picks a random tool-call id, which would make a restarted run see a different step for the same transcript.
function toolCallIdFor(transcript: FakeTranscript, toolCall: { name: string; arguments: unknown }): string {
    const digest = createHash("sha256")
        .update(JSON.stringify([transcript, toolCall]))
        .digest("hex");
    return `tool-${digest.slice(0, 16)}`;
}

function messageFor(reply: FakeReply, transcript: FakeTranscript) {
    if (typeof reply === "string") return fauxAssistantMessage(reply);
    if ("modelError" in reply) {
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: reply.modelError });
    }
    const { name, arguments: toolArguments } = reply.toolCall;
    const id = toolCallIdFor(transcript, reply.toolCall);
    return fauxAssistantMessage([fauxToolCall(name, toolArguments as JsonObject, { id })], { stopReason: "toolUse" });
}

/**
 * The faux stream changes the text blocks of its earlier partials as it goes on and runs ahead of its consumer, so a
 * partial read late holds text the stream hadn't produced yet at that event. This rebuilds the text each partial held.
 */
function withTextSoFar(event: AssistantMessageEvent, textByBlock: string[]): AssistantMessageEvent {
    if (event.type !== "text_start" && event.type !== "text_delta" && event.type !== "text_end") return event;
    const content = event.partial.content.map((block, index) =>
        block.type === "text" ? { ...block, text: textByBlock[index] ?? "" } : block,
    );
    return { ...event, partial: { ...event.partial, content } };
}

/** Forwards the events of the source, pausing after its first text piece until the gate settles or the run aborts. */
async function forwardWithPause(
    source: AssistantMessageEventStream,
    target: AssistantMessageEventStream,
    gate: Promise<void>,
    signal: AbortSignal | undefined,
): Promise<void> {
    const textByBlock: string[] = [];
    let isPaused = false;
    for await (const event of source) {
        if (event.type === "text_start") textByBlock[event.contentIndex] = "";
        if (event.type === "text_delta") textByBlock[event.contentIndex] += event.delta;
        target.push(withTextSoFar(event, textByBlock));
        if (event.type !== "text_delta" || isPaused) continue;
        isPaused = true;
        await untilOrAborted(gate, signal);
    }
    target.end(await source.result());
}

/** Replaces the registration's api provider with one whose streams pause after their first text piece. */
function pauseStreamsAfterFirstText(registration: FauxProviderRegistration, gate: Promise<void>): () => void {
    const inner = getApiProvider(registration.api);
    if (!inner) throw new Error("The fake model's api is not registered");
    const sourceId = `paused-stream-${registration.api}`;
    const pausing =
        (stream: typeof inner.stream): typeof inner.stream =>
        (model, context, options) => {
            const target = createAssistantMessageEventStream();
            void forwardWithPause(stream(model, context, options), target, gate, options?.signal);
            return target;
        };
    registerApiProvider(
        { api: registration.api, stream: pausing(inner.stream), streamSimple: pausing(inner.streamSimple) },
        sourceId,
    );
    return () => unregisterApiProviders(sourceId);
}

type Price = NonNullable<FakeModelOptions["cost"]>;

/** The message with the cost of its usage worked out from the price per million tokens; the faux provider leaves it 0. */
function withCost<T extends { usage: AssistantMessage["usage"] }>(message: T, price: Price): T {
    const { usage } = message;
    const cost = {
        input: (usage.input * price.input) / 1_000_000,
        output: (usage.output * price.output) / 1_000_000,
        cacheRead: (usage.cacheRead * price.cacheRead) / 1_000_000,
        cacheWrite: (usage.cacheWrite * price.cacheWrite) / 1_000_000,
    };
    return {
        ...message,
        usage: { ...usage, cost: { ...cost, total: cost.input + cost.output + cost.cacheRead + cost.cacheWrite } },
    };
}

async function forwardPriced(
    source: AssistantMessageEventStream,
    target: AssistantMessageEventStream,
    price: Price,
): Promise<void> {
    for await (const event of source) {
        if (event.type === "done") target.push({ ...event, message: withCost(event.message, price) });
        else if (event.type === "error") target.push({ ...event, error: withCost(event.error, price) });
        else target.push(event);
    }
    target.end(withCost(await source.result(), price));
}

/** Replaces the registration's api provider with one whose answers carry the cost the price gives their usage. */
function priceStreams(registration: FauxProviderRegistration, price: Price): () => void {
    const inner = getApiProvider(registration.api);
    if (!inner) throw new Error("The fake model's api is not registered");
    const sourceId = `priced-stream-${registration.api}`;
    const pricing =
        (stream: typeof inner.stream): typeof inner.stream =>
        (model, context, options) => {
            const target = createAssistantMessageEventStream();
            void forwardPriced(stream(model, context, options), target, price);
            return target;
        };
    registerApiProvider(
        { api: registration.api, stream: pricing(inner.stream), streamSimple: pricing(inner.streamSimple) },
        sourceId,
    );
    return () => unregisterApiProviders(sourceId);
}

/**
 * Registers a pi-ai faux model whose answer is the pure function `reply` of the transcript it receives.
 *
 * The default faux provider hands out queued answers, so a restarted run would get a different one. Here the single
 * queued step re-appends itself on every call, which makes the answer depend only on the transcript.
 *
 * `delayMs` holds the answer back; an abort ends the wait at once and the faux stream then reports the response as
 * aborted. The model is unregistered when the test that made it ends, or the file when made outside a test.
 */
export function createFakeModel(
    reply: (transcript: FakeTranscript) => FakeReply,
    options: FakeModelOptions = {},
): FauxProviderRegistration {
    const registration = registerFauxProvider({
        ...(options.moreModels
            ? { models: ["faux-1", ...options.moreModels].map((id) => ({ id, name: "Faux Model" })) }
            : {}),
        ...(options.tokenSize ? { tokenSize: options.tokenSize } : {}),
        ...(options.cost
            ? {
                  provider: `faux-priced-${randomUUID()}`,
                  models: [{ id: "faux-1", name: "Faux Model", cost: options.cost }],
              }
            : {}),
    });
    const answerFromTranscript: FauxResponseFactory = async (context, streamOptions, _state, model) => {
        registration.appendResponses([answerFromTranscript]);
        const transcript = toFakeTranscript(context);
        options.onRequest?.(transcript);
        options.onSystemPrompt?.(systemTextOf(context), streamOptions?.sessionId);
        options.onSections?.(sectionsInForce(context), streamOptions?.sessionId);
        const override = await options.override?.(transcript, { model: model.id, signal: streamOptions?.signal });
        if (override !== undefined) return messageFor(override, transcript);
        await waitUnlessAborted(options.delayMs?.(transcript) ?? 0, streamOptions?.signal, options.timer ?? realTimer);
        if (options.gate && (options.isGated?.(transcript) ?? true))
            await untilOrAborted(options.gate, streamOptions?.signal);
        return messageFor(reply(transcript), transcript);
    };
    // Requests that start in the same tick each take a response before the first one puts its own back.
    registration.setResponses(Array.from({ length: PARALLEL_REQUESTS }, () => answerFromTranscript));
    const unregisterLayers: (() => void)[] = [];
    if (options.cost) unregisterLayers.push(priceStreams(registration, options.cost));
    if (options.streamGate !== undefined)
        unregisterLayers.push(pauseStreamsAfterFirstText(registration, options.streamGate));
    if (unregisterLayers.length === 0) {
        deferCleanup(() => registration.unregister());
        return registration;
    }
    const unregister = () => {
        for (const unregisterLayer of unregisterLayers.reverse()) unregisterLayer();
        registration.unregister();
    };
    deferCleanup(unregister);
    return { ...registration, unregister };
}

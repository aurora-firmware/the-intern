import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { type ClientRequest, createServer, type IncomingMessage, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Logger } from "../../src/daemon/logger.ts";
import { type CloseReason, createSubscription, type Subscription } from "../../src/feed/observation_feed.ts";
import { createHttpFront } from "../../src/listeners/http_front.ts";
import { type Caller, createCatalogue, defineOperation, ServiceError } from "../../src/service/operations.ts";
import { scaled } from "../support/time_scale.ts";
import { pause } from "../support/wait.ts";

const SILENT_LOGGER: Logger = { error: () => {}, info: () => {}, debug: () => {} };

type TestDelta = { seq: number; text: string };
type FeedParts = ReturnType<typeof createSubscription<{ view: string }, TestDelta>>;
type SubscribeCall = { input: unknown; caller: Caller };
type FeedEvent = { event?: string; id?: string; data?: string };

/** A hand-made subscription the test drives, and a promise that settles when the stream closes it. */
type ServedFeed = FeedParts & { closeCalled: Promise<void> };

function serveFeed(snapshot: { view: string }, maxPending?: number): ServedFeed {
    const parts = createSubscription<{ view: string }, TestDelta>(snapshot, maxPending);
    const { promise: closeCalled, resolve } = Promise.withResolvers<void>();
    const original = parts.subscription.close;
    parts.subscription.close = () => {
        resolve();
        original();
    };
    return { ...parts, closeCalled };
}

/** A request the server is handling: settles when the front's handler does, and when the response closes. */
type HandledRequest = { handled: Promise<void>; responseClosed: Promise<unknown> };

type HarnessOptions = {
    serverTimeoutMs?: number;
    maxPending?: number;
    /** Holds every `feed.subscribe` call until it settles, as a conversation subscribe awaits its watch. */
    subscribeGate?: Promise<void>;
    /** The conversations that have a feed of their own; `feed` serves every other id except `unknown`. */
    feedsById?: Record<string, ServedFeed>;
};

type Harness = {
    calls: SubscribeCall[];
    /** Settles when the first `feed.subscribe` call starts. */
    subscribeStarted: Promise<void>;
    handledRequests: HandledRequest[];
    /** Sends a request without waiting for its answer. */
    send(path: string): ClientRequest;
    abort: AbortController;
    feed: ServedFeed;
    open(path: string): Promise<IncomingMessage & { clientRequest: ClientRequest }>;
    close(): Promise<void>;
};

async function startFront(options: HarnessOptions = {}): Promise<Harness> {
    const calls: SubscribeCall[] = [];
    const handledRequests: HandledRequest[] = [];
    const { promise: subscribeStarted, resolve: markSubscribeStarted } = Promise.withResolvers<void>();
    const feed = serveFeed({ view: "start" }, options.maxPending);
    const subscribe = defineOperation<unknown, unknown, Subscription<unknown, TestDelta>>({
        name: "feed.subscribe",
        kind: "read",
        parse: (raw) => raw,
        async run(_context, input, caller) {
            calls.push({ input, caller });
            markSubscribeStarted();
            await options.subscribeGate;
            const { conversationId } = input as { conversationId?: string };
            if (conversationId === "unknown") throw new ServiceError("not_found", "No conversation unknown");
            return (conversationId && options.feedsById?.[conversationId]?.subscription) || feed.subscription;
        },
    });
    const catalogue = createCatalogue([subscribe], { context: {}, phase: () => "ready", logger: SILENT_LOGGER });
    const front = createHttpFront({ catalogue, wayIn: "web interface" });
    const abort = new AbortController();
    const server: Server = createServer((req, res) => {
        const responseClosed = once(res, "close");
        handledRequests.push({ handled: front.handle(req, res, { signal: abort.signal }), responseClosed });
    });
    if (options.serverTimeoutMs !== undefined) server.setTimeout(options.serverTimeoutMs);
    const dir = await mkdtemp(join(tmpdir(), "bob-feed-"));
    const socketPath = join(dir, "front.sock");
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    function send(path: string): ClientRequest {
        const req = request({ socketPath, path, method: "GET" });
        req.on("error", () => {});
        req.end();
        return req;
    }

    function open(path: string): Promise<IncomingMessage & { clientRequest: ClientRequest }> {
        return new Promise((resolve, reject) => {
            const req = request({ socketPath, path, method: "GET" }, (res) =>
                resolve(Object.assign(res, { clientRequest: req })),
            );
            req.on("error", reject);
            req.end();
        });
    }

    async function close(): Promise<void> {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
    }

    return { calls, subscribeStarted, handledRequests, send, abort, feed, open, close };
}

function parseEvent(block: string): FeedEvent {
    const event: FeedEvent = {};
    for (const line of block.split("\n")) {
        const separator = line.indexOf(": ");
        const field = line.slice(0, separator) as keyof FeedEvent;
        event[field] = line.slice(separator + 2);
    }
    return event;
}

/** Reads Server-Sent Events from a response, one at a time. */
function eventReader(res: IncomingMessage): { next(): Promise<FeedEvent>; rest(): Promise<FeedEvent[]> } {
    let text = "";
    const ended = new Promise<void>((resolve) => res.on("end", resolve));
    let wake: (() => void) | undefined;
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
        text += chunk;
        wake?.();
    });
    res.on("end", () => wake?.());
    res.on("close", () => wake?.());

    function takeEvent(): FeedEvent | undefined {
        const boundary = text.indexOf("\n\n");
        if (boundary === -1) return undefined;
        const block = text.slice(0, boundary);
        text = text.slice(boundary + 2);
        return parseEvent(block);
    }

    async function next(): Promise<FeedEvent> {
        for (;;) {
            const event = takeEvent();
            if (event) return event;
            if (res.readableEnded || res.destroyed)
                throw new Error(`Stream ended with no further event; left: ${JSON.stringify(text)}`);
            await new Promise<void>((resolve) => {
                wake = resolve;
            });
        }
    }

    async function rest(): Promise<FeedEvent[]> {
        await ended;
        const events: FeedEvent[] = [];
        for (let event = takeEvent(); event; event = takeEvent()) events.push(event);
        return events;
    }

    return { next, rest };
}

describe("feed stream: snapshot then deltas", () => {
    let harness: Harness;
    beforeEach(async () => {
        harness = await startFront();
    });
    afterEach(() => harness.close());

    it("answers text/event-stream with the snapshot, then each delta with its seq as id, in order", async () => {
        const res = await harness.open("/feed?scope=conversation&id=c-1");
        const events = eventReader(res);

        assert.equal(res.statusCode, 200);
        assert.match(res.headers["content-type"] ?? "", /^text\/event-stream/);
        assert.deepEqual(await events.next(), { event: "snapshot", data: '{"view":"start"}' });
        harness.feed.push({ seq: 1, text: "a" });
        harness.feed.push({ seq: 2, text: "b" });
        assert.deepEqual(await events.next(), { event: "delta", id: "1", data: '{"seq":1,"text":"a"}' });
        assert.deepEqual(await events.next(), { event: "delta", id: "2", data: '{"seq":2,"text":"b"}' });
    });

    it("subscribes to the conversation named in the query as a team member", async () => {
        await harness.open("/feed?scope=conversation&id=c-1");

        assert.deepEqual(harness.calls, [
            {
                input: { scope: "conversation", conversationId: "c-1" },
                caller: { actor: { kind: "team_member", wayIn: "web interface" } },
            },
        ]);
    });

    it("subscribes to the instance feed for the instance scope", async () => {
        await harness.open("/feed?scope=instance");

        assert.deepEqual(harness.calls[0]?.input, { scope: "instance" });
    });
});

async function readErrorCode(res: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error: { code: string; message: string } };
    assert.equal(typeof body.error.message, "string");
    return body.error.code;
}

describe("feed stream: refusals before any event", () => {
    let harness: Harness;
    beforeEach(async () => {
        harness = await startFront();
    });
    afterEach(() => harness.close());

    const refused = [
        { label: "no scope", path: "/feed", status: 400, code: "invalid_input" },
        { label: "an unknown scope", path: "/feed?scope=everything", status: 400, code: "invalid_input" },
        {
            label: "a conversation scope with no id",
            path: "/feed?scope=conversation",
            status: 400,
            code: "invalid_input",
        },
        { label: "an empty conversation id", path: "/feed?scope=conversation&id=", status: 400, code: "invalid_input" },
        {
            label: "an unknown conversation",
            path: "/feed?scope=conversation&id=unknown",
            status: 404,
            code: "not_found",
        },
    ];

    for (const { label, path, status, code } of refused) {
        it(`answers ${status} ${code} with the JSON error body for ${label}`, async () => {
            const res = await harness.open(path);

            assert.equal(res.statusCode, status);
            assert.match(res.headers["content-type"] ?? "", /^application\/json/);
            assert.equal(await readErrorCode(res), code);
        });
    }
});

describe("feed stream: a closed subscription", () => {
    let harness: Harness;
    beforeEach(async () => {
        harness = await startFront();
    });
    afterEach(() => harness.close());

    for (const reason of ["lagging", "stopped"] as const) {
        it(`writes an end event with the reason ${reason} and ends the response`, async () => {
            const res = await harness.open("/feed?scope=instance");
            const events = eventReader(res);
            await events.next();

            harness.feed.end(reason);

            assert.deepEqual(await events.rest(), [{ event: "end", data: JSON.stringify({ reason }) }]);
        });
    }
});

describe("feed stream: the client leaves", () => {
    let harness: Harness;
    beforeEach(async () => {
        harness = await startFront();
    });
    afterEach(() => harness.close());

    it("closes the subscription, which ends unsubscribed, when the client closes the connection", async () => {
        const res = await harness.open("/feed?scope=instance");
        await eventReader(res).next();

        res.clientRequest.destroy();
        await harness.feed.closeCalled;

        assert.deepEqual(await harness.feed.subscription.next(), { closed: "unsubscribed" });
    });
});

const LARGE_TEXT = "x".repeat(64 * 1024);

describe("feed stream: a client that doesn't read", () => {
    let harness: Harness;
    beforeEach(async () => {
        harness = await startFront({ maxPending: 10 });
    });
    afterEach(() => harness.close());

    it("pulls no further delta until the response drains, so the subscription closes lagging", async () => {
        const res = await harness.open("/feed?scope=instance");
        const events = eventReader(res);
        await events.next();
        res.pause();

        // 300 deltas of 64 KiB are far more than the socket buffers hold; a yield lets the stream pull between them.
        for (let seq = 1; seq <= 300; seq++) {
            harness.feed.push({ seq, text: LARGE_TEXT });
            await new Promise((resolve) => setImmediate(resolve));
        }
        res.resume();
        const rest = await events.rest();

        const deltaIds = rest.filter((event) => event.event === "delta").map((event) => Number(event.id));
        assert.ok(deltaIds.length < 300 - 10, `the stream wrote ${deltaIds.length} deltas`);
        assert.deepEqual(
            deltaIds,
            deltaIds.map((_, index) => index + 1),
        );
        assert.deepEqual(rest.at(-1), { event: "end", data: '{"reason":"lagging"}' });
    });

    it("closes the connection of a client that never reads again once the subscription closes lagging", async () => {
        const res = await harness.open("/feed?scope=instance");
        const events = eventReader(res);
        await events.next();
        res.pause();

        for (let seq = 1; seq <= 300; seq++) {
            harness.feed.push({ seq, text: LARGE_TEXT });
            await new Promise((resolve) => setImmediate(resolve));
        }

        // The client stays paused: the server must still end the response and release the connection.
        const [request] = harness.handledRequests;
        assert.ok(request);
        // The timer is a safety net for a hang; it is cleared so it doesn't keep the file's process alive.
        let safetyNet: NodeJS.Timeout | undefined;
        const outcome = await Promise.race([
            request.responseClosed.then(() => "closed"),
            new Promise((resolve) => {
                safetyNet = setTimeout(() => resolve("still open"), scaled(3000));
            }),
        ]);
        clearTimeout(safetyNet);
        assert.equal(outcome, "closed");
    });
});

describe("feed stream: a client that reads large deltas", () => {
    let harness: Harness;
    beforeEach(async () => {
        harness = await startFront();
    });
    afterEach(() => harness.close());

    it("attaches one callback to the subscription closing for the whole stream, not one per delta", async () => {
        const subscription = harness.feed.subscription;
        const original = subscription.closed;
        let callbacks = 0;
        subscription.closed = {
            // biome-ignore lint/suspicious/noThenProperty: counts the callbacks the stream attaches to the promise.
            then: (onFulfilled, onRejected) => {
                callbacks += 1;
                return original.then(onFulfilled, onRejected);
            },
        } as Promise<CloseReason>;
        const res = await harness.open("/feed?scope=instance");
        const events = eventReader(res);
        await events.next();

        // Each delta is larger than the response's high-water mark, so every write waits for `drain`.
        for (let seq = 1; seq <= 50; seq++) {
            harness.feed.push({ seq, text: LARGE_TEXT });
            await events.next();
        }

        assert.ok(callbacks <= 1, `the stream attached ${callbacks} callbacks`);
    });
});

describe("feed stream: shutdown", () => {
    let harness: Harness;
    beforeEach(async () => {
        harness = await startFront();
    });
    afterEach(() => harness.close());

    it("writes end with the reason stopped, closes the subscription and ends the response when the signal aborts", async () => {
        const res = await harness.open("/feed?scope=instance");
        const events = eventReader(res);
        await events.next();

        harness.abort.abort();

        assert.deepEqual(await events.rest(), [{ event: "end", data: '{"reason":"stopped"}' }]);
        await harness.feed.closeCalled;
    });

    it("ends a stream waiting for a client that doesn't read with stopped when the signal aborts", async () => {
        const res = await harness.open("/feed?scope=instance");
        const events = eventReader(res);
        await events.next();
        res.pause();
        for (let seq = 1; seq <= 100; seq++) {
            harness.feed.push({ seq, text: LARGE_TEXT });
            await new Promise((resolve) => setImmediate(resolve));
        }

        harness.abort.abort();
        res.resume();

        const rest = await events.rest();
        assert.ok(rest.length < 100, `the stream wrote ${rest.length} events`);
        assert.deepEqual(rest.at(-1), { event: "end", data: '{"reason":"stopped"}' });
    });
});

describe("feed stream: a quiet stream", () => {
    let harness: Harness;
    beforeEach(async () => {
        harness = await startFront({ serverTimeoutMs: 100 });
    });
    afterEach(() => harness.close());

    it("stays open past the server's idle timeout while no delta arrives", async () => {
        const res = await harness.open("/feed?scope=instance");
        const events = eventReader(res);
        await events.next();

        // Waiting past the server's idle timer is the claim. That timer was set first and timers never fire early, so
        // the wait can't end before it; a stream that stays open has no event to wait for.
        await pause(
            300,
            "waiting past the server's idle timer is the claim, and a stream that stays open has no event",
        );
        harness.feed.push({ seq: 1, text: "late" });

        assert.deepEqual(await events.next(), { event: "delta", id: "1", data: '{"seq":1,"text":"late"}' });
    });
});

describe("feed stream: a client that leaves while subscribing", () => {
    let harness: Harness;
    let releaseSubscribe: () => void;
    beforeEach(async () => {
        const gate = Promise.withResolvers<void>();
        releaseSubscribe = gate.resolve;
        harness = await startFront({ subscribeGate: gate.promise });
    });
    afterEach(() => harness.close());

    it("closes the subscription and settles the request at once, leaving no listener on the signal", async () => {
        const clientRequest = harness.send("/feed?scope=instance");
        await harness.subscribeStarted;
        clientRequest.destroy();
        const [handledRequest] = harness.handledRequests;
        assert.ok(handledRequest);
        await handledRequest.responseClosed;

        releaseSubscribe();
        await handledRequest.handled;

        assert.deepEqual(await harness.feed.subscription.next(), { closed: "unsubscribed" });
        assert.equal(getEventListeners(harness.abort.signal, "abort").length, 0);
    });
});

type ConversationFeeds = { feeds: Record<string, ServedFeed>; harness: Harness };

const CONVERSATION_IDS = ["c-1", "c-2", "c-3"];

async function startConversationsFront(): Promise<ConversationFeeds> {
    const feeds = Object.fromEntries(
        CONVERSATION_IDS.map((id) => [id, serveFeed({ view: `start of ${id}` }, Number.MAX_SAFE_INTEGER)]),
    );
    return { feeds, harness: await startFront({ feedsById: feeds }) };
}

const CONVERSATIONS_PATH = "/feed?scope=conversations&id=c-1&id=c-2&id=c-3";

describe("feed stream: one stream for several conversations", () => {
    let rig: ConversationFeeds;
    beforeEach(async () => {
        rig = await startConversationsFront();
    });
    afterEach(() => rig.harness.close());

    it("sends a snapshot per conversation, then each delta naming its conversation, in order within it", async () => {
        const res = await rig.harness.open(CONVERSATIONS_PATH);
        const events = eventReader(res);

        const snapshots = [await events.next(), await events.next(), await events.next()];
        rig.feeds["c-2"]?.push({ seq: 1, text: "a" });
        rig.feeds["c-1"]?.push({ seq: 1, text: "b" });
        rig.feeds["c-2"]?.push({ seq: 2, text: "c" });
        const deltas = [await events.next(), await events.next(), await events.next()];

        assert.equal(res.statusCode, 200);
        assert.match(res.headers["content-type"] ?? "", /^text\/event-stream/);
        assert.deepEqual(
            snapshots.map((event) => event.event),
            ["snapshot", "snapshot", "snapshot"],
        );
        assert.deepEqual(
            snapshots.map((event) => JSON.parse(event.data ?? "")),
            CONVERSATION_IDS.map((conversationId) => ({
                conversationId,
                event: { view: `start of ${conversationId}` },
            })),
        );
        const delta = (id: string, conversationId: string, seq: number, text: string) => ({
            event: "delta",
            id,
            data: JSON.stringify({ conversationId, event: { seq, text } }),
        });
        assert.deepEqual(deltas, [delta("1", "c-2", 1, "a"), delta("1", "c-1", 1, "b"), delta("2", "c-2", 2, "c")]);
    });

    it("subscribes once to each named conversation, as a team member", async () => {
        const res = await rig.harness.open("/feed?scope=conversations&id=c-1&id=c-2&id=c-1");
        await eventReader(res).next();

        const inputs = rig.harness.calls.map((call) => call.input);
        assert.deepEqual(inputs, [
            { scope: "conversation", conversationId: "c-1" },
            { scope: "conversation", conversationId: "c-2" },
        ]);
        assert.deepEqual(rig.harness.calls[0]?.caller, { actor: { kind: "team_member", wayIn: "web interface" } });
    });

    it("sends one snapshot for a repeated id", async () => {
        const res = await rig.harness.open("/feed?scope=conversations&id=c-1&id=c-1");
        const events = eventReader(res);
        await events.next();
        rig.feeds["c-1"]?.push({ seq: 1, text: "a" });

        assert.equal((await events.next()).event, "delta");
    });

    const refused = [
        { label: "no id", path: "/feed?scope=conversations", status: 400, code: "invalid_input" },
        { label: "an empty id", path: "/feed?scope=conversations&id=", status: 400, code: "invalid_input" },
        {
            label: "an unknown id among known ones",
            path: "/feed?scope=conversations&id=c-1&id=unknown&id=c-2",
            status: 404,
            code: "not_found",
        },
    ];
    for (const { label, path, status, code } of refused) {
        it(`answers ${status} ${code} with no event for ${label}`, async () => {
            const res = await rig.harness.open(path);

            assert.equal(res.statusCode, status);
            assert.match(res.headers["content-type"] ?? "", /^application\/json/);
            assert.equal(await readErrorCode(res), code);
        });
    }

    it("closes the subscriptions it had opened when an id is unknown", async () => {
        await rig.harness.open("/feed?scope=conversations&id=c-1&id=unknown&id=c-2");

        await Promise.all([rig.feeds["c-1"]?.closeCalled, rig.feeds["c-2"]?.closeCalled]);
    });

    for (const reason of ["lagging", "stopped"] as const) {
        it(`ends the other subscriptions and sends one end with ${reason} when one ends ${reason}`, async () => {
            const res = await rig.harness.open(CONVERSATIONS_PATH);
            const events = eventReader(res);
            for (let snapshot = 0; snapshot < 3; snapshot++) await events.next();

            rig.feeds["c-2"]?.end(reason);

            assert.deepEqual(await events.rest(), [{ event: "end", data: JSON.stringify({ reason }) }]);
            await Promise.all(Object.values(rig.feeds).map((feed) => feed.closeCalled));
        });
    }

    it("ends each subscription unsubscribed when the client closes the connection", async () => {
        const res = await rig.harness.open(CONVERSATIONS_PATH);
        const events = eventReader(res);
        for (let snapshot = 0; snapshot < 3; snapshot++) await events.next();

        res.clientRequest.destroy();

        await Promise.all(Object.values(rig.feeds).map((feed) => feed.closeCalled));
        for (const feed of Object.values(rig.feeds)) {
            assert.deepEqual(await feed.subscription.next(), { closed: "unsubscribed" });
        }
    });

    it("ends with lagging once more than 1000 deltas across the conversations are undelivered", async () => {
        const res = await rig.harness.open(CONVERSATIONS_PATH);
        const events = eventReader(res);
        for (let snapshot = 0; snapshot < 3; snapshot++) await events.next();
        res.pause();

        // Large deltas fill the socket buffers, so the writer waits; the rest count as undelivered across the three.
        for (let seq = 1; seq <= 400; seq++) {
            for (const feed of Object.values(rig.feeds)) feed.push({ seq, text: LARGE_TEXT });
            await new Promise((resolve) => setImmediate(resolve));
        }
        res.resume();
        const rest = await events.rest();

        assert.ok(rest.filter((event) => event.event === "delta").length < 1200 - 1000, "the stream stopped early");
        assert.deepEqual(rest.at(-1), { event: "end", data: '{"reason":"lagging"}' });
        await Promise.all(Object.values(rig.feeds).map((feed) => feed.closeCalled));
    });

    it("sends end with stopped and closes each subscription when the signal aborts", async () => {
        const res = await rig.harness.open(CONVERSATIONS_PATH);
        const events = eventReader(res);
        for (let snapshot = 0; snapshot < 3; snapshot++) await events.next();

        rig.harness.abort.abort();

        assert.deepEqual(await events.rest(), [{ event: "end", data: '{"reason":"stopped"}' }]);
        await Promise.all(Object.values(rig.feeds).map((feed) => feed.closeCalled));
    });
});

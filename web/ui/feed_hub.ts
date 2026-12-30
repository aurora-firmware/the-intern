/**
 * The logic of the shared worker (ADR-007): the tabs of one browser share one instance feed and one conversation
 * stream, and the hub tells each tab the events it asked for and whether the connection holds. It touches no browser
 * API: the client, the timers and the tab ports are passed in. A worker gets no import map, so it imports by relative
 * path, and only types from the client.
 */
import type { Client, ConversationFeedItem, FeedItem } from "./client/client.ts";
import type { ModelError } from "./model/health.ts";
import { applyInstanceDelta, type InstanceView, instanceViewFromSnapshot } from "./model/instance_view.ts";

/** What a tab tells the hub. A returning tab (`pageshow`) sends `follow` again. */
export type TabMessage =
    | { type: "instance" }
    | { type: "follow"; conversationIds: readonly string[] }
    | { type: "leaving" }
    | { type: "call-failed" };

/** What `daemon.status` reports while no default model is named (S-002 REQ-003): the message says how to sign in. */
export type NoDefaultModelNotice = { piAgentDir: string; message: string };

/** What the hub tells a tab. An instance snapshot and a conversation's snapshot are different messages. */
export type WorkerMessage =
    | { type: "instance-snapshot"; snapshot: unknown }
    | { type: "instance-delta"; delta: unknown }
    | { type: "instance-view"; view: InstanceView }
    | { type: "conversation-snapshot"; conversationId: string; snapshot: unknown }
    | { type: "conversation-delta"; conversationId: string; delta: unknown }
    | { type: "connection"; isConnected: boolean }
    | { type: "status"; noDefaultModel: NoDefaultModelNotice | null; modelErrors: readonly ModelError[] };

export type TabPort = { postMessage(message: WorkerMessage): void };

/** Calls `callback` after `delayMs`; the returned function cancels it. */
export type SetTimer = (callback: () => void, delayMs: number) => () => void;

export type FeedHub = { receive(port: TabPort, message: TabMessage): void };

const GATHER_MS = 100;
const RETRY_MS = 1000;
/** How long a subscription may stay open before its first snapshot arrives (decision 6); after it, silence is fine. */
const FIRST_SNAPSHOT_MS = 10_000;
const STATUS_INTERVAL_MS = 10_000;
const STATUS_BOUND_MS = 5000;
const LAGGING_REASON = "lagging";
const TIMED_OUT = Symbol("timed out");

/** The facts of a healthy `daemon.status` that the hub tells every tab. */
type StatusFacts = { noDefaultModel?: NoDefaultModelNotice | null; modelErrors?: readonly ModelError[] };

type Tab = { wantsInstance: boolean; conversationIds: ReadonlySet<string> };
type Item = FeedItem | ConversationFeedItem;
type Feed = AsyncGenerator<Item, { end: string }>;

type FeedLoop = {
    /** Aborts the open subscription, then opens a new one after `delayMs`. */
    restart(delayMs: number): void;
    stop(): void;
};

type FeedLoopOptions = {
    setTimer: SetTimer;
    open: (signal: AbortSignal) => Feed;
    onItem: (item: Item) => void;
    onLost: () => void;
};

/** The next step of the feed, or `undefined` when the subscription failed. */
async function nextStep(feed: Feed): Promise<IteratorResult<Item, { end: string }> | undefined> {
    try {
        return await feed.next();
    } catch {
        return undefined;
    }
}

/**
 * Keeps one subscription open. A subscription that ends because this loop aborted it is a reopen. Any other end is
 * subscribed again: at once after `lagging`, otherwise after the retry delay, and the tabs are told it was lost. A
 * subscription that brings no snapshot within `FIRST_SNAPSHOT_MS` is lost the same way.
 */
function createFeedLoop({ setTimer, open, onItem, onLost }: FeedLoopOptions): FeedLoop {
    let controller: AbortController | undefined;
    let cancelTimer: (() => void) | undefined;

    const stop = () => {
        controller?.abort();
        controller = undefined;
        cancelTimer?.();
        cancelTimer = undefined;
    };
    const restart = (delayMs: number) => {
        stop();
        if (delayMs === 0) begin();
        else cancelTimer = setTimer(begin, delayMs);
    };
    const run = async (signal: AbortSignal) => {
        const feed = open(signal);
        const cancelBound = setTimer(() => {
            onLost();
            restart(RETRY_MS);
        }, FIRST_SNAPSHOT_MS);
        signal.addEventListener("abort", cancelBound, { once: true });
        let step = await nextStep(feed);
        while (step !== undefined && !step.done) {
            if (signal.aborted) return;
            if ("snapshot" in step.value) cancelBound();
            onItem(step.value);
            step = await nextStep(feed);
        }
        if (signal.aborted) return;
        if (step?.value.end === LAGGING_REASON) return restart(0);
        onLost();
        restart(RETRY_MS);
    };
    function begin() {
        cancelTimer = undefined;
        controller = new AbortController();
        void run(controller.signal);
    }
    return { restart, stop };
}

function isSameSet(first: ReadonlySet<string>, second: ReadonlySet<string>): boolean {
    return first.size === second.size && [...first].every((id) => second.has(id));
}

export function createFeedHub({ client, setTimer }: { client: Client; setTimer: SetTimer }): FeedHub {
    const tabs = new Map<TabPort, Tab>();
    let isConnected: boolean | undefined;
    let openedIds: ReadonlySet<string> = new Set();
    let isGathering = false;
    let pendingCheck: Promise<void> | undefined;
    let hasStarted = false;
    let view: InstanceView | undefined;
    let lastSentView: InstanceView | undefined;
    let isViewGathering = false;
    let viewEpoch = 0;
    let viewWork: Promise<void> = Promise.resolve();

    const tellAll = (message: WorkerMessage) => {
        for (const port of tabs.keys()) port.postMessage(message);
    };
    const setConnected = (value: boolean) => {
        if (isConnected === value) return;
        isConnected = value;
        tellAll({ type: "connection", isConnected: value });
    };

    const sendViewToWaiting = () => {
        isViewGathering = false;
        if (view === undefined || view === lastSentView) return;
        lastSentView = view;
        const message: WorkerMessage = { type: "instance-view", view };
        for (const [port, tab] of tabs) if (tab.wantsInstance) port.postMessage(message);
    };
    const scheduleViewSend = () => {
        if (isViewGathering) return;
        isViewGathering = true;
        setTimer(sendViewToWaiting, GATHER_MS);
    };

    /** A created conversation carries what `conversations.get` says of it; a conversation that can't be read is applied bare. */
    const withCreatedFacts = async (delta: unknown): Promise<unknown> => {
        const { type, conversationId } = delta as { type?: string; conversationId?: string };
        if (type !== "conversation_created" || typeof conversationId !== "string") return delta;
        try {
            const { jobId, isLead, seat } = (await client.invoke("conversations.get", { conversationId })) as {
                jobId: string | null;
                isLead: boolean;
                seat: unknown;
            };
            return { ...(delta as object), jobId, isLead, seat };
        } catch {
            return delta;
        }
    };
    /** Deltas apply in the order they arrived, each after the read of an earlier created conversation; a snapshot drops those it overtook. */
    const applyDeltaToView = (delta: unknown) => {
        const epoch = viewEpoch;
        viewWork = viewWork.then(async () => {
            const complete = await withCreatedFacts(delta);
            if (epoch !== viewEpoch || view === undefined) return;
            const next = applyInstanceDelta(view, complete);
            if (next === view) return;
            view = next;
            scheduleViewSend();
        });
    };

    const instanceLoop = createFeedLoop({
        setTimer,
        open: (signal) => client.subscribe({ scope: "instance" }, { signal }) as Feed,
        onItem: (item) => {
            if ("snapshot" in item) {
                setConnected(true);
                view = instanceViewFromSnapshot(item.snapshot);
                viewEpoch++;
                if (lastSentView === undefined) sendViewToWaiting();
                else scheduleViewSend();
            } else applyDeltaToView((item as { delta: unknown }).delta);
            const message: WorkerMessage =
                "snapshot" in item
                    ? { type: "instance-snapshot", snapshot: item.snapshot }
                    : { type: "instance-delta", delta: (item as { delta: unknown }).delta };
            for (const [port, tab] of tabs) if (tab.wantsInstance) port.postMessage(message);
        },
        onLost: () => setConnected(false),
    });

    const conversationLoop = createFeedLoop({
        setTimer,
        open: (signal) => client.subscribeConversations([...openedIds], { signal }) as Feed,
        onItem: (item) => {
            if (!("conversationId" in item)) return;
            if ("snapshot" in item) setConnected(true);
            const message: WorkerMessage =
                "snapshot" in item
                    ? { type: "conversation-snapshot", conversationId: item.conversationId, snapshot: item.snapshot }
                    : { type: "conversation-delta", conversationId: item.conversationId, delta: item.delta };
            for (const [port, tab] of tabs) if (tab.conversationIds.has(item.conversationId)) port.postMessage(message);
        },
        onLost: () => setConnected(false),
    });

    const unionOfTabs = (): ReadonlySet<string> => {
        const union = new Set<string>();
        for (const tab of tabs.values()) for (const id of tab.conversationIds) union.add(id);
        return new Set([...union].sort());
    };

    const reopen = () => {
        isGathering = false;
        const union = unionOfTabs();
        if (isSameSet(union, openedIds)) return;
        openedIds = union;
        if (union.size === 0) conversationLoop.stop();
        else conversationLoop.restart(0);
    };
    const scheduleReopen = () => {
        if (isGathering) return;
        isGathering = true;
        setTimer(reopen, GATHER_MS);
    };

    /** The answer of a healthy `daemon.status`, or `undefined` when the call failed, timed out or the daemon stops. */
    const healthyStatus = async (): Promise<StatusFacts | undefined> => {
        let cancelBound = () => {};
        const timedOut = new Promise<typeof TIMED_OUT>((resolve) => {
            cancelBound = setTimer(() => resolve(TIMED_OUT), STATUS_BOUND_MS);
        });
        try {
            const status = await Promise.race([client.invoke("daemon.status"), timedOut]);
            if (status === TIMED_OUT || (status as { phase?: string }).phase === "stopping") return undefined;
            return status as StatusFacts;
        } catch {
            return undefined;
        } finally {
            cancelBound();
        }
    };
    const checkStatus = (): Promise<void> => {
        pendingCheck ??= healthyStatus()
            .then((status) => {
                if (status !== undefined) {
                    const { noDefaultModel = null, modelErrors = [] } = status;
                    tellAll({ type: "status", noDefaultModel, modelErrors });
                    return;
                }
                setConnected(false);
                if ([...tabs.values()].some((tab) => tab.wantsInstance)) instanceLoop.restart(RETRY_MS);
                if (openedIds.size > 0) conversationLoop.restart(RETRY_MS);
            })
            .finally(() => {
                pendingCheck = undefined;
            });
        return pendingCheck;
    };
    const pollStatus = () => {
        setTimer(() => {
            void checkStatus().finally(pollStatus);
        }, STATUS_INTERVAL_MS);
    };

    const tabOf = (port: TabPort): Tab => {
        let tab = tabs.get(port);
        if (tab === undefined) {
            tab = { wantsInstance: false, conversationIds: new Set() };
            tabs.set(port, tab);
        }
        return tab;
    };

    return {
        receive(port, message) {
            if (!hasStarted) {
                hasStarted = true;
                pollStatus();
            }
            const tab = tabOf(port);
            switch (message.type) {
                case "instance":
                    if (!tab.wantsInstance) {
                        tab.wantsInstance = true;
                        if (isConnected !== undefined) port.postMessage({ type: "connection", isConnected });
                        if (view !== undefined) port.postMessage({ type: "instance-view", view });
                        if (![...tabs.values()].some((other) => other !== tab && other.wantsInstance)) {
                            instanceLoop.restart(0);
                        }
                    }
                    return;
                case "follow": {
                    const next = new Set(message.conversationIds);
                    if (isSameSet(next, tab.conversationIds)) return;
                    tab.conversationIds = next;
                    scheduleReopen();
                    return;
                }
                case "leaving":
                    tab.conversationIds = new Set();
                    return;
                case "call-failed":
                    void checkStatus();
                    return;
            }
        },
    };
}

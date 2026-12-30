/**
 * The feed hub with a scripted client and virtual timers (ADR-007 decisions 1, 2, 6 and 7): one instance feed and one
 * conversation stream for any number of tabs, a reopen on a change of the union, and the connection state it tells.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Client } from "../../src/client/client.ts";
import { createFeedHub, type TabPort, type WorkerMessage } from "../../web/ui/feed_hub.ts";
import type { InstanceView } from "../../web/ui/model/instance_view.ts";
import { connections, delta, flush, type Step, setup, snapshot } from "../support/fake_feed_hub.ts";

describe("createFeedHub streams", () => {
    it("holds_one_instance_feed_and_one_stream_naming_the_union_of_three_tabs", async () => {
        const { timers, instanceFeeds, conversationFeeds, tab } = setup();
        const [a, b, c] = [tab(), tab(), tab()];
        for (const t of [a, b, c]) t.send({ type: "instance" });
        a.send({ type: "follow", conversationIds: ["c-2", "c-1"] });
        b.send({ type: "follow", conversationIds: ["c-2", "c-3"] });
        c.send({ type: "follow", conversationIds: ["c-1"] });
        await timers.advance(100);
        assert.equal(instanceFeeds.length, 1);
        assert.equal(conversationFeeds.length, 1);
        assert.deepEqual(conversationFeeds[0]?.ids, ["c-1", "c-2", "c-3"]);
    });

    it("passes_each_conversation_event_only_to_the_tabs_that_follow_it_and_tells_the_two_snapshots_apart", async () => {
        const { timers, instanceFeeds, conversationFeeds, tab } = setup();
        const [a, b] = [tab(), tab()];
        a.send({ type: "instance" });
        a.send({ type: "follow", conversationIds: ["c-1"] });
        b.send({ type: "follow", conversationIds: ["c-2"] });
        await timers.advance(100);
        instanceFeeds[0]?.send({ item: { snapshot: { jobs: [] } } });
        conversationFeeds[0]?.send(snapshot("c-1"));
        conversationFeeds[0]?.send(delta("c-2"));
        await flush();
        assert.deepEqual(
            a.messages.filter((message) => message.type !== "connection" && message.type !== "instance-view"),
            [
                { type: "instance-snapshot", snapshot: { jobs: [] } },
                { type: "conversation-snapshot", conversationId: "c-1", snapshot: { id: "c-1" } },
            ],
        );
        assert.deepEqual(
            b.messages.filter((message) => message.type !== "connection"),
            [{ type: "conversation-delta", conversationId: "c-2", delta: { for: "c-2" } }],
        );
    });

    it("sends_instance_deltas_only_to_tabs_that_asked_for_instance_events", async () => {
        const { instanceFeeds, tab } = setup();
        const [a, b] = [tab(), tab()];
        a.send({ type: "instance" });
        b.send({ type: "follow", conversationIds: [] });
        await flush();
        instanceFeeds[0]?.send({ item: { delta: { n: 1 } } });
        await flush();
        assert.deepEqual(a.messages, [{ type: "instance-delta", delta: { n: 1 } }]);
        assert.deepEqual(b.messages, []);
    });
});

describe("createFeedHub reopening", () => {
    it("aborts_the_old_stream_after_100_ms_then_opens_one_new_stream_and_tells_no_tab_it_is_lost", async () => {
        const { timers, conversationFeeds, tab } = setup();
        const [a, b] = [tab(), tab()];
        a.send({ type: "follow", conversationIds: ["c-1"] });
        await timers.advance(100);
        b.send({ type: "follow", conversationIds: ["c-2"] });
        await timers.advance(99);
        assert.equal(conversationFeeds.length, 1);
        assert.equal(conversationFeeds[0]?.signal?.aborted, false);
        await timers.advance(1);
        assert.equal(conversationFeeds[0]?.signal?.aborted, true);
        assert.equal(conversationFeeds.length, 2);
        assert.deepEqual(conversationFeeds[1]?.ids, ["c-1", "c-2"]);
        await timers.advance(5000);
        assert.equal(conversationFeeds.length, 2);
        assert.deepEqual(connections(a.messages), []);
        assert.deepEqual(connections(b.messages), []);
    });

    it("gathers_changes_made_within_the_100_ms_into_one_reopen", async () => {
        const { timers, conversationFeeds, tab } = setup();
        const [a, b] = [tab(), tab()];
        a.send({ type: "follow", conversationIds: ["c-1"] });
        await timers.advance(60);
        b.send({ type: "follow", conversationIds: ["c-2"] });
        await timers.advance(100);
        assert.equal(conversationFeeds.length, 1);
        assert.deepEqual(conversationFeeds[0]?.ids, ["c-1", "c-2"]);
    });

    it("opens_no_new_stream_when_the_union_is_unchanged", async () => {
        const { timers, conversationFeeds, tab } = setup();
        const [a, b] = [tab(), tab()];
        a.send({ type: "follow", conversationIds: ["c-1"] });
        await timers.advance(100);
        b.send({ type: "follow", conversationIds: ["c-1"] });
        await timers.advance(100);
        assert.equal(conversationFeeds.length, 1);
    });

    it("closes_the_stream_and_opens_none_when_the_last_followed_conversation_is_dropped", async () => {
        const { timers, conversationFeeds, tab } = setup();
        const a = tab();
        a.send({ type: "follow", conversationIds: ["c-1"] });
        await timers.advance(100);
        a.send({ type: "follow", conversationIds: [] });
        await timers.advance(100);
        assert.equal(conversationFeeds[0]?.signal?.aborted, true);
        assert.equal(conversationFeeds.length, 1);
    });
});

describe("createFeedHub connection state", () => {
    it("subscribes_again_at_once_when_a_feed_ends_lagging_and_tells_no_tab_it_is_lost", async () => {
        const { instanceFeeds, conversationFeeds, timers, tab } = setup();
        const a = tab();
        a.send({ type: "instance" });
        a.send({ type: "follow", conversationIds: ["c-1"] });
        await timers.advance(100);
        instanceFeeds[0]?.send({ end: "lagging" });
        conversationFeeds[0]?.send({ end: "lagging" });
        await flush();
        assert.equal(instanceFeeds.length, 2);
        assert.deepEqual(conversationFeeds[1]?.ids, ["c-1"]);
        assert.deepEqual(connections(a.messages), []);
    });

    for (const [name, step] of [
        ["stopped", { end: "stopped" }],
        ["unavailable", { fail: Object.assign(new Error("starting"), { code: "unavailable" }) }],
        ["unreachable", { fail: new Error("No daemon answered") }],
    ] as [string, Step][]) {
        it(`subscribes_again_after_1_second_and_tells_every_tab_it_is_lost_when_a_feed_ends_${name}`, async () => {
            const { instanceFeeds, timers, tab } = setup();
            const [a, b] = [tab(), tab()];
            a.send({ type: "instance" });
            b.send({ type: "follow", conversationIds: [] });
            await flush();
            instanceFeeds[0]?.send(step);
            await timers.advance(999);
            assert.equal(instanceFeeds.length, 1);
            assert.deepEqual(connections(a.messages), [false]);
            assert.deepEqual(connections(b.messages), [false]);
            await timers.advance(1);
            assert.equal(instanceFeeds.length, 2);
        });
    }

    it("tells_every_tab_the_connection_is_back_when_a_snapshot_arrives_after_a_loss", async () => {
        const { instanceFeeds, timers, tab } = setup();
        const [a, b] = [tab(), tab()];
        a.send({ type: "instance" });
        b.send({ type: "follow", conversationIds: [] });
        await flush();
        instanceFeeds[0]?.send({ end: "stopped" });
        await timers.advance(1000);
        instanceFeeds[1]?.send({ item: { snapshot: {} } });
        await flush();
        assert.deepEqual(connections(a.messages), [false, true]);
        assert.deepEqual(connections(b.messages), [false, true]);
    });

    it("tells_a_tab_that_asks_for_instance_events_the_state_the_worker_already_knows", async () => {
        const { instanceFeeds, tab } = setup();
        const a = tab();
        a.send({ type: "instance" });
        await flush();
        instanceFeeds[0]?.send({ end: "stopped" });
        await flush();
        const late = tab();
        late.send({ type: "instance" });
        assert.deepEqual(connections(late.messages), [false]);
    });
});

describe("createFeedHub first snapshot bound", () => {
    it("tells_every_tab_the_connection_is_lost_after_10_seconds_without_a_snapshot_and_subscribes_again_after_1_second", async () => {
        const { instanceFeeds, timers, tab } = setup();
        const [a, b] = [tab(), tab()];
        a.send({ type: "instance" });
        b.send({ type: "follow", conversationIds: [] });
        await flush();
        await timers.advance(9999);
        assert.deepEqual(connections(a.messages), []);
        assert.equal(instanceFeeds[0]?.signal?.aborted, false);
        await timers.advance(1);
        assert.deepEqual(connections(a.messages), [false]);
        assert.deepEqual(connections(b.messages), [false]);
        assert.equal(instanceFeeds[0]?.signal?.aborted, true);
        await timers.advance(999);
        assert.equal(instanceFeeds.length, 1);
        await timers.advance(1);
        assert.equal(instanceFeeds.length, 2);
    });

    it("tells_no_tab_the_connection_is_lost_when_the_snapshot_comes_before_the_bound", async () => {
        const { instanceFeeds, timers, tab } = setup();
        const a = tab();
        a.send({ type: "instance" });
        await timers.advance(9999);
        instanceFeeds[0]?.send({ item: { snapshot: {} } });
        await timers.advance(30_000);
        assert.deepEqual(connections(a.messages), [true]);
        assert.equal(instanceFeeds.length, 1);
        assert.equal(instanceFeeds[0]?.signal?.aborted, false);
    });

    it("keeps_the_connection_when_the_feed_is_silent_after_its_snapshot_for_longer_than_the_bound", async () => {
        const { instanceFeeds, timers, tab } = setup();
        const a = tab();
        a.send({ type: "instance" });
        await flush();
        instanceFeeds[0]?.send({ item: { snapshot: {} } });
        await timers.advance(120_000);
        assert.deepEqual(connections(a.messages), [true]);
        assert.equal(instanceFeeds.length, 1);
    });

    it("bounds_the_stream_opened_by_a_change_of_the_followed_set_too", async () => {
        const { conversationFeeds, timers, tab } = setup();
        const a = tab();
        a.send({ type: "follow", conversationIds: ["c-1"] });
        await timers.advance(100);
        conversationFeeds[0]?.send(snapshot("c-1"));
        await flush();
        a.send({ type: "follow", conversationIds: ["c-1", "c-2"] });
        await timers.advance(100);
        assert.equal(conversationFeeds.length, 2);
        await timers.advance(9999);
        assert.deepEqual(connections(a.messages), [true]);
        await timers.advance(1);
        assert.deepEqual(connections(a.messages), [true, false]);
        assert.equal(conversationFeeds[1]?.signal?.aborted, true);
        await timers.advance(1000);
        assert.equal(conversationFeeds.length, 3);
        assert.deepEqual(conversationFeeds[2]?.ids, ["c-1", "c-2"]);
    });
});

describe("createFeedHub status check", () => {
    it("calls_daemon_status_every_10_seconds", async () => {
        const { timers, status, tab } = setup();
        tab().send({ type: "instance" });
        await timers.advance(9999);
        assert.equal(status.calls, 0);
        await timers.advance(1);
        assert.equal(status.calls, 1);
        await timers.advance(10_000);
        assert.equal(status.calls, 2);
    });

    for (const [name, answer] of [
        ["fails", () => Promise.reject(new Error("refused"))],
        ["reports_stopping", () => Promise.resolve({ phase: "stopping" })],
        ["takes_over_5_seconds", () => new Promise<unknown>(() => {})],
    ] as [string, () => Promise<unknown>][]) {
        it(`treats_the_connection_as_lost_when_daemon_status_${name}`, async () => {
            const { instanceFeeds, timers, status, tab } = setup();
            const a = tab();
            a.send({ type: "instance" });
            await flush();
            instanceFeeds[0]?.send({ item: { snapshot: {} } });
            status.answer = answer;
            await timers.advance(10_000);
            if (name === "takes_over_5_seconds") {
                assert.deepEqual(connections(a.messages), [true]);
                await timers.advance(4999);
                assert.deepEqual(connections(a.messages), [true]);
                await timers.advance(1);
            }
            assert.deepEqual(connections(a.messages), [true, false]);
        });
    }

    it("checks_at_once_when_a_tab_reports_a_failed_call", async () => {
        const { timers, status, tab } = setup();
        const a = tab();
        a.send({ type: "instance" });
        status.answer = () => Promise.reject(new Error("refused"));
        a.send({ type: "call-failed" });
        await timers.advance(0);
        assert.equal(status.calls, 1);
        assert.deepEqual(connections(a.messages), [false]);
    });
});

describe("createFeedHub no default model", () => {
    const NOTICE = { piAgentDir: "/pi", message: "pi agent names no default model in /pi." };
    const statuses = (messages: WorkerMessage[]) =>
        messages.flatMap((message) => (message.type === "status" ? [message.noDefaultModel] : []));

    it("tells_every_tab_the_no_default_model_notice_of_each_healthy_status_check_and_null_when_it_is_gone", async () => {
        const { timers, status, tab } = setup();
        const [a, b] = [tab(), tab()];
        a.send({ type: "instance" });
        b.send({ type: "follow", conversationIds: [] });
        status.answer = () => Promise.resolve({ phase: "ready", noDefaultModel: NOTICE });
        await timers.advance(10_000);
        status.answer = () => Promise.resolve({ phase: "ready", noDefaultModel: null });
        await timers.advance(10_000);
        assert.deepEqual(statuses(a.messages), [NOTICE, null]);
        assert.deepEqual(statuses(b.messages), [NOTICE, null]);
    });

    it("tells_every_tab_the_pi_agent_errors_of_each_healthy_status_check_and_none_when_they_cleared_ac_001_4", async () => {
        const { timers, status, tab } = setup();
        const [a, b] = [tab(), tab()];
        a.send({ type: "instance" });
        b.send({ type: "follow", conversationIds: [] });
        const errors = [{ model: "faux/faux-1", message: "the sign-in ended" }];
        status.answer = () => Promise.resolve({ phase: "ready", modelErrors: errors });
        await timers.advance(10_000);
        status.answer = () => Promise.resolve({ phase: "ready", modelErrors: [] });
        await timers.advance(10_000);
        const told = (messages: WorkerMessage[]) =>
            messages.flatMap((message) => (message.type === "status" ? [message.modelErrors] : []));
        assert.deepEqual(told(a.messages), [errors, []]);
        assert.deepEqual(told(b.messages), [errors, []]);
    });

    it("tells_no_tab_the_notice_when_the_status_check_is_unhealthy", async () => {
        const { timers, status, tab } = setup();
        const a = tab();
        a.send({ type: "instance" });
        status.answer = () => Promise.resolve({ phase: "stopping", noDefaultModel: NOTICE });
        await timers.advance(10_000);
        assert.deepEqual(statuses(a.messages), []);
    });
});

describe("createFeedHub status check without instance events", () => {
    it("opens_no_instance_feed_after_a_failed_status_check_when_no_tab_asked_for_instance_events", async () => {
        const { timers, instanceFeeds, status, tab } = setup();
        const a = tab();
        a.send({ type: "follow", conversationIds: [] });
        status.answer = () => Promise.reject(new Error("refused"));
        a.send({ type: "call-failed" });
        await timers.advance(1000);
        assert.deepEqual(connections(a.messages), [false]);
        assert.equal(instanceFeeds.length, 0);
    });
});

describe("createFeedHub leaving tabs", () => {
    it("drops_a_leaving_tabs_conversations_from_the_union_at_the_next_change_and_sends_it_nothing", async () => {
        const { timers, conversationFeeds, tab } = setup();
        const [a, b] = [tab(), tab()];
        a.send({ type: "follow", conversationIds: ["c-1"] });
        b.send({ type: "follow", conversationIds: ["c-2"] });
        await timers.advance(100);
        a.send({ type: "leaving" });
        await timers.advance(1000);
        assert.equal(conversationFeeds.length, 1);
        conversationFeeds[0]?.send(delta("c-1"));
        await flush();
        assert.deepEqual(a.messages, []);
        b.send({ type: "follow", conversationIds: ["c-2", "c-3"] });
        await timers.advance(100);
        assert.deepEqual(conversationFeeds[1]?.ids, ["c-2", "c-3"]);
    });

    it("opens_no_new_stream_when_a_returning_tab_follows_again_before_any_change", async () => {
        const { timers, conversationFeeds, tab } = setup();
        const a = tab();
        a.send({ type: "follow", conversationIds: ["c-1"] });
        await timers.advance(100);
        a.send({ type: "leaving" });
        a.send({ type: "follow", conversationIds: ["c-1"] });
        await timers.advance(100);
        assert.equal(conversationFeeds.length, 1);
        conversationFeeds[0]?.send(delta("c-1"));
        await flush();
        assert.equal(a.messages.length, 1);
    });
});

const GATHER_MS = 100;
const seat = (role: string) => ({ role, model: null, workspace: "/w" });
const snapshotOfJobs = (jobs: { number: string; status: string }[], conversations: unknown[] = []) => ({
    snapshot: { conversations, admission: { capacity: 2, active: [], waiting: [] }, jobs },
});

/** A hub over an instance feed the test fills, `conversations.get` answers the test releases, and a gather timer it fires. */
function instanceViewSetup() {
    const queue: unknown[] = [];
    let wake = () => {};
    const gets: { conversationId: string; answer(listing: unknown): void }[] = [];
    const timers: (() => void)[] = [];
    const client = {
        invoke: (name: string, input: { conversationId: string }) => {
            assert.equal(name, "conversations.get");
            return new Promise((resolve) => gets.push({ conversationId: input.conversationId, answer: resolve }));
        },
        subscribe: () =>
            (async function* () {
                for (;;) {
                    if (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
                    yield queue.shift();
                }
            })(),
    } as unknown as Client;
    const hub = createFeedHub({
        client,
        setTimer: (run, delayMs) => {
            const timer = delayMs === GATHER_MS ? run : () => {};
            timers.push(timer);
            return () => {};
        },
    });
    const tab = () => {
        const messages: WorkerMessage[] = [];
        const port: TabPort = { postMessage: (message) => messages.push(message) };
        return {
            send: (message: Parameters<typeof hub.receive>[1]) => hub.receive(port, message),
            views: () => messages.flatMap((message) => (message.type === "instance-view" ? [message.view] : [])),
        };
    };
    return {
        tab,
        gets,
        send: async (item: unknown) => {
            queue.push(item);
            wake();
            await flush();
        },
        /** Fires the gather timers set since the last call. */
        gather: async () => {
            for (const timer of timers.splice(0)) timer();
            await flush();
        },
    };
}

describe("createFeedHub instance view", () => {
    it("sends_the_first_view_to_a_waiting_tab_without_waiting_for_the_gather_interval", async () => {
        const { tab, send } = instanceViewSetup();
        const waiting = tab();
        waiting.send({ type: "instance" });
        await send(snapshotOfJobs([{ number: "A1", status: "blocked" }]));
        assert.deepEqual(waiting.views(), [{ blockedJobs: ["A1"], agentRunning: false, leadRoleByJob: {} }]);
    });

    it("sends_a_tab_that_asks_after_the_snapshot_the_whole_view_at_once", async () => {
        const { tab, send, gather } = instanceViewSetup();
        const first = tab();
        first.send({ type: "instance" });
        await send(snapshotOfJobs([{ number: "A1", status: "blocked" }]));
        await gather();
        const second = tab();
        second.send({ type: "instance" });
        const expected: InstanceView = { blockedJobs: ["A1"], agentRunning: false, leadRoleByJob: {} };
        assert.deepEqual(second.views(), [expected]);
    });

    it("sends_nothing_to_a_tab_that_did_not_ask_for_instance_events", async () => {
        const { tab, send, gather } = instanceViewSetup();
        const asking = tab();
        const other = tab();
        asking.send({ type: "instance" });
        other.send({ type: "follow", conversationIds: [] });
        await send(snapshotOfJobs([{ number: "A1", status: "blocked" }]));
        await gather();
        assert.equal(asking.views().length, 1);
        assert.deepEqual(other.views(), []);
    });

    it("sends_the_changes_gathered_in_one_interval_as_one_message_with_the_latest_view", async () => {
        const { tab, send, gather } = instanceViewSetup();
        const a = tab();
        a.send({ type: "instance" });
        await send(snapshotOfJobs([]));
        await gather();
        await send({ delta: { type: "job_status_changed", number: "A1", old: "to_do", new: "blocked" } });
        await send({ delta: { type: "job_status_changed", number: "B2", old: "to_do", new: "blocked" } });
        await send({ delta: { type: "run_started", conversationId: "c-1" } });
        assert.equal(a.views().length, 1);
        await gather();
        assert.equal(a.views().length, 2);
        assert.deepEqual(a.views()[1], { blockedJobs: ["A1", "B2"], agentRunning: true, leadRoleByJob: {} });
    });

    it("sends_nothing_for_a_delta_that_changes_nothing_in_the_view", async () => {
        const { tab, send, gather } = instanceViewSetup();
        const a = tab();
        a.send({ type: "instance" });
        await send(snapshotOfJobs([]));
        await gather();
        await send({ delta: { type: "settings_changed", section: "roles" } });
        await gather();
        assert.equal(a.views().length, 1);
    });

    it("replaces_the_view_with_a_new_snapshot", async () => {
        const { tab, send, gather } = instanceViewSetup();
        const a = tab();
        a.send({ type: "instance" });
        await send(snapshotOfJobs([{ number: "A1", status: "blocked" }]));
        await gather();
        await send({ delta: { type: "run_started", conversationId: "c-1" } });
        await send(snapshotOfJobs([{ number: "B2", status: "blocked" }]));
        await gather();
        assert.deepEqual(a.views().at(-1), { blockedJobs: ["B2"], agentRunning: false, leadRoleByJob: {} });
    });

    it("reads_conversations_get_for_a_created_conversation_and_applies_the_deltas_that_came_meanwhile_after_it", async () => {
        const { tab, send, gather, gets } = instanceViewSetup();
        const a = tab();
        a.send({ type: "instance" });
        await send(snapshotOfJobs([]));
        await gather();
        await send({ delta: { type: "conversation_created", conversationId: "c-9" } });
        await send({ delta: { type: "seat_changed", conversationId: "c-9", seat: seat("reviewer") } });
        await send({ delta: { type: "job_status_changed", number: "A1", old: "to_do", new: "blocked" } });
        assert.deepEqual(
            gets.map((get) => get.conversationId),
            ["c-9"],
        );
        await gather();
        assert.equal(a.views().length, 1);
        gets[0]?.answer({ id: "c-9", jobId: "j-9", isLead: true, seat: seat("architect") });
        await flush();
        await gather();
        assert.deepEqual(a.views().at(-1), {
            blockedJobs: ["A1"],
            agentRunning: false,
            leadRoleByJob: { "j-9": "reviewer" },
        });
    });

    it("drops_a_created_conversation_read_that_a_new_snapshot_overtook", async () => {
        const { tab, send, gather, gets } = instanceViewSetup();
        const a = tab();
        a.send({ type: "instance" });
        await send(snapshotOfJobs([]));
        await send({ delta: { type: "conversation_created", conversationId: "c-9" } });
        await send(snapshotOfJobs([{ number: "B2", status: "blocked" }]));
        gets[0]?.answer({ id: "c-9", jobId: "j-9", isLead: true, seat: seat("architect") });
        await flush();
        await gather();
        assert.deepEqual(a.views().at(-1), { blockedJobs: ["B2"], agentRunning: false, leadRoleByJob: {} });
    });
});

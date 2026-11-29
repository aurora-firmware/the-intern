/** The instance view the shared worker keeps (S-006 REQ-024, ADR-007 decision 11): its snapshot and its deltas. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyInstanceDelta, emptyInstanceView, instanceViewFromSnapshot } from "../../web/ui/model/instance_view.ts";

const NO_ADMISSION = { capacity: 2, active: [], waiting: [] };
const seat = (role: string) => ({ role, model: null, workspace: "/w" });

const conversation = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    jobId: null,
    isLead: false,
    seat: seat("developer"),
    status: "idle",
    ...extra,
});

const snapshotOf = (parts: Record<string, unknown> = {}) => ({
    conversations: [],
    admission: NO_ADMISSION,
    jobs: [],
    ...parts,
});

describe("instanceViewFromSnapshot", () => {
    it("lists_the_short_numbers_of_the_blocked_jobs_only", () => {
        const view = instanceViewFromSnapshot(
            snapshotOf({
                jobs: [
                    { number: "A1", title: "a", status: "blocked" },
                    { number: "B2", title: "b", status: "in_progress" },
                    { number: "C3", title: "c", status: "blocked" },
                ],
            }),
        );
        assert.deepEqual(view.blockedJobs, ["A1", "C3"]);
    });

    it("reports_a_running_agent_when_a_conversation_is_running", () => {
        const view = instanceViewFromSnapshot(
            snapshotOf({ conversations: [conversation("c-1"), conversation("c-2", { status: "running" })] }),
        );
        assert.equal(view.agentRunning, true);
    });

    it("reports_no_running_agent_when_every_conversation_is_idle_parked_or_closed", () => {
        const view = instanceViewFromSnapshot(
            snapshotOf({
                conversations: [
                    conversation("c-1"),
                    conversation("c-2", { status: "parked" }),
                    conversation("c-3", { status: "closed" }),
                ],
            }),
        );
        assert.equal(view.agentRunning, false);
    });

    it("does_not_count_a_conversation_the_admission_lists_as_waiting", () => {
        const view = instanceViewFromSnapshot(
            snapshotOf({
                conversations: [conversation("c-1", { status: "waiting for a worker thread" })],
                admission: { capacity: 1, active: ["c-9"], waiting: [{ conversationId: "c-1", position: 1 }] },
            }),
        );
        assert.equal(view.agentRunning, false);
    });

    it("counts_a_parked_lead_through_its_running_invoked_agent", () => {
        const view = instanceViewFromSnapshot(
            snapshotOf({
                conversations: [
                    conversation("lead", { jobId: "j-1", isLead: true, status: "parked" }),
                    conversation("invoked", { jobId: "j-1", status: "running" }),
                ],
            }),
        );
        assert.equal(view.agentRunning, true);
    });

    it("maps_each_lead_role_by_job_id_and_leaves_out_other_conversations", () => {
        const view = instanceViewFromSnapshot(
            snapshotOf({
                conversations: [
                    conversation("c-1", { jobId: "j-1", isLead: true, seat: seat("architect") }),
                    conversation("c-2", { jobId: "j-1", seat: seat("developer") }),
                    conversation("c-3", { jobId: null, isLead: true, seat: seat("planner") }),
                    conversation("c-4", { jobId: "j-4", isLead: true, seat: null }),
                ],
            }),
        );
        assert.deepEqual(view.leadRoleByJob, { "j-1": "architect" });
    });
});

describe("applyInstanceDelta", () => {
    const base = () =>
        instanceViewFromSnapshot(
            snapshotOf({
                conversations: [conversation("lead", { jobId: "j-1", isLead: true, seat: seat("architect") })],
                jobs: [{ number: "A1", title: "a", status: "blocked" }],
            }),
        );

    it("adds_a_job_that_becomes_blocked_and_removes_one_that_stops_being_blocked", () => {
        const blocked = applyInstanceDelta(base(), {
            type: "job_status_changed",
            number: "B2",
            old: "to_do",
            new: "blocked",
        });
        assert.deepEqual(blocked.blockedJobs, ["A1", "B2"]);
        const unblocked = applyInstanceDelta(blocked, {
            type: "job_status_changed",
            number: "A1",
            old: "blocked",
            new: "in_progress",
        });
        assert.deepEqual(unblocked.blockedJobs, ["B2"]);
    });

    it("removes_a_blocked_job_that_is_done", () => {
        const view = applyInstanceDelta(base(), { type: "job_done", number: "A1", resolution: { kind: "completed" } });
        assert.deepEqual(view.blockedJobs, []);
    });

    it("follows_a_run_from_its_start_to_its_end", () => {
        const started = applyInstanceDelta(base(), { type: "run_started", conversationId: "lead" });
        assert.equal(started.agentRunning, true);
        const finished = applyInstanceDelta(started, { type: "run_finished", conversationId: "lead" });
        assert.equal(finished.agentRunning, false);
    });

    it("keeps_the_agent_running_until_the_last_running_conversation_finishes", () => {
        let view = applyInstanceDelta(base(), { type: "run_started", conversationId: "a" });
        view = applyInstanceDelta(view, { type: "run_started", conversationId: "b" });
        view = applyInstanceDelta(view, { type: "run_finished", conversationId: "a" });
        assert.equal(view.agentRunning, true);
        view = applyInstanceDelta(view, { type: "run_finished", conversationId: "b" });
        assert.equal(view.agentRunning, false);
    });

    it("stops_counting_a_running_conversation_the_admission_lists_as_waiting_and_counts_it_again_after", () => {
        const started = applyInstanceDelta(base(), { type: "run_started", conversationId: "lead" });
        const waiting = applyInstanceDelta(started, {
            type: "admission_changed",
            admission: { capacity: 1, active: ["x"], waiting: [{ conversationId: "lead", position: 1 }] },
        });
        assert.equal(waiting.agentRunning, false);
        const admitted = applyInstanceDelta(waiting, {
            type: "admission_changed",
            admission: { capacity: 1, active: ["lead"], waiting: [] },
        });
        assert.equal(admitted.agentRunning, true);
    });

    it("stops_counting_a_conversation_that_closes_even_though_its_run_has_not_finished", () => {
        const started = applyInstanceDelta(base(), { type: "run_started", conversationId: "lead" });
        const closed = applyInstanceDelta(started, {
            type: "status_changed",
            conversationId: "lead",
            status: "closed",
        });
        assert.equal(closed.agentRunning, false);
    });

    it("keeps_a_blocked_job_counted_when_its_run_is_stopped_and_drops_it_when_the_stop_unblocks_it", () => {
        const running = instanceViewFromSnapshot(
            snapshotOf({
                jobs: [{ number: "A1", title: "a", status: "blocked" }],
                conversations: [conversation("c-1", { jobId: "j-1", isLead: true, status: "running" })],
            }),
        );
        const stopped = applyInstanceDelta(running, { type: "run_finished", conversationId: "c-1" });
        assert.deepEqual([stopped.blockedJobs, stopped.agentRunning], [["A1"], false]);
        const unblocked = applyInstanceDelta(stopped, {
            type: "job_status_changed",
            number: "A1",
            old: "blocked",
            new: "in_progress",
        });
        assert.deepEqual([unblocked.blockedJobs, unblocked.agentRunning], [[], false]);
    });

    it("follows_a_leads_new_seat", () => {
        const view = applyInstanceDelta(base(), {
            type: "seat_changed",
            conversationId: "lead",
            seat: seat("reviewer"),
        });
        assert.deepEqual(view.leadRoleByJob, { "j-1": "reviewer" });
    });

    it("ignores_a_seat_change_of_a_conversation_that_is_not_a_lead", () => {
        const view = instanceViewFromSnapshot(
            snapshotOf({ conversations: [conversation("c-1", { jobId: "j-1", seat: seat("developer") })] }),
        );
        const after = applyInstanceDelta(view, { type: "seat_changed", conversationId: "c-1", seat: seat("reviewer") });
        assert.deepEqual(after.leadRoleByJob, {});
    });

    it("adds_the_lead_of_a_created_conversation_from_the_facts_the_hub_read", () => {
        const view = applyInstanceDelta(emptyInstanceView, {
            type: "conversation_created",
            conversationId: "c-7",
            jobId: "j-7",
            isLead: true,
            seat: seat("planner"),
        });
        assert.deepEqual(view.leadRoleByJob, { "j-7": "planner" });
    });

    it("returns_the_same_view_for_a_delta_that_changes_nothing", () => {
        const view = base();
        assert.equal(applyInstanceDelta(view, { type: "settings_changed", section: "roles" }), view);
        assert.equal(applyInstanceDelta(view, { type: "run_finished", conversationId: "unknown" }), view);
        assert.equal(applyInstanceDelta(view, { type: "admission_changed", admission: NO_ADMISSION }), view);
    });

    it("leaves_the_view_it_was_given_unchanged", () => {
        const view = base();
        applyInstanceDelta(view, { type: "run_started", conversationId: "lead" });
        assert.equal(view.agentRunning, false);
    });
});

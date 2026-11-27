/** The overview's decision logic (S-006 REQ-025): what the feed makes it read again, the next fires and the changes. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BoardJob } from "../../web/ui/model/board.ts";
import {
    appendChanges,
    type JobChangeView,
    nextFires,
    overviewReadsAfter,
    soonestFirePassed,
} from "../../web/ui/model/overview.ts";
import type { ScheduleDelta } from "../../web/ui/model/schedules.ts";

const created = (number: string): ScheduleDelta => ({ type: "job_created", job: { number } as BoardJob });

const change = (at: string, number: string, kind = "created"): JobChangeView => ({
    at,
    kind,
    number,
    title: `Job ${number}`,
});

describe("overviewReadsAfter changes", () => {
    it("reads the counts and changes again after a job is created, changes status or is done", () => {
        const deltas: ScheduleDelta[] = [
            created("J-1"),
            { type: "job_status_changed", number: "J-1", old: "to_do", new: "in_progress" },
            { type: "job_done", number: "J-1", resolution: { kind: "completed", justification: "Done" } },
        ];
        for (const delta of deltas) {
            assert.equal(overviewReadsAfter(delta).changes, true, delta.type);
        }
    });

    it("does not read them again after any other job delta", () => {
        const deltas: ScheduleDelta[] = [
            { type: "job_changed", number: "J-1", fields: { title: "New" } },
            { type: "job_related_changed", numbers: ["J-1", "J-2"] },
        ];
        for (const delta of deltas) {
            assert.equal(overviewReadsAfter(delta).changes, false, delta.type);
        }
    });
});

describe("overviewReadsAfter schedules", () => {
    it("reads schedules.list again after a settings change of the schedule section", () => {
        assert.equal(overviewReadsAfter({ type: "settings_changed", section: "schedule" }).schedules, true);
    });

    it("does not read it again after a settings change of another section", () => {
        assert.equal(overviewReadsAfter({ type: "settings_changed", section: "email" }).schedules, false);
    });

    it("reads it again after a scheduled job is created, but not an ordinary one", () => {
        assert.equal(overviewReadsAfter(created("S-4")).schedules, true);
        assert.equal(overviewReadsAfter(created("J-4")).schedules, false);
    });

    it("reads it again after a skipped fire", () => {
        const delta: ScheduleDelta = {
            type: "schedule_fire_skipped",
            entry: "nightly",
            dueTime: "2026-11-27T02:00:00Z",
            reason: "the entry has an open scheduled run",
        };
        assert.equal(overviewReadsAfter(delta).schedules, true);
    });
});

describe("nextFires", () => {
    it("returns the fires soonest first with entry name and due time", () => {
        const fires = nextFires([
            { name: "weekly", nextDueTime: "2026-12-01T09:00:00Z" },
            { name: "nightly", nextDueTime: "2026-11-28T02:00:00Z" },
        ]);
        assert.deepEqual(fires, [
            { entry: "nightly", due: "2026-11-28T02:00:00Z" },
            { entry: "weekly", due: "2026-12-01T09:00:00Z" },
        ]);
    });

    it("leaves out an entry with no next due time", () => {
        const fires = nextFires([
            { name: "off" },
            { name: "paused", nextDueTime: null },
            { name: "nightly", nextDueTime: "2026-11-28T02:00:00Z" },
        ]);
        assert.deepEqual(fires, [{ entry: "nightly", due: "2026-11-28T02:00:00Z" }]);
    });
});

describe("soonestFirePassed", () => {
    const fires = [{ due: "2026-11-28T02:00:00Z" }, { due: "2026-12-01T09:00:00Z" }];

    it("is true when the soonest due time is earlier than now", () => {
        assert.equal(soonestFirePassed(fires, new Date("2026-11-28T02:00:01Z")), true);
    });

    it("is false when the soonest due time is not yet reached", () => {
        assert.equal(soonestFirePassed(fires, new Date("2026-11-28T01:59:59Z")), false);
    });

    it("is false with no fires shown", () => {
        assert.equal(soonestFirePassed([], new Date("2026-11-28T02:00:01Z")), false);
    });
});

describe("appendChanges", () => {
    it("keeps newest first when an older page is appended", () => {
        const shown = [change("2026-11-27T10:00:00Z", "J-3"), change("2026-11-27T09:00:00Z", "J-2")];
        const older = [change("2026-11-27T08:00:00Z", "J-1")];
        assert.deepEqual(
            appendChanges(shown, older).map((item) => item.number),
            ["J-3", "J-2", "J-1"],
        );
    });

    it("keeps a change that is on both pages once", () => {
        const boundary = change("2026-11-27T09:00:00Z", "J-2");
        const result = appendChanges([change("2026-11-27T10:00:00Z", "J-3"), boundary], [boundary]);
        assert.deepEqual(
            result.map((item) => item.number),
            ["J-3", "J-2"],
        );
    });

    it("keeps two different changes of one job at the same time", () => {
        const created_ = change("2026-11-27T09:00:00Z", "J-2", "created");
        const moved = change("2026-11-27T09:00:00Z", "J-2", "status_changed");
        assert.equal(appendChanges([created_], [moved]).length, 2);
    });
});

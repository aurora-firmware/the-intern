/**
 * The front desk notice model (S-005 REQ-009, S-006 REQ-008, ADR-016 decisions 6 and 7), with a fake `invoke`.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    type DeskNotice,
    historyBound,
    noticesOfJob,
    placeNotices,
    rebuildNotices,
} from "../../src/client/desk_notices.ts";

type Entry = { at: string; field: string; old: unknown; new: unknown };

const status = (at: string, from: unknown, to: unknown): Entry => ({ at, field: "status", old: from, new: to });
const reason = (at: string, text: string): Entry => ({ at, field: "blockedReason", old: null, new: text });

const T1 = "2026-12-01T10:00:00.000Z";
const T2 = "2026-12-01T11:00:00.000Z";
const T3 = "2026-12-01T12:00:00.000Z";
const T4 = "2026-12-01T13:00:00.000Z";

function job(number: string, history: Entry[], extra: Record<string, unknown> = {}, updatedAt = T4) {
    return { number, updatedAt, history, ...extra };
}

describe("noticesOfJob", () => {
    it("gives a Blocked notice per block with its reason and a Done notice with the resolution and the answer", () => {
        const answer = { text: "All set", files: [{ path: "/w/report.txt", size: 12 }] };
        const notices = noticesOfJob(
            job(
                "J-7",
                [
                    status(T1, "to_do", "in_progress"),
                    status(T1, "in_progress", "blocked"),
                    reason(T1, "Which account?"),
                    status(T2, "blocked", "in_progress"),
                    status(T2, "in_progress", "blocked"),
                    reason(T2, "Which month?"),
                    status(T3, "blocked", "in_progress"),
                    status(T4, "in_progress", "done"),
                ],
                { resolution: { kind: "completed", justification: "ok" }, answer },
            ),
        );

        assert.deepEqual(notices, [
            { key: `J-7 blocked ${T1}`, number: "J-7", kind: "blocked", at: T1, reason: "Which account?" },
            { key: `J-7 blocked ${T2}`, number: "J-7", kind: "blocked", at: T2, reason: "Which month?" },
            { key: `J-7 done ${T4}`, number: "J-7", kind: "done", at: T4, resolution: "completed", answer },
        ] satisfies DeskNotice[]);
    });

    it("gives a Done notice without an answer for a cancelled job", () => {
        const notices = noticesOfJob(
            job("J-8", [status(T1, "to_do", "done")], { resolution: { kind: "cancelled", justification: "no" } }),
        );

        assert.deepEqual(notices, [
            { key: `J-8 done ${T1}`, number: "J-8", kind: "done", at: T1, resolution: "cancelled" },
        ]);
    });

    it("gives a Done notice without an answer for a job completed without one", () => {
        const notices = noticesOfJob(
            job("J-9", [status(T1, "in_progress", "done")], { resolution: { kind: "completed", justification: "ok" } }),
        );

        assert.deepEqual(notices, [
            { key: `J-9 done ${T1}`, number: "J-9", kind: "done", at: T1, resolution: "completed" },
        ]);
    });

    it("gives no notice for a job still running", () => {
        assert.deepEqual(noticesOfJob(job("J-10", [status(T1, "to_do", "in_progress")])), []);
    });
});

describe("rebuildNotices", () => {
    function fakeInvoke() {
        const jobs = [
            job("J-3", [status(T3, "in_progress", "blocked"), reason(T3, "late")], {}, T3),
            job("J-2", [status(T2, "in_progress", "blocked"), reason(T2, "mid")], {}, T2),
            job("J-1", [status(T1, "in_progress", "blocked"), reason(T1, "early")], {}, T1),
        ];
        const calls: { name: string; input: unknown }[] = [];
        const invoke = async (name: string, input: unknown): Promise<unknown> => {
            calls.push({ name, input });
            const record = input as { job?: string; cursor?: string };
            if (name === "jobs.get") return jobs.find((entry) => entry.number === record.job);
            assert.equal(name, "jobs.list");
            assert.deepEqual({ ...record, cursor: undefined }, { frontDesk: true, cursor: undefined });
            if (record.cursor === undefined) return { jobs: jobs.slice(0, 2), cursor: "next" };
            assert.equal(record.cursor, "next");
            return { jobs: jobs.slice(2) };
        };
        return { invoke, calls };
    }

    it("reads jobs.get only for jobs updated at or after the bound and returns the notices from the bound", async () => {
        const { invoke, calls } = fakeInvoke();

        const notices = await rebuildNotices(invoke, Date.parse(T2));

        assert.deepEqual(
            notices.map((notice) => notice.number),
            ["J-3", "J-2"],
        );
        assert.deepEqual(
            calls.filter((call) => call.name === "jobs.get").map((call) => (call.input as { job: string }).job),
            ["J-3", "J-2"],
        );
        assert.equal(calls.filter((call) => call.name === "jobs.list").length, 2);
    });

    it("returns every notice when the bound is undefined", async () => {
        const { invoke } = fakeInvoke();

        const notices = await rebuildNotices(invoke, undefined);

        assert.deepEqual(notices.map((notice) => notice.number).sort(), ["J-1", "J-2", "J-3"]);
    });

    it("leaves out a notice before the bound of a job updated after it", async () => {
        const jobs = [
            job("J-1", [status(T1, "in_progress", "blocked"), reason(T1, "a"), status(T3, "blocked", "done")], {
                resolution: { kind: "cancelled", justification: "x" },
            }),
        ];
        const invoke = async (name: string): Promise<unknown> => (name === "jobs.list" ? { jobs } : jobs[0]);

        const notices = await rebuildNotices(invoke, Date.parse(T2));

        assert.deepEqual(
            notices.map((notice) => notice.kind),
            ["done"],
        );
    });
});

describe("historyBound", () => {
    it("is the at of the oldest entry that has one", () => {
        assert.equal(historyBound([{}, { at: 50 }, { at: 70 }], false), 50);
    });

    it("is undefined once the start is shown", () => {
        assert.equal(historyBound([{ at: 50 }], true), undefined);
    });

    it("is undefined when no entry has an at", () => {
        assert.equal(historyBound([{}], false), undefined);
    });
});

describe("placeNotices", () => {
    const notice = (key: string, at: string): DeskNotice => ({ key, number: "J-1", kind: "blocked", at });

    it("puts each notice before the first later timed entry, keeps untimed entries in place and orders ties by time", () => {
        const entries = [{ id: "a", at: 10 }, { id: "b" }, { id: "c", at: 30 }, { id: "d" }, { id: "e", at: 20 }];
        const late = notice("late", new Date(25).toISOString());
        const early = notice("early", new Date(15).toISOString());
        const last = notice("last", new Date(99).toISOString());

        const placed = placeNotices(entries, [late, last, early]);

        assert.deepEqual(
            placed.map((item) => ("entry" in item ? item.entry.id : item.notice.key)),
            ["a", "b", "early", "late", "c", "d", "e", "last"],
        );
    });

    it("puts a notice with the time of an entry after it", () => {
        const placed = placeNotices([{ id: "a", at: 10 }], [notice("same", new Date(10).toISOString())]);

        assert.deepEqual(
            placed.map((item) => ("entry" in item ? item.entry.id : item.notice.key)),
            ["a", "same"],
        );
    });

    it("lists the notices when there are no entries", () => {
        const placed = placeNotices([], [notice("only", T1)]);

        assert.equal(placed.length, 1);
    });
});

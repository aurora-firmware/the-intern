/**
 * The Board's decision logic (S-006 REQ-002): columns, instance feed deltas, older Done jobs, finding a job (AC-002.5)
 * and the Done jobs by day.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    addDoneJobs,
    applyJobDelta,
    type BoardJob,
    blockedText,
    boardColumns,
    doneGroups,
    type JobDelta,
    matchesSearch,
} from "../../web/ui/model/board.ts";

const AT = "2026-11-27T10:00:00.000Z";

const DONE = { kind: "completed", justification: "all checks pass" } as const;

const job = (number: string, status: BoardJob["status"], extra: Partial<BoardJob> = {}): BoardJob => ({
    number,
    title: `Job ${number}`,
    status,
    ...extra,
});

const numbersOf = (state: ReturnType<typeof boardColumns>, status: BoardJob["status"]): string[] =>
    (state.find((column) => column.status === status)?.jobs ?? []).map((entry) => entry.number);

describe("boardColumns", () => {
    it("places each job in the column of its status, in the order To do, In progress, Blocked, Done", () => {
        const columns = boardColumns([
            job("A1", "done"),
            job("B1", "blocked"),
            job("C1", "to_do"),
            job("D1", "in_progress"),
        ]);
        assert.deepEqual(
            columns.map((column) => column.status),
            ["to_do", "in_progress", "blocked", "done"],
        );
        assert.deepEqual(numbersOf(columns, "to_do"), ["C1"]);
        assert.deepEqual(numbersOf(columns, "in_progress"), ["D1"]);
        assert.deepEqual(numbersOf(columns, "blocked"), ["B1"]);
        assert.deepEqual(numbersOf(columns, "done"), ["A1"]);
    });

    it("keeps the order jobs came in within a column", () => {
        const columns = boardColumns([job("A2", "done"), job("A1", "done")]);
        assert.deepEqual(numbersOf(columns, "done"), ["A2", "A1"]);
    });

    it("returns four empty columns when there are no jobs", () => {
        const columns = boardColumns([]);
        assert.equal(columns.length, 4);
        assert.ok(columns.every((column) => column.jobs.length === 0));
    });
});

describe("applyJobDelta", () => {
    const start = (): ReturnType<typeof boardColumns> =>
        boardColumns([job("T1", "to_do"), job("P1", "in_progress"), job("D2", "done"), job("D1", "done")]);

    it("moves a job to Blocked with its reason on a status change to Blocked", () => {
        const delta: JobDelta = {
            type: "job_status_changed",
            number: "P1",
            old: "in_progress",
            new: "blocked",
            blockedReason: "needs a key",
        };
        const next = applyJobDelta(start(), delta, AT);
        assert.deepEqual(numbersOf(next, "in_progress"), []);
        assert.deepEqual(numbersOf(next, "blocked"), ["P1"]);
        assert.equal(next.find((column) => column.status === "blocked")?.jobs[0]?.blockedReason, "needs a key");
    });

    it("clears the Blocked reason when the job leaves Blocked", () => {
        const blocked = applyJobDelta(
            start(),
            {
                type: "job_status_changed",
                number: "P1",
                old: "in_progress",
                new: "blocked",
                blockedReason: "needs a key",
            },
            AT,
        );
        const next = applyJobDelta(
            blocked,
            {
                type: "job_status_changed",
                number: "P1",
                old: "blocked",
                new: "in_progress",
            },
            AT,
        );
        assert.deepEqual(numbersOf(next, "in_progress"), ["P1"]);
        assert.equal(next.find((column) => column.status === "in_progress")?.jobs[0]?.blockedReason, undefined);
    });

    it("moves a job to the front of Done on job_done", () => {
        const next = applyJobDelta(start(), { type: "job_done", number: "P1", resolution: DONE }, AT);
        assert.deepEqual(numbersOf(next, "done"), ["P1", "D2", "D1"]);
        assert.deepEqual(numbersOf(next, "in_progress"), []);
    });

    it("ignores job_done for a job the board does not hold", () => {
        const state = start();
        assert.deepEqual(applyJobDelta(state, { type: "job_done", number: "Z9", resolution: DONE }, AT), state);
    });

    it("adds a created job to its column and leaves the others as they were", () => {
        const state = start();
        const next = applyJobDelta(state, { type: "job_created", job: job("T2", "to_do") }, AT);
        assert.deepEqual(numbersOf(next, "to_do"), ["T1", "T2"]);
        assert.deepEqual(numbersOf(next, "in_progress"), ["P1"]);
        assert.deepEqual(numbersOf(next, "done"), ["D2", "D1"]);
    });

    it("holds a created job once when it already arrived", () => {
        const state = start();
        const next = applyJobDelta(state, { type: "job_created", job: job("T1", "to_do") }, AT);
        assert.deepEqual(numbersOf(next, "to_do"), ["T1"]);
    });

    it("changes the fields of a changed job and leaves other jobs as they were", () => {
        const state = start();
        const next = applyJobDelta(state, { type: "job_changed", number: "T1", fields: { title: "Renamed" } }, AT);
        assert.equal(next.find((column) => column.status === "to_do")?.jobs[0]?.title, "Renamed");
        assert.deepEqual(
            next.find((column) => column.status === "in_progress"),
            state.find((column) => column.status === "in_progress"),
        );
    });

    it("does not change the state it was given", () => {
        const state = start();
        const before = structuredClone(state);
        applyJobDelta(state, { type: "job_done", number: "P1", resolution: DONE }, AT);
        assert.deepEqual(state, before);
    });
});

const cardOf = (state: ReturnType<typeof boardColumns>, number: string) =>
    state.flatMap((column) => column.jobs).find((entry) => entry.number === number);

describe("card lastChange and descriptionStart", () => {
    const LATER = "2026-11-27T12:30:00.000Z";
    const stored = (): ReturnType<typeof boardColumns> =>
        boardColumns([
            job("T1", "to_do", { updatedAt: "2026-11-26T08:00:00.000Z", description: "First line\nSecond line" }),
            job("P1", "in_progress", { updatedAt: "2026-11-25T08:00:00.000Z" }),
        ]);

    it("gives each card the job's updatedAt as lastChange", () => {
        assert.equal(cardOf(stored(), "T1")?.lastChange, "2026-11-26T08:00:00.000Z");
    });

    it("gives the description's first line as descriptionStart", () => {
        assert.equal(cardOf(stored(), "T1")?.descriptionStart, "First line");
    });

    it("cuts a long first line to at most about 120 characters", () => {
        const long = boardColumns([job("T2", "to_do", { description: "y".repeat(500) })]);
        const start = cardOf(long, "T2")?.descriptionStart ?? "";
        assert.ok(start.length <= 121);
        assert.ok(start.startsWith("yyy"));
    });

    it("gives an empty descriptionStart when the job has no description", () => {
        assert.equal(cardOf(stored(), "P1")?.descriptionStart, "");
    });

    const stamping: [string, JobDelta][] = [
        ["job_changed", { type: "job_changed", number: "T1", fields: { title: "New" } }],
        ["job_status_changed", { type: "job_status_changed", number: "T1", old: "to_do", new: "in_progress" }],
        ["job_done", { type: "job_done", number: "T1", resolution: DONE }],
        ["job_related_changed", { type: "job_related_changed", numbers: ["T1", "P1"] }],
    ];
    for (const [name, delta] of stamping) {
        it(`sets lastChange to the apply time on ${name}`, () => {
            const next = applyJobDelta(stored(), delta, LATER);
            assert.equal(cardOf(next, "T1")?.lastChange, LATER);
        });
    }

    it("sets lastChange of both related jobs on job_related_changed", () => {
        const next = applyJobDelta(stored(), { type: "job_related_changed", numbers: ["T1", "P1"] }, LATER);
        assert.equal(cardOf(next, "P1")?.lastChange, LATER);
    });

    it("leaves lastChange unchanged on job_worklog_added", () => {
        const state = stored();
        const next = applyJobDelta(state, { type: "job_worklog_added", number: "T1" }, LATER);
        assert.equal(cardOf(next, "T1")?.lastChange, "2026-11-26T08:00:00.000Z");
    });

    it("updates descriptionStart when job_changed changes the description", () => {
        const next = applyJobDelta(
            stored(),
            { type: "job_changed", number: "T1", fields: { description: "Other first\nmore" } },
            LATER,
        );
        assert.equal(cardOf(next, "T1")?.descriptionStart, "Other first");
    });
});

describe("addDoneJobs", () => {
    it("appends older Done jobs after the ones held, newest first, and leaves the other columns as they were", () => {
        const state = boardColumns([job("T1", "to_do"), job("D3", "done")]);
        const next = addDoneJobs(state, [job("D2", "done"), job("D1", "done")]);
        assert.deepEqual(numbersOf(next, "done"), ["D3", "D2", "D1"]);
        assert.deepEqual(numbersOf(next, "to_do"), ["T1"]);
    });

    it("holds each short number once when a job came by a delta and by a page", () => {
        const state = applyJobDelta(
            boardColumns([job("D2", "done")]),
            {
                type: "job_created",
                job: job("D3", "done"),
            },
            AT,
        );
        const next = addDoneJobs(state, [job("D3", "done"), job("D2", "done"), job("D1", "done")]);
        assert.deepEqual(numbersOf(next, "done"), ["D3", "D2", "D1"]);
    });
});

describe("blockedText", () => {
    it("gives the reason whole when it is short", () => {
        assert.equal(blockedText(job("B1", "blocked", { blockedReason: "needs a key" })), "needs a key");
    });

    it("gives the start of a long reason", () => {
        const text = blockedText(job("B1", "blocked", { blockedReason: "x".repeat(500) }));
        assert.ok(text.length < 500);
        assert.ok(text.startsWith("xxx"));
        assert.ok(text.endsWith("…"));
    });

    it("gives an empty text when the job has no reason", () => {
        assert.equal(blockedText(job("B1", "blocked")), "");
    });
});

describe("job_done", () => {
    it("records how the job ended on its card", () => {
        const state = applyJobDelta(
            boardColumns([job("A1", "in_progress")]),
            { type: "job_done", number: "A1", resolution: { kind: "cancelled", justification: "not needed" } },
            AT,
        );
        assert.equal(state[3]?.jobs[0]?.resolutionKind, "cancelled");
    });
});

describe("matchesSearch", () => {
    const paint = job("W-12", "to_do", { title: "Paint the shed" });

    it("matches the short number, the title or the lead's role, ignoring case and surrounding spaces", () => {
        assert.equal(matchesSearch(paint, "bob", "w-12"), true);
        assert.equal(matchesSearch(paint, "bob", " SHED "), true);
        assert.equal(matchesSearch(paint, "reviewer", "review"), true);
    });

    it("matches the mail category of a job that has one (S-006 AC-002.6)", () => {
        const invoice = job("E-3", "done", { title: "Email from ann", mailCategory: "Invoices" });
        assert.equal(matchesSearch(invoice, "triage", "invoic"), true);
        assert.equal(matchesSearch(paint, "triage", "invoic"), false);
        assert.equal(matchesSearch({ ...invoice, mailCategory: null }, "triage", "invoic"), false);
    });

    it("keeps the mail category a job changed delta carries, and drops one it cleared", () => {
        const set = { type: "job_changed", number: "W-12", fields: { mailCategory: "Invoices" } } as const;
        const held = applyJobDelta(boardColumns([paint]), set, AT);
        assert.equal(held[0]?.jobs[0]?.mailCategory, "Invoices");
        const cleared = applyJobDelta(held, { ...set, fields: { mailCategory: null } }, AT);
        assert.equal(matchesSearch(cleared[0]?.jobs[0] as BoardJob, undefined, "invoic"), false);
    });

    it("matches every job when the text is empty and none when nothing holds it", () => {
        assert.equal(matchesSearch(paint, undefined, "  "), true);
        assert.equal(matchesSearch(paint, undefined, "bob"), false);
        assert.equal(matchesSearch(paint, "bob", "toner"), false);
    });
});

describe("doneGroups", () => {
    const now = new Date(2026, 11, 11, 15, 0);
    const localIso = (days: number, hour: number) => new Date(2026, 11, 11 - days, hour, 0).toISOString();
    const cards = boardColumns([
        job("D1", "done", { updatedAt: localIso(0, 9) }),
        job("D2", "done", { updatedAt: localIso(1, 23) }),
        job("D3", "done", { updatedAt: localIso(3, 8) }),
        job("D4", "done", { updatedAt: localIso(7, 8) }),
        job("D5", "done", { updatedAt: localIso(0, 0) }),
    ])[3]?.jobs as NonNullable<ReturnType<typeof boardColumns>[3]>["jobs"];
    const shape = (range: "today" | "week" | "all") =>
        doneGroups(cards, range, now).map((group) => [group.label, group.jobs.map((entry) => entry.number)]);

    it("shows only today's jobs for Today, in the order the column holds them", () => {
        assert.deepEqual(shape("today"), [["Today", ["D1", "D5"]]]);
    });

    it("adds Yesterday and Earlier this week for 7 days, and Older for All", () => {
        assert.deepEqual(shape("week"), [
            ["Today", ["D1", "D5"]],
            ["Yesterday", ["D2"]],
            ["Earlier this week", ["D3"]],
        ]);
        assert.deepEqual(shape("all"), [
            ["Today", ["D1", "D5"]],
            ["Yesterday", ["D2"]],
            ["Earlier this week", ["D3"]],
            ["Older", ["D4"]],
        ]);
    });

    it("puts a job whose time it can't read among the Older ones", () => {
        const [unread] = boardColumns([job("D6", "done")])[3]?.jobs ?? [];
        assert.deepEqual(
            doneGroups(unread === undefined ? [] : [unread], "all", now).map((group) => group.label),
            ["Older"],
        );
    });
});

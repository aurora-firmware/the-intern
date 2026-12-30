// biome-ignore-all lint/suspicious/noThenProperty: `then` is the field name S-004 gives the job's hold
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    blockResumeCount,
    changeKindOf,
    checkAction,
    checkEdit,
    EDITABLE_FIELDS,
    formatNumber,
    JOB_TOOL_NAMES,
    type JobAction,
    type JobOrigin,
    type JobStatus,
    letterFor,
    parseJobRef,
    reminderRequestId,
    rerunRequestId,
    resumeRefusal,
    resumeRequestId,
    turnEndDecision,
} from "../../src/jobs/job_model.ts";

const request = (wayIn: string): JobOrigin => ({ kind: "request", wayIn });
const fullInput = {
    blockedReason: "waiting for the invoice",
    justification: "all done",
    definitionOfDone: "the report exists",
};

describe("letterFor", () => {
    it("maps each origin to its letter", () => {
        assert.equal(letterFor(request("command line")), "C");
        assert.equal(letterFor(request("web interface")), "W");
        assert.equal(letterFor(request("email")), "E");
        assert.equal(letterFor({ kind: "schedule", entry: "daily", fireTime: "2026-11-02T08:00:00Z" }), "S");
        assert.equal(letterFor({ kind: "follow_up", jobId: "j", conversationId: "c" }), "A");
    });

    it("gives no letter for in-process or any other way in", () => {
        assert.equal(letterFor(request("in-process")), undefined);
        assert.equal(letterFor(request("carrier pigeon")), undefined);
        assert.equal(letterFor(request("toString")), undefined);
    });
});

describe("short numbers", () => {
    it("formats a letter and a number", () => {
        assert.equal(formatNumber("E", 14), "E-14");
    });

    it("reads a short number in any letter case", () => {
        assert.deepEqual(parseJobRef("E-14"), { letter: "E", n: 14 });
        assert.deepEqual(parseJobRef("e-14"), { letter: "E", n: 14 });
    });

    it("reads any other text as a job ID", () => {
        for (const text of ["4f0c9a7e-1b2d", "X-14", "T-1", "E-", "E-1x", "E-0", "job"]) {
            assert.deepEqual(parseJobRef(text), { id: text });
        }
    });
});

const TRANSITIONS: Record<JobAction, Partial<Record<JobStatus, JobStatus>>> = {
    start: { to_do: "in_progress" },
    block: { in_progress: "blocked" },
    resume: { blocked: "in_progress" },
    complete: { in_progress: "done" },
    cancel: { to_do: "done", in_progress: "done", blocked: "done" },
};
const STATUSES: JobStatus[] = ["to_do", "in_progress", "blocked", "done"];
const ACTIONS = Object.keys(TRANSITIONS) as JobAction[];

describe("checkAction", () => {
    for (const action of ACTIONS) {
        for (const status of STATUSES) {
            const to = TRANSITIONS[action][status];
            it(`${to ? "allows" : "refuses"} ${action} from ${status}`, () => {
                const result = checkAction(status, action, fullInput);
                if (to) {
                    assert.deepEqual(result, { ok: true, to });
                } else {
                    assert.equal(result.ok, false);
                    assert.equal(!result.ok && result.code, "conflict");
                }
            });
        }
    }

    it("refuses an empty Blocked reason naming the field", () => {
        for (const blockedReason of [undefined, "", "   "]) {
            const result = checkAction("in_progress", "block", { blockedReason });
            assert.equal(!result.ok && result.code, "invalid_input");
            assert.equal(!result.ok && result.field, "blockedReason");
        }
    });

    it("refuses a block while an invocation runs or is awaited", () => {
        const result = checkAction("in_progress", "block", { blockedReason: "x", activeInvocation: "conv-2" });
        assert.equal(!result.ok && result.code, "invalid_input");
        assert.equal(!result.ok && result.field, "activeInvocation");
    });

    it("refuses a complete without definition of done or justification", () => {
        const noDone = checkAction("in_progress", "complete", { justification: "j", definitionOfDone: " " });
        assert.equal(!noDone.ok && noDone.code, "invalid_input");
        assert.equal(!noDone.ok && noDone.field, "definitionOfDone");
        const noJustification = checkAction("in_progress", "complete", { definitionOfDone: "d" });
        assert.equal(!noJustification.ok && noJustification.code, "invalid_input");
        assert.equal(!noJustification.ok && noJustification.field, "justification");
    });

    it("refuses a cancel without justification", () => {
        for (const status of ["to_do", "in_progress", "blocked"] as const) {
            const result = checkAction(status, "cancel", { justification: "" });
            assert.equal(!result.ok && result.code, "invalid_input");
            assert.equal(!result.ok && result.field, "justification");
        }
    });

    it("reports a wrong status before a failed guard", () => {
        const result = checkAction("to_do", "block", {});
        assert.equal(!result.ok && result.code, "conflict");
    });
});

describe("checkEdit", () => {
    it("lists the editable fields", () => {
        assert.deepEqual([...EDITABLE_FIELDS], ["title", "description", "definitionOfDone"]);
    });

    it("allows editable fields on a job that is not Done", () => {
        for (const status of ["to_do", "in_progress", "blocked"] as const) {
            assert.equal(checkEdit(status, ["title", "description", "definitionOfDone"]).ok, true);
        }
    });

    it("refuses every edit on a Done job with conflict", () => {
        const result = checkEdit("done", ["title"]);
        assert.equal(!result.ok && result.code, "conflict");
    });

    it("refuses the first other field naming it", () => {
        const result = checkEdit("in_progress", ["title", "status", "number"]);
        assert.equal(!result.ok && result.code, "invalid_input");
        assert.equal(!result.ok && result.field, "status");
    });
});

describe("turn-end rule", () => {
    it("blocks for an empty definition of done", () => {
        for (const isReminderSpent of [false, true]) {
            assert.deepEqual(turnEndDecision({ definitionOfDone: "  ", isReminderSpent, isStopped: false }), {
                kind: "block",
                reason: "no definition of done",
            });
        }
    });

    it("reminds once, then blocks", () => {
        assert.deepEqual(turnEndDecision({ definitionOfDone: "d", isReminderSpent: false, isStopped: false }), {
            kind: "remind",
        });
        assert.deepEqual(turnEndDecision({ definitionOfDone: "d", isReminderSpent: true, isStopped: false }), {
            kind: "block",
            reason: "the lead stopped without completing or blocking",
        });
    });

    it("blocks as stopped by a team member whatever the definition of done and the reminder hold", () => {
        for (const definitionOfDone of ["d", "  "]) {
            for (const isReminderSpent of [false, true]) {
                assert.deepEqual(turnEndDecision({ definitionOfDone, isReminderSpent, isStopped: true }), {
                    kind: "block",
                    reason: "stopped by a team member",
                });
            }
        }
    });

    const modelError = { model: "faux/faux-1", message: "usage limit reached" };

    it("blocks with the pi agent error, its model and message, and sends no reminder, ac_008_10", () => {
        for (const definitionOfDone of ["d", "  "]) {
            for (const isReminderSpent of [false, true]) {
                assert.deepEqual(turnEndDecision({ definitionOfDone, isReminderSpent, isStopped: false, modelError }), {
                    kind: "block_for_model_error",
                    reason: "pi agent error on faux/faux-1: usage limit reached",
                });
            }
        }
    });

    it("keeps a team member's stop as the reason over a pi agent error, ac_008_12", () => {
        assert.deepEqual(
            turnEndDecision({ definitionOfDone: "d", isReminderSpent: false, isStopped: true, modelError }),
            { kind: "block", reason: "stopped by a team member" },
        );
    });

    it("derives request ids", () => {
        assert.equal(reminderRequestId("job-1", 2), "reminder:job-1:2");
        assert.equal(resumeRequestId("job-1", 3), "resume:job-1:3");
        assert.equal(rerunRequestId("job-1", 3), "rerun:job-1:3");
    });

    it("counts one per block and one per resume", () => {
        const status = (old: string, to: string) => ({ field: "status", old, new: to });
        assert.equal(blockResumeCount([]), 0);
        assert.equal(
            blockResumeCount([
                status("to_do", "in_progress"),
                status("in_progress", "blocked"),
                { field: "title", old: "blocked", new: "x" },
                status("blocked", "in_progress"),
                status("in_progress", "blocked"),
                status("blocked", "done"),
            ]),
            4,
        );
    });
});

describe("JOB_TOOL_NAMES", () => {
    it("names the ten tools", () => {
        assert.deepEqual(
            [...JOB_TOOL_NAMES],
            [
                "read_job",
                "update_job",
                "add_worklog",
                "create_job",
                "relate_jobs",
                "block_job",
                "complete_job",
                "mark_request",
                "set_category",
                "read_schedule_runs",
            ],
        );
    });
});

describe("changeKindOf", () => {
    it("returns blocked for a move to blocked from in progress or to do", () => {
        assert.equal(changeKindOf("in_progress", "blocked"), "blocked");
        assert.equal(changeKindOf("to_do", "blocked"), "blocked");
    });

    it("returns answered for a move from blocked to in progress", () => {
        assert.equal(changeKindOf("blocked", "in_progress"), "answered");
    });

    it("returns the resolution kind for a move to done", () => {
        assert.equal(changeKindOf("in_progress", "done", "completed"), "completed");
        assert.equal(changeKindOf("blocked", "done", "cancelled"), "cancelled");
    });

    it("returns undefined for a start", () => {
        assert.equal(changeKindOf("to_do", "in_progress"), undefined);
    });

    it("returns undefined for any other move", () => {
        assert.equal(changeKindOf("done", "in_progress"), undefined);
        assert.equal(changeKindOf("in_progress", "in_progress"), undefined);
        assert.equal(changeKindOf("in_progress", "to_do"), undefined);
        assert.equal(changeKindOf("blocked", "to_do"), undefined);
    });

    it("returns undefined for a move to done without a resolution", () => {
        assert.equal(changeKindOf("in_progress", "done"), undefined);
    });
});

describe("resumeRefusal", () => {
    const held = { line: "the mail to ana@example.org", then: "complete" } as const;

    it("refuses a job that is not Blocked with conflict before any other check, ac_1", () => {
        for (const status of ["to_do", "in_progress", "done"] as const) {
            const refusal = resumeRefusal({ status, hold: held, mailAccount: "work", text: "go" });
            assert.equal(refusal?.code, "conflict");
            assert.match(refusal?.reason ?? "", new RegExp(status));
        }
        assert.equal(resumeRefusal({ status: "to_do", mailAccount: "work" })?.code, "conflict");
    });

    it("refuses a mail account for a Blocked job that is not held with invalid_input, ac_2", () => {
        const refusal = resumeRefusal({ status: "blocked", mailAccount: "work" });
        assert.equal(refusal?.code, "invalid_input");
        assert.match(refusal?.reason ?? "", /mailAccount/);
        assert.equal(resumeRefusal({ status: "blocked", mailAccount: "work", text: "go" })?.code, "invalid_input");
    });

    it("refuses a held job without a mail account with conflict, naming the line, ac_3", () => {
        for (const text of [undefined, "go"]) {
            const refusal = resumeRefusal({ status: "blocked", hold: held, text });
            assert.equal(refusal?.code, "conflict");
            assert.ok(refusal?.reason.includes(held.line));
        }
    });

    it("refuses a text for a held job whose then is not resume with invalid_input, ac_4", () => {
        for (const then of ["complete", "block"] as const) {
            const refusal = resumeRefusal({
                status: "blocked",
                hold: { line: held.line, then },
                mailAccount: "work",
                text: "go",
            });
            assert.equal(refusal?.code, "invalid_input");
        }
    });

    it("accepts the calls that pass every check", () => {
        assert.equal(resumeRefusal({ status: "blocked" }), undefined);
        assert.equal(resumeRefusal({ status: "blocked", text: "go" }), undefined);
        for (const then of ["complete", "block", "resume"] as const) {
            const hold = { line: held.line, then };
            assert.equal(resumeRefusal({ status: "blocked", hold, mailAccount: "work" }), undefined);
        }
        const hold = { line: held.line, then: "resume" } as const;
        assert.equal(resumeRefusal({ status: "blocked", hold, mailAccount: "work", text: "go" }), undefined);
    });
});

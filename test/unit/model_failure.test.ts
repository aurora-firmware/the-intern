/**
 * What counts as a pi agent error (S-002 REQ-024): the failure of a finished generation or compaction, read from the
 * outcome pi-durable stores, with the model it is about and a message that is safe to show.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { modelFailureOf } from "../../src/host/model_failure.ts";

type Task = Parameters<typeof modelFailureOf>[0];
type Outcome = { status: string; error?: { message: string; detail?: { reason: string } }; result?: unknown };

const SEAT = "faux/seated";
const REQUESTED = "faux/requested";

const ended = (outcome: Outcome, kind = "pi.generation"): Task =>
    ({ id: 7, conversationId: 3, kind, state: { status: "terminal", outcome } }) as unknown as Task;
const failed = (reason: string, message: string, kind?: string): Task =>
    ended({ status: "failed", error: { message, detail: { reason } } }, kind);

describe("modelFailureOf", () => {
    it("gives a failed request the model of the request, not of a seat changed since, ac_024_1", () => {
        assert.deepEqual(modelFailureOf(failed("model_error", "usage limit"), SEAT, REQUESTED), {
            kind: "failed",
            model: REQUESTED,
            message: "usage limit",
        });
    });

    it("gives a run that failed at its compaction the seat's model", () => {
        assert.deepEqual(modelFailureOf(failed("model_error", "Compaction failed: refused"), SEAT), {
            kind: "failed",
            model: SEAT,
            message: "Compaction failed: refused",
        });
    });

    it("counts a compaction whose own request failed, with the seat's model, ac_024_7", () => {
        const task = failed("model_error", "Summarization failed: refused", "pi.compaction");
        assert.deepEqual(modelFailureOf(task, SEAT), {
            kind: "failed",
            model: SEAT,
            message: "Summarization failed: refused",
        });
        assert.equal(modelFailureOf(task, null), undefined);
    });

    it("gives an unknown model the name the run's text holds, whatever the seat names now, ac_008_11", () => {
        const task = failed("no_model", "Model gone/model-g is not available");
        for (const seat of [SEAT, null]) {
            assert.deepEqual(modelFailureOf(task, seat), {
                kind: "unknown",
                model: "gone/model-g",
                message: "Model gone/model-g is not available",
            });
        }
    });

    it("counts no run that had no model at all", () => {
        assert.equal(modelFailureOf(failed("no_model", "No model is configured"), null), undefined);
        assert.equal(modelFailureOf(failed("no_model", "No model is configured"), SEAT), undefined);
    });

    it("counts no other end, no live task and no other kind of task", () => {
        assert.equal(modelFailureOf(ended({ status: "completed", result: {} }), SEAT, REQUESTED), undefined);
        assert.equal(modelFailureOf(ended({ status: "aborted" }), SEAT, REQUESTED), undefined);
        assert.equal(modelFailureOf(ended({ status: "faulted", error: { message: "bug" } }), SEAT), undefined);
        assert.equal(modelFailureOf(failed("other", "text"), SEAT), undefined);
        assert.equal(modelFailureOf(failed("model_error", "text", "pi.tool"), SEAT), undefined);
        const live = { ...ended({ status: "failed" }), state: { status: "running" } } as unknown as Task;
        assert.equal(modelFailureOf(live, SEAT), undefined);
    });

    it("takes control sequences and credentials out of the message and keeps the rest, ac_024_2", () => {
        const raw = "bad\u001b[31mred\u001b[0m key sk-proj-abcdef1234567890 refused\nsecond line";
        const failure = modelFailureOf(failed("model_error", raw), SEAT, REQUESTED);
        assert.equal(failure?.message, "badred key [redacted] refused second line");
    });

    it("says so when the provider gave no message", () => {
        assert.equal(modelFailureOf(failed("model_error", ""), SEAT)?.message, "no error message");
    });
});

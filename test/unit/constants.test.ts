import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    DEFAULT_TIMINGS,
    INVOCATION_DEPTH_CAP,
    MAIL_CONNECTION_TIMEOUT_MS,
    MAX_SUBMISSION_WAIT_MS,
    PI_AGENT_READ_PERIOD_MS,
    STOP_BOUND_MS,
    WORKER_THREAD_COUNT,
} from "../../src/daemon/constants.ts";

describe("built-in daemon constants", () => {
    it("fixes the worker thread count at 32", () => {
        assert.equal(WORKER_THREAD_COUNT, 32);
    });

    it("fixes the invocation depth cap at 10", () => {
        assert.equal(INVOCATION_DEPTH_CAP, 10);
    });

    it("fixes the stop bound at 10 seconds", () => {
        assert.equal(STOP_BOUND_MS, 10_000);
    });

    it("fixes the reading period of the pi agent folder at 10 seconds", () => {
        assert.equal(PI_AGENT_READ_PERIOD_MS, 10_000);
    });

    it("fixes the mail clients' connection timeout at 30 seconds", () => {
        assert.equal(MAIL_CONNECTION_TIMEOUT_MS, 30_000);
    });

    it("starts the daemon with the built-in durations unless a test gives others", () => {
        assert.deepEqual(DEFAULT_TIMINGS, {
            piAgentReadPeriodMs: 10_000,
            stopBoundMs: 10_000,
            mailConnectionTimeoutMs: 30_000,
            signInIdleMs: 600_000,
            modelCheckTimeoutMs: 60_000,
        });
    });

    it("fixes the maximum submission wait at 5 minutes", () => {
        assert.equal(MAX_SUBMISSION_WAIT_MS, 300_000);
    });
});

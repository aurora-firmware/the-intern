import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pause, startTimer, until, within } from "../support/wait.ts";

/** Counts the timers a function leaves pending: the active handles of the process before and after. */
function activeTimers(): number {
    return process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
}

describe("until", () => {
    it("returns the truthy value its attempt answers, from a sync or an async attempt", async () => {
        assert.equal(await until("a sync value", () => "found"), "found");
        assert.deepEqual(await until("an async value", async () => ({ id: 7 })), { id: 7 });
    });

    it("tries again while the attempt answers a falsy value, then returns the value that ends the wait", async () => {
        let attempts = 0;

        const found = await until("the third attempt", () => (++attempts === 3 ? attempts : undefined));

        assert.equal(found, 3);
    });

    it("throws an error that names what it waited for when the time is up", async () => {
        await assert.rejects(
            until("the moon to rise", () => false, { timeoutMs: 30, pollMs: 5 }),
            (error: Error) => {
                assert.match(error.message, /waiting for the moon to rise/);
                assert.doesNotMatch(error.message, /last attempt threw/);
                return true;
            },
        );
    });

    it("builds the name from a function only when the time is up", async () => {
        let calls = 0;
        const what = () => `the state at call ${++calls}`;

        assert.equal(await until(what, () => "now"), "now");
        assert.equal(calls, 0);
        await assert.rejects(
            until(what, () => false, { timeoutMs: 20, pollMs: 5 }),
            /waiting for the state at call 1/,
        );
    });

    it("surfaces the last error its attempt threw, and keeps trying after an error", async () => {
        let attempts = 0;
        const flaky = await until("a flaky read", () => {
            if (++attempts < 3) throw new Error("not yet");
            return "read";
        });
        assert.equal(flaky, "read");

        await assert.rejects(
            until(
                "a broken read",
                () => {
                    throw new Error("disk on fire");
                },
                { timeoutMs: 30, pollMs: 5 },
            ),
            (error: Error) => {
                assert.match(error.message, /waiting for a broken read/);
                assert.match(error.message, /disk on fire/);
                assert.equal((error.cause as Error).message, "disk on fire");
                return true;
            },
        );
    });

    it("leaves no timer pending once it has answered or failed", async () => {
        const before = activeTimers();

        await until("an immediate value", () => true);
        await assert.rejects(until("nothing", () => false, { timeoutMs: 20, pollMs: 5 }));

        assert.equal(activeTimers(), before);
    });
});

describe("pause", () => {
    it("waits and answers, and refuses to run without a reason", async () => {
        await pause(5, "the test needs a moment that no event marks");

        assert.throws(() => pause(5, " "), /needs a reason/);
    });
});

describe("startTimer", () => {
    it("calls back after its time, and not after it is cancelled", async () => {
        let calls = 0;
        const cancelled = startTimer(() => calls++, 10);
        startTimer(() => calls++, 10);
        cancelled();

        await until("the timer to fire", () => calls === 1);
        await pause(30, "a cancelled timer leaves no event to wait for, so the test gives it time to fire wrongly");

        assert.equal(calls, 1);
    });
});

describe("within", () => {
    it("answers what the work answers, and leaves no timer pending", async () => {
        const before = activeTimers();

        assert.equal(await within(Promise.resolve("done"), 1_000, "quick work"), "done");

        assert.equal(activeTimers(), before);
    });

    it("rejects with the name of the work when it takes longer than the bound", async () => {
        await assert.rejects(within(new Promise(() => {}), 20, "stuck work"), /stuck work took longer than 20 ms/);
    });
});

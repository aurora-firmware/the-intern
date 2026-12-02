import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { type Fixture, loopUntilClosed } from "../support/listeners_feed_fixture.ts";

const HOUR_MS = 3_600_000;

/** A fixture whose every loop run takes an hour of clock time and closes the one subscription at run `closesAt`. */
function slowFixture(reads: unknown[][], closesAt: number): Fixture {
    let runs = 0;
    return {
        submitAndSettle: async () => {
            mock.timers.tick(HOUR_MS);
            if (++runs === closesAt) reads[0]?.push({ closed: "lagging" });
        },
    } as unknown as Fixture;
}

describe("loopUntilClosed", () => {
    afterEach(() => mock.timers.reset());

    it("runs the loop until the subscription closes however long each run takes", async () => {
        mock.timers.enable({ apis: ["Date"], now: 0 });
        const reads: unknown[][] = [[]];

        const runs = await loopUntilClosed(slowFixture(reads, 7), "observed", { reads, subscriptions: 1 });

        assert.equal(runs, 7);
    });

    it("fails once the bound on runs is spent while a subscription is still open", async () => {
        mock.timers.enable({ apis: ["Date"], now: 0 });
        const reads: unknown[][] = [[]];

        await assert.rejects(
            loopUntilClosed(slowFixture(reads, Number.POSITIVE_INFINITY), "observed", { reads, subscriptions: 1 }),
            /still open after \d+ runs of the loop/,
        );
    });
});

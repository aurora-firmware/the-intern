/**
 * The factor without `TEST_TIME_SCALE`. A wait is a safety net for a hang, not a measure of speed, so it is set high
 * and fixed. It isn't read from the load: the load when a test file loads describes the machine before the suite
 * loads it (B-071 recorded 1.15 at the start of a run and about 17 at its end).
 */
const DEFAULT_SCALE = 4;
/**
 * The largest `TEST_TIME_SCALE`: some tests send a scaled wait of up to 30 s to `submissions.wait`, which takes at
 * most 300 s (`MAX_SUBMISSION_WAIT_MS`).
 */
const MAX_SCALE = 10;

/**
 * How much longer than written the tests' waits and timeouts are. `TEST_TIME_SCALE` sets it (a number from 1 to 10);
 * without it, it is 4. `TEST_TIME_SCALE=1` keeps the written waits, so a hang shows sooner.
 */
export const TIME_SCALE = readScale();

/**
 * `ms` stretched by `TIME_SCALE`, for a wait or timeout that a slow machine must not fail. Never for a value sent to
 * the product, such as a `timeoutMs` above 30 s or a time the product must keep to.
 */
export function scaled(ms: number): number {
    return Math.round(ms * TIME_SCALE);
}

function readScale(): number {
    const configured = process.env.TEST_TIME_SCALE;
    if (configured === undefined || configured === "") return DEFAULT_SCALE;
    const value = Number(configured);
    if (!Number.isFinite(value) || value < 1 || value > MAX_SCALE) {
        throw new Error(`TEST_TIME_SCALE must be a number from 1 to ${MAX_SCALE}, not "${configured}"`);
    }
    return value;
}

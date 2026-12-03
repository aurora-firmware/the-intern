/**
 * The waits of a test, all in one place. A test waits for a state the product exposes with `until`, and for a fixed
 * length of time only with `pause`, which says why no state or event can be waited for. Lint rejects `setTimeout` in
 * a test file (`biome.json`), so a new wait starts here.
 */
import { scaled } from "./time_scale.ts";

export { within } from "./cleanup.ts";

/** How often `until` tries again when the caller gives no `pollMs`. Not scaled: a poll is cheap and the wait is not. */
export const DEFAULT_POLL_MS = 10;

export type UntilOptions = {
    /**
     * How long to keep trying, in milliseconds, as the test runs: the caller scales a written constant itself with
     * `scaled(ms)`, as for every other wait. Without it, `scaled(10_000)`.
     */
    timeoutMs?: number;
    /** The pause between two attempts. Without it, `DEFAULT_POLL_MS`. */
    pollMs?: number;
};

/** What `until` returns: the value `attempt` produced, which was truthy, so without the values that end a wait. */
export type Found<T> = Exclude<T, false | 0 | 0n | "" | null | undefined>;

/** Waits for a time with no state to poll, so the one place a test sleeps. Not exported: `pause` is the way in. */
function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Calls `attempt` until it answers a truthy value, and returns that value, so one helper serves a wait for a
 * condition (`attempt` answers a boolean) and a wait for a value (it answers the value or `undefined`). `attempt` may
 * be async. An `attempt` that throws is tried again, so a wait can start before the thing it reads exists; when the
 * time is up, the error names `what` and carries the last error `attempt` threw, if it threw one. `what` may be a
 * function, which is called only then, so that the message can show the state the wait ended in, such as the output
 * a child process had written.
 */
export async function until<T>(
    what: string | (() => string),
    attempt: () => T | Promise<T>,
    options: UntilOptions = {},
): Promise<Found<T>> {
    const timeoutMs = options.timeoutMs ?? scaled(10_000);
    const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    let hasFailed = false;
    for (;;) {
        try {
            const found = await attempt();
            if (found) return found as Found<T>;
            hasFailed = false;
        } catch (error) {
            lastError = error;
            hasFailed = true;
        }
        if (Date.now() >= deadline) {
            const reason = hasFailed ? `; the last attempt threw: ${describeError(lastError)}` : "";
            const name = typeof what === "function" ? what() : what;
            throw new Error(`timed out after ${timeoutMs} ms waiting for ${name}${reason}`, {
                cause: hasFailed ? lastError : undefined,
            });
        }
        await sleep(pollMs);
    }
}

/**
 * A fixed wait, the only one a test may write. `why` says what the product doesn't expose, such as an event that
 * would end the wait or a state that could be polled, so that the next reader can see why `until` doesn't do. Scale
 * `ms` with `scaled(ms)` as for any wait, unless the length is itself what the test sets up.
 */
export function pause(ms: number, why: string): Promise<void> {
    if (why.trim() === "") throw new Error("pause needs a reason: say what the product doesn't expose");
    return sleep(ms);
}

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

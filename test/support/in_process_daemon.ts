/**
 * `runDaemon` for tests: the daemon runs in the test process and is stopped when the test that started it ends, or the
 * file when started outside a test (`cleanup.ts`). A test that stops it itself first is fine: a second stop waits for
 * the first.
 */
import { STOP_BOUND_MS } from "../../src/daemon/constants.ts";
import { type DaemonOptions, type RunningDaemon, runDaemon } from "../../src/daemon/daemon.ts";
import { deferCleanup } from "./cleanup.ts";
import { scaled } from "./time_scale.ts";
import { within } from "./wait.ts";

/**
 * The daemon bounds its own stop at `STOP_BOUND_MS`; this bound only catches a stop that hangs past it, as one can when
 * a test replaces the daemon's bound timer.
 */
const CLEANUP_STOP_BOUND_MS = scaled(STOP_BOUND_MS);

export function runTestDaemon(options: DaemonOptions): RunningDaemon {
    const daemon = runDaemon(options);
    deferCleanup(() => stopTestDaemon(daemon));
    return daemon;
}

/** Stops the daemon, as a restart does, and fails if the stop hangs past the daemon's own bound. */
export async function stopTestDaemon(daemon: RunningDaemon): Promise<void> {
    await within(daemon.stop(), CLEANUP_STOP_BOUND_MS, "the in-process daemon's stop");
}

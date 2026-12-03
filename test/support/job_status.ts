import { scaled } from "./time_scale.ts";
import { until } from "./wait.ts";
/** How long a job may take to reach a status before a test treats it as stuck. */
export const JOB_STATUS_DEADLINE_MS = scaled(30_000);

/**
 * Polls a job's status until it equals `status`, and rejects at the deadline naming the status last seen. A new job
 * starts on the admission grant, after its prompt parts are read, so a test that acts on a new job waits for
 * `in_progress` first.
 */
export async function waitForJobStatus(
    statusOf: () => Promise<string | undefined>,
    status: string,
    deadlineMs: number = JOB_STATUS_DEADLINE_MS,
): Promise<void> {
    let seen: string | undefined;
    await until(
        () => `the job to reach ${status}; last status ${seen}`,
        async () => {
            seen = await statusOf();
            if (seen === status) return true;
            return undefined;
        },
        { timeoutMs: deadlineMs },
    );
}

/**
 * A model request that fails is logged to standard error: one ERROR line per failed generation, with its conversation,
 * its job when it has one, the model and the provider's message. A job blocks at its lead's first failed run (S-004
 * REQ-008), so each run of the lead gives one line.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RERUNS_BY_ITSELF } from "../../src/jobs/job_actions.ts";
import {
    CONTROL_ERROR_MESSAGE,
    type DaemonProcess,
    type FakeScript,
    MODEL_ERROR_MESSAGE,
    startDaemon,
} from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { waitForJobStatus } from "../support/job_status.ts";
import { jobOf } from "../support/jobs_crash_support.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(90_000);

async function boot(env: HermeticEnv, script: FakeScript): Promise<DaemonProcess> {
    const daemon = startDaemon({ hermetic: env, script, turnEndRule: true });
    await daemon.ready;
    return daemon;
}

async function deskOf(daemon: DaemonProcess): Promise<string> {
    return ((await daemon.invoke("desk.get", {})) as { conversationId: string }).conversationId;
}

const submit = (daemon: DaemonProcess, conversationId: string) =>
    daemon.invoke("conversations.submit", { conversationId, content: "hello", requestId: "r1" });

/** The log lines about failed model requests, once there are `count` of them. */
async function failureLines(daemon: DaemonProcess, count: number): Promise<string[]> {
    return until(
        () => `${count} lines about a failed model request in ${daemon.stderr()}`,
        async () => {
            const lines = daemon
                .stderr()
                .split("\n")
                .filter((line) => line.includes("model request failed"));
            return lines.length >= count ? lines : undefined;
        },
        { timeoutMs: WAIT_MS },
    );
}

const assertLine = (line: string, conversationId: string) => {
    assert.match(line, / ERROR model request failed /);
    assert.ok(line.includes(` conversation=${conversationId} `), line);
    assert.ok(line.includes(" model=faux/faux-1 "), line);
    assert.ok(line.includes(`error=${JSON.stringify(MODEL_ERROR_MESSAGE)}`), line);
};

describe("a model request that fails", () => {
    it("is logged once for the front desk, with no job", { timeout: TEST_TIMEOUT_MS }, async () => {
        const daemon = await boot(await createHermeticEnv(), "model-error");
        const desk = await deskOf(daemon);

        await submit(daemon, desk);

        const lines = await failureLines(daemon, 1);
        assert.equal(lines.length, 1, daemon.stderr());
        assertLine(lines[0] ?? "", desk);
        assert.ok(!lines[0]?.includes(" job="), lines[0]);
    });

    it("is logged without the control characters of the provider's message", { timeout: TEST_TIMEOUT_MS }, async () => {
        const daemon = await boot(await createHermeticEnv(), "model-error-controls");

        await submit(daemon, await deskOf(daemon));

        const [line] = await failureLines(daemon, 1);
        assert.ok(CONTROL_ERROR_MESSAGE.includes("\u009b"));
        assert.ok(line?.endsWith(' error="badred 2J on second line"'), JSON.stringify(line));
    });

    it("is logged with the job for each failed run of its lead, and each blocks the job with the error", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const daemon = await boot(await createHermeticEnv(), "model-error");

        const statusOf = (id: string) => async () => (await jobOf(daemon, id)).status;
        const { id, number } = (await daemon.invoke("jobs.create", { text: "look into it" })) as {
            id: string;
            number: string;
        };
        await waitForJobStatus(statusOf(id), "blocked");
        await daemon.invoke("jobs.update", { job: number, definitionOfDone: "the report is filed" });
        await daemon.invoke("jobs.resume", { job: number });

        // The first run, then the resumed run: no reminder starts another.
        const lines = await failureLines(daemon, 2);
        await waitForJobStatus(statusOf(id), "blocked");
        const job = await jobOf(daemon, id);
        assert.equal(job.blockedReason, `pi agent error on faux/faux-1: ${MODEL_ERROR_MESSAGE} ${RERUNS_BY_ITSELF}`);
        assert.equal(lines.length, 2, daemon.stderr());
        for (const line of lines) {
            assertLine(line, job.leadConversation ?? "");
            assert.ok(line.includes(` job=${number} `), line);
        }
    });

    it("is logged for a run the daemon resumes at startup", { timeout: TEST_TIMEOUT_MS }, async () => {
        const env = await createHermeticEnv();
        const first = await boot(env, "gated");
        const desk = await deskOf(first);
        await submit(first, desk);
        await until(
            "the front desk to run",
            async () => {
                const { status } = (await first.invoke("conversations.get", { conversationId: desk })) as {
                    status: string;
                };
                return status === "running";
            },
            { timeoutMs: WAIT_MS },
        );
        first.kill9();
        await first.exited;

        const second = await boot(env, "model-error");

        const lines = await failureLines(second, 1);
        assertLine(lines[0] ?? "", desk);
    });
});

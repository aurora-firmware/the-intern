/**
 * The restart after an abort that named the lead of a Blocked job (S-001 AC-014.2; S-004 REQ-018 rule 2): the lead is
 * still parked for an answer, so the next start repairs nothing for the job.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const POLL_INTERVAL_MS = 50;
const WAIT_BOUND_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(90_000);
const HISTORY_LIMIT = 200;
const BLOCK_TEXT = "block me";

function start(env: HermeticEnv): DaemonProcess {
    const daemon = startDaemon({ hermetic: env, script: "block-with-reason" });
    return daemon;
}

const statusOf = async (daemon: DaemonProcess, conversationId: string) =>
    ((await daemon.invoke("conversations.get", { conversationId })) as { status: string }).status;

it("writes no repair history entry at the next start after an abort named the Blocked job's lead", {
    timeout: TEST_TIMEOUT_MS,
}, async () => {
    const env = await createHermeticEnv();
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }),
    );
    const first = start(env);
    await first.ready;
    const job = (await first.invoke("jobs.create", { text: BLOCK_TEXT })) as { id: string; leadConversation: string };
    await until("the lead to park", async () => (await statusOf(first, job.leadConversation)) === "parked", {
        timeoutMs: WAIT_BOUND_MS,
        pollMs: POLL_INTERVAL_MS,
    });

    await first.invoke("conversations.abort", { conversationId: job.leadConversation });
    first.kill9();
    await first.exited;
    const second = start(env);
    await second.ready;

    assert.equal(await statusOf(second, job.leadConversation), "parked");
    const history = (await second.invoke("jobs.history.list", { job: job.id, limit: HISTORY_LIMIT })) as {
        entries: { field: string }[];
    };
    assert.deepEqual(
        history.entries.filter((entry) => entry.field === "repair"),
        [],
    );
});

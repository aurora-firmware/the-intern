import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_BOUND_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(90_000);
const ENTRIES_LIMIT = 200;

type Entry = { kind: string };

async function startFailingSummaryDaemon(): Promise<DaemonProcess> {
    const env = await createHermeticEnv();
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }),
    );
    const daemon = startDaemon({ hermetic: env, script: "long-output-failing-summary" });
    await daemon.ready;
    return daemon;
}

describe("a compaction that fails", () => {
    it("is logged to standard error with its conversation and the failure text", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const daemon = await startFailingSummaryDaemon();
        const job = (await daemon.invoke("jobs.create", { text: "make output" })) as { leadConversation: string };
        const conversationId = job.leadConversation;
        const entryKinds = async (): Promise<string[]> => {
            const { entries } = (await daemon.invoke("conversations.entries", {
                conversationId,
                limit: ENTRIES_LIMIT,
            })) as { entries: Entry[] };
            return entries.map((entry) => entry.kind);
        };
        await until("the 1 MiB tool result", async () => (await entryKinds()).includes("pi.tool-result"), {
            timeoutMs: WAIT_BOUND_MS,
        });
        // The first run ends at its failed compaction and the turn-end rule blocks the job, which parks the lead. The
        // second input goes to the parked lead, so it is not queued behind the first run.
        await until(
            "the lead to be parked",
            async () => {
                const { status } = (await daemon.invoke("conversations.get", { conversationId })) as { status: string };
                return status === "parked";
            },
            { timeoutMs: WAIT_BOUND_MS },
        );

        await daemon.invoke("conversations.submit", { conversationId, content: "second", requestId: "r2" });

        await until(
            "the second input to settle unanswered",
            async () => {
                try {
                    const state = (await daemon.invoke("test.submissionState", {
                        conversationId,
                        requestId: "r2",
                    })) as {
                        state: string;
                    };
                    return state.state === "unanswered";
                } catch {
                    return false;
                }
            },
            { timeoutMs: WAIT_BOUND_MS },
        );
        await until("an ERROR line on standard error", async () => daemon.stderr().includes("ERROR"), {
            timeoutMs: WAIT_BOUND_MS,
        });
        const errorLine =
            daemon
                .stderr()
                .split("\n")
                .find((line) => line.includes("ERROR")) ?? "";
        assert.match(errorLine, /compaction failed/);
        assert.match(errorLine, /Summarization attempted to call a tool/);
        assert.ok(
            errorLine.includes(`conversation=${conversationId} `),
            `the line names the conversation: ${errorLine}`,
        );
    });
});

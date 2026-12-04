import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { pause, until } from "../support/wait.ts";

const WAIT_BOUND_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(90_000);
const ENTRIES_LIMIT = 200;
// The fake model holds the summary answer back, so the second input arrives while the run is inside its compaction.
const INSIDE_COMPACTION_MS = 800;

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

describe("an input queued while a run ends at a failed compaction", () => {
    it("is taken by a run and settles unanswered", { timeout: TEST_TIMEOUT_MS }, async () => {
        const daemon = await startFailingSummaryDaemon();
        const job = (await daemon.invoke("jobs.create", { text: "make output" })) as { leadConversation: string };
        const conversationId = job.leadConversation;
        await until(
            "the 1 MiB tool result",
            async () => {
                const { entries } = (await daemon.invoke("conversations.entries", {
                    conversationId,
                    limit: ENTRIES_LIMIT,
                })) as { entries: Entry[] };
                return entries.some((entry) => entry.kind === "pi.tool-result");
            },
            { timeoutMs: WAIT_BOUND_MS },
        );
        await pause(
            INSIDE_COMPACTION_MS,
            "the daemon shows no event for the point inside a compaction where the next input arrives",
        );

        await daemon.invoke("conversations.submit", { conversationId, content: "second", requestId: "r2" });

        await until(
            "the queued input to settle unanswered",
            async () => {
                const state = (await daemon.invoke("test.submissionState", { conversationId, requestId: "r2" })) as {
                    state: string;
                };
                return state.state === "unanswered";
            },
            { timeoutMs: WAIT_BOUND_MS },
        );
    });
});

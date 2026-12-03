import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hasQueuedInput } from "../../src/host/conversation_control.ts";
import { readConversationMeta } from "../../src/host/seating.ts";
import { cancelJob } from "../../src/jobs/job_actions.ts";
import { assertNoSummaryPlaced, start } from "../support/compaction_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

describe("a compaction running when the job becomes Done", () => {
    it("is aborted when the lead completes the job, which still records the tool's success and ends the run", async () => {
        const rig = await start([
            { name: "update_job", args: { definitionOfDone: "the work is stopped" } },
            { name: "complete_job", args: { answer: "The work is done.", justification: "stopped" } },
        ]);
        const job = await rig.createJob();
        await until("the job to be Done", async () => (await rig.status(job.id)) === "done", {
            timeoutMs: scaled(20_000),
        });
        // The lead is closed and takes no input after its run, so a further model request could only come within it.
        await until("the lead's run to end", () => rig.isIdle(job.leadConversation), { timeoutMs: scaled(20_000) });
        await until("the compaction's model request to be aborted", () => rig.summary.isAborted, {
            timeoutMs: scaled(20_000),
        });

        assert.equal(rig.summary.requests, 1, "the compaction was running");
        assert.ok((await rig.lines(job.leadConversation)).includes("tool complete_job returned"));
        assert.equal(rig.turns.count, 2, "no model request follows the complete call");
        await assertNoSummaryPlaced(rig, job.leadConversation);
    });

    it("is aborted when a team member cancels the job", async () => {
        const rig = await start([
            { name: "update_job", args: { definitionOfDone: "the work is stopped" } },
            { name: "block_job", args: { reason: "which build is failing?" } },
        ]);
        const job = await rig.createJob();
        await until("the job to be Blocked", async () => (await rig.status(job.id)) === "blocked", {
            timeoutMs: scaled(20_000),
        });
        assert.equal(rig.summary.requests, 1, "the compaction is running");
        const turnsBefore = rig.turns.count;

        await cancelJob(rig.deps, job.id, "no longer needed", { kind: "team_member", wayIn: "web interface" });
        await until("the compaction's model request to be aborted", () => rig.summary.isAborted, {
            timeoutMs: scaled(20_000),
        });
        // A model turn would need a run, and the lead has none left and nothing queued that could start one.
        await until(
            "the lead to be idle with nothing queued",
            async () =>
                (await rig.isIdle(job.leadConversation)) && !(await hasQueuedInput(rig.ctx.host, job.leadConversation)),
            { timeoutMs: scaled(20_000) },
        );

        assert.equal((await readConversationMeta(rig.ctx.host, job.leadConversation))?.closed, true);
        assert.equal(rig.turns.count, turnsBefore, "no further model turn");
        await assertNoSummaryPlaced(rig, job.leadConversation);
    });
});

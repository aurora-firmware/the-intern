/**
 * Input to the lead of a held job (S-001 REQ-020, S-004 REQ-006, S-009 REQ-003): a team member's `conversations.submit`
 * in any busy mode is refused `conflict` naming the hold's line, and a component's `conversations.steer` is refused
 * with `JobHeldError`; neither adds anything to the lead's transcript. A Blocked job that isn't held takes the input and
 * resumes. A test component's status-change hook holds the completion, as the mail component does for a removed account.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { JobHeldError } from "../../src/host/job_section.ts";
import { readConversationMeta } from "../../src/host/seating.ts";
import { ServiceError } from "../../src/service/operations.ts";
import { scaled } from "../support/time_scale.ts";
import { call, setDefinitionOfDone, start } from "../support/turn_end_fixture.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const LINE = "The mail account was removed: name another one.";
const REASON = "which build is failing?";
const BUSY_MODES = ["followUp", "steer", "reject"] as const;

type Started = Awaited<ReturnType<typeof start>>;

/** A job whose lead completes it while a hook holds the completion: Blocked with a hold, the lead parked for an answer. */
async function startHeld() {
    const started = await start(
        { "hold me": [setDefinitionOfDone, call("complete_job", { answer: "done", justification: "all done" })] },
        { turnEndRule: false },
    );
    started.ctx.jobStore.onStatusChange(async (change) =>
        change.action === "complete" ? { hold: { line: LINE } } : undefined,
    );
    const job = await started.createJob("hold me");
    await parkedBlocked(started, job);
    return { started, job };
}

async function parkedBlocked(started: Started, job: { id: string; leadConversation: string }) {
    await until("the job to be Blocked", async () => (await started.status(job.id)) === "blocked", {
        timeoutMs: WAIT_MS,
    });
    await until(
        "the lead to park for an answer",
        async () => (await readConversationMeta(started.ctx.host, job.leadConversation))?.parked != null,
        { timeoutMs: WAIT_MS },
    );
}

const entryCount = async (started: Started, leadId: string) =>
    (await started.ctx.host.readEntries(leadId, { limit: 500 })).entries.length;

describe("input to the lead of a held job", () => {
    for (const busyMode of BUSY_MODES) {
        it(`refuses a team member's submit in ${busyMode} mode conflict, naming the line, ac_1`, async () => {
            const { started, job } = await startHeld();
            const before = await entryCount(started, job.leadConversation);

            const refused = await started
                .invoke("conversations.submit", {
                    conversationId: job.leadConversation,
                    content: "carry on",
                    requestId: `held-${busyMode}`,
                    busyMode,
                })
                .then(
                    () => undefined,
                    (error: unknown) => error,
                );

            assert.ok(refused instanceof ServiceError, `expected ServiceError, got ${String(refused)}`);
            assert.equal(refused.code, "conflict");
            assert.ok(refused.message.includes(LINE), refused.message);
            assert.equal(await entryCount(started, job.leadConversation), before);
            const stored = await started.ctx.jobStore.getJob(job.id);
            assert.equal(stored.status, "blocked");
            assert.ok(stored.hold !== undefined);
            assert.equal(stored.hold.line, LINE);
        });
    }

    it("refuses a component's conversations.steer with JobHeldError and adds nothing to the transcript, ac_2", async () => {
        const { started, job } = await startHeld();
        const before = await entryCount(started, job.leadConversation);

        const refused = await started.ctx.conversations
            .steer(job.leadConversation, {
                content: "carry on",
                mode: "followUp",
                actor: { kind: "team_member", wayIn: "web interface" },
                requestId: "held-steer",
            })
            .then(
                () => undefined,
                (error: unknown) => error,
            );

        assert.ok(refused instanceof JobHeldError, `expected JobHeldError, got ${String(refused)}`);
        assert.equal(refused.line, LINE);
        assert.equal(await entryCount(started, job.leadConversation), before);
    });

    it("delivers a submit to the lead of a Blocked job that isn't held and resumes the job, ac_3", async () => {
        const started = await start({ "block me": [call("block_job", { reason: REASON })] }, { turnEndRule: false });
        started.ctx.jobStore.onStatusChange(async (change) =>
            change.action === "complete" ? { hold: { line: LINE } } : undefined,
        );
        const job = await started.createJob("block me");
        await parkedBlocked(started, job);
        assert.equal((await started.ctx.jobStore.getJob(job.id)).hold, undefined);

        await started.invoke("conversations.submit", {
            conversationId: job.leadConversation,
            content: "the nightly build on ci-2",
            requestId: "unheld-answer",
            busyMode: "followUp",
        });

        await until("the job to resume", async () => (await started.status(job.id)) === "in_progress", {
            timeoutMs: WAIT_MS,
        });
    });
});

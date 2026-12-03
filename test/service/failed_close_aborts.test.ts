import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { hasQueuedInput, submissionIdFor, submissionState, submitInput } from "../../src/host/conversation_control.ts";
import { toConversationId } from "../../src/host/conversation_id.ts";
import { internalHarness } from "../../src/host/harness_host.ts";
import { createInvokedConversations } from "../../src/host/invocation.ts";
import { ConversationClosedError } from "../../src/host/job_section.ts";
import { readConversationMeta } from "../../src/host/seating.ts";
import { cancelJob, completeJob } from "../../src/jobs/job_actions.ts";
import { leadStartRequestId } from "../../src/service/job_operations.ts";
import { injectCloseFailures } from "../support/close_failure.ts";
import { assertNoSummaryPlaced, HELD_AGENT_PROMPT, HOLD_STEP, type Rig, start } from "../support/compaction_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const author = { kind: "team_member", wayIn: "web interface" } as const;

/** A Blocked job whose lead has a running compaction, and an idle invoked conversation of the job. */
async function blockedJobWithChild() {
    const rig = await start([
        { name: "update_job", args: { definitionOfDone: "the work is stopped" } },
        { name: "block_job", args: { reason: "which build is failing?" } },
    ]);
    const job = await rig.createJob();
    await until("the job to be Blocked", async () => (await rig.status(job.id)) === "blocked", {
        timeoutMs: scaled(20_000),
    });
    await until("the compaction to run", () => rig.summary.requests === 1, { timeoutMs: scaled(20_000) });
    const [child] = await createInvokedConversations(rig.ctx.host, {
        invokingId: job.leadConversation,
        callId: "call-1",
        agents: [{ seat: rig.seat(), contextMode: "clean", jobPrompt: "work" }],
        actor: author,
    });
    await until("the invoked conversation to be idle", () => rig.isIdle(child as string), {
        timeoutMs: scaled(20_000),
    });
    // The lead answers the invoked conversation's report in a third model turn. A complete made before that turn would
    // be no lead's own complete, which ends the lead's run at the call, and the turn would start a second compaction.
    const answers = async () => (await rig.kinds(job.leadConversation)).filter((kind) => kind === "pi.assistant");
    await until("the lead's answer to the report", async () => (await answers()).length === 3, {
        timeoutMs: scaled(20_000),
    });
    return { rig, job, lead: job.leadConversation, child: child as string };
}

const isClosed = async (rig: Rig, id: string): Promise<boolean> =>
    (await readConversationMeta(rig.ctx.host, id))?.closed === true;

/**
 * Waits until none of the conversations has a run or input queued. A conversation makes no further model turn after
 * that: a closed one takes no input, and nothing else here sends any. A background compaction may still run.
 */
async function untilQuiet(rig: Rig, ids: string[]): Promise<void> {
    const harness = internalHarness(rig.ctx.host);
    for (const id of ids) {
        await until(
            `${id} to have no run and nothing queued`,
            async () =>
                (await harness.snapshot(LiveDoc, toConversationId(id), BACKGROUND_CONTEXT))?.run === undefined &&
                !(await hasQueuedInput(rig.ctx.host, id)),
            { timeoutMs: scaled(20_000) },
        );
    }
}

const untilLogged = (rig: Rig, pattern: RegExp) =>
    until(`a log line matching ${pattern}`, () => pattern.test(rig.logs.join("")), { timeoutMs: scaled(20_000) });

const untilAborted = (log: { aborts: string[] }, ids: string[]) =>
    until(`the aborts of ${ids.join(", ")}`, () => ids.every((id) => log.aborts.includes(id)), {
        timeoutMs: scaled(20_000),
    });

const teamActions = [
    ["jobs.cancel", (rig: Rig, jobId: string) => cancelJob(rig.deps, jobId, "stop", author)],
    ["jobs.complete", (rig: Rig, jobId: string) => completeJob(rig.deps, jobId, "stop", author)],
] as const;

for (const [name, act] of teamActions) {
    describe(`a team member's ${name} that fails while closing the job`, () => {
        it("aborts every conversation of the job and fails when a closed mark after the lead's is rejected", async () => {
            const { rig, job, lead, child } = await blockedJobWithChild();
            const log = injectCloseFailures(rig.ctx.host, { failMark: 2 });

            await assert.rejects(act(rig, job.id), { message: "injected mark failure" });
            await untilAborted(log, [lead, child]);

            assert.equal(await rig.status(job.id), "done");
        });

        it("stops the compaction of a conversation whose closed mark landed", async () => {
            const { rig, job, lead } = await blockedJobWithChild();
            injectCloseFailures(rig.ctx.host, { failMark: 2 });

            await assert.rejects(act(rig, job.id), { message: "injected mark failure" });
            await until("the compaction's model request to be aborted", () => rig.summary.isAborted, {
                timeoutMs: scaled(20_000),
            });

            assert.equal(await isClosed(rig, lead), true);
            await assertNoSummaryPlaced(rig, lead);
        });

        it("still aborts the others when a compaction's stop is rejected", async () => {
            const { rig, job, child } = await blockedJobWithChild();
            const log = injectCloseFailures(rig.ctx.host, { failMark: 2, failCompactionAbort: true });

            await assert.rejects(act(rig, job.id), { message: "injected mark failure" });

            await untilAborted(log, [child]);
            await untilLogged(rig, /could not abort a conversation.*injected compaction abort failure/);
        });

        it("fails with the first error when the job's conversations can't be listed for the aborts", async () => {
            const { rig, job } = await blockedJobWithChild();
            injectCloseFailures(rig.ctx.host, { failMark: 1, failListingFrom: 2 });

            await assert.rejects(act(rig, job.id), { message: "injected mark failure" });

            assert.equal(await rig.status(job.id), "done");
        });
    });
}

const abortedSettlement = { state: "unanswered", reason: "aborted" };

/**
 * Waits until each running invoked agent's model request is aborted and the agent stopped running. The aborts follow
 * the job's listing, which puts the lead first, so the lead's abort, if any, has been attempted by then.
 */
async function untilInvokedAgentsStopped(rig: Rig, children: string[]): Promise<void> {
    await until("each running invoked agent's model request to be aborted", () => rig.heldAgents.aborted === 2, {
        timeoutMs: scaled(20_000),
    });
    for (const child of children)
        await until(`${child} to stop running`, () => rig.isIdle(child), { timeoutMs: scaled(20_000) });
}

/** A running lead and two running invoked agents, each with its model request held, and a follow-up queued. */
async function runningJobWithQueuedFollowUp() {
    const rig = await start([
        { name: "update_job", args: { definitionOfDone: "the work is stopped" } },
        { name: HOLD_STEP, args: {} },
    ]);
    const job = await rig.createJob();
    const lead = job.leadConversation;
    await until("the lead's held turn", () => rig.turns.count === 2 && rig.summary.requests === 1, {
        timeoutMs: scaled(20_000),
    });
    const children = (await createInvokedConversations(rig.ctx.host, {
        invokingId: lead,
        callId: "call-1",
        agents: [
            { seat: rig.seat(), contextMode: "clean", jobPrompt: HELD_AGENT_PROMPT },
            { seat: rig.seat(), contextMode: "clean", jobPrompt: HELD_AGENT_PROMPT },
        ],
        actor: author,
    })) as string[];
    await until("both invoked agents to be running", () => rig.heldAgents.requests === 2, {
        timeoutMs: scaled(20_000),
    });
    const followUp = await submitInput(rig.ctx.host, lead, {
        content: "one more thing",
        requestId: "late-1",
        busyMode: "followUp",
    });
    const runInput = await submissionIdFor(rig.ctx.host, lead, leadStartRequestId(job.id));
    assert.ok(runInput, "the lead's run input exists");
    return { rig, job, lead, children, followUp: followUp.submissionId, runInput };
}

for (const [name, act] of teamActions) {
    describe(`a team member's ${name} of a running lead that fails while closing the job`, () => {
        it("aborts the lead and the invoked conversations, settles its input aborted and refuses input when the lead's mark is rejected", async () => {
            const { rig, job, lead, children, followUp, runInput } = await runningJobWithQueuedFollowUp();
            injectCloseFailures(rig.ctx.host, { failMark: 1 });

            await assert.rejects(act(rig, job.id), { message: "injected mark failure" });
            await untilLogged(rig, /could not finish closing the job.*injected mark failure/);
            await until("the lead's model request to be aborted", () => rig.hold.isAborted, {
                timeoutMs: scaled(20_000),
            });
            await untilInvokedAgentsStopped(rig, children);
            await untilQuiet(rig, [lead, ...children]);

            assert.equal(await rig.status(job.id), "done");
            assert.deepEqual(await submissionState(rig.ctx.host, followUp), abortedSettlement);
            assert.deepEqual(await submissionState(rig.ctx.host, runInput), abortedSettlement);
            assert.equal(rig.turns.count, 2, "the model gets no further request from the lead");
            assert.equal(rig.heldAgents.requests, 2, "the model gets no further request from the invoked agents");
            assert.equal(await isClosed(rig, lead), false, "the lead lists with a status other than closed");
            await assert.rejects(
                submitInput(rig.ctx.host, lead, { content: "hi", requestId: "late-2", busyMode: "followUp" }),
                ConversationClosedError,
            );
        });

        it("aborts the others and leaves running the conversation whose abort is rejected, with every mark landed", async () => {
            const { rig, job, lead, children } = await runningJobWithQueuedFollowUp();
            injectCloseFailures(rig.ctx.host, { failAbortOf: lead });

            await assert.rejects(act(rig, job.id), { message: "injected abort failure" });
            await untilLogged(rig, /could not abort a conversation.*injected abort failure/);
            await untilInvokedAgentsStopped(rig, children);

            assert.equal(await rig.status(job.id), "done");
            assert.equal(rig.hold.isAborted, false, "the lead whose abort failed keeps running");
            assert.equal(await isClosed(rig, lead), true);
        });

        it("aborts the others and leaves running the conversation whose abort is rejected, after the lead's mark failed", async () => {
            const { rig, job, lead, children } = await runningJobWithQueuedFollowUp();
            injectCloseFailures(rig.ctx.host, { failMark: 1, failAbortOf: lead });

            await assert.rejects(act(rig, job.id), { message: "injected mark failure" });
            await untilLogged(rig, /could not finish closing the job.*injected mark failure/);
            await untilLogged(rig, /could not abort a conversation.*injected abort failure/);
            await untilInvokedAgentsStopped(rig, children);

            assert.equal(await rig.status(job.id), "done");
            assert.equal(rig.hold.isAborted, false, "the lead whose abort failed keeps running");
            assert.equal(await isClosed(rig, lead), false);
        });
    });
}

const countOf = (items: string[], item: string): number => items.filter((other) => other === item).length;

for (const [name, act] of teamActions) {
    describe(`a team member's ${name} with a stop that is rejected once`, () => {
        it("doesn't attempt a rejected abort again, and the conversation keeps running", async () => {
            const { rig, job, lead, children } = await runningJobWithQueuedFollowUp();
            const log = injectCloseFailures(rig.ctx.host, { failFirstAbortOf: lead });

            await assert.rejects(act(rig, job.id), { message: "injected abort failure" });
            await untilLogged(rig, /could not abort a conversation.*injected abort failure/);
            await untilInvokedAgentsStopped(rig, children);

            assert.equal(await rig.status(job.id), "done");
            assert.equal(countOf(log.aborts, lead), 1, "one attempt on the rejected conversation");
            assert.equal(rig.hold.isAborted, false, "the lead whose abort failed keeps running");
        });

        it("doesn't attempt a rejected compaction stop again, and still aborts the conversations", async () => {
            const { rig, job, lead, child } = await blockedJobWithChild();
            const log = injectCloseFailures(rig.ctx.host, { failFirstCompactionAbort: true });

            await assert.rejects(act(rig, job.id), { message: "injected compaction abort failure" });
            await untilLogged(rig, /could not abort a conversation.*injected compaction abort failure/);
            // The compactions are stopped before the conversations are aborted, so a second stop would come first.
            await untilAborted(log, [lead, child]);

            assert.equal(await rig.status(job.id), "done");
            assert.equal(log.compactionStops.length, 1, "one attempt on the rejected stop");
            assert.equal(rig.summary.isAborted, false, "the compaction whose stop failed keeps running");
            for (const id of [lead, child]) assert.equal(countOf(log.aborts, id), 1, `${id} is aborted once`);
        });

        it("still stops the conversation's next compaction after a rejected stop", async () => {
            const { rig, job } = await blockedJobWithChild();
            const log = injectCloseFailures(rig.ctx.host, {
                failFirstCompactionAbort: true,
                secondCompactionTask: "second-compaction",
            });

            await assert.rejects(act(rig, job.id), { message: "injected compaction abort failure" });

            assert.equal(log.compactionStops.length, 2);
            assert.equal(log.compactionStops[1], "second-compaction");
        });
    });

    describe(`the next start after a team member's ${name} that failed while closing the job`, () => {
        const scenarios = [
            ["the lead's mark is rejected", () => ({ failMark: 1 })],
            ["the lead's abort is rejected", (lead: string) => ({ failAbortOf: lead })],
            ["the lead's mark and abort are rejected", (lead: string) => ({ failMark: 1, failAbortOf: lead })],
        ] as const;
        for (const [scenario, failures] of scenarios) {
            it(`closes every conversation and makes no model request when ${scenario}`, async () => {
                const { rig, job, lead, children } = await runningJobWithQueuedFollowUp();
                injectCloseFailures(rig.ctx.host, failures(lead));
                await assert.rejects(act(rig, job.id));

                const restarted = await rig.restart();
                const conversations = [lead, ...children];
                for (const id of conversations)
                    await until(`${id} to close`, () => isClosed(restarted, id), { timeoutMs: scaled(20_000) });
                await untilQuiet(restarted, conversations);

                assert.equal(restarted.turns.count, 0, "the lead's model gets no further request");
                assert.equal(restarted.heldAgents.requests, 0, "the invoked agents' model gets no further request");
                assert.equal(restarted.summary.requests, 0, "no compaction sends a further request");
            });
        }
    });
}

describe("the lead's own complete whose mark and abort are both rejected", () => {
    /** A lead that calls `complete_job` with its mark and abort rejected, after `beforeCall` ran. */
    async function completeWithBothRejected(beforeCall: (rig: Rig, lead: string) => Promise<void>) {
        let rigOf: Rig | undefined;
        let leadOf: string | undefined;
        const rig = await start([
            { name: "update_job", args: { definitionOfDone: "the work is stopped" } },
            {
                name: "complete_job",
                args: { answer: "The work is stopped.", justification: "stopped" },
                before: async () => {
                    await until("the lead's id", () => rigOf !== undefined && leadOf !== undefined, {
                        timeoutMs: scaled(20_000),
                    });
                    injectCloseFailures((rigOf as Rig).ctx.host, { failMark: 1, failAbortOf: leadOf as string });
                    await beforeCall(rigOf as Rig, leadOf as string);
                },
            },
        ]);
        rigOf = rig;
        const job = await rig.createJob();
        const lead = job.leadConversation;
        leadOf = lead;
        await until("the job to be Done", async () => (await rig.status(job.id)) === "done", {
            timeoutMs: scaled(20_000),
        });
        await untilLogged(rig, /could not finish closing the job.*injected mark failure/);
        await untilLogged(rig, /could not abort a conversation.*injected abort failure/);
        // The lead's abort is rejected, so its run ends by itself, after any further model turn it takes.
        await untilQuiet(rig, [lead]);
        const runInput = await submissionIdFor(rig.ctx.host, lead, leadStartRequestId(job.id));
        assert.ok(runInput, "the lead's run input exists");
        return { rig, lead, runInput };
    }

    it("ends the run at the call when no input is queued, with the tool's result not an error", async () => {
        const { rig, lead, runInput } = await completeWithBothRejected(async () => {});

        assert.ok((await rig.lines(lead)).includes("tool complete_job returned"));
        assert.equal(rig.turns.count, 2, "the model gets no further request");
        assert.deepEqual(await submissionState(rig.ctx.host, runInput), { state: "done" });
        assert.equal(await isClosed(rig, lead), false);
    });

    it("doesn't withdraw a queued follow-up, which takes one more model turn until rule 4 closes the lead", async () => {
        let followUp: string | undefined;
        const { rig, lead, runInput } = await completeWithBothRejected(async (rigNow, leadId) => {
            const submitted = await submitInput(rigNow.ctx.host, leadId, {
                content: "late",
                requestId: "late-1",
                busyMode: "followUp",
            });
            followUp = submitted.submissionId;
        });

        assert.ok((await rig.lines(lead)).includes("input: late"));
        assert.equal(rig.turns.count, 3, "the follow-up takes one model turn");
        assert.deepEqual(await submissionState(rig.ctx.host, runInput), { state: "done" });
        assert.deepEqual(await submissionState(rig.ctx.host, followUp as string), { state: "done" });

        const restarted = await rig.restart();
        await until("rule 4 to close the lead", () => isClosed(restarted, lead), { timeoutMs: scaled(20_000) });
        await untilQuiet(restarted, [lead]);
        assert.equal(restarted.turns.count, 0, "the model gets no further request");
    });
});

describe("the lead's own complete that fails while closing the job", () => {
    it("still aborts the others and logs the failure when a compaction's stop is rejected", async () => {
        const { rig, job, lead, child } = await blockedJobWithChild();
        const log = injectCloseFailures(rig.ctx.host, { failMark: 2, failCompactionAbort: true });

        await completeJob(rig.deps, job.id, "stop", author, lead);

        await untilAborted(log, [child]);
        await untilLogged(rig, /could not abort a conversation.*injected compaction abort failure/);
    });

    it("stops the compaction of a conversation whose closed mark landed, and places no summary", async () => {
        const { rig, job, lead } = await blockedJobWithChild();
        injectCloseFailures(rig.ctx.host, { failMark: 2 });

        await completeJob(rig.deps, job.id, "stop", author, lead);
        await until("the compaction's model request to be aborted", () => rig.summary.isAborted, {
            timeoutMs: scaled(20_000),
        });

        assert.equal(await isClosed(rig, lead), true);
        await assertNoSummaryPlaced(rig, lead);
    });

    it("aborts the other conversations and the lead when the lead's closed mark is rejected", async () => {
        const { rig, job, lead, child } = await blockedJobWithChild();
        const log = injectCloseFailures(rig.ctx.host, { failMark: 1 });

        await completeJob(rig.deps, job.id, "stop", author, lead);

        // The unclosed lead's abort is not waited for, as it waits for the run that makes this call.
        await untilAborted(log, [child, lead]);
    });
});

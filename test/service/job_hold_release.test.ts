// biome-ignore-all lint/suspicious/noThenProperty: `then` is the field name S-004 gives the job's hold
/**
 * The release of a held job through `jobs.resume` naming a mail account (S-004 REQ-006, S-009 REQ-003). A test
 * component's status-change hook holds the completion or the block, as the mail component does for a removed account,
 * and refuses an account named `refused`, as the mail policy refuses an account that can't send.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readConversationMeta } from "../../src/host/seating.ts";
import { blockJob } from "../../src/jobs/job_actions.ts";
import { JobChangeRefusedError } from "../../src/jobs/job_hooks.ts";
import type { JobChange } from "../../src/jobs/job_store.ts";
import { ServiceError } from "../../src/service/operations.ts";
import { scaled } from "../support/time_scale.ts";
import { call, setDefinitionOfDone, start } from "../support/turn_end_fixture.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const LINE = "The mail account was removed: name another one.";
const REASON = "which build is failing?";
const ACCOUNT = "replacement";
const TEXT = "use the nightly build on ci-2";
const teamMember = { kind: "team_member", wayIn: "web interface" } as const;

type Author = { kind: string; conversationId?: string };
/** Who wrote an entry: "lead" for the job's lead conversation, else the author's kind. */
const who = (job: { leadConversation: string }, author: Author) =>
    author.kind === "agent" && author.conversationId === job.leadConversation ? "lead" : author.kind;

type Started = Awaited<ReturnType<typeof start>>;
type Job = { id: string; number: string; leadConversation: string };
type Asked = { action: string; mailAccount: string | undefined };

/** Registers the test component's hook: it holds `holding`, records each resume it is asked, refuses `refused`. */
function registerHooks(started: Started, holding: "complete" | "block" | undefined): Asked[] {
    const asked: Asked[] = [];
    started.ctx.jobStore.onStatusChange(async (change) => {
        if (change.action === "resume") {
            asked.push({ action: change.action, mailAccount: change.mailAccount });
            if (change.mailAccount === "refused") {
                throw new JobChangeRefusedError(change.job.id, "The account refused can't send.", "invalid_input");
            }
            return undefined;
        }
        return change.action === holding ? { hold: { line: LINE } } : undefined;
    });
    return asked;
}

async function parkedBlocked(started: Started, job: Job) {
    await until("the job to be Blocked", async () => (await started.status(job.id)) === "blocked", {
        timeoutMs: WAIT_MS,
    });
    await until(
        "the lead to park for an answer",
        async () => (await readConversationMeta(started.ctx.host, job.leadConversation))?.parked != null,
        { timeoutMs: WAIT_MS },
    );
}

/** A job whose lead completes it while the hook holds the completion. */
async function heldComplete() {
    const started = await start(
        {
            "hold me": [
                setDefinitionOfDone,
                call("complete_job", { answer: "The report is filed.", justification: "all done" }),
            ],
        },
        { turnEndRule: false },
    );
    const asked = registerHooks(started, "complete");
    const job = await started.createJob("hold me");
    await parkedBlocked(started, job);
    return { started, job, asked };
}

/** A job whose lead blocks it with a question while the hook holds the block. */
async function heldBlock() {
    const started = await start({ "hold me": [call("block_job", { reason: REASON })] }, { turnEndRule: false });
    const asked = registerHooks(started, "block");
    const job = await started.createJob("hold me");
    await parkedBlocked(started, job);
    return { started, job, asked };
}

/** A job the daemon blocks with a hold whose `then` is `resume`, as the turn-end hook does. */
async function heldResume() {
    const started = await start({ "hold me": [] }, { turnEndRule: false });
    const asked = registerHooks(started, undefined);
    const job = await started.createJob("hold me");
    await until("the job to be In progress", async () => (await started.status(job.id)) === "in_progress", {
        timeoutMs: WAIT_MS,
    });
    await until("the lead's run to end", () => started.isIdle(job.leadConversation), { timeoutMs: WAIT_MS });
    await blockJob(started.jobDeps, job.id, LINE, { kind: "daemon" }, undefined, {
        hold: { line: LINE, then: "resume" },
    });
    await parkedBlocked(started, job);
    return { started, job, asked };
}

const failure = async (action: Promise<unknown>): Promise<ServiceError> => {
    try {
        await action;
    } catch (error) {
        assert.ok(error instanceof ServiceError, `expected ServiceError, got ${String(error)}`);
        return error;
    }
    throw new Error("expected the call to be refused");
};

const historyOf = async (started: Started, jobId: string) =>
    (await started.ctx.jobStore.listHistory(jobId, { limit: 200 })).entries;

const entryCount = async (started: Started, leadId: string) =>
    (await started.ctx.host.readEntries(leadId, { limit: 500 })).entries.length;

describe("the release of a held job", () => {
    it("completes a job held with then complete in one write, by the completion's author, ac_1", async () => {
        const { started, job, asked } = await heldComplete();
        const held = await started.ctx.jobStore.getJob(job.id);
        assert.equal(held.hold?.then, "complete");
        const points: string[] = [];
        started.hooks.onWrite = (point) => {
            points.push(point);
        };
        const before = (await historyOf(started, job.id)).length;

        const released = (await started.invoke("jobs.resume", { job: job.id, mailAccount: ACCOUNT })) as {
            status: string;
        };

        assert.equal(released.status, "done");
        const stored = await started.ctx.jobStore.getJob(job.id);
        assert.equal(stored.status, "done");
        assert.equal(stored.mailAccount, ACCOUNT);
        assert.equal(stored.hold, undefined);
        assert.equal(stored.blockedReason, undefined);
        assert.equal(stored.answer?.text, "The report is filed.");
        assert.deepEqual(stored.resolution, { kind: "completed", justification: "all done" });
        const added = (await historyOf(started, job.id)).slice(before);
        assert.deepEqual(
            added
                .filter((entry) => entry.field === "status")
                .map((entry) => [entry.old, entry.new, who(job, entry.author)]),
            [
                ["blocked", "in_progress", "team_member"],
                ["in_progress", "done", "lead"],
            ],
        );
        assert.deepEqual(
            added.filter((entry) => entry.field === "resolution").map((entry) => who(job, entry.author)),
            ["lead"],
        );
        assert.deepEqual(asked, [{ action: "resume", mailAccount: ACCOUNT }]);
        assert.deepEqual(points, ["job-completed", "conversations-closed"]);
        assert.equal((await readConversationMeta(started.ctx.host, job.leadConversation))?.closed, true);
    });

    it("leaves a job held with then block Blocked with its first reason and publishes only job changed, ac_2", async () => {
        const { started, job } = await heldBlock();
        const held = await started.ctx.jobStore.getJob(job.id);
        assert.equal(held.hold?.then, "block");
        assert.equal(held.blockedReason, `${REASON}\n\n${LINE}`);
        const changes: JobChange[] = [];
        started.ctx.jobStore.onCommit((change) => changes.push(change));
        const before = await entryCount(started, job.leadConversation);

        await started.invoke("jobs.resume", { job: job.id, mailAccount: ACCOUNT });

        const stored = await started.ctx.jobStore.getJob(job.id);
        assert.equal(stored.status, "blocked");
        assert.equal(stored.blockedReason, REASON);
        assert.equal(stored.mailAccount, ACCOUNT);
        assert.equal(stored.hold, undefined);
        assert.deepEqual(changes, [{ type: "job_changed", number: job.number, fields: { blockedReason: REASON } }]);
        assert.notEqual((await readConversationMeta(started.ctx.host, job.leadConversation))?.parked, null);
        assert.equal(await entryCount(started, job.leadConversation), before);
    });

    it("sets the account, clears the hold and then delivers the text and resumes the job for then resume, ac_3", async () => {
        const { started, job } = await heldResume();
        const before = await entryCount(started, job.leadConversation);
        const history = (await historyOf(started, job.id)).length;

        const released = (await started.invoke("jobs.resume", { job: job.id, mailAccount: ACCOUNT, text: TEXT })) as {
            status: string;
        };

        assert.equal(released.status, "in_progress");
        const stored = await started.ctx.jobStore.getJob(job.id);
        assert.equal(stored.mailAccount, ACCOUNT);
        assert.equal(stored.hold, undefined);
        assert.equal(stored.blockedReason, undefined);
        const steers = await started.steersOf(job.leadConversation);
        assert.deepEqual(
            steers.map((steer) => [steer.actor, steer.content]),
            [[teamMember, TEXT]],
        );
        assert.ok((await entryCount(started, job.leadConversation)) > before);
        const added = (await historyOf(started, job.id)).slice(history);
        assert.deepEqual(
            added
                .filter((entry) => entry.field === "status")
                .map((entry) => [entry.old, entry.new, who(job, entry.author)]),
            [["blocked", "in_progress", "team_member"]],
        );
    });

    it("delivers the note when a then resume release gives no text, ac_3", async () => {
        const { started, job } = await heldResume();

        await started.invoke("jobs.resume", { job: job.id, mailAccount: ACCOUNT });

        const steers = await started.steersOf(job.leadConversation);
        assert.deepEqual(
            steers.map((steer) => steer.content),
            ["A team member resumed the job."],
        );
        assert.equal(await started.status(job.id), "in_progress");
    });

    it("refuses invalid_input when a hook refuses the account, writing and delivering nothing, ac_4", async () => {
        const { started, job, asked } = await heldResume();
        const before = await entryCount(started, job.leadConversation);
        const history = (await historyOf(started, job.id)).length;

        const refused = await failure(
            started.invoke("jobs.resume", { job: job.id, mailAccount: "refused", text: TEXT }),
        );

        assert.equal(refused.code, "invalid_input");
        assert.ok(refused.message.includes("refused can't send"), refused.message);
        assert.deepEqual(asked, [{ action: "resume", mailAccount: "refused" }]);
        const stored = await started.ctx.jobStore.getJob(job.id);
        assert.equal(stored.status, "blocked");
        assert.equal(stored.hold?.line, LINE);
        assert.equal(stored.mailAccount, undefined);
        assert.equal(await entryCount(started, job.leadConversation), before);
        assert.equal((await historyOf(started, job.id)).length, history);
        assert.deepEqual(await started.steersOf(job.leadConversation), []);
    });

    it("refuses a held job without an account conflict and one with a text it can't take invalid_input before any hook, ac_5", async () => {
        const { started, job, asked } = await heldComplete();

        const noAccount = await failure(started.invoke("jobs.resume", { job: job.id, text: TEXT }));
        const withText = await failure(
            started.invoke("jobs.resume", { job: job.id, mailAccount: ACCOUNT, text: TEXT }),
        );

        assert.equal(noAccount.code, "conflict");
        assert.ok(noAccount.message.includes(LINE), noAccount.message);
        assert.equal(withText.code, "invalid_input");
        assert.deepEqual(asked, []);
        const stored = await started.ctx.jobStore.getJob(job.id);
        assert.equal(stored.status, "blocked");
        assert.equal(stored.hold?.then, "complete");
        assert.equal(stored.mailAccount, undefined);
    });
});

/**
 * A reply in the thread of a held job (S-009 REQ-009, AC-009.3; CR-011, Resolved 11): while the job is held it becomes
 * a new triage job related to it and the held lead's transcript stays as it is; once the hold is cleared the reply
 * reaches the lead again. On the fake model against the fake mail server.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readMail } from "../../src/mail/mail_store.ts";
import { leadConversationOf } from "../../src/service/job_operations.ts";
import {
    ANA,
    type DaemonWorld,
    heldCompletion,
    heldCompletionScript,
    OTHER,
    startDaemonWorld,
    startOtherServer,
    TEST_TIMEOUT_MS,
    WAIT_MS,
} from "../support/held_mail_world.ts";
import { until } from "../support/wait.ts";

type Listed = { id: string; number: string; status: string; related: string[] };

const replyTo = (messageId: string, subject: string, text: string): string =>
    `From: ${ANA}\r\nTo: ${OTHER}\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replaceAll(" ", "-")}@example.test>\r\n` +
    `In-Reply-To: <${messageId}@example.test>\r\n\r\n${text}\r\n`;

const listed = async (world: DaemonWorld) => ((await world.invoke("jobs.list", {})) as { jobs: Listed[] }).jobs;

// Intake records its starting point at its first check; a mail delivered before that is not taken in.
const untilWatching = (world: DaemonWorld, account: string) =>
    until(
        `intake to watch ${account}`,
        async () =>
            (await readMail(world.ctx.jobStore, (tx) => tx.readIntake(account))) === undefined ? undefined : true,
        { timeoutMs: WAIT_MS },
    );

// The lead's entries once its run has ended, so a count taken now is the transcript as it stays.
async function leadEntriesAtRest(world: DaemonWorld, job: string): Promise<string[]> {
    const lead = (await leadConversationOf(world.ctx.host, job)) as string;
    await until(
        "the lead's run to end",
        async () => ((await world.ctx.host.conversationInfo(lead))?.busy === false ? true : undefined),
        { timeoutMs: WAIT_MS },
    );
    const { entries } = await world.ctx.host.readEntries(lead, { limit: 1000 });
    return entries.map((entry) => JSON.stringify(entry));
}

describe("a reply in the thread of a held job", { timeout: TEST_TIMEOUT_MS }, () => {
    it("becomes a new triage job related to the held job, which stays Blocked with its transcript unchanged (AC-009.3, AC-1)", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const other = await startOtherServer();
        const world = await startDaemonWorld(heldCompletionScript(hold));
        const blocked = await heldCompletion(world, release);
        await world.createAccount("other", other, OTHER);
        await world.untilReady("other");
        await untilWatching(world, "other");
        const before = await leadEntriesAtRest(world, blocked.id);

        other.deliver(OTHER, replyTo("Make-the-report", "Report news", "any news on the report?"));

        const triage = await until(
            "the reply's triage job",
            async () => (await listed(world)).find((job) => job.id !== blocked.id && job.related.length > 0),
            { timeoutMs: WAIT_MS },
        );
        const heldNumber = (await listed(world)).find((job) => job.id === blocked.id)?.number;
        assert.deepEqual(triage.related, [heldNumber]);
        const after = await world.ctx.jobStore.getJob(blocked.id);
        assert.equal(after.status, "blocked");
        assert.deepEqual(after.hold, blocked.hold);
        assert.deepEqual(await leadEntriesAtRest(world, blocked.id), before);
    });

    it("reaches the lead as input from the sender once a team member cleared the hold by naming an account (AC-2)", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const other = await startOtherServer();
        const world = await startDaemonWorld({
            "Ask a question": [
                { hold },
                { calls: [{ name: "block_job", arguments: { reason: "needs a server", mailText: "Which server?" } }] },
            ],
        });
        const job = await world.heldJobOf("Ask a question");
        await world.invoke("mail.accounts.remove", { name: "intern" });
        release();
        await world.untilBlocked(job.id);
        await world.createAccount("other", other, OTHER);
        await world.untilReady("other");
        await untilWatching(world, "other");
        await world.invoke("jobs.resume", { job: job.id, mailAccount: "other" });
        await until("the question to be sent", () => (other.received().length > 0 ? true : undefined), {
            timeoutMs: WAIT_MS,
        });
        const before = await leadEntriesAtRest(world, job.id);

        other.deliver(OTHER, replyTo("Ask-a-question", "Re: Ask a question", "use the staging server"));

        await until(
            "the reply to reach the lead",
            async () =>
                (await leadEntriesAtRest(world, job.id)).some((entry) => entry.includes("use the staging server"))
                    ? true
                    : undefined,
            { timeoutMs: WAIT_MS },
        );
        assert.ok((await leadEntriesAtRest(world, job.id)).length > before.length);
        assert.equal((await listed(world)).length, 1);
    });
});

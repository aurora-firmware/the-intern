/**
 * An account removed while the daemon was stopped (S-009 REQ-003, AC-003.5; CR-011): the daemon stopped, the account
 * removed from `config.toml` by hand, and the daemon started again holds the mail its jobs owe before work resumes,
 * as a removal through `mail.accounts.remove` does. On the fake model against the fake mail server.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { heldMailLine } from "../../src/mail/mail_model.ts";
import { writeMail } from "../../src/mail/mail_store.ts";
import {
    ANA,
    blockEntryOf,
    calls,
    completeWith,
    type DaemonWorld,
    heldCompletionScript,
    startDaemonWorld,
    TEST_TIMEOUT_MS,
    untilAnswerSteps,
    WAIT_MS,
} from "../support/held_mail_world.ts";
import { until } from "../support/wait.ts";

// A mail the job owes, written owed and without a wake, so no sender takes it before the account is removed.
const insertOwed = (world: DaemonWorld, job: string, key: string, kind: "question" | "result") =>
    writeMail(world.ctx.jobStore, (tx) =>
        tx.insertOutbox({
            key,
            job,
            account: "intern",
            kind,
            recipients: [ANA],
            subject: "Owed",
            mailText: "Owed text",
            inReplyTo: null,
            references: null,
        }),
    );

const removedRecords = (world: DaemonWorld) =>
    world.ctx.jobStore.read(async (tx) =>
        (
            await tx.all<{ job: string; account: string }>(
                "SELECT job, account FROM intern_mail_removed_jobs ORDER BY job",
            )
        ).map((record) => ({ ...record })),
    );

const heldWarnings = (world: DaemonWorld) => world.log.filter((line) => line.includes("held for a removed account"));

// The account's removal from the file, as a team member edits it while the daemon is stopped.
const removeFromFile = (world: DaemonWorld) => writeFile(join(world.env.configDir, "config.toml"), "");

describe("an account removed while the daemon was stopped", { timeout: TEST_TIMEOUT_MS }, () => {
    const question = heldMailLine("intern", [{ kind: "question", recipients: [ANA] }]);
    let ids: { blocked: string; done: string; running: string };
    let restarted: DaemonWorld;
    let releaseRunning: () => void;
    let recordsAtStart: { job: string; account: string }[];

    before(async () => {
        const hold = { blocked: Promise.withResolvers<void>(), done: Promise.withResolvers<void>() };
        const running = Promise.withResolvers<void>();
        const first = await startDaemonWorld(
            {
                "Blocked work": [
                    { hold: hold.blocked.promise },
                    calls({ name: "block_job", arguments: { reason: "needs a server", mailText: "Which server?" } }),
                ],
                "Done work": [untilAnswerSteps(), { hold: hold.done.promise }, completeWith("All done.")],
                ...heldCompletionScript(running.promise),
            },
            {},
        );
        const blocked = await first.heldJobOf("Blocked work");
        hold.blocked.resolve();
        await first.untilBlocked(blocked.id);
        const done = await first.heldJobOf("Done work");
        hold.done.resolve();
        await first.untilDone(done.id);
        const runningJob = await first.heldJobOf("Make the report");
        await insertOwed(first, blocked.id, "question:owed:blocked", "question");
        await insertOwed(first, done.id, "result:owed:done", "result");
        ids = { blocked: blocked.id, done: done.id, running: runningJob.id };

        assert.equal(await first.daemon.stop(), 0);
        await removeFromFile(first);
        const second = Promise.withResolvers<void>();
        releaseRunning = second.resolve;
        // The turn-end rule is what sets the lead going again, with a reminder, in the new daemon.
        restarted = await startDaemonWorld(heldCompletionScript(second.promise), {
            turnEndRule: true,
            restartOf: first,
        });
        recordsAtStart = await removedRecords(restarted);
    });

    it("holds the Blocked job's question and adds the account line to its reason, with the hold (AC-1)", async () => {
        const blocked = await restarted.ctx.jobStore.getJob(ids.blocked);
        assert.equal(blocked.status, "blocked");
        assert.equal(blocked.blockedReason, `needs a server\n\n${question}`);
        // biome-ignore lint/suspicious/noThenProperty: `then` is the field name S-004 gives the job's hold
        assert.deepEqual(blocked.hold, { line: question, then: "block" });
        const rows = await restarted.outbox(ids.blocked);
        assert.equal(rows.find((row) => row.key === "question:owed:blocked")?.state, "held");
    });

    it("keeps the Done job Done with its history entry and logs a warning naming it and the account (AC-2)", async () => {
        const done = await restarted.ctx.jobStore.getJob(ids.done);
        assert.equal(done.status, "done");
        assert.equal((await restarted.outbox(ids.done)).find((row) => row.key === "result:owed:done")?.state, "held");
        const entries = (await restarted.history(ids.done)).filter((entry) => entry.field === "mail");
        assert.deepEqual(entries.map((entry) => (entry.new as { text?: string }).text).filter(Boolean), [
            "not sent: account removed",
        ]);
        const [warning, ...others] = heldWarnings(restarted);
        assert.deepEqual(others, []);
        assert.match(warning ?? "", new RegExp(`job=${done.number}\\b`));
        assert.match(warning ?? "", /account=intern\b/);
    });

    it("lets the running job's lead go on and blocks the job with the hold when its lead first completes it (AC-3)", async () => {
        const running = await restarted.ctx.jobStore.getJob(ids.running);
        assert.equal(running.status, "in_progress");
        assert.equal(
            recordsAtStart.some((record) => record.job === ids.running),
            true,
        );

        await until("the lead's request to be held", () => (restarted.holds.reached > 0 ? true : undefined), {
            timeoutMs: WAIT_MS,
        });
        releaseRunning();
        const blocked = await restarted.untilBlocked(ids.running);

        const line = heldMailLine("intern", [{ kind: "result", recipients: [ANA] }]);
        assert.equal(blocked.blockedReason, line);
        // biome-ignore lint/suspicious/noThenProperty: `then` is the field name S-004 gives the job's hold
        assert.deepEqual(blocked.hold, { line, then: "complete" });
        assert.deepEqual((await blockEntryOf(restarted, ids.running))?.author, { kind: "daemon" });
    });

    it("writes no new record, holds nothing new and logs no warning at a second start (AC-4)", async () => {
        const before = {
            records: await removedRecords(restarted),
            blocked: await restarted.ctx.jobStore.getJob(ids.blocked),
            history: (await restarted.history(ids.blocked)).length,
            doneHistory: (await restarted.history(ids.done)).length,
        };
        assert.equal(await restarted.daemon.stop(), 0);

        const again = await startDaemonWorld({}, { turnEndRule: true, restartOf: restarted });

        assert.deepEqual(await removedRecords(again), before.records);
        const blocked = await again.ctx.jobStore.getJob(ids.blocked);
        assert.deepEqual([blocked.blockedReason, blocked.hold], [before.blocked.blockedReason, before.blocked.hold]);
        assert.equal((await again.history(ids.blocked)).length, before.history);
        assert.equal((await again.history(ids.done)).length, before.doneHistory);
        assert.deepEqual(heldWarnings(again), []);
    });
});

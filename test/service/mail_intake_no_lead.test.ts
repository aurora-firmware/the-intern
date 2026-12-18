/**
 * A follow-up email whose job was cancelled before its lead started (S-009 REQ-009, REQ-021): the route saved while the
 * job was open says input, but the job is Done with no lead conversation by the time the email is retried. The email
 * becomes a new job related to the Done job, and the account's intake goes on. On the fake model against two fake mail
 * servers, with the second job write held back to force the order.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readMail } from "../../src/mail/mail_store.ts";
import {
    ANA,
    type DaemonWorld,
    OTHER,
    OWNED,
    startDaemonWorld,
    startOtherServer,
    TEST_TIMEOUT_MS,
    WAIT_MS,
} from "../support/held_mail_world.ts";
import { until } from "../support/wait.ts";

type Listed = { id: string; number: string; status: string; related: string[] };
type Account = { name: string; status: string; lastError?: string };

describe("a follow-up email whose job has no lead conversation", () => {
    it("becomes a related job once the job is Done, and the inbox goes on (AC-009.3, REQ-021)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await startDaemonWorld({});
        const other = await startOtherServer();
        await world.createAccount("second", other, OTHER);
        await world.untilReady("second");
        await until(
            "both inboxes watched",
            () => (world.log.join("").split("mail intake watching").length > 2 ? true : undefined),
            { timeoutMs: WAIT_MS },
        );
        // Hold the first email's job right after its insert, then cancel it before its lead has started.
        let reached!: () => void;
        const isReached = new Promise<void>((resolve) => {
            reached = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        world.jobOptions.afterWrite = async (point: string, jobId: string) => {
            if (point !== "job-created") return;
            reached();
            await gate;
            await world.invoke("jobs.cancel", { job: jobId, justification: "changed my mind" });
        };
        other.deliver(
            OTHER,
            `From: ${ANA}\r\nTo: ${OTHER}\r\nSubject: first\r\nMessage-ID: <first@example.test>\r\n\r\nplease\r\n`,
        );
        await isReached;
        world.server.deliver(
            OWNED,
            `From: ${ANA}\r\nTo: ${OWNED}\r\nSubject: Re: first\r\nMessage-ID: <second@example.test>\r\n` +
                `In-Reply-To: <first@example.test>\r\nReferences: <first@example.test>\r\n\r\nmore\r\n`,
        );
        const accountOf = async (on: DaemonWorld, name: string) =>
            ((await on.invoke("mail.accounts.list", {})) as { accounts: Account[] }).accounts.find(
                (candidate) => candidate.name === name,
            ) as Account;
        // The job is open without a lead: the follow-up cannot be taken in yet, so intake reports it.
        await until(
            "intake to fail on the follow-up",
            async () => ((await accountOf(world, "intern")).status === "failing" ? true : undefined),
            { timeoutMs: WAIT_MS },
        );
        release();
        await until(
            "the first job to be Done",
            async () => {
                const { jobs } = (await world.invoke("jobs.list", {})) as { jobs: Listed[] };
                return jobs.length === 1 && jobs[0]?.status === "done" ? true : undefined;
            },
            { timeoutMs: WAIT_MS },
        );
        const first = ((await world.invoke("jobs.list", {})) as { jobs: Listed[] }).jobs[0] as Listed;
        await world.daemon.stop();

        const again = await startDaemonWorld({}, { restartOf: { env: world.env, server: world.server } });
        await until(
            "the follow-up to become a job",
            async () => {
                const { jobs } = (await again.invoke("jobs.list", {})) as { jobs: Listed[] };
                return jobs.find((job) => job.id !== first.id);
            },
            { timeoutMs: WAIT_MS },
        ).then(async (created) => {
            assert.deepEqual(created.related, [first.number]);
        });
        await again.untilReady("intern");
        const intake = await readMail(again.ctx.jobStore, (tx) => tx.readIntake("intern"));
        assert.equal(intake?.nextUid, 2);
        assert.equal((await accountOf(again, "intern")).lastError, undefined);
    });
});

/**
 * Removing a mail account settles its owed mail and refuses its tools (T-437, S-009 REQ-003): each owed row turns
 * `account_removed` with its history entry, the account's jobs stay, and a tool that names it is refused.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import type { ServiceContext } from "../../src/daemon/daemon.ts";
import { openHostDatabase } from "../../src/host/harness_host.ts";
import { readConversationMeta } from "../../src/host/seating.ts";
import { createJobStore, type JobStore, migrateJobStore } from "../../src/jobs/job_store.ts";
import { heldMailLine, type MailAccount } from "../../src/mail/mail_model.ts";
import { type MailOperationsDeps, mailOperations } from "../../src/mail/mail_operations.ts";
import { mailAccountSection } from "../../src/mail/mail_section.ts";
import { emailJobFields, readMail, writeMail } from "../../src/mail/mail_store.ts";
import { createToolConnections, MailToolRefusal } from "../../src/mail/tool_connection.ts";
import { DEFAULT_LEAD_ROLE } from "../../src/roles/shipped_roles.ts";
import { createJob, leadConversationOf } from "../../src/service/job_operations.ts";
import { createFileStore } from "../../src/skills/file_store.ts";
import { deferCleanup } from "../support/cleanup.ts";
import {
    ANA,
    blockEntryOf,
    calls,
    completeWith,
    type DaemonWorld,
    heldCompletion,
    heldCompletionScript,
    OTHER,
    OWNED,
    PASSWORD,
    REPORT,
    refusedWith,
    startDaemonWorld,
    startOtherServer,
    TEST_TIMEOUT_MS,
    untilAnswerSteps,
    WAIT_MS,
    webCaller,
} from "../support/held_mail_world.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { until } from "../support/wait.ts";

const account = (name: string): MailAccount =>
    ({
        name,
        kind: "owned",
        address: `${name}@example.test`,
        login: `${name}@example.test`,
        auth: "password_command",
        passwordCommand: ["true"],
        imapHost: "127.0.0.1",
        imapPort: 143,
        imapSecurity: "none",
        checkIntervalSeconds: 60,
    }) as unknown as MailAccount;

const owedRow = (job: string, key: string, name = "work") => ({
    key,
    job,
    account: name,
    kind: "question",
    recipients: ["ann@example.org"],
    subject: "Question",
    mailText: "What now?",
    inReplyTo: null,
    references: null,
});

const lead = { kind: "agent", conversationId: "lead-1", role: "lead" } as const;

async function start() {
    const env = await createHermeticEnv();
    const db = await openHostDatabase(join(env.dataDir, "bob.sqlite"));
    deferCleanup(() => db.close());
    await migrateJobStore(db, COMPONENT_SCHEMAS);
    const store: JobStore = createJobStore(db);
    let accounts = [account("work"), account("other")];
    const stopped: string[] = [];
    const ctx = {
        jobs: store,
        config: {
            current: (section: unknown) => (section === mailAccountSection ? accounts : undefined),
            update: async (_section: unknown, change: (current: MailAccount[]) => MailAccount[]) => {
                accounts = change(accounts);
            },
        },
        // The removal deletes the account's instruction file; these accounts have none.
        files: createFileStore(),
        dirs: { dataDir: env.dataDir },
    } as unknown as ServiceContext;
    const deps: MailOperationsDeps = {
        accounts: { removeAccount: async () => {} } as never,
        secrets: {} as never,
        accountStatus: {} as never,
        control: { restartAccount: async () => {}, stopAccount: (name) => void stopped.push(name) },
        ensureCategoryFolders: async () => [],
        listFolders: async () => [],
    };
    const remove = async (name: string) => {
        const operation = mailOperations(deps).find((candidate) => candidate.name === "mail.accounts.remove");
        return (await operation?.run(ctx, { name } as never, {} as never)) as { heldResultReplies: string[] };
    };
    // A job that came by the `work` account, moved to the status given, with its owed mail row.
    const jobOfAccount = async (status: "in_progress" | "blocked" | "done", kind = "question", key = "mail:1") => {
        const { job } = await store.insertJob({
            letter: "E",
            requestText: "a request",
            origin: { kind: "request", wayIn: "email" },
            leadStart: { role: "lead" },
            email: { account: "work", savedId: `saved-${key}` },
        });
        await store.applyAction(job.id, "start", {}, { kind: "daemon" });
        if (status === "blocked") {
            await store.applyAction(job.id, "block", { blockedReason: "Which schema?" }, lead);
        }
        if (status === "done") {
            await store.applyAction(
                job.id,
                "complete",
                { justification: "done", definitionOfDone: "done when done", answer: { text: "Here." } },
                lead,
            );
        }
        await writeMail(store, (tx) => tx.insertOutbox({ ...owedRow(job.id, key), kind }));
        return job;
    };
    const mailEntries = async (number: string) =>
        (await store.listHistory(number, {})).entries
            .filter((entry) => entry.field === "mail")
            .map((entry) => entry.new as { mail: string; from: string; text: string });
    return {
        store,
        remove,
        stopped,
        jobOfAccount,
        mailEntries,
        accountNamed: (name: string) => accounts.find((entry) => entry.name === name),
    };
}

describe("removing a mail account with owed mail", () => {
    it("turns the owed rows of a job that did not come by the account account_removed with a history entry and leaves other accounts' rows (AC-4)", async () => {
        const { store, remove } = await start();
        const { job } = await store.insertJob({
            letter: "E",
            requestText: "a request",
            origin: { kind: "request", wayIn: "email" },
            leadStart: { role: "lead" },
        });
        await writeMail(store, async (tx) => {
            await tx.insertOutbox(owedRow(job.id, "question:1"));
            await tx.insertOutbox(owedRow(job.id, "question:2"));
            await tx.insertOutbox(owedRow(job.id, "question:3", "other"));
        });

        await remove("work");

        const states = await readMail(store, async (tx) => [
            (await tx.outboxByKey("question:1"))?.state,
            (await tx.outboxByKey("question:2"))?.state,
            (await tx.outboxByKey("question:3"))?.state,
        ]);
        assert.deepEqual(states, ["account_removed", "account_removed", "owed"]);
        const owed = await readMail(store, (tx) => tx.rowsInState("owed", "work"));
        assert.deepEqual(owed, []);
        const { entries } = await store.listHistory(job.number, {});
        const mail = entries.filter((entry) => entry.field === "mail");
        assert.equal(mail.length, 2);
        for (const entry of mail) {
            assert.equal((entry.new as { mail: string; from: string }).mail, "account_removed");
            assert.equal((entry.new as { from: string }).from, "work@example.test");
        }
    });

    it("holds a Blocked job's owed question and the job behind the account line (AC-1)", async () => {
        const { store, remove, jobOfAccount, mailEntries } = await start();
        const job = await jobOfAccount("blocked");

        await remove("work");

        const row = await readMail(store, (tx) => tx.outboxByKey("mail:1"));
        assert.equal(row?.state, "held");
        const held = await store.getJob(job.id);
        const line = heldMailLine("work", [{ kind: "question", recipients: ["ann@example.org"] }]);
        assert.equal(held?.status, "blocked");
        assert.equal(held?.blockedReason, `Which schema?\n\n${line}`);
        // biome-ignore lint/suspicious/noThenProperty: `then` is the field name S-004 gives the job's hold
        assert.deepEqual(held?.hold, { line, then: "block" });
        const [entry] = await mailEntries(job.number);
        assert.equal(entry?.text, "not sent: account removed");
        const history = (await store.listHistory(job.number, {})).entries;
        const reason = history.find(
            (candidate) => candidate.field === "blockedReason" && candidate.new === held?.blockedReason,
        );
        assert.deepEqual(reason?.author, { kind: "daemon" });
    });

    it("holds a Done job's owed result reply, leaves it Done and returns its number (AC-2)", async () => {
        const { store, remove, jobOfAccount, mailEntries } = await start();
        const job = await jobOfAccount("done", "result", "result:1");

        const result = await remove("work");

        assert.deepEqual(result, { heldResultReplies: [job.number] });
        assert.equal((await readMail(store, (tx) => tx.outboxByKey("result:1")))?.state, "held");
        const after = await store.getJob(job.id);
        assert.equal(after?.status, "done");
        assert.equal(after?.hold, undefined);
        assert.equal((await mailEntries(job.number)).at(-1)?.text, "not sent: account removed");
    });

    it("holds an In progress job's owed email and leaves the job In progress (AC-3)", async () => {
        const { store, remove, jobOfAccount, mailEntries } = await start();
        const job = await jobOfAccount("in_progress", "email", "email:1");

        const result = await remove("work");

        assert.deepEqual(result, { heldResultReplies: [] });
        assert.equal((await readMail(store, (tx) => tx.outboxByKey("email:1")))?.state, "held");
        const after = await store.getJob(job.id);
        assert.equal(after?.status, "in_progress");
        assert.equal(after?.hold, undefined);
        assert.equal((await mailEntries(job.number)).at(-1)?.text, "not sent: account removed");
    });

    it("records the removal for each of the account's jobs that isn't Done, once (AC-5)", async () => {
        const { store, remove, jobOfAccount } = await start();
        const running = await jobOfAccount("in_progress", "email", "email:1");
        const blocked = await jobOfAccount("blocked", "question", "question:1");
        const done = await jobOfAccount("done", "result", "result:1");

        await remove("work");

        const records = await store.read((tx) =>
            tx.all<{ job: string; account: string; address: string }>(
                "SELECT job, account, address FROM intern_mail_removed_jobs ORDER BY job",
            ),
        );
        assert.deepEqual(
            records.map((record) => ({ ...record })),
            [running, blocked]
                .map((job) => ({ job: job.id, account: "work", address: "work@example.test" }))
                .sort((a, b) => a.job.localeCompare(b.job)),
        );
        assert.equal(
            records.some((record) => record.job === done.id),
            false,
        );
        assert.equal((await store.getJob(running.id))?.status, "in_progress");
        assert.equal((await store.getJob(blocked.id))?.status, "blocked");
    });

    it("keeps the account's jobs and stops its intake, sender and tools' connection (AC-2)", async () => {
        const { store, remove, stopped } = await start();
        const { job } = await store.insertJob({
            letter: "E",
            requestText: "a request",
            origin: { kind: "request", wayIn: "email" },
            leadStart: { role: "lead" },
        });

        await remove("work");

        assert.deepEqual(stopped, ["work"]);
        assert.equal((await store.listJobs({})).jobs.length, 1);
        assert.equal((await store.getJob(job.id))?.status, job.status);
    });

    it("refuses a mail tool that names the removed account with a reason (AC-3)", async () => {
        const { remove, accountNamed } = await start();
        const connections = createToolConnections({
            account: accountNamed,
            status: () => "ready",
            credential: async () => assert.fail("a removed account's tool must not open a connection"),
        });

        await remove("work");

        await assert.rejects(
            connections.use("work", async () => undefined),
            (error: Error) => error instanceof MailToolRefusal && /no mail account named "work"/.test(error.message),
        );
    });
});

describe("a removed account's jobs hold the mail they owe", { timeout: TEST_TIMEOUT_MS }, () => {
    it("holds a lead's result reply and blocks the job with the account line, the daemon as author (AC-1)", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const world = await startDaemonWorld({
            "Make the report": [
                calls({ name: "mark_request", arguments: { marked: true } }),
                untilAnswerSteps(),
                { hold },
                completeWith("The report is made."),
            ],
        });
        const job = await world.heldJobOf("Make the report");
        await world.invoke("mail.accounts.remove", { name: "intern" });

        release();
        const blocked = await world.untilBlocked(job.id);

        const line = heldMailLine("intern", [{ kind: "result", recipients: [ANA] }]);
        assert.equal(blocked.blockedReason, line);
        assert.equal(blocked.answer, undefined);
        // biome-ignore lint/suspicious/noThenProperty: `then` is the field name S-004 gives the job's hold
        assert.deepEqual(blocked.hold, { line, then: "complete" });
        assert.deepEqual((await blockEntryOf(world, job.id))?.author, { kind: "daemon" });
        const [row] = await world.outbox(job.id);
        assert.deepEqual(
            [row?.key, row?.state, row?.recipients, row?.mailText],
            [`result:${job.id}`, "held", [ANA], "The report is made."],
        );
        const mailEntries = (await world.history(job.id)).filter((entry) => entry.field === "mail");
        assert.deepEqual(
            mailEntries.map((entry) => (entry.new as { mail: string; text?: string }).text).filter(Boolean),
            ["not sent: account removed"],
        );
        assert.deepEqual(world.server.received(), []);
    });

    it("holds the result reply of a team member's completion with an answer, and blocks the job (AC-2)", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const world = await startDaemonWorld({
            "Make the report": [
                calls({ name: "mark_request", arguments: { marked: true } }),
                untilAnswerSteps(),
                { hold },
            ],
        });
        const job = await world.heldJobOf("Make the report");
        await world.invoke("mail.accounts.remove", { name: "intern" });

        await world.invoke("jobs.complete", { job: job.id, justification: "Internal: done", answer: "It is done." });

        const blocked = await world.untilBlocked(job.id);
        const line = heldMailLine("intern", [{ kind: "result", recipients: [ANA] }]);
        assert.equal(blocked.blockedReason, line);
        assert.equal(blocked.answer, undefined);
        assert.deepEqual((await blockEntryOf(world, job.id))?.author, { kind: "daemon" });
        const [row] = await world.outbox(job.id);
        assert.deepEqual([row?.state, row?.mailText], ["held", "It is done."]);
        release();
        assert.deepEqual(world.server.received(), []);
    });

    it("completes a job that owes nothing and starts and runs a To do job of the removed account (AC-3)", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const world = await startDaemonWorld({
            "First job": [untilAnswerSteps(), { hold }, completeWith("Done.")],
            "Second job": [untilAnswerSteps(), completeWith("Done too.")],
        });
        const first = await world.heldJobOf("First job");
        await world.invoke("mail.accounts.remove", { name: "intern" });

        release();
        await world.untilDone(first.id);
        const second = await createJob(
            world.ctx,
            world.jobOptions,
            {
                text: "Second job",
                idempotencyKey: "second",
                ...emailJobFields({ account: "intern", savedId: "saved-second" }),
            },
            webCaller,
        );
        await world.untilDone(second.id);

        assert.deepEqual(await world.outbox(first.id), []);
        assert.deepEqual(await world.outbox(second.id), []);
        assert.deepEqual(world.server.received(), []);
    });

    it("holds a lead's question to the sender in the job thread and blocks the job with its reason and the line (AC-4)", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const world = await startDaemonWorld({
            "Ask a question": [
                { hold },
                calls({ name: "block_job", arguments: { reason: "needs a server", mailText: "Which server?" } }),
            ],
        });
        const job = await world.heldJobOf("Ask a question");
        await world.invoke("mail.accounts.remove", { name: "intern" });

        release();
        const blocked = await world.untilBlocked(job.id);

        const line = heldMailLine("intern", [{ kind: "question", recipients: [ANA] }]);
        assert.equal(blocked.blockedReason, `needs a server\n\n${line}`);
        assert.equal((await blockEntryOf(world, job.id))?.author.kind, "agent");
        const [row] = await world.outbox(job.id);
        assert.deepEqual(
            [row?.state, row?.recipients, row?.mailText, row?.inReplyTo],
            ["held", [ANA], "Which server?", "<Ask-a-question@example.test>"],
        );
        assert.deepEqual(world.server.received(), []);
    });

    it("holds a lead's block of a job that holds mail, with no question to write, writing no new mail (AC-5)", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const world = await startDaemonWorld({
            "Ask again": [
                { hold },
                calls({ name: "block_job", arguments: { reason: "needs a server", mailText: "Which server?" } }),
            ],
        });
        const job = await world.heldJobOf("Ask again");
        // Owed at the removal, written without a wake so the sender leaves it: the lead's question repeats it.
        await writeMail(world.ctx.jobStore, (tx) =>
            tx.insertOutbox({
                key: `question:${job.id}:1`,
                job: job.id,
                account: "intern",
                kind: "question",
                recipients: [ANA],
                subject: "Ask again",
                mailText: "Which server?",
                inReplyTo: null,
                references: null,
            }),
        );
        await world.invoke("mail.accounts.remove", { name: "intern" });

        release();
        const blocked = await world.untilBlocked(job.id);

        const line = heldMailLine("intern", [{ kind: "question", recipients: [ANA] }]);
        assert.equal(blocked.blockedReason, `needs a server\n\n${line}`);
        const rows = await world.outbox(job.id);
        assert.deepEqual(
            rows.map((row) => [row.key, row.state]),
            [[`question:${job.id}:1`, "held"]],
        );
        assert.deepEqual(world.server.received(), []);
    });
});

// The question a job owes, written owed and without a wake, so the sender leaves it until the account is removed.
const insertOwedQuestion = (world: DaemonWorld, job: string, key: string, kind: "question" | "result" = "question") =>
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

describe("an In progress job holds its owed mail at its lead's turn end", { timeout: TEST_TIMEOUT_MS }, () => {
    it("blocks the job with the account line, the daemon as author and the resume hold, with no reminder (AC-1)", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const world = await startDaemonWorld({ "Running work": [{ hold }] }, { turnEndRule: true });
        const job = await world.heldJobOf("Running work");
        await insertOwedQuestion(world, job.id, `question:${job.id}:1`);
        await world.invoke("mail.accounts.remove", { name: "intern" });

        release();
        const blocked = await world.untilBlocked(job.id);

        const line = heldMailLine("intern", [{ kind: "question", recipients: [ANA] }]);
        assert.equal(blocked.blockedReason, line);
        // biome-ignore lint/suspicious/noThenProperty: `then` is the field name S-004 gives the job's hold
        assert.deepEqual(blocked.hold, { line, then: "resume" });
        assert.deepEqual((await blockEntryOf(world, job.id))?.author, { kind: "daemon" });
        // The lead's one request is the one the hold released: a reminder would have made a second.
        assert.equal(world.requests["Running work"], 1);
    });

    it("holds a Blocked job's question, an In progress job's question and a Done job's result reply at one removal (AC-2)", async () => {
        const hold = { blocked: Promise.withResolvers<void>(), done: Promise.withResolvers<void>() };
        const running = Promise.withResolvers<void>();
        const world = await startDaemonWorld(
            {
                "Blocked work": [
                    { hold: hold.blocked.promise },
                    calls({ name: "block_job", arguments: { reason: "needs a server", mailText: "Which server?" } }),
                ],
                "Done work": [untilAnswerSteps(), { hold: hold.done.promise }, completeWith("All done.")],
                "Running work": [{ hold: running.promise }],
            },
            { turnEndRule: true },
        );
        const blockedJob = await world.heldJobOf("Blocked work");
        hold.blocked.resolve();
        await world.untilBlocked(blockedJob.id);
        const doneJob = await world.heldJobOf("Done work");
        hold.done.resolve();
        await world.untilDone(doneJob.id);
        const runningJob = await world.heldJobOf("Running work");
        await insertOwedQuestion(world, blockedJob.id, "question:owed:blocked");
        await insertOwedQuestion(world, doneJob.id, "result:owed:done", "result");
        await insertOwedQuestion(world, runningJob.id, "question:owed:running");

        const result = await world.invoke("mail.accounts.remove", { name: "intern" });

        const doneNumber = (await world.ctx.jobStore.getJob(doneJob.id)).number;
        assert.deepEqual(result, { heldResultReplies: [doneNumber] });
        const question = heldMailLine("intern", [{ kind: "question", recipients: [ANA] }]);
        const blocked = await world.ctx.jobStore.getJob(blockedJob.id);
        assert.equal(blocked.blockedReason, `needs a server\n\n${question}`);
        const done = await world.ctx.jobStore.getJob(doneJob.id);
        assert.equal(done.status, "done");
        assert.equal(done.hold, undefined);
        const rowOf = async (id: string, key: string) => (await world.outbox(id)).find((row) => row.key === key)?.state;
        assert.deepEqual(
            [
                await rowOf(blockedJob.id, "question:owed:blocked"),
                await rowOf(doneJob.id, "result:owed:done"),
                await rowOf(runningJob.id, "question:owed:running"),
            ],
            ["held", "held", "held"],
        );

        running.resolve();
        const stopped = await world.untilBlocked(runningJob.id);
        assert.equal(stopped.blockedReason, question);
        // biome-ignore lint/suspicious/noThenProperty: `then` is the field name S-004 gives the job's hold
        assert.deepEqual(stopped.hold, { line: question, then: "resume" });
        assert.equal(world.requests["Running work"], 1);
    });
});

describe("naming an account releases a held job's mail", { timeout: TEST_TIMEOUT_MS }, () => {
    it("leaves a held job Blocked with its hold when the removed account is added again (AC-1)", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const world = await startDaemonWorld(heldCompletionScript(hold));
        const blocked = await heldCompletion(world, release);

        await world.createAccount("intern", world.server, OWNED);
        await world.untilReady("intern");

        const after = await world.ctx.jobStore.getJob(blocked.id);
        assert.equal(after.status, "blocked");
        assert.deepEqual(after.hold, blocked.hold);
        assert.deepEqual(
            (await world.outbox(blocked.id)).map((row) => row.state),
            ["held"],
        );
        assert.deepEqual(world.server.received(), []);
    });

    it("refuses a monitored, removed, unknown or SMTP-less account and leaves the job Blocked with its hold (AC-2)", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const world = await startDaemonWorld(heldCompletionScript(hold));
        const blocked = await heldCompletion(world, release);
        const monitored = { kind: "monitored", address: "watch@example.test", imap_host: "127.0.0.1" };
        await world.invoke("mail.accounts.create", {
            name: "watch",
            ...monitored,
            imap_port: world.server.imapPort,
            imap_security: "none",
            auth: "password",
            password: PASSWORD,
        });
        const withoutSmtp = {
            name: "nosmtp",
            kind: "owned",
            address: "nosmtp@example.test",
            imap_host: "127.0.0.1",
            imap_port: world.server.imapPort,
            imap_security: "none",
            auth: "password",
            password: PASSWORD,
        };
        await world.invoke("mail.accounts.create", withoutSmtp);

        for (const name of ["watch", "intern", "ghost", "nosmtp"]) {
            await assert.rejects(
                world.invoke("jobs.resume", { job: blocked.id, mailAccount: name }),
                refusedWith("invalid_input"),
                name,
            );
        }

        const after = await world.ctx.jobStore.getJob(blocked.id);
        assert.equal(after.status, "blocked");
        assert.deepEqual(after.hold, blocked.hold);
        assert.deepEqual(
            (await world.outbox(blocked.id)).map((row) => row.state),
            ["held"],
        );
    });

    it("sends the held reply once from intern added again and completes the job with no model turn (AC-3)", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const world = await startDaemonWorld(heldCompletionScript(hold));
        const blocked = await heldCompletion(world, release);
        const requestsBefore = world.requests["Make the report"];
        await world.createAccount("intern", world.server, OWNED);
        await world.untilReady("intern");

        await world.invoke("jobs.resume", { job: blocked.id, mailAccount: "intern" });

        const done = await world.untilDone(blocked.id);
        await until("the reply to be sent", () => (world.server.received().length > 0 ? true : undefined), {
            timeoutMs: WAIT_MS,
        });
        const [mail, ...others] = world.server.received();
        assert.deepEqual(others, []);
        assert.deepEqual(mail?.envelope.to, [ANA]);
        const raw = mail?.raw.toString("utf8") ?? "";
        assert.match(raw, new RegExp(REPORT));
        assert.match(raw, /In-Reply-To: <Make-the-report@example\.test>/);
        assert.deepEqual(done.answer?.text, REPORT);
        assert.equal(done.hold, undefined);
        const sentRows = await until(
            "the outbox row to be marked sent",
            async () => {
                const states = (await world.outbox(blocked.id)).map((row) => row.state);
                return states.length === 1 && states[0] === "sent" ? states : undefined;
            },
            { timeoutMs: WAIT_MS },
        );
        assert.deepEqual(sentRows, ["sent"]);
        assert.equal(world.requests["Make the report"], requestsBefore);
    });

    it("sends the held reply from another owned account and sends nothing from intern (AC-3)", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const other = await startOtherServer();
        const world = await startDaemonWorld(heldCompletionScript(hold));
        const blocked = await heldCompletion(world, release);
        await world.createAccount("other", other, OTHER);
        await world.untilReady("other");

        await world.invoke("jobs.resume", { job: blocked.id, mailAccount: "other" });

        await world.untilDone(blocked.id);
        await until("the reply to be sent", () => (other.received().length > 0 ? true : undefined), {
            timeoutMs: WAIT_MS,
        });
        assert.equal(other.received().length, 1);
        assert.match(other.received()[0]?.raw.toString("utf8") ?? "", new RegExp(`From: ${OTHER}`));
        assert.deepEqual(world.server.received(), []);
    });

    it("holds back a reply to a sender the named account doesn't allow, with its notice (AC-3, REQ-012)", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const other = await startOtherServer();
        const world = await startDaemonWorld(heldCompletionScript(hold));
        const blocked = await heldCompletion(world, release);
        await world.createAccount("other", other, OTHER, { allow: ["@example.net"] });
        await world.untilReady("other");
        await world.invoke("mail.notices.set", { to: "ops@example.test", from: "other" });

        await world.invoke("jobs.resume", { job: blocked.id, mailAccount: "other" });

        await world.untilDone(blocked.id);
        await until("the notice to be sent", () => (other.received().length > 0 ? true : undefined), {
            timeoutMs: WAIT_MS,
        });
        assert.deepEqual(
            other.received().map((mail) => mail.envelope.to),
            [["ops@example.test"]],
        );
        const rows = await world.outbox(blocked.id);
        assert.deepEqual(
            rows.filter((row) => row.key.startsWith("result:")).map((row) => row.state),
            ["held_back"],
        );
        assert.deepEqual(world.server.received(), []);
    });

    it("sends the owed mail of a blocked and of a completing In progress job, each once (AC-4)", async () => {
        const holds = { blocking: Promise.withResolvers<void>(), completing: Promise.withResolvers<void>() };
        const other = await startOtherServer();
        const world = await startDaemonWorld({
            "Blocking work": [
                { hold: holds.blocking.promise },
                calls({ name: "block_job", arguments: { reason: "needs a server", mailText: "Which server?" } }),
            ],
            "Completing work": [untilAnswerSteps(), { hold: holds.completing.promise }, completeWith("All done.")],
        });
        const blocking = await world.heldJobOf("Blocking work");
        const completing = await world.heldJobOf("Completing work");
        await insertOwedQuestion(world, blocking.id, "question:owed:blocking");
        await insertOwedQuestion(world, completing.id, "question:owed:completing");
        await world.createAccount("other", other, OTHER);
        await world.untilReady("other");
        await world.invoke("mail.accounts.remove", { name: "intern" });
        holds.blocking.resolve();
        holds.completing.resolve();
        await world.untilBlocked(blocking.id);
        await world.untilBlocked(completing.id);

        await world.invoke("jobs.resume", { job: blocking.id, mailAccount: "other" });
        await world.invoke("jobs.resume", { job: completing.id, mailAccount: "other" });

        await world.untilDone(completing.id);
        await until("the three mails to be sent", () => (other.received().length >= 3 ? true : undefined), {
            timeoutMs: WAIT_MS,
        });
        const first = await world.ctx.jobStore.getJob(blocking.id);
        assert.equal(first.status, "blocked");
        assert.equal(first.blockedReason, "needs a server");
        assert.equal(first.hold, undefined);
        const texts = other.received().map((mail) => mail.raw.toString("utf8"));
        assert.equal(texts.length, 3);
        assert.equal(texts.filter((text) => text.includes("Which server?")).length, 1);
        assert.equal(texts.filter((text) => text.includes("Owed text")).length, 2);
        for (const job of [blocking, completing]) {
            await until(
                "the outbox rows to be marked sent",
                async () => ((await world.outbox(job.id)).every((row) => row.state === "sent") ? true : undefined),
                { timeoutMs: WAIT_MS },
            );
        }
        assert.deepEqual(world.server.received(), []);
    });
});

describe("a held completion has the block's guard, and a held job holds the rest", { timeout: TEST_TIMEOUT_MS }, () => {
    it("refuses a completion while an invoked agent runs and holds it once the agent has ended (AC-5)", async () => {
        const holds = {
            lead: Promise.withResolvers<void>(),
            leadRun: Promise.withResolvers<void>(),
            invoked: Promise.withResolvers<void>(),
        };
        const world = await startDaemonWorld({
            "Make the report": [
                calls({ name: "mark_request", arguments: { marked: true } }),
                untilAnswerSteps({
                    name: "invoke",
                    arguments: {
                        agents: [{ role: DEFAULT_LEAD_ROLE, contextMode: "clean", jobPrompt: "Invoked work" }],
                        // biome-ignore lint/suspicious/noThenProperty: `then` is the invoke tool's parameter name
                        then: "steerable",
                    },
                }),
                { hold: holds.lead.promise, afterwards: completeWith(REPORT) },
                { hold: holds.leadRun.promise },
            ],
            "Invoked work": [{ hold: holds.invoked.promise }],
        });
        const job = await world.heldJobOf("Make the report");
        await until(
            "the lead and the invoked agent to wait",
            () => (world.requests["Make the report"] === 3 && world.requests["Invoked work"] === 1 ? true : undefined),
            { timeoutMs: WAIT_MS },
        );
        await insertOwedQuestion(world, job.id, "question:owed:report");
        await world.invoke("mail.accounts.remove", { name: "intern" });

        holds.lead.resolve();
        await until("the lead to get the refusal", () => (world.requests["Make the report"] === 4 ? true : undefined), {
            timeoutMs: WAIT_MS,
        });
        assert.match(world.toolResults["Make the report"] ?? "", /invocation \S+ is still running/);
        await assert.rejects(
            world.invoke("jobs.complete", { job: job.id, justification: "Internal: done", answer: "It is done." }),
            refusedWith("invalid_input"),
        );
        assert.equal((await world.ctx.jobStore.getJob(job.id)).status, "in_progress");

        holds.invoked.resolve();
        const leadConversation = (await leadConversationOf(world.ctx.host, job.id)) as string;
        await until(
            "the invoked agent's report to reach the lead",
            async () =>
                (await readConversationMeta(world.ctx.host, leadConversation))?.awaiting.length === 0
                    ? true
                    : undefined,
            { timeoutMs: WAIT_MS },
        );
        await world.invoke("jobs.complete", { job: job.id, justification: "Internal: done", answer: "It is done." });

        const blocked = await world.untilBlocked(job.id);
        assert.equal(blocked.answer, undefined);
        await until(
            "the lead's run to end",
            async () => ((await world.ctx.host.conversationInfo(leadConversation))?.busy === false ? true : undefined),
            { timeoutMs: WAIT_MS },
        );
        assert.equal(world.requests["Make the report"], 4);
    });
});

describe("a job held for a removed account takes no other input (AC-003.7)", { timeout: TEST_TIMEOUT_MS }, () => {
    const entryCount = async (world: DaemonWorld, conversation: string) =>
        (await world.ctx.host.readEntries(conversation, { limit: 1000 })).entries.length;

    it("refuses a submit and a resume without an account conflict and gives the steering tools an error result, adding nothing to the lead (AC-3)", async () => {
        const reportHold = Promise.withResolvers<void>();
        const steerHold = Promise.withResolvers<void>();
        const deskHold = Promise.withResolvers<void>();
        const steerArguments = { conversationId: "", message: "carry on", mode: "followUp" };
        const deskArguments = { conversationId: "", message: "carry on", mode: "followUp" };
        const world = await startDaemonWorld(
            {
                "Make the report": [
                    calls({ name: "mark_request", arguments: { marked: true } }),
                    untilAnswerSteps(),
                    { hold: reportHold.promise },
                    completeWith(REPORT),
                ],
                "Steer the report": [{ hold: steerHold.promise }, calls({ name: "steer", arguments: steerArguments })],
                "Desk steers the report": [
                    { hold: deskHold.promise },
                    calls({ name: "send_to_conversation", arguments: deskArguments }),
                ],
            },
            { hasDesk: true },
        );
        const report = await world.heldJobOf("Make the report");
        await world.heldJobOf("Steer the report");
        const reportLead = (await leadConversationOf(world.ctx.host, report.id)) as string;
        steerArguments.conversationId = reportLead;
        deskArguments.conversationId = reportLead;
        await world.invoke("mail.accounts.remove", { name: "intern" });
        reportHold.resolve();
        const blocked = await world.untilBlocked(report.id);
        await until(
            "the report's lead to end its run",
            async () => ((await world.ctx.host.conversationInfo(reportLead))?.busy === false ? true : undefined),
            { timeoutMs: WAIT_MS },
        );
        const before = await entryCount(world, reportLead);

        await assert.rejects(
            world.invoke("conversations.submit", {
                conversationId: reportLead,
                content: "carry on",
                requestId: "held-submit",
            }),
            refusedWith("conflict"),
        );
        await assert.rejects(world.invoke("jobs.resume", { job: report.id }), refusedWith("conflict"));
        await assert.rejects(
            world.invoke("jobs.resume", { job: report.id, text: "carry on" }),
            refusedWith("conflict"),
        );
        steerHold.resolve();
        await until(
            "the steerer to be given the steer's result",
            () => world.toolResults["Steer the report"] !== undefined,
            { timeoutMs: WAIT_MS },
        );
        assert.match(world.toolResults["Steer the report"] ?? "", /^The steer was refused:/);
        assert.ok((world.toolResults["Steer the report"] ?? "").includes(blocked.hold?.line ?? "no line"));
        const { conversationId: deskId } = (await world.invoke("desk.get", {})) as { conversationId: string };
        const { submissionId } = (await world.invoke("conversations.submit", {
            conversationId: deskId,
            content: "Desk steers the report",
            requestId: "desk-held",
        })) as { submissionId: string };
        deskHold.resolve();
        const waited = (await world.invoke("submissions.wait", { submissionId, timeoutMs: WAIT_MS })) as {
            state: string;
        };

        assert.equal(waited.state, "done");
        assert.match(world.toolResults["Desk steers the report"] ?? "", /^send_to_conversation was refused:/);
        const after = await world.ctx.jobStore.getJob(report.id);
        assert.equal(after.status, "blocked");
        assert.deepEqual(after.hold, blocked.hold);
        assert.equal(await entryCount(world, reportLead), before);
    });

    it("ends a held job Done on a cancel and never sends its held mail, even when the account is added again (AC-4)", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const world = await startDaemonWorld(heldCompletionScript(hold));
        const blocked = await heldCompletion(world, release);

        await world.invoke("jobs.cancel", { job: blocked.id, justification: "The report is no longer wanted" });
        await world.createAccount("intern", world.server, OWNED);
        await world.untilReady("intern");

        const done = await world.ctx.jobStore.getJob(blocked.id);
        assert.equal(done.status, "done");
        assert.equal(done.hold, undefined);
        assert.ok((await world.outbox(blocked.id)).every((row) => row.state === "held"));
        assert.deepEqual(world.server.received(), []);
    });

    it("holds a job of the account when its lead completes it, after the account was removed and added again under the same name (AC-5)", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const world = await startDaemonWorld(heldCompletionScript(hold));
        const job = await world.heldJobOf("Make the report");
        await world.invoke("mail.accounts.remove", { name: "intern" });
        await world.createAccount("intern", world.server, OWNED);
        await world.untilReady("intern");

        release();
        const blocked = await world.untilBlocked(job.id);

        const line = heldMailLine("intern", [{ kind: "result", recipients: [ANA] }]);
        // biome-ignore lint/suspicious/noThenProperty: `then` is the field name S-004 gives the job's hold
        assert.deepEqual(blocked.hold, { line, then: "complete" });
        assert.deepEqual(
            (await world.outbox(job.id)).map((row) => row.state),
            ["held"],
        );
        assert.deepEqual(world.server.received(), []);
    });
});

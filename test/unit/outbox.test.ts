/**
 * The outbox's decision on a result reply (S-009 REQ-015, AC-015.3): the stored email of a result reply may hold at
 * most the bound of bytes. A reply over the bound is refused by the outbox itself, never stored or sent, with a
 * `refused` history entry carrying the daemon's reason and one refused-mail notice when a notice address is set; a
 * reply under it goes out as before. The outbox runs over a job store on a temporary SQLite file and the fake mail
 * server, with the accounts and the notice settings given directly. The decision is recorded in the outbox row's
 * state, so a test reads the row, not a delay, to know that no second mail follows.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { openHostDatabase } from "../../src/host/harness_host.ts";
import type { JobAuthor } from "../../src/jobs/job_model.ts";
import { createJobStore, migrateJobStore } from "../../src/jobs/job_store.ts";
import type { MailAccount, MailNotice } from "../../src/mail/mail_model.ts";
import { registerMailPolicy } from "../../src/mail/mail_policy.ts";
import { emailJobFields, type OutboxRow, type OutboxState, readMail, writeMail } from "../../src/mail/mail_store.ts";
import { parseMessage } from "../../src/mail/mime.ts";
import { createMailPolicy, createOutbox, modelErrorMail } from "../../src/mail/outbox.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { startFakeMailServer } from "../support/fake_mail_server.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const WAIT_MS = scaled(20_000);
const quietLogger = createLogger({ stream: { write: () => true } });
const lead: JobAuthor = { kind: "agent", conversationId: "c-1", role: "lead" };
const daemon: JobAuthor = { kind: "daemon" };
const OWNED = "bob@example.test";
const PASSWORD = "pw";
const ANA = "ana@example.com";
const OPS = "ops@example.com";
const SUBJECT = "Make the report";
const ANSWER = "The report is attached.";
const REPORT_BYTES = Buffer.alloc(8192, 0x61);
const LOWERED_BOUND = 4096;
const ROOMY_BOUND = 1_000_000;
const NOTICE: MailNotice = { to: OPS, from: "work" };

type MailHistoryEntry = { mail: string; [field: string]: unknown };

/** A result reply owed for a completed, marked email job whose answer attaches an 8 KiB file. */
async function completeWithReport(options: { bound: number; hasNotice: boolean }) {
    const env = await createHermeticEnv();
    const db = await openHostDatabase(join(env.dataDir, "bob.sqlite"));
    deferCleanup(() => db.close());
    await migrateJobStore(db, COMPONENT_SCHEMAS);
    const jobStore = createJobStore(db);
    const server = await startFakeMailServer();
    server.addAccount({ address: OWNED, login: OWNED, password: PASSWORD });
    const accounts: MailAccount[] = [
        {
            name: "work",
            kind: "owned",
            address: OWNED,
            imapHost: "127.0.0.1",
            imapPort: server.imapPort,
            imapSecurity: "none",
            smtpHost: "127.0.0.1",
            smtpPort: server.smtpPort,
            smtpSecurity: "none",
            login: OWNED,
            auth: "password",
            checkIntervalSeconds: 60,
            allow: [],
            triageRole: "triage",
            blocked: [],
            trusted: [],
        },
    ];
    const notice = options.hasNotice ? NOTICE : undefined;
    const outbox = createOutbox({
        jobStore,
        accounts: () => accounts,
        notice: () => notice,
        credential: async (owned) => ({ user: owned.login, password: PASSWORD }),
        isReady: () => true,
        fail: (name, error) => assert.fail(`the account ${name} failed: ${error.message}`),
        logger: quietLogger,
        maxStoredMailBytes: options.bound,
    });
    deferCleanup(() => outbox.stopAll());
    const policy = createMailPolicy({
        jobStore,
        accounts: () => accounts,
        notice: () => notice,
        mailDir: join(env.dataDir, "mail"),
        committed: () => outbox.wake(),
    });
    outbox.startAccount(accounts[0] as MailAccount);

    const raw = `From: ${ANA}\r\nTo: ${OWNED}\r\nSubject: ${SUBJECT}\r\n\r\nplease look\r\n`;
    const messageId = "<make-the-report@example.test>";
    const saved = await writeMail(jobStore, (tx) =>
        tx.saveMessage({
            account: "work",
            accountKind: "owned",
            uidvalidity: 1,
            uid: 1,
            messageId,
            inReplyTo: null,
            references: null,
            sender: ANA,
            subject: SUBJECT,
            date: "2026-11-19T10:00:00.000Z",
            raw: Buffer.from(raw),
            size: raw.length,
            attachments: [],
            route: "new",
            job: null,
        }),
    );
    const { job: created } = await jobStore.insertJob({
        letter: "E",
        requestText: "mail",
        origin: { kind: "request", wayIn: "email" },
        ...emailJobFields({ account: "work", savedId: saved.id, messageId }),
        leadStart: {},
    });
    await writeMail(jobStore, (tx) => tx.recordIntakeOutcome(saved.id, { outcome: "job_created", job: created.id }));
    await jobStore.applyAction(created.id, "start", {}, daemon);
    await jobStore.setRequestMark(created.id, true, lead);
    await jobStore.updateFields(created.id, { definitionOfDone: "The report is made" }, lead);
    const file = await jobStore.stageAnswerFile(created.id, join(env.root, "out", "report.pdf"));
    await jobStore.appendAnswerChunk(file, REPORT_BYTES);
    const job = await jobStore.getJob(created.id);
    assert.equal((await policy.forComplete({ job, author: lead, mailText: ANSWER })).kind, "owe");
    deferCleanup(registerMailPolicy(jobStore, policy));
    await jobStore.applyAction(
        job.id,
        "complete",
        {
            justification: "Internal: the report was generated by the nightly script",
            answer: { text: ANSWER, stagedFiles: [file] },
        },
        lead,
    );

    const rowsIn = (state: OutboxState): Promise<OutboxRow[]> => readMail(jobStore, (tx) => tx.rowsInState(state));
    return {
        server,
        job,
        rowsIn,
        /** True once no row waits for a send: nothing owed or sending can still become a second mail. */
        isSettled: async () => (await rowsIn("owed")).length === 0 && (await rowsIn("sending")).length === 0,
        async mailEntries(): Promise<MailHistoryEntry[]> {
            const { entries } = await jobStore.listHistory(job.id, {});
            return entries.filter((entry) => entry.field === "mail").map((entry) => entry.new as MailHistoryEntry);
        },
    };
}

type World = Awaited<ReturnType<typeof completeWithReport>>;

/** Waits until a row of the kind is in the state, then until no row is owed or sending. */
async function untilSettledWith(world: World, state: OutboxState, kind: string): Promise<OutboxRow[]> {
    const rows = await until(
        `a ${kind} row ${state}`,
        async () => {
            const found = (await world.rowsIn(state)).filter((row) => row.kind === kind);
            return found.length > 0 ? found : undefined;
        },
        { timeoutMs: WAIT_MS },
    );
    await until("no row owed or sending", async () => ((await world.isSettled()) ? true : undefined), {
        timeoutMs: WAIT_MS,
    });
    return rows;
}

describe("a result reply too large to store", { timeout: TEST_TIMEOUT_MS }, () => {
    it("sends nothing and writes a refused entry with the daemon's reason, mailing no notice without an address (AC-1, AC-2, AC-3)", async () => {
        const world = await completeWithReport({ bound: LOWERED_BOUND, hasNotice: false });
        const [refusedRow] = await untilSettledWith(world, "refused", "result");
        const refused = (await world.mailEntries()).find((entry) => entry.mail === "refused");
        assert.equal(refusedRow?.job, world.job.id);
        assert.equal(world.server.received().length, 0, "nothing reaches the server");
        assert.equal(refused?.text, "refused by The Intern: too large to store");
        assert.equal(refused?.serverAnswer, undefined);
        assert.match(String(refused?.daemonReason), /too large to store/);
        assert.equal((await world.rowsIn("sent")).length, 0, "no notice is owed or sent");
    });

    it("sends the notice address one refused-mail notice giving the daemon's reason (AC-3)", async () => {
        const world = await completeWithReport({ bound: LOWERED_BOUND, hasNotice: true });
        const [noticeRow] = await untilSettledWith(world, "sent", "notice");
        const [notice] = world.server.received();
        assert.equal(world.server.received().length, 1, "only the notice");
        assert.deepEqual(notice?.envelope.to, [OPS]);
        assert.equal(noticeRow?.job, world.job.id);
        const parsed = await parseMessage((notice as { raw: Buffer }).raw);
        assert.match(parsed.text, /The Intern refused/);
        assert.match(parsed.text, /too large to store/);
        assert.doesNotMatch(parsed.text, /Server answer/);
        const entries = (await world.mailEntries()).filter((entry) => entry.mail === "refused");
        assert.equal(entries.length, 1);
    });

    it("sends the reply as before while the message is under the bound (AC-5)", async () => {
        const world = await completeWithReport({ bound: ROOMY_BOUND, hasNotice: true });
        await untilSettledWith(world, "sent", "result");
        const [mail] = world.server.received();
        assert.equal(world.server.received().length, 1);
        assert.deepEqual(mail?.envelope.to, [ANA]);
        const parsed = await parseMessage((mail as { raw: Buffer }).raw);
        assert.equal(parsed.attachments.length, 1);
    });
});

const STARTED = {
    model: "openai/gpt-x",
    kind: "failed",
    message: "no access",
    since: "2026-11-04T10:00:00.000Z",
} as const;

/** The hook Email registers, run in one job store transaction, with the notice settings given. */
async function startError(notice: MailNotice | undefined, refuseAfterChangeTo?: string) {
    const env = await createHermeticEnv();
    const db = await openHostDatabase(join(env.dataDir, "bob.sqlite"));
    deferCleanup(() => db.close());
    await migrateJobStore(db, COMPONENT_SCHEMAS);
    const jobStore = createJobStore(db);
    const work = { name: "work", kind: "owned", address: OWNED, smtpHost: "127.0.0.1" } as MailAccount;
    let wakes = 0;
    const hook = modelErrorMail({ accounts: () => [work], notice: () => notice, committed: () => wakes++ });
    const committed = await jobStore.transaction((tx) => hook(tx, STARTED));
    committed?.();
    if (refuseAfterChangeTo !== undefined) {
        const outbox = createOutbox({
            jobStore,
            accounts: () => [work],
            notice: () => ({ to: refuseAfterChangeTo, from: "work" }),
            credential: async () => assert.fail("nothing is sent"),
            isReady: () => false,
            fail: () => assert.fail("nothing fails"),
            logger: quietLogger,
        });
        const [row] = await readMail(jobStore, (tx) => tx.rowsInState("owed"));
        await outbox.record(row as OutboxRow, work, { kind: "refused", answer: "550 no such user" });
    }
    return { rows: await readMail(jobStore, (tx) => tx.rowsInState("owed")), wakes };
}

describe("the email a pi agent error owes", () => {
    it("is one notice row with no job, to the notice address from its account, then a wake, ac_013_3", async () => {
        const { rows, wakes } = await startError(NOTICE);

        const [row, ...others] = rows;
        assert.deepEqual(others, []);
        const { key, job, account, kind, recipients, subject } = row as OutboxRow;
        assert.deepEqual(
            { key, job, account, kind, recipients, subject },
            {
                key: `model-error:openai/gpt-x:${STARTED.since}`,
                job: null,
                account: "work",
                kind: "notice",
                recipients: [OPS],
                subject: "pi agent error on openai/gpt-x",
            },
        );
        assert.equal(wakes, 1);
    });

    it("owes no refused-mail notice, also after the notice address changed, ac_022_4", async () => {
        const { rows } = await startError(NOTICE, "new-ops@example.com");

        assert.deepEqual(rows, []);
    });

    it("is none while no notice address is set, ac_013_3", async () => {
        const { rows, wakes } = await startError(undefined);

        assert.deepEqual(rows, []);
        assert.equal(wakes, 0);
    });
});

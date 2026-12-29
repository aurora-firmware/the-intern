/**
 * Sending owed mail (S-009 REQ-012 to REQ-015, REQ-022; ADR-001 decision 4): each account's sender takes its `owed`
 * rows oldest first against the fake mail server. The senders run in the test process over a daemon's job store; the
 * accounts and the notice settings are given directly.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { CredentialFailure } from "../../src/accounts/sign_in.ts";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import type { DaemonComponent, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import type { JobAuthor } from "../../src/jobs/job_model.ts";
import type { Job } from "../../src/jobs/job_store.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import type { MailAccount, MailNotice } from "../../src/mail/mail_model.ts";
import { registerMailPolicy } from "../../src/mail/mail_policy.ts";
import { emailJobFields, type OutboxRow, type OutboxState, readMail, writeMail } from "../../src/mail/mail_store.ts";
import { parseMessage } from "../../src/mail/mime.ts";
import { createMailPolicy, createOutbox, type Outbox } from "../../src/mail/outbox.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { type FakeMailServer, startFakeMailServer } from "../support/fake_mail_server.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const WAIT_MS = scaled(20_000);
const quietLogger = createLogger({ stream: { write: () => true } });
const lead: JobAuthor = { kind: "agent", conversationId: "c-1", role: "lead" };
const daemon: JobAuthor = { kind: "daemon" };
const teamMember: JobAuthor = { kind: "team_member", wayIn: "web interface" };
const ADDRESS = "bob@example.test";
const PASSWORD = "pw";
const SENDER = "ana@example.test";
const SUBJECT = "Please look at this";
const NOTICE: MailNotice = { to: "team@example.test", from: "notices" };

const account = (extra: Partial<MailAccount> = {}): MailAccount => ({
    name: "work",
    kind: "owned",
    address: ADDRESS,
    imapHost: "127.0.0.1",
    imapPort: 143,
    imapSecurity: "none",
    smtpHost: "127.0.0.1",
    smtpPort: 25,
    smtpSecurity: "none",
    login: ADDRESS,
    auth: "password",
    checkIntervalSeconds: 60,
    allow: [],
    triageRole: "triage",
    blocked: [],
    trusted: [],
    ...extra,
});

async function closedPort(): Promise<number> {
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const { port } = holder.address() as { port: number };
    await new Promise((resolve) => holder.close(resolve));
    return port;
}

type World = {
    ctx: ServiceContext;
    server: FakeMailServer;
    outbox: Outbox;
    /** The accounts and the notice settings the senders read at each pass; a test changes them. */
    accounts: MailAccount[];
    settings: { notice: MailNotice | undefined; isReady: boolean; credentialFailure: Error | undefined };
    failures: { name: string; error: Error }[];
    emailJob(): Promise<Job>;
    plainJob(): Promise<Job>;
    /** Blocks the job by its lead with the mail text, as the block action does: the policy's row, then the wake. */
    block(job: Job, mailText: string): Promise<void>;
    complete(job: Job, mailText: string): Promise<void>;
    rowsIn(state: OutboxState): Promise<OutboxRow[]>;
    mailHistory(job: Job): Promise<{ mail: string; [field: string]: unknown }[]>;
};

async function start(): Promise<World> {
    const env = await createHermeticEnv();
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    fake.setResponses([async () => fauxAssistantMessage("done")]);
    deferCleanup(() => fake.unregister());
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    const server = await startFakeMailServer();
    server.addAccount({ address: ADDRESS, login: ADDRESS, password: PASSWORD });
    const agents = await createAgentsComponent({ logger: quietLogger });
    const jobs = await createJobsComponent({ agents, logger: quietLogger, turnEndRule: false });
    let captured: ServiceContext | undefined;
    const probe: DaemonComponent = {
        name: "probe",
        start: async (ctx) => {
            captured = ctx;
        },
    };
    const running = runTestDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: quietLogger,
        sections: agents.sections,
        components: [agents.component, jobs.component, ...COMPONENT_SCHEMAS, probe],
        operations: [...agents.operations, ...jobs.operations],
        prepareModels: (runtime) => {
            const implementation = getApiProvider(fake.api);
            if (!implementation) throw new Error("the fake model's api is not registered");
            runtime.models.registerNativeProvider(
                createProvider({
                    id: provider,
                    auth: { apiKey: { name: "Fake", resolve: async () => ({ auth: {} }) } },
                    models: fake.models,
                    api: { stream: implementation.stream, streamSimple: implementation.streamSimple },
                }),
            );
            return runtime.models;
        },
    });
    await until("the daemon to become ready", () => running.phase() === "ready", { timeoutMs: WAIT_MS });
    const ctx = captured as ServiceContext;
    const accounts = [
        account({ smtpPort: server.smtpPort }),
        account({ name: "notices", address: "intern@example.test", smtpPort: server.smtpPort }),
    ];
    const settings = {
        notice: NOTICE as MailNotice | undefined,
        isReady: true,
        credentialFailure: undefined as Error | undefined,
    };
    const failures: { name: string; error: Error }[] = [];
    const outbox = createOutbox({
        jobStore: ctx.jobStore,
        accounts: () => accounts,
        notice: () => settings.notice,
        credential: async (owned) => {
            if (settings.credentialFailure !== undefined) throw settings.credentialFailure;
            return { user: owned.login, password: PASSWORD };
        },
        isReady: () => settings.isReady,
        fail: (name, error) => {
            settings.isReady = false;
            failures.push({ name, error });
        },
        logger: quietLogger,
    });
    deferCleanup(() => outbox.stopAll());
    const policy = createMailPolicy({
        jobStore: ctx.jobStore,
        accounts: () => accounts,
        notice: () => settings.notice,
        mailDir: ctx.dirs.mailDir,
        committed: () => outbox.wake(),
    });
    deferCleanup(registerMailPolicy(ctx.jobStore, policy));
    let uid = 0;
    const startedJob = async (job: Job): Promise<Job> => {
        await ctx.jobStore.applyAction(job.id, "start", {}, daemon);
        return job;
    };
    return {
        ctx,
        server,
        outbox,
        accounts,
        settings,
        failures,
        async emailJob() {
            uid += 1;
            const raw = `From: ${SENDER}\r\nSubject: ${SUBJECT}\r\n\r\nhello`;
            const messageId = `<m${uid}@example.test>`;
            const saved = await writeMail(ctx.jobStore, (tx) =>
                tx.saveMessage({
                    account: "work",
                    accountKind: "owned",
                    uidvalidity: 1,
                    uid,
                    messageId,
                    inReplyTo: null,
                    references: null,
                    sender: SENDER,
                    subject: SUBJECT,
                    date: "2026-11-19T10:00:00.000Z",
                    raw: Buffer.from(raw),
                    size: raw.length,
                    attachments: [],
                    route: "new",
                    job: null,
                }),
            );
            const origin = { kind: "request", wayIn: "email" } as const;
            const { job } = await ctx.jobStore.insertJob({
                letter: "E",
                requestText: "mail",
                origin,
                ...emailJobFields({ account: "work", savedId: saved.id, messageId }),
                leadStart: {},
            });
            await writeMail(ctx.jobStore, (tx) =>
                tx.recordIntakeOutcome(saved.id, { outcome: "job_created", job: job.id }),
            );
            return startedJob(job);
        },
        async plainJob() {
            const origin = { kind: "request", wayIn: "web interface" } as const;
            const { job } = await ctx.jobStore.insertJob({ letter: "W", requestText: "typed", origin, leadStart: {} });
            return startedJob(job);
        },
        async block(job, mailText) {
            assert.equal((await policy.forBlock({ job, author: lead, mailText })).kind, "owe");
            await ctx.jobStore.applyAction(
                job.id,
                "block",
                { blockedReason: "needs input", questionText: mailText },
                lead,
            );
        },
        async complete(started, mailText) {
            await ctx.jobStore.updateFields(started.id, { definitionOfDone: "Answered" }, teamMember);
            const job = await ctx.jobStore.getJob(started.id);
            await ctx.jobStore.applyAction(
                job.id,
                "complete",
                {
                    justification: "the internal justification",
                    ...(mailText !== undefined && { answer: { text: mailText } }),
                },
                lead,
            );
        },
        rowsIn: (state) => readMail(ctx.jobStore, (tx) => tx.rowsInState(state)),
        async mailHistory(job) {
            const { entries } = await ctx.jobStore.listHistory(job.id, {});
            return entries.filter((entry) => entry.field === "mail").map((entry) => entry.new as never);
        },
    };
}

const received = (world: World) => world.server.received();

async function untilReceived(world: World, count: number): Promise<void> {
    await until(`${count} sent email(s)`, () => received(world).length >= count, { timeoutMs: WAIT_MS });
}

describe("sending owed mail", () => {
    it("sends the question of a block to the sender, as a reply with the mail text only (AC-1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await start();
        world.outbox.startAccount(world.accounts[0] as MailAccount);
        const job = await world.emailJob();

        await world.block(job, "Which schema?");

        await untilReceived(world, 1);
        const [mail] = received(world);
        assert.deepEqual(mail?.envelope.to, [SENDER]);
        const parsed = await parseMessage(mail?.raw as Buffer);
        assert.equal(parsed.text.trim(), "Which schema?");
        assert.equal(parsed.subject, SUBJECT);
        assert.equal(parsed.from, ADDRESS);
        assert.equal(parsed.inReplyTo, "<m1@example.test>");
        await until("the row to be sent", async () => (await world.rowsIn("sent")).length === 1, {
            timeoutMs: WAIT_MS,
        });
        const [row] = await world.rowsIn("sent");
        assert.equal(row?.messageId, parsed.messageId);
        const thread = await readMail(world.ctx.jobStore, (tx) => tx.jobsOfMessageIds([parsed.messageId as string]));
        assert.equal(thread.get(parsed.messageId as string), job.id);
        const sent = (await world.mailHistory(job)).filter((entry) => entry.mail === "sent");
        assert.deepEqual(sent, [{ mail: "sent", from: ADDRESS, to: [SENDER], subject: SUBJECT }]);
    });

    it("replies only for the marked job completed with a mail text, with that text and not the justification (AC-2)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await start();
        world.outbox.startAccount(world.accounts[0] as MailAccount);
        const [first, second, third] = [await world.emailJob(), await world.emailJob(), await world.emailJob()] as [
            Job,
            Job,
            Job,
        ];
        await world.ctx.jobStore.setRequestMark(first.id, true, teamMember);
        await world.ctx.jobStore.setRequestMark(third.id, true, teamMember);

        await world.complete(first, "All done.");
        await world.complete(second, "Unmarked text.");
        await world.ctx.jobStore.applyAction(third.id, "cancel", { justification: "no longer needed" }, lead);

        await untilReceived(world, 1);
        const [mail] = received(world);
        const parsed = await parseMessage(mail?.raw as Buffer);
        assert.equal(parsed.text.trim(), "All done.");
        assert.equal(parsed.inReplyTo, "<m1@example.test>");
        assert.doesNotMatch(parsed.text, /justification/);
        assert.equal(received(world).length, 1);
    });

    it("holds back an owed email whose recipient is no longer allowed and sends one notice (AC-3)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await start();
        const job = await world.emailJob();
        await world.block(job, "Which schema?");
        const owner = world.accounts[0] as MailAccount;
        owner.allow = ["@other.test"];

        world.outbox.startAccount(owner);
        world.outbox.startAccount(world.accounts[1] as MailAccount);

        await untilReceived(world, 1);
        const [mail] = received(world);
        assert.deepEqual(mail?.envelope.to, [NOTICE.to]);
        const parsed = await parseMessage(mail?.raw as Buffer);
        assert.match(parsed.subject, /held back/i);
        assert.equal(parsed.from, "intern@example.test");
        const [held] = await world.rowsIn("held_back");
        assert.deepEqual(held?.recipients, [SENDER]);
        const history = await world.mailHistory(job);
        assert.deepEqual(
            history.filter((entry) => entry.mail === "held_back"),
            [{ mail: "held_back", from: ADDRESS, to: [SENDER], subject: SUBJECT, notAllowed: [SENDER] }],
        );
        await until("the notice to be sent", async () => (await world.rowsIn("sent")).length === 1, {
            timeoutMs: WAIT_MS,
        });
        assert.equal((await world.rowsIn("sent"))[0]?.key, `notice:${held?.id}`);
        assert.equal(received(world).length, 1);
    });

    it("tries a refused result reply and a refused question to the notice address once each, with one notice (AC-4)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await start();
        world.outbox.startAccount(world.accounts[0] as MailAccount);
        world.outbox.startAccount(world.accounts[1] as MailAccount);
        world.server.refuseRecipient(SENDER, "550 5.1.1 no such user");
        world.server.refuseRecipient(NOTICE.to, "550 5.7.1 notice refused");
        const emailJob = await world.emailJob();
        await world.ctx.jobStore.setRequestMark(emailJob.id, true, teamMember);

        await world.complete(emailJob, "All done.");
        const plain = await world.plainJob();
        await world.block(plain, "Which schema?");

        await until("both rows to be refused", async () => (await world.rowsIn("refused")).length >= 3, {
            timeoutMs: WAIT_MS,
        });
        const refusedRows = await world.rowsIn("refused");
        assert.deepEqual(
            refusedRows.map((row) => row.key).sort(),
            [
                `question:${plain.id}:1`,
                `refused:${refusedRows.find((row) => row.key === `result:${emailJob.id}`)?.id}`,
                `result:${emailJob.id}`,
            ].sort(),
        );
        const result = refusedRows.find((row) => row.key === `result:${emailJob.id}`);
        assert.match(result?.serverAnswer as string, /no such user/);
        const question = refusedRows.find((row) => row.key === `question:${plain.id}:1`);
        assert.match(question?.serverAnswer as string, /notice refused/);
        const entries = (await world.mailHistory(emailJob)).filter((entry) => entry.mail === "refused");
        assert.equal(entries[0]?.serverAnswer, result?.serverAnswer);
        assert.equal((await world.mailHistory(plain)).filter((entry) => entry.mail === "refused").length, 1);
        assert.equal(world.server.received().length, 0);
        assert.equal((await world.rowsIn("owed")).length, 0);
    });

    it("keeps the row owed when the server fails before taking it, and sends it once the account is ready (AC-5)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await start();
        const owner = world.accounts[0] as MailAccount;
        owner.smtpPort = await closedPort();
        world.outbox.startAccount(owner);
        const job = await world.emailJob();

        await world.block(job, "Which schema?");

        await until("the account to be reported failing", () => world.failures.length === 1, { timeoutMs: WAIT_MS });
        assert.equal(world.failures[0]?.name, "work");
        assert.equal((await world.rowsIn("owed")).length, 1);
        assert.equal(received(world).length, 0);
        owner.smtpPort = world.server.smtpPort;
        world.settings.isReady = true;
        world.outbox.startAccount(owner);
        await untilReceived(world, 1);
        await until("the row to be sent", async () => (await world.rowsIn("sent")).length === 1, {
            timeoutMs: WAIT_MS,
        });
        assert.equal((await world.rowsIn("owed")).length, 0);
        assert.equal(received(world).length, 1);
    });

    it("keeps the row owed and reports needs_sign_in when the credential can't be used, then sends it once ready (S-009 AC-005.1, REQ-022)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await start();
        const owner = world.accounts[0] as MailAccount;
        world.settings.credentialFailure = new CredentialFailure(
            "needs_sign_in",
            "Account mail/work has no stored password.",
        );
        world.outbox.startAccount(owner);
        const job = await world.emailJob();

        await world.block(job, "Which schema?");

        await until("the account to be reported", () => world.failures.length === 1, { timeoutMs: WAIT_MS });
        assert.equal(world.failures[0]?.error, world.settings.credentialFailure);
        assert.equal((await world.rowsIn("sending")).length, 0);
        assert.equal((await world.rowsIn("owed")).length, 1);
        assert.equal(received(world).length, 0);
        world.settings.credentialFailure = undefined;
        world.settings.isReady = true;
        world.outbox.startAccount(owner);
        await untilReceived(world, 1);
        await until("the row to be sent", async () => (await world.rowsIn("sent")).length === 1, {
            timeoutMs: WAIT_MS,
        });
        assert.equal((await world.rowsIn("owed")).length, 0);
    });

    it("keeps a tool email owed and reports the credential failure when the credential can't be used (S-009 REQ-005, REQ-022)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await start();
        const owner = world.accounts[0] as MailAccount;
        world.outbox.startAccount(owner);
        const job = await world.plainJob();
        world.settings.credentialFailure = new CredentialFailure(
            "needs_sign_in",
            "Account mail/work has no stored password.",
        );

        const result = await world.outbox.sendFromTool({
            conversationId: "c-1",
            callId: "call-1",
            role: "lead",
            job: job.id,
            account: "work",
            to: [SENDER],
            subject: SUBJECT,
            text: "Hello",
            attachments: [],
        });

        assert.equal(result.kind, "waiting");
        assert.equal(world.failures[0]?.error, world.settings.credentialFailure);
        assert.equal((await world.rowsIn("sending")).length, 0);
        assert.equal((await world.rowsIn("owed")).length, 1);
        world.settings.credentialFailure = undefined;
        world.settings.isReady = true;
        world.outbox.startAccount(owner);
        await untilReceived(world, 1);
    });

    it("records a partly refused send as sent for the accepted recipient, with the refusal and one notice", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await start();
        world.outbox.startAccount(world.accounts[0] as MailAccount);
        world.outbox.startAccount(world.accounts[1] as MailAccount);
        world.server.refuseRecipient("nobody@example.test", "550 5.1.1 no such user");
        const job = await world.emailJob();
        const row = await writeMail(world.ctx.jobStore, (tx) =>
            tx.insertOutbox({
                key: `question:${job.id}:1`,
                job: job.id,
                account: "work",
                kind: "question",
                recipients: [SENDER, "nobody@example.test"],
                subject: SUBJECT,
                mailText: "Which schema?",
                inReplyTo: null,
                references: null,
            }),
        );

        world.outbox.wake();

        await until("the notice to be sent", async () => (await world.rowsIn("sent")).length === 2, {
            timeoutMs: WAIT_MS,
        });
        const sent = await world.rowsIn("sent");
        assert.deepEqual(sent.map((entry) => entry.key).sort(), [`question:${job.id}:1`, `refused:${row.id}`].sort());
        const history = await world.mailHistory(job);
        assert.deepEqual(
            history.filter((entry) => entry.mail === "sent" && entry.subject === SUBJECT),
            [{ mail: "sent", from: ADDRESS, to: [SENDER], subject: SUBJECT }],
        );
        const refused = history.filter((entry) => entry.mail === "refused");
        assert.equal(refused.length, 1);
        assert.deepEqual(refused[0]?.to, ["nobody@example.test"]);
        assert.match(refused[0]?.serverAnswer as string, /no such user/);
        assert.deepEqual(
            received(world)
                .map((mail) => mail.envelope.to)
                .sort(),
            [[SENDER], [NOTICE.to]],
        );
    });

    it("marks an email may_not_have_gone_out when the connection is lost after the data, and never sends it again", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await start();
        world.outbox.startAccount(world.accounts[0] as MailAccount);
        world.server.dropAfterData(true);
        const job = await world.emailJob();

        await world.block(job, "Which schema?");

        await until("the row to be marked", async () => (await world.rowsIn("may_not_have_gone_out")).length === 1, {
            timeoutMs: WAIT_MS,
        });
        const history = await world.mailHistory(job);
        assert.deepEqual(
            history.filter((entry) => entry.mail === "may_not_have_gone_out"),
            [{ mail: "may_not_have_gone_out", from: ADDRESS, to: [SENDER], subject: SUBJECT }],
        );
        assert.equal((await world.rowsIn("owed")).length, 0);
        assert.deepEqual(world.failures, []);
    });
});

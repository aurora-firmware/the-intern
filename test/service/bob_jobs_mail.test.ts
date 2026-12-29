/**
 * `bob jobs` for email jobs (T-447, CR-013, S-005 REQ-004, S-009 REQ-017, AC-017.1): `list --mail` keeps one account's
 * jobs and `list --category` the jobs of one mail category, `show` prints the email section of an email job with its
 * mail category and none for another, and `complete --answer` completes a marked email job whose sender receives the
 * text. The daemon runs in this process, with its local socket, the mail policy
 * and the sender over the fake mail server.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import type { DaemonComponent, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import type { JobAuthor } from "../../src/jobs/job_model.ts";
import type { Job } from "../../src/jobs/job_store.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createLocalSocketComponent } from "../../src/listeners/local_socket.ts";
import type { MailAccount } from "../../src/mail/mail_model.ts";
import { registerMailPolicy } from "../../src/mail/mail_policy.ts";
import { emailJobFields, writeMail } from "../../src/mail/mail_store.ts";
import { parseMessage } from "../../src/mail/mime.ts";
import { createMailPolicy, createOutbox } from "../../src/mail/outbox.ts";
import { runBob } from "../support/bob_process.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { type FakeMailServer, startFakeMailServer } from "../support/fake_mail_server.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const WAIT_MS = scaled(20_000);
const quietLogger = createLogger({ stream: { write: () => true } });
const daemonAuthor: JobAuthor = { kind: "daemon" };
const ADDRESS = "bob@example.test";
const PASSWORD = "pw";
const SENDER = "ann@example.test";
const SUBJECT = "Please look at this";

const account = (name: string): MailAccount => ({
    name,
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
});

type World = {
    env: HermeticEnv;
    server: FakeMailServer;
    ctx: ServiceContext;
    bob(args: string[]): ReturnType<typeof runBob>;
    emailJob(accountName: string, startsAt: number): Promise<Job>;
    plainJob(): Promise<Job>;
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
        components: [agents.component, jobs.component, createLocalSocketComponent(), ...COMPONENT_SCHEMAS, probe],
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
    const accounts = ["intern", "work"].map((name) => ({ ...account(name), smtpPort: server.smtpPort }));
    const outbox = createOutbox({
        jobStore: ctx.jobStore,
        accounts: () => accounts,
        notice: () => undefined,
        credential: async (owned) => ({ user: owned.login, password: PASSWORD }),
        isReady: () => true,
        fail: () => {},
        logger: quietLogger,
    });
    deferCleanup(() => outbox.stopAll());
    for (const owned of accounts) outbox.startAccount(owned);
    registerMailPolicy(
        ctx.jobStore,
        createMailPolicy({
            jobStore: ctx.jobStore,
            accounts: () => accounts,
            notice: () => undefined,
            mailDir: ctx.dirs.mailDir,
            committed: () => outbox.wake(),
        }),
    );
    const startedJob = async (job: Job): Promise<Job> => {
        await ctx.jobStore.applyAction(job.id, "start", {}, daemonAuthor);
        return job;
    };
    return {
        env,
        server,
        ctx,
        bob: (args) => runBob(args, { runtimeDir: env.runtimeDir, env: env.env }),
        async emailJob(accountName, uid) {
            const raw = `From: ${SENDER}\r\nSubject: ${SUBJECT}\r\n\r\nhello`;
            const messageId = `<m${uid}@example.test>`;
            const saved = await writeMail(ctx.jobStore, (tx) =>
                tx.saveMessage({
                    account: accountName,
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
                    attachments: [{ filename: "a.pdf", size: 12 }],
                    route: "new",
                    job: null,
                }),
            );
            const origin = { kind: "request", wayIn: "email" } as const;
            const { job } = await ctx.jobStore.insertJob({
                letter: "E",
                requestText: "mail",
                origin,
                ...emailJobFields({ account: accountName, savedId: saved.id, messageId }),
                leadStart: {},
            });
            await writeMail(ctx.jobStore, (tx) =>
                tx.recordIntakeOutcome(saved.id, { outcome: "job_created", job: job.id }),
            );
            return startedJob(job);
        },
        async plainJob() {
            const origin = { kind: "request", wayIn: "command line" } as const;
            const { job } = await ctx.jobStore.insertJob({ letter: "C", requestText: "typed", origin, leadStart: {} });
            return startedJob(job);
        },
    };
}

const scenario = (name: string, run: () => Promise<void>) => it(name, { timeout: TEST_TIMEOUT_MS }, run);

describe("bob jobs with email", () => {
    scenario("lists only the jobs of the account --mail names (AC-1)", async () => {
        const world = await start();
        const intern = await world.emailJob("intern", 1);
        const work = await world.emailJob("work", 2);

        const listed = await world.bob(["jobs", "list", "--mail", "intern"]);

        assert.equal(listed.status, 0, listed.stderr);
        assert.match(listed.stdout, new RegExp(intern.number));
        assert.doesNotMatch(listed.stdout, new RegExp(work.number));
    });

    scenario("lists only the jobs of the mail category --category names, with --mail too, ac_017_1", async () => {
        const world = await start();
        const request = await world.emailJob("intern", 1);
        const information = await world.emailJob("intern", 2);
        const otherAccount = await world.emailJob("work", 3);
        const uncategorised = await world.emailJob("intern", 4);
        await world.ctx.jobStore.setMailCategory(request.id, "Request", daemonAuthor);
        await world.ctx.jobStore.setMailCategory(information.id, "For information", daemonAuthor);
        await world.ctx.jobStore.setMailCategory(otherAccount.id, "Request", daemonAuthor);

        const byCategory = await world.bob(["jobs", "list", "--category", "Request", "--json"]);
        const byBoth = await world.bob(["jobs", "list", "--mail", "intern", "--category", "Request"]);
        const unknown = await world.bob(["jobs", "list", "--category", "request"]);

        assert.equal(byCategory.status, 0, byCategory.stderr);
        const { jobs } = JSON.parse(byCategory.stdout) as { jobs: { number: string; mailCategory?: string }[] };
        assert.deepEqual(jobs.map((job) => job.number).sort(), [request.number, otherAccount.number].sort());
        assert.deepEqual(new Set(jobs.map((job) => job.mailCategory)), new Set(["Request"]));
        assert.equal(byBoth.status, 0, byBoth.stderr);
        assert.match(byBoth.stdout, new RegExp(`^${request.number}  `));
        for (const other of [information, otherAccount, uncategorised]) {
            assert.doesNotMatch(byBoth.stdout, new RegExp(other.number));
        }
        assert.equal(unknown.status, 0, unknown.stderr);
        assert.equal(unknown.stdout, "");
    });

    scenario("shows the mail category of an email job, and none while the job has none, ac_017_1", async () => {
        const world = await start();
        const job = await world.emailJob("intern", 1);

        const before = await world.bob(["jobs", "show", job.number]);
        await world.ctx.jobStore.setMailCategory(job.id, "For information", daemonAuthor);
        const shown = await world.bob(["jobs", "show", job.number]);
        const json = await world.bob(["jobs", "show", job.number, "--json"]);

        assert.match(before.stdout, /^ {2}Category: \(none\)$/m);
        assert.equal(shown.status, 0, shown.stderr);
        assert.match(shown.stdout, /^ {2}Category: For information$/m);
        const data = JSON.parse(json.stdout) as { "jobs.get": { mailCategory?: string } };
        assert.equal(data["jobs.get"].mailCategory, "For information");
    });

    scenario(
        "shows an email job's account, sender, subject, message, attachments, thread and mark (AC-2)",
        async () => {
            const world = await start();
            const job = await world.emailJob("intern", 1);
            await world.ctx.jobStore.setRequestMark(job.id, true, daemonAuthor);

            const shown = await world.bob(["jobs", "show", job.number]);

            assert.equal(shown.status, 0, shown.stderr);
            assert.match(shown.stdout, /^Email:$/m);
            assert.match(shown.stdout, /Account: intern/);
            assert.match(shown.stdout, new RegExp(`Sender: ${SENDER}`));
            assert.match(shown.stdout, new RegExp(`Subject: ${SUBJECT}`));
            assert.match(shown.stdout, /Request mark: true/);
            assert.match(shown.stdout, /Saved message: \S*message\.eml/);
            assert.match(shown.stdout, /Attachment: a\.pdf \(12 bytes\) \S*a\.pdf/);
            assert.match(shown.stdout, new RegExp(`received ${SENDER} -> ${ADDRESS}: ${SUBJECT}`));
        },
    );

    scenario("carries the email data in the --json of show (AC-2)", async () => {
        const world = await start();
        const job = await world.emailJob("intern", 1);

        const shown = await world.bob(["jobs", "show", job.number, "--json"]);

        const data = JSON.parse(shown.stdout) as { "jobs.get": { email: { account: string }; requestMark: string } };
        assert.equal(data["jobs.get"].email.account, "intern");
        assert.equal(data["jobs.get"].requestMark, "false");
    });

    scenario("prints no email section for a job that didn't come by email (AC-4)", async () => {
        const world = await start();
        const job = await world.plainJob();

        const shown = await world.bob(["jobs", "show", job.number]);

        assert.equal(shown.status, 0, shown.stderr);
        assert.doesNotMatch(shown.stdout, /Email:|Request mark:|Category:/);
    });

    scenario("completes a marked email job with --answer and the sender receives the text (AC-3)", async () => {
        const world = await start();
        const job = await world.emailJob("intern", 1);
        await world.ctx.jobStore.setRequestMark(job.id, true, daemonAuthor);
        await world.ctx.jobStore.updateFields(job.id, { definitionOfDone: "Answered" }, daemonAuthor);

        const done = await world.bob(["jobs", "complete", job.number, "answered", "--answer", "All done."]);

        assert.equal(done.status, 0, done.stderr);
        assert.match(done.stdout, /Done/);
        await until("the result reply", () => world.server.received().length >= 1, { timeoutMs: WAIT_MS });
        const [mail] = world.server.received();
        assert.deepEqual(mail?.envelope.to, [SENDER]);
        assert.equal((await parseMessage(mail?.raw as Buffer)).text.trim(), "All done.");
    });

    scenario("refuses --mail-text with the usage and no operation call, exit 2 (AC-4)", async () => {
        const world = await start();
        const job = await world.emailJob("intern", 1);

        const done = await world.bob(["jobs", "complete", job.number, "answered", "--mail-text", "All done."]);

        assert.equal(done.status, 2);
        assert.match(done.stderr, /Unknown option .--mail-text.[\s\S]*Usage: bob jobs <command>/);
        assert.equal((await world.ctx.jobStore.getJob(job.id)).status, "in_progress");
    });
});

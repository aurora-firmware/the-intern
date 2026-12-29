/**
 * What Email gives Reminders (S-009 REQ-030; S-011 REQ-009, REQ-019; ADR-001 decision 4): one email for a key, with no
 * job behind it, sent at most once against the fake mail server, and left alone when it comes back to an inbox. The
 * daemon runs in this process with the mail component, whose `reminderMail` the tests call directly.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAccounts } from "../../src/accounts/accounts.ts";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { DaemonComponent, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createMailComponent, type MailComponentOptions } from "../../src/mail/mail_component.ts";
import { type NewOutboxRow, type OutboxRow, writeMail } from "../../src/mail/mail_store.ts";
import { parseMessage } from "../../src/mail/mime.ts";
import type { ReminderEmail } from "../../src/mail/reminder_mail.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { type FakeMailServer, startFakeMailServer } from "../support/fake_mail_server.ts";
import { webCaller } from "../support/held_mail_world.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until, within } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const WAIT_MS = scaled(20_000);
const ADDRESS = "bob@example.test";
const PASSWORD = "pw";
const ANN = "ann@example.org";
const TEAM = "team@example.org";
const KEY = "reminder:1:2026-03-02T09:00:00.000Z";
const NO_SUCH_USER = "550 5.1.1 No such user";

const scenario = (name: string, run: () => Promise<void>) => it(name, { timeout: TEST_TIMEOUT_MS }, run);

async function startServer(): Promise<FakeMailServer> {
    const server = await startFakeMailServer();
    server.addAccount({ address: ADDRESS, login: ADDRESS, password: PASSWORD });
    return server;
}

const PASSWORD_COMMAND_TOML = `auth = "password_command"\npassword_command = ["printf", "%s", "${PASSWORD}"]`;

const accountToml = (name: string, imapPort: number, rest: string): string =>
    `[[mail_account]]\nname = "${name}"\naddress = "${ADDRESS}"\nimap_host = "127.0.0.1"\nimap_port = ${imapPort}\n` +
    `imap_security = "none"\n${PASSWORD_COMMAND_TOML}\n${rest}\n`;

const ownedToml = (name: string, imapPort: number, smtpPort: number): string =>
    accountToml(
        name,
        imapPort,
        `kind = "owned"\nsmtp_host = "127.0.0.1"\nsmtp_port = ${smtpPort}\nsmtp_security = "none"`,
    );

const NOTICE_TOML = `[mail]\nnotice_to = "${TEAM}"\nnotice_from = "work"\n\n`;

type WorldOptions = { env?: HermeticEnv; toml: string; afterWrite?: MailComponentOptions["afterWrite"] };

/** A ready daemon of this process on the configuration, with the agents, jobs and mail components. */
async function startWorld(options: WorldOptions) {
    const env = options.env ?? (await createHermeticEnv());
    await writeFile(join(env.configDir, "config.toml"), options.toml);
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    const respond = async () => {
        fake.appendResponses([respond]);
        return fauxAssistantMessage("done");
    };
    fake.setResponses([respond]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    const log: string[] = [];
    const logger = createLogger({ stream: { write: (line: string) => log.push(line) > 0 } });
    const agents = await createAgentsComponent({ logger });
    const jobs = await createJobsComponent({ agents, logger, turnEndRule: false });
    const accounts = createAccounts();
    const mail = await createMailComponent({
        logger,
        accounts,
        ...(options.afterWrite && { afterWrite: options.afterWrite }),
    });
    let captured: ServiceContext | undefined;
    const probe: DaemonComponent = {
        name: "probe",
        start: async (ctx) => {
            captured = ctx;
        },
    };
    const daemon = runTestDaemon({
        agents,
        jobs,
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger,
        sections: agents.sections,
        components: [agents.component, jobs.component, mail.component, probe],
        operations: [...agents.operations, ...jobs.operations],
        accounts,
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
    await until("the daemon to become ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });
    const ctx = captured as ServiceContext;
    const statusOf = (name: string) => accounts.status.get("mail", name)?.status;
    return {
        env,
        ctx,
        accounts,
        daemon,
        mail,
        statusOf,
        untilStatus: (name: string, status: string) =>
            until(`account ${name} to be ${status}`, () => statusOf(name) === status, { timeoutMs: WAIT_MS }),
        untilWatching: () =>
            until("intake to watch the inbox", () => log.join("").includes("mail intake watching"), {
                timeoutMs: WAIT_MS,
            }),
        all: async <T extends object>(sql: string) =>
            (await ctx.jobStore.read((tx) => tx.all<T>(sql))).map((row) => ({ ...row })),
    };
}

type World = Awaited<ReturnType<typeof startWorld>>;

const outboxOf = (world: World) =>
    world.all<{ key: string; job: string | null; kind: string; state: string; raw: unknown; recipients: string }>(
        "SELECT key, job, kind, state, raw, recipients FROM intern_mail_outbox ORDER BY rowid",
    );
const statesOf = async (world: World) =>
    Object.fromEntries((await outboxOf(world)).map((row) => [row.key, row.state] as const));

const rowWithNoJob = (key: string, account: string): NewOutboxRow => ({
    key,
    job: null,
    account,
    kind: "notice",
    recipients: [TEAM],
    subject: "Email refused",
    mailText: "It was refused.",
    inReplyTo: null,
    references: null,
});

describe("an outbox row with no job", () => {
    scenario(
        "is not held by the removal of its account, and is settled at startup with no history (AC-8)",
        async () => {
            const server = await startServer();
            const toml = ownedToml("work", server.imapPort, server.smtpPort);
            const first = await startWorld({ toml });
            await first.untilStatus("work", "ready");
            const insert = (key: string, account: string): Promise<OutboxRow> =>
                writeMail(first.ctx.jobStore, (tx) => tx.insertOutbox(rowWithNoJob(key, account)));

            // `gone` is in no configuration file, as after a removal: no sender takes its rows.
            await insert("refused:1", "gone");
            const held = await writeMail(first.ctx.jobStore, (tx) =>
                tx.markAccountRemoved("gone", "gone@example.test"),
            );
            assert.deepEqual(held, []);
            assert.deepEqual(await statesOf(first), { "refused:1": "account_removed" });

            await insert("refused:2", "gone");
            const cut = await insert("refused:3", "gone");
            await writeMail(first.ctx.jobStore, (tx) => tx.setOutboxState(cut.id, "sending"));
            await first.daemon.stop();

            const second = await startWorld({ env: first.env, toml });
            assert.deepEqual(await statesOf(second), {
                "refused:1": "account_removed",
                "refused:2": "account_removed",
                "refused:3": "may_not_have_gone_out",
            });
            assert.deepEqual(await second.all("SELECT * FROM intern_history"), []);
            assert.deepEqual(await second.all("SELECT * FROM intern_mail_thread"), []);
        },
    );
});

const reminder = (extra: Partial<ReminderEmail> = {}): ReminderEmail => ({
    key: KEY,
    account: "work",
    to: ANN,
    subject: "Reminder: renew the certificate",
    text: "Renew the certificate.",
    ...extra,
});

/** A ready world with the owned account `work` on one fake server, and the notice address when asked. */
async function startReady(options: { hasNotice?: boolean } = {}) {
    const server = await startServer();
    const notice = options.hasNotice === true ? NOTICE_TOML : "";
    const toml = `${notice}${ownedToml("work", server.imapPort, server.smtpPort)}`;
    const world = await startWorld({ toml });
    await world.untilStatus("work", "ready");
    return { server, toml, world };
}

describe("reminderMail.send", () => {
    scenario("sends one automatic email in the thread, with no job, history or thread row (AC-2)", async () => {
        const { server, world } = await startReady();

        const outcome = await world.mail.reminderMail.send(
            reminder({ inReplyTo: "<b@example.org>", references: ["<a@example.org>", "<b@example.org>"] }),
        );

        assert.deepEqual(outcome, { kind: "sent" });
        assert.equal(server.received().length, 1);
        const received = server.received()[0];
        assert.deepEqual(received?.envelope, { from: ADDRESS, to: [ANN] });
        const email = await parseMessage(received?.raw as Buffer);
        assert.equal(email.autoSubmitted, "auto-generated");
        assert.equal(email.subject, "Reminder: renew the certificate");
        assert.equal(email.text.trim(), "Renew the certificate.");
        assert.equal(email.inReplyTo, "<b@example.org>");
        assert.deepEqual(email.references, ["<a@example.org>", "<b@example.org>"]);
        const row = { key: KEY, job: null, kind: "reminder", state: "sent", raw: null, recipients: `["${ANN}"]` };
        assert.deepEqual(await outboxOf(world), [row]);
        assert.deepEqual(await world.all("SELECT * FROM intern_history"), []);
        assert.deepEqual(await world.all("SELECT * FROM intern_mail_thread"), []);
    });

    scenario("answers a known key with its outcome and sends nothing more (AC-3)", async () => {
        const { server, world } = await startReady();
        const { reminderMail } = world.mail;
        assert.equal(await reminderMail.outcomeOf(KEY), undefined);
        await reminderMail.send(reminder());

        assert.deepEqual(await reminderMail.send(reminder()), { kind: "sent" });

        assert.deepEqual(await reminderMail.outcomeOf(KEY), { kind: "sent" });
        assert.equal(server.received().length, 1);
    });

    scenario("answers unknown, and sends nothing, for a key cut off while it was sending (AC-4)", async () => {
        const server = await startServer();
        const toml = ownedToml("work", server.imapPort, server.smtpPort);
        // The send stops for good right after its row is written, as when the daemon is killed there.
        const reached = Promise.withResolvers<void>();
        const first = await startWorld({
            toml,
            afterWrite: (point) => {
                if (point === "mail-sending") reached.resolve();
                return new Promise(() => undefined);
            },
        });
        await first.untilStatus("work", "ready");
        void first.mail.reminderMail.send(reminder());
        await within(reached.promise, WAIT_MS, "the row to be written");
        assert.deepEqual(await statesOf(first), { [KEY]: "sending" });
        await first.daemon.stop();

        const second = await startWorld({ env: first.env, toml });
        await second.untilStatus("work", "ready");

        assert.deepEqual(await second.mail.reminderMail.outcomeOf(KEY), { kind: "unknown" });
        assert.deepEqual(await second.mail.reminderMail.send(reminder()), { kind: "unknown" });
        assert.deepEqual(server.received(), []);
        assert.deepEqual(await statesOf(second), { [KEY]: "may_not_have_gone_out" });
    });

    scenario("waits with the reason, and keeps no row, for an account that can't send now (AC-5)", async () => {
        const server = await startFakeMailServer();
        const monitored = accountToml("inbox", server.imapPort, 'kind = "monitored"');
        // The server knows neither account, so each login fails.
        const world = await startWorld({ toml: `${ownedToml("work", server.imapPort, server.smtpPort)}${monitored}` });
        await world.untilStatus("work", "failing");
        const { reminderMail } = world.mail;

        const failing = await reminderMail.send(reminder());
        assert.ok(failing.kind === "waiting");
        assert.match(failing.reason, /"work" is failing: \S/);
        for (const [account, reason] of [
            ["inbox", /"inbox" is monitored/],
            ["gone", /no mail account named "gone"/],
        ] as const) {
            const outcome = await reminderMail.send(reminder({ account }));
            assert.ok(outcome.kind === "waiting");
            assert.match(outcome.reason, reason);
        }

        assert.deepEqual(await outboxOf(world), []);
        assert.equal(await reminderMail.outcomeOf(KEY), undefined);
    });

    scenario("waits with the server's error, and keeps no row, when the server can't be reached (AC-5)", async () => {
        const [inbox, outgoing] = [await startServer(), await startServer()];
        const world = await startWorld({ toml: ownedToml("work", inbox.imapPort, outgoing.smtpPort) });
        await world.untilStatus("work", "ready");
        // Only the sending server goes, so the account is still `ready` when the send begins.
        await outgoing.stop();

        const outcome = await world.mail.reminderMail.send(reminder());

        assert.ok(outcome.kind === "waiting");
        assert.match(outcome.reason, /ECONNREFUSED/);
        assert.deepEqual(await outboxOf(world), []);
        assert.equal(world.statusOf("work"), "failing");
    });

    scenario(
        "waits, with the account needing sign-in, when its credential is unusable (AC-5, S-009 REQ-005)",
        async () => {
            const server = await startServer();
            const toml = ownedToml("work", server.imapPort, server.smtpPort);
            const world = await startWorld({ toml: toml.replace(PASSWORD_COMMAND_TOML, 'auth = "password"') });
            await world.accounts.secrets.write("mail/work", { password: PASSWORD });
            await world.mail.control.restartAccount("work");
            await world.untilStatus("work", "ready");
            // The account is still `ready` when the send asks for its credential.
            await world.accounts.secrets.remove("mail/work");

            const outcome = await world.mail.reminderMail.send(reminder());

            assert.deepEqual(outcome, { kind: "waiting", reason: "Account mail/work has no stored password." });
            assert.equal(world.statusOf("work"), "needs_sign_in");
            assert.deepEqual(await outboxOf(world), []);
            assert.deepEqual(server.received(), []);
        },
    );

    scenario(
        "answers unknown, and never sends again, when the connection is lost before the answer (S-009 REQ-022)",
        async () => {
            const { server, world } = await startReady();
            server.dropAfterData(true);
            const { reminderMail } = world.mail;

            assert.deepEqual(await reminderMail.send(reminder()), { kind: "unknown" });

            assert.deepEqual(await reminderMail.outcomeOf(KEY), { kind: "unknown" });
            assert.deepEqual(await reminderMail.send(reminder()), { kind: "unknown" });
            assert.equal(server.received().length, 1);
        },
    );

    scenario("answers refused with the server's words and sends one notice to the notice address (AC-6)", async () => {
        const { server, world } = await startReady({ hasNotice: true });
        server.refuseRecipient(ANN, NO_SUCH_USER);
        const { reminderMail } = world.mail;

        const outcome = await reminderMail.send(reminder());

        assert.ok(outcome.kind === "refused");
        assert.match(outcome.answer, /550 5\.1\.1 No such user/);
        assert.deepEqual(await reminderMail.send(reminder()), outcome);
        const rows = await until(
            "the notice to be sent",
            async () => {
                const found = await outboxOf(world);
                return found.some((row) => row.state === "sent") ? found : undefined;
            },
            { timeoutMs: WAIT_MS },
        );
        assert.deepEqual(
            rows.map((row) => [row.kind, row.job, row.state, row.recipients]),
            [
                ["reminder", null, "refused", `["${ANN}"]`],
                ["notice", null, "sent", `["${TEAM}"]`],
            ],
        );
        assert.equal(server.received().length, 1);
        const notice = await parseMessage(server.received()[0]?.raw as Buffer);
        assert.equal(notice.subject, "Email refused: Reminder: renew the certificate");
        assert.match(notice.text, /550 5\.1\.1 No such user/);
        assert.deepEqual(await world.all("SELECT * FROM intern_history"), []);
        assert.deepEqual(await world.all("SELECT * FROM intern_mail_thread"), []);
    });

    scenario("sends no notice when the refused email was for the notice address (AC-6)", async () => {
        const { server, world } = await startReady({ hasNotice: true });
        server.refuseRecipient(TEAM, NO_SUCH_USER);

        const outcome = await world.mail.reminderMail.send(reminder({ to: TEAM }));

        assert.equal(outcome.kind, "refused");
        // The refusal and its notice are one transaction, so a notice would be there by now.
        assert.deepEqual(await statesOf(world), { [KEY]: "refused" });
    });
});

describe("reminderMail.settings", () => {
    scenario("gives the accounts, whether each can send, the notice settings and the allowlist rule", async () => {
        const server = await startServer();
        const owned = `${ownedToml("work", server.imapPort, server.smtpPort)}allow = ["@example.org"]\n\n`;
        const monitored = accountToml("inbox", server.imapPort, 'kind = "monitored"');
        const world = await startWorld({ toml: `${NOTICE_TOML}${owned}${monitored}` });
        await world.untilStatus("work", "ready");
        await world.untilStatus("inbox", "ready");

        const { allows, ...settings } = world.mail.reminderMail.settings();

        assert.deepEqual(settings, {
            accounts: [
                { name: "work", address: ADDRESS, kind: "owned", canSend: true, status: "ready" },
                { name: "inbox", address: ADDRESS, kind: "monitored", canSend: false, status: "ready" },
            ],
            notice: { to: TEAM, from: "work" },
        });
        assert.equal(allows("work", ANN), true);
        assert.equal(allows("work", "ann@elsewhere.test"), false);
        assert.equal(allows("gone", ANN), false);
    });
});

describe("reminderMail.readOriginal of a saved email whose account is removed (S-009 REQ-030, S-011 REQ-005)", () => {
    const invokeIn = (world: World, op: string, input: unknown) => world.daemon.catalogue.invoke(op, input, webCaller);
    /** Delivers an email to the inbox and settles with the job intake made of it. */
    async function jobOf(world: World, server: FakeMailServer): Promise<string> {
        server.deliver(ADDRESS, `From: x@other.org\r\nSubject: Order\r\nMessage-ID: <order@other.org>\r\n\r\nhi\r\n`);
        const job = await until(
            "the email's job",
            async () => ((await invokeIn(world, "jobs.list", {})) as { jobs: { id: string }[] }).jobs[0],
            { timeoutMs: WAIT_MS },
        );
        return job.id;
    }
    const accountOf = async (world: World, job: string) => {
        const read = await world.mail.reminderMail.readOriginal({ job });
        assert.equal(read.kind, "read");
        return read.kind === "read" ? read.email.account : undefined;
    };

    scenario("is still a monitored account's, with no address, also once an owned one takes its name", async () => {
        const server = await startServer();
        const world = await startWorld({
            toml: accountToml("support", server.imapPort, 'kind = "monitored"\ntriage = true'),
        });
        await world.untilStatus("support", "ready");
        await world.untilWatching();
        const job = await jobOf(world, server);
        assert.deepEqual(await accountOf(world, job), { name: "support", kind: "monitored", address: ADDRESS });

        await invokeIn(world, "mail.accounts.remove", { name: "support" });
        assert.deepEqual(await accountOf(world, job), { name: "support", kind: "monitored" });

        await invokeIn(world, "mail.accounts.create", {
            name: "support",
            kind: "owned",
            address: ADDRESS,
            imap_host: "127.0.0.1",
            imap_port: server.imapPort,
            imap_security: "none",
            auth: "password_command",
            password_command: ["printf", "%s", PASSWORD],
        });
        assert.deepEqual(await accountOf(world, job), { name: "support", kind: "monitored" });
    });

    scenario("is still an owned account's", async () => {
        const { server, world } = await startReady();
        await world.untilWatching();
        const job = await jobOf(world, server);

        await invokeIn(world, "mail.accounts.remove", { name: "work" });

        assert.deepEqual(await accountOf(world, job), { name: "work", kind: "owned" });
    });
});

describe("a reminder email in an inbox Email reads", () => {
    const emailOf = (id: string, subject: string, headers: string[] = []): string =>
        [
            `From: ${ANN}`,
            `To: ${ADDRESS}`,
            `Subject: ${subject}`,
            `Message-ID: ${id}`,
            ...headers,
            "",
            "hello",
            "",
        ].join("\r\n");

    scenario("is left alone, and a person's reply to it makes one related job (AC-7, S-009 AC-030.2)", async () => {
        const { server, world } = await startReady();
        await world.untilWatching();
        const invoke = (op: string, input: unknown) => world.daemon.catalogue.invoke(op, input, webCaller);
        const jobs = async () =>
            (
                (await invoke("jobs.list", {})) as {
                    jobs: { id: string; number: string; status: string; related: string[] }[];
                }
            ).jobs;
        const untilTakenIn = (count: number) =>
            until(
                `${count} emails to be passed`,
                async () => {
                    const [intake] = await world.all<{ next_uid: number }>("SELECT next_uid FROM intern_mail_intake");
                    return intake !== undefined && intake.next_uid > count;
                },
                { timeoutMs: WAIT_MS },
            );
        const saved = () =>
            world.all<{ message_id: string }>("SELECT message_id FROM intern_mail_messages ORDER BY uid");

        server.deliver(ADDRESS, emailOf("<first@example.org>", "renew it"));
        await untilTakenIn(1);
        const [first] = await jobs();
        assert.ok(first);
        const thread = { inReplyTo: "<first@example.org>", references: ["<first@example.org>"] };
        await world.mail.reminderMail.send(reminder(thread));
        const own = server.received()[0]?.raw as Buffer;
        const { messageId } = await parseMessage(own);

        // Its thread's job is open, so without the rule its lead would be given the reminder as input.
        assert.notEqual(first.status, "done");
        server.deliver(ADDRESS, own);
        await untilTakenIn(2);
        // With the job Done, it would start a related job.
        await invoke("jobs.cancel", { job: first.id, justification: "not needed" });
        server.deliver(ADDRESS, own);
        await untilTakenIn(3);
        assert.deepEqual(await saved(), [{ message_id: "<first@example.org>" }]);
        assert.equal((await jobs()).length, 1);
        const left = server.mailbox(ADDRESS, "INBOX").slice(1);
        assert.deepEqual(
            left.map((message) => message.flags),
            [[], []],
        );
        for (const message of left) assert.deepEqual(message.raw, own);

        const headers = [`In-Reply-To: ${messageId}`, `References: <first@example.org> ${messageId}`];
        server.deliver(ADDRESS, emailOf("<reply@example.org>", "Re: Reminder", headers));
        await untilTakenIn(4);

        const all = await jobs();
        assert.equal(all.length, 2);
        assert.deepEqual(all.find((job) => job.id !== first.id)?.related, [first.number]);
        assert.deepEqual(await saved(), [{ message_id: "<first@example.org>" }, { message_id: "<reply@example.org>" }]);
    });
});

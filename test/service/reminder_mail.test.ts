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
import { deferCleanup } from "../support/cleanup.ts";
import { type FakeMailServer, startFakeMailServer } from "../support/fake_mail_server.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const WAIT_MS = scaled(20_000);
const ADDRESS = "bob@example.test";
const PASSWORD = "pw";
const TEAM = "team@example.org";

const scenario = (name: string, run: () => Promise<void>) => it(name, { timeout: TEST_TIMEOUT_MS }, run);

async function startServer(): Promise<FakeMailServer> {
    const server = await startFakeMailServer();
    server.addAccount({ address: ADDRESS, login: ADDRESS, password: PASSWORD });
    return server;
}

const accountToml = (name: string, imapPort: number, rest: string): string =>
    `[[mail_account]]\nname = "${name}"\naddress = "${ADDRESS}"\nimap_host = "127.0.0.1"\nimap_port = ${imapPort}\n` +
    `imap_security = "none"\nauth = "password_command"\npassword_command = ["printf", "%s", "${PASSWORD}"]\n${rest}\n`;

const ownedToml = (name: string, imapPort: number, smtpPort: number): string =>
    accountToml(
        name,
        imapPort,
        `kind = "owned"\nsmtp_host = "127.0.0.1"\nsmtp_port = ${smtpPort}\nsmtp_security = "none"`,
    );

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
        daemon,
        mail,
        statusOf,
        untilStatus: (name: string, status: string) =>
            until(`account ${name} to be ${status}`, () => statusOf(name) === status, { timeoutMs: WAIT_MS }),
        untilWatching: () =>
            until("intake to watch the inbox", () => log.join("").includes("mail intake watching"), {
                timeoutMs: WAIT_MS,
            }),
        all: <T extends object>(sql: string) => ctx.jobStore.read((tx) => tx.all<T>(sql)),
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

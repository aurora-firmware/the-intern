/**
 * A daemon of this process with the agents, jobs and mail components for the triage settings tests (S-009 REQ-026 to
 * REQ-029): each mail account has a fake mail server of its own, and the fake model answers each request with what the
 * test's `reply` returns. The world records every model request with its system prompt.
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAccounts } from "../../src/accounts/accounts.ts";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { DaemonComponent, RunningDaemon, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { submitInput, waitForSubmission } from "../../src/host/conversation_control.ts";
import { createSeatedConversation } from "../../src/host/seating.ts";
import { JOB_TOOL_NAMES } from "../../src/jobs/job_model.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createMailComponent, type MailWritePoint } from "../../src/mail/mail_component.ts";
import type { Caller } from "../../src/service/operations.ts";
import { type FakeMailServer, startFakeMailServer } from "./fake_mail_server.ts";
import { createFakeModel, type FakeReply, type FakeTranscript } from "./fake_model.ts";
import { createHermeticEnv, type HermeticEnv } from "./hermetic_env.ts";
import { runTestDaemon, stopTestDaemon } from "./in_process_daemon.ts";
import { scaled } from "./time_scale.ts";
import { until } from "./wait.ts";

const WAIT_MS = scaled(20_000);
const PASSWORD = "pw";
const LOOPBACK = "127.0.0.1";
const TEAM_MEMBER: Caller = { actor: { kind: "team_member", wayIn: "web interface" } };

export type WorldAccount = {
    name: string;
    address: string;
    /** `owned` by default. */
    kind?: "owned" | "monitored";
    /** More keys of the account's section, as TOML lines, `[[mail_account.categories]]` tables last. */
    toml?: string;
    /** `false` leaves the account out of `config.toml`; a test then creates it through the operations. */
    configured?: boolean;
};

export type WorldOptions = {
    accounts: WorldAccount[];
    notice?: { to: string; from: string };
    /** More sections of `config.toml`, such as team roles. */
    toml?: string;
    /** What the fake model answers to a request; "done" by default. */
    reply?: (transcript: FakeTranscript, systemPrompt: string) => FakeReply;
    /** Called after each mail write point of the daemon. */
    afterWrite?: (point: MailWritePoint) => Promise<void>;
};

export type WorldMessage = {
    from?: string;
    subject?: string;
    text?: string;
    messageId?: string;
    inReplyTo?: string;
    /** More header lines, each ending in CRLF. */
    headers?: string;
};

const COMMAND_PATTERN = /^!call (\w+) (.*)$/gm;

/**
 * A reply for the fake model that follows the newest user message: each of its lines `!call <tool> <JSON arguments>`
 * is one tool call, made in order, one for each model request, and then the model says "done". An email's text, a
 * reply's text and a submitted input can carry such lines.
 */
export function commandReply(transcript: FakeTranscript): FakeReply {
    const lastUser = transcript.findLastIndex((message) => message.role === "user");
    if (lastUser === -1) return "done";
    const commands = [...(transcript[lastUser]?.text ?? "").matchAll(COMMAND_PATTERN)];
    const made = transcript.slice(lastUser + 1).filter((message) => message.role === "assistant").length;
    const next = commands[made];
    if (next === undefined) return "done";
    return { toolCall: { name: next[1] as string, arguments: JSON.parse((next[2] as string).trim()) } };
}

/** A line of a message that makes `commandReply` call the tool. */
export const call = (name: string, toolArguments: Record<string, unknown> = {}): string =>
    `!call ${name} ${JSON.stringify(toolArguments)}`;

/**
 * One model request: `systemPrompt` is the text of all its system messages in order, and `sections` holds the prompt
 * sections in force, by key and in order, each wrapped in its tag.
 */
export type ModelRequest = { transcript: FakeTranscript; systemPrompt: string; sections: Map<string, string> };
export type WorldJob = {
    id: string;
    number: string;
    status: string;
    leadConversation?: string;
    [key: string]: unknown;
};
export type Refusal = { code: string; message: string };

export type TriageWorld = {
    env: HermeticEnv;
    /** The fake mail server of each account, by the account's name. */
    servers: Map<string, FakeMailServer>;
    context(): ServiceContext;
    logs(): string;
    /** Every model request so far, oldest first. */
    requests: ModelRequest[];
    invoke<T = unknown>(operation: string, input?: unknown, caller?: Caller): Promise<T>;
    /** The refusal of a call that must be refused. */
    refusal(operation: string, input?: unknown): Promise<Refusal>;
    /** The input of `mail.accounts.create` for the account, over its fake server. */
    accountInput(account: WorldAccount, extra?: Record<string, unknown>): Record<string, unknown>;
    /** Puts a message in the account's inbox and returns its `Message-ID`. */
    deliver(account: string, message?: WorldMessage): string;
    jobs(): Promise<WorldJob[]>;
    job(id: string): Promise<WorldJob>;
    /** Settles with the jobs once `jobs.list` holds `count` of them that the predicate accepts. */
    waitForJobs(count: number, predicate?: (job: WorldJob) => boolean): Promise<WorldJob[]>;
    waitForStatus(account: string, status: string): Promise<void>;
    /** Settles once the account's intake has taken in or skipped everything its inbox holds. */
    waitForIntake(account: string): Promise<void>;
    configText(): Promise<string>;
    until<T>(description: string, probe: () => T | undefined | Promise<T | undefined>): Promise<T>;
    /** The texts of the tool results that follow the user message holding `marker`, in the longest transcript seen. */
    resultsAfter(marker: string): string[];
    /** Settles with the tool results after `marker` once there are `count` of them. */
    waitForResults(marker: string, count: number): Promise<string[]>;
    /** Submits input to a conversation as a team member, waits for the run to end and returns its tool results. */
    submit(conversationId: string, content: string): Promise<string[]>;
    /** Seats a conversation an agent of the job was invoked in, with the job tools in its seat, and returns its id. */
    seatInvoked(jobId: string): Promise<string>;
    /** Stops the daemon; the directories and the servers stay for `startTriageWorld` with `sameInstanceAs`. */
    stopDaemon(): Promise<void>;
    daemon: RunningDaemon;
};

const sectionOf = (account: WorldAccount, server: FakeMailServer): string => {
    const kind = account.kind ?? "owned";
    const smtp =
        kind === "owned" ? `smtp_host = "${LOOPBACK}"\nsmtp_port = ${server.smtpPort}\nsmtp_security = "none"\n` : "";
    return (
        `[[mail_account]]\nname = "${account.name}"\nkind = "${kind}"\naddress = "${account.address}"\n` +
        `imap_host = "${LOOPBACK}"\nimap_port = ${server.imapPort}\nimap_security = "none"\n${smtp}` +
        `auth = "password_command"\npassword_command = ["printf", "%s", "${PASSWORD}"]\n${account.toml ?? ""}\n`
    );
};

/** The text of `config.toml` for the world's accounts and notice settings. */
export function worldConfig(options: WorldOptions, servers: Map<string, FakeMailServer>): string {
    const notice =
        options.notice === undefined
            ? ""
            : `[mail]\nnotice_to = "${options.notice.to}"\nnotice_from = "${options.notice.from}"\n\n`;
    const accounts = options.accounts
        .filter((account) => account.configured !== false)
        .map((account) => sectionOf(account, servers.get(account.name) as FakeMailServer));
    return `${notice}${options.toml ?? ""}\n${accounts.join("\n")}`;
}

let messageCount = 0;

/**
 * Starts the world. With `sameInstanceAs`, the daemon starts on that world's directories and servers, and
 * `config.toml` is left as it is, so a test can edit the file by hand between two starts.
 */
export async function startTriageWorld(options: WorldOptions, sameInstanceAs?: TriageWorld): Promise<TriageWorld> {
    const env = sameInstanceAs?.env ?? (await createHermeticEnv());
    const servers = sameInstanceAs?.servers ?? new Map<string, FakeMailServer>();
    if (sameInstanceAs === undefined) {
        for (const account of options.accounts) {
            const server = await startFakeMailServer();
            server.addAccount({ address: account.address, login: account.address, password: PASSWORD });
            servers.set(account.name, server);
        }
        await writeFile(join(env.configDir, "config.toml"), worldConfig(options, servers));
    }
    const requests: ModelRequest[] = [];
    let lastSystemPrompt = "";
    let lastSections = new Map<string, string>();
    const fake = createFakeModel(
        (transcript) => {
            requests.push({ transcript, systemPrompt: lastSystemPrompt, sections: lastSections });
            return options.reply?.(transcript, lastSystemPrompt) ?? "done";
        },
        {
            onSystemPrompt: (text) => {
                lastSystemPrompt = text;
            },
            onSections: (sections) => {
                lastSections = sections;
            },
        },
    );
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: fake.getModel().id }),
    );
    let logs = "";
    const logger = createLogger({
        stream: {
            write: (chunk) => {
                logs += chunk;
                return true;
            },
        },
    });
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
        checkModels: async (ctx) => {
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
            assert.ok(implementation, "the fake model's api is registered");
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
    let hasExited = false;
    void daemon.exited.then(() => {
        hasExited = true;
    });
    const wait: TriageWorld["until"] = (description, probeFor) =>
        until(() => `${description}; logs: ${logs}`, probeFor, { timeoutMs: WAIT_MS });
    await wait("the daemon to be ready or to exit", () => (daemon.phase() === "ready" || hasExited ? true : undefined));

    const invoke: TriageWorld["invoke"] = async (operation, input = {}, caller = TEAM_MEMBER) =>
        (await daemon.catalogue.invoke(operation, input, caller)) as never;
    // Each job as `jobs.get` shows it, so a job of the list has its lead conversation.
    const listJobs = async () => {
        const { jobs } = await invoke<{ jobs: WorldJob[] }>("jobs.list", { limit: 200 });
        return Promise.all(jobs.map((job) => invoke<WorldJob>("jobs.get", { job: job.id })));
    };
    const requireServer = (account: string): FakeMailServer => {
        const server = servers.get(account);
        assert.ok(server, `the world has a server for ${account}`);
        return server;
    };
    const addressOf = (account: string): string =>
        (options.accounts.find((candidate) => candidate.name === account) as WorldAccount).address;

    const hasIntakeRow = async (account: string): Promise<boolean> => {
        const row = await (captured as ServiceContext).jobStore.read((tx) =>
            tx.get("SELECT account FROM intern_mail_intake WHERE account = ?", account),
        );
        return row !== undefined;
    };
    // Intake takes the mail that arrives after its first check, so a test delivers only once that check is done.
    for (const account of options.accounts) {
        const hasIntake = account.kind !== "monitored" || account.toml?.includes("triage = true") === true;
        if (account.configured === false || !hasIntake) continue;
        await wait(`the first intake check of ${account.name}, or the daemon to exit`, async () =>
            hasExited || (await hasIntakeRow(account.name)) ? true : undefined,
        );
    }

    const resultsAfter = (marker: string): string[] => {
        let found: string[] = [];
        for (const { transcript } of requests) {
            const at = transcript.findLastIndex((message) => message.role === "user" && message.text.includes(marker));
            if (at === -1) continue;
            const results = transcript.slice(at + 1).filter((message) => message.role === "toolResult");
            if (results.length >= found.length) found = results.map((message) => message.text);
        }
        return found;
    };
    let submissions = 0;

    return {
        env,
        servers,
        daemon,
        requests,
        resultsAfter,
        waitForResults: (marker, count) =>
            wait(`${count} tool results after ${marker}`, () => {
                const found = resultsAfter(marker);
                return found.length >= count ? found : undefined;
            }),
        async submit(conversationId, content) {
            submissions += 1;
            const marker = `[submission ${submissions}]`;
            const { host } = captured as ServiceContext;
            const submission = await submitInput(host, conversationId, {
                content: `${marker}\n${content}`,
                requestId: `world-${submissions}`,
                busyMode: "followUp",
            });
            await waitForSubmission(host, submission.submissionId, WAIT_MS);
            return resultsAfter(marker);
        },
        async seatInvoked(jobId) {
            const seat = { ...agents.runtime().catalog.seatFor("bob"), tools: [...JOB_TOOL_NAMES] };
            const { conversationId } = await createSeatedConversation((captured as ServiceContext).host, {
                scope: "triage-world",
                key: `${jobId}:invoked`,
                job: { jobId, isLead: false, origin: { kind: "request", wayIn: "command line" }, depth: 1 },
                seat,
                actor: { kind: "team_member", wayIn: "command line" },
            });
            return conversationId;
        },
        context: () => {
            assert.ok(captured, "the daemon reached startup step 5");
            return captured;
        },
        logs: () => logs,
        invoke,
        async refusal(operation, input = {}) {
            try {
                await invoke(operation, input);
            } catch (error) {
                const { code, message } = error as Refusal;
                return { code, message };
            }
            return assert.fail(`${operation} was not refused`);
        },
        accountInput(account, extra = {}) {
            const server = requireServer(account.name);
            const kind = account.kind ?? "owned";
            return {
                name: account.name,
                kind,
                address: account.address,
                imap_host: LOOPBACK,
                imap_port: server.imapPort,
                imap_security: "none",
                ...(kind === "owned" && { smtp_host: LOOPBACK, smtp_port: server.smtpPort, smtp_security: "none" }),
                auth: "password_command",
                password_command: ["printf", "%s", PASSWORD],
                ...extra,
            };
        },
        deliver(account, message = {}) {
            messageCount += 1;
            const messageId = message.messageId ?? `<world-${messageCount}@mail.example>`;
            const from = message.from === undefined ? "From: ana@example.com\r\n" : `From: ${message.from}\r\n`;
            const reply =
                message.inReplyTo === undefined
                    ? ""
                    : `In-Reply-To: ${message.inReplyTo}\r\nReferences: ${message.inReplyTo}\r\n`;
            requireServer(account).deliver(
                addressOf(account),
                `${message.from === "" ? "" : from}To: ${addressOf(account)}\r\n` +
                    `Subject: ${message.subject ?? `Message ${messageCount}`}\r\nMessage-ID: ${messageId}\r\n` +
                    `Date: Mon, 02 Mar 2026 09:00:00 +0000\r\n${reply}${message.headers ?? ""}\r\n` +
                    `${message.text ?? "Hello."}\r\n`,
            );
            return messageId;
        },
        jobs: listJobs,
        job: (id) => invoke<WorldJob>("jobs.get", { job: id }),
        waitForJobs: (count, predicate = () => true) =>
            wait(`${count} matching jobs`, async () => {
                const found = (await listJobs()).filter(predicate);
                return found.length >= count ? found : undefined;
            }),
        waitForStatus: (account, status) =>
            wait(`account ${account} to be ${status}`, async () => {
                const { mailAccounts } = await invoke<{ mailAccounts: { name: string; status: string }[] }>(
                    "daemon.status",
                );
                return mailAccounts.find((entry) => entry.name === account)?.status === status ? true : undefined;
            }).then(() => undefined),
        waitForIntake: (account) =>
            wait(`the intake of ${account} to pass its inbox`, async () => {
                const inbox = requireServer(account).mailbox(addressOf(account), "INBOX");
                const highest = Math.max(0, ...inbox.map((message) => message.uid));
                const row = await (captured as ServiceContext).jobStore.read((tx) =>
                    tx.get<{ next_uid: number }>("SELECT next_uid FROM intern_mail_intake WHERE account = ?", account),
                );
                return row !== undefined && row.next_uid > highest ? true : undefined;
            }).then(() => undefined),
        configText: () => readFile(join(env.configDir, "config.toml"), "utf8"),
        until: wait,
        stopDaemon: () => stopTestDaemon(daemon),
    };
}

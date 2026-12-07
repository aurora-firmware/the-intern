/**
 * The mail tools that read (S-009 REQ-011, REQ-010: AC-011.1): `mail_list_folders`, `mail_search`, `mail_read` and
 * `mail_save_attachments`, on the fake model against the fake mail server. The tools' rules are held in
 * `test/unit/mail_tools.test.ts` and `test/unit/tool_connection.test.ts`; this file keeps what needs the
 * daemon: the tools offered per seat through pi-durable's tool dispatch (AC-011.1), the connections the account's stop
 * and the daemon's stop close, and a real connection's quiet-socket timeout.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAccounts } from "../../src/accounts/accounts.ts";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createDeskComponent } from "../../src/desk/desk_component.ts";
import { submitInput, waitForSubmission } from "../../src/host/conversation_control.ts";
import { createSeatedConversation } from "../../src/host/seating.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createMailComponent } from "../../src/mail/mail_component.ts";
import { composeMessage } from "../../src/mail/mime.ts";
import { createToolConnections } from "../../src/mail/tool_connection.ts";
import { MAIL_TOOL_NAMES } from "../../src/roles/role_model.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { type FakeMailServer, startFakeMailServer } from "../support/fake_mail_server.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const WAIT_MS = scaled(20_000);
/** How long `openImap`'s client lets its socket sit quiet (its `socketTimeout`). */
// Short enough that the test needs no long wait, long enough that a loaded machine answers a command within it.
const SHORT_CONNECTION_TIMEOUT_MS = 5_000;
const SCRIPT_INPUT = "script";
const WORK = { name: "work", address: "bob@example.test" };
const WATCH = { name: "watch", address: "inbox@example.test" };
const PASSWORD = "s3cret";
const READ_TOOLS = ["mail_list_folders", "mail_search", "mail_read", "mail_save_attachments"];
const quietLogger = createLogger({ stream: { write: () => true } });
const cliCaller: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
const BINARY = Buffer.from([0, 1, 2, 254, 255, 10, 13, 0, 128]);

type Call = { name: string; arguments: Record<string, unknown> };
type Seen = { text: string; isError: boolean };
type OfferedTool = { name: string };

const textOf = (content: unknown): string =>
    typeof content === "string"
        ? content
        : (content as { type: string; text?: string }[]).map((block) => block.text ?? "").join("");

// pi-durable sends the tools as changes on system messages; the tools in effect are the fold of them.
function toolsOf(messages: Message[]): string[] {
    const inEffect = new Map<string, OfferedTool>();
    for (const message of messages) {
        if (message.role !== "system") continue;
        for (const tool of message.toolsAdded ?? []) inEffect.set(tool.name, tool);
        for (const tool of message.toolsRemoved ?? []) inEffect.delete(tool.name);
    }
    return [...inEffect.keys()];
}

async function mailServer(address: string): Promise<FakeMailServer> {
    const server = await startFakeMailServer();
    server.addAccount({ address, login: address, password: PASSWORD });
    return server;
}

const accountToml = (
    account: { name: string; address: string },
    kind: string,
    server: FakeMailServer,
    password: string,
) =>
    `[[mail_account]]
name = "${account.name}"
kind = "${kind}"
address = "${account.address}"
imap_host = "127.0.0.1"
imap_port = ${server.imapPort}
imap_security = "none"
${kind === "owned" ? `smtp_host = "127.0.0.1"\nsmtp_port = ${server.smtpPort}\nsmtp_security = "none"\n` : ""}auth = "password_command"
password_command = ["${process.execPath}", "-e", "process.stdout.write('${password}')"]
`;

async function start() {
    const env = await createHermeticEnv();
    const workServer = await mailServer(WORK.address);
    const watchServer = await mailServer(WATCH.address);
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    let script: Call[] = [];
    let step = 0;
    let results: Seen[] = [];
    let offered: string[] = [];
    const respond: FauxResponseFactory = async (context) => {
        fake.appendResponses([respond]);
        const isScripted = context.messages.some(
            (message) => message.role === "user" && textOf(message.content) === SCRIPT_INPUT,
        );
        if (!isScripted) return fauxAssistantMessage("done");
        offered = toolsOf(context.messages);
        const seen = context.messages.flatMap((message) =>
            message.role === "toolResult" ? [{ text: textOf(message.content), isError: message.isError }] : [],
        );
        results = seen.slice(seen.length - step);
        const next = script[step];
        step += 1;
        if (next === undefined) return fauxAssistantMessage("finished");
        return fauxAssistantMessage([fauxToolCall(next.name, next.arguments as never)], { stopReason: "toolUse" });
    };
    fake.setResponses([respond]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    await writeFile(
        join(env.configDir, "config.toml"),
        [
            '[roles.reader]\ninstructions = "Read the mail."\ntools = ["read", "mail"]\n',
            accountToml(WORK, "owned", workServer, PASSWORD),
            accountToml(WATCH, "monitored", watchServer, PASSWORD),
        ].join("\n"),
    );
    const agents = await createAgentsComponent({ logger: quietLogger });
    const jobs = await createJobsComponent({ agents, logger: quietLogger, turnEndRule: false });
    const desk = await createDeskComponent({ agents, jobs, logger: quietLogger });
    const accounts = createAccounts();
    const mail = await createMailComponent({ logger: quietLogger, accounts });
    let captured: ServiceContext | undefined;
    const daemon = runTestDaemon({
        agents,
        jobs,
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: quietLogger,
        workerThreadCount: 1,
        sections: [...agents.sections, ...mail.sections],
        components: [
            agents.component,
            jobs.component,
            desk.component,
            mail.component,
            {
                name: "probe",
                start: async (ctx) => {
                    captured = ctx;
                },
            },
        ],
        operations: [...agents.operations, ...jobs.operations, ...desk.operations, ...mail.operations],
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
    await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });
    const ctx = captured as ServiceContext;
    const invoke = (name: string, input: unknown) => daemon.catalogue.invoke(name, input, cliCaller);
    const statusOf = async (name: string) =>
        ((await invoke("daemon.status", {})) as { mailAccounts: { name: string; status: string }[] }).mailAccounts.find(
            (account) => account.name === name,
        )?.status;
    for (const name of [WORK.name, WATCH.name])
        await until(`${name} to be ready`, async () => (await statusOf(name)) === "ready", { timeoutMs: WAIT_MS });
    const job = (await invoke("jobs.create", { text: "probe" })) as { id: string };
    let turn = 0;
    const seatedKeys = new Set<string>();
    async function run(conversationId: string, calls: Call[]): Promise<Seen[]> {
        script = calls;
        step = 0;
        turn += 1;
        const submission = await submitInput(ctx.host, conversationId, {
            content: SCRIPT_INPUT,
            requestId: `script-${turn}`,
            busyMode: "reject",
        });
        const outcome = await waitForSubmission(ctx.host, submission.submissionId, WAIT_MS);
        assert.equal(outcome.state, "done");
        return results;
    }
    return {
        workServer,
        watchServer,
        mail,
        daemon,
        invoke,
        async seat(role: string): Promise<{ conversationId: string; workspace: string }> {
            assert.ok(!seatedKeys.has(role), "seat a role once");
            seatedKeys.add(role);
            const seat = agents.runtime().catalog.seatFor(role);
            const { conversationId } = await createSeatedConversation(ctx.host, {
                scope: "mail-tools-read-test",
                key: role,
                job: { jobId: job.id, isLead: false, origin: { kind: "request", wayIn: "command line" }, depth: 1 },
                seat,
                actor: { kind: "team_member", wayIn: "command line" },
            });
            return { conversationId, workspace: seat.workspace };
        },
        deskId: async () => ((await invoke("desk.get", {})) as { conversationId: string }).conversationId,
        run,
        offeredTo: async (conversationId: string) => {
            await run(conversationId, []);
            return offered;
        },
    };
}

type Started = Awaited<ReturnType<typeof start>>;

async function deliverMessage(
    server: FakeMailServer,
    to: string,
    input: { subject: string; text: string; attachments?: { filename: string; content: Uint8Array }[] },
): Promise<void> {
    const { raw } = await composeMessage({
        from: "ann@example.test",
        to: [to],
        subject: input.subject,
        text: input.text,
        attachments: (input.attachments ?? []).map((attachment) => ({
            ...attachment,
            contentType: "application/octet-stream",
        })),
    });
    server.deliver(to, raw);
}

describe("the mail tools that read", { timeout: TEST_TIMEOUT_MS }, () => {
    it("offers the mail tools to the reader agent and to no other (AC-1)", async () => {
        const started = await start();
        const reader = await started.seat("reader");
        const gp = await started.seat("gp");

        const toReader = await started.offeredTo(reader.conversationId);
        const toGp = await started.offeredTo(gp.conversationId);
        const toDesk = await started.offeredTo(await started.deskId());

        for (const name of READ_TOOLS) assert.ok(toReader.includes(name), `the reader is offered ${name}`);
        assert.deepEqual(
            [toGp, toDesk].map((tools) =>
                tools.filter((name) => (MAIL_TOOL_NAMES as readonly string[]).includes(name)),
            ),
            [[], []],
        );
    });

    describe("on an owned account", () => {
        async function readerWithMail(): Promise<{ started: Started; conversationId: string; workspace: string }> {
            const started = await start();
            await deliverMessage(started.workServer, WORK.address, {
                subject: "first",
                text: "older body",
            });
            await deliverMessage(started.workServer, WORK.address, {
                subject: "second",
                text: "newer body",
                attachments: [
                    { filename: "data.bin", content: BINARY },
                    { filename: "note.txt", content: Buffer.from("hello") },
                ],
            });
            const reader = await started.seat("reader");
            return { started, ...reader };
        }
        it("closes the account's tools connection when the account stops, and every connection when the daemon stops", async () => {
            const { started, conversationId } = await readerWithMail();
            await started.run(conversationId, [{ name: "mail_list_folders", arguments: { account: WORK.name } }]);
            // Intake holds the inbox connection of an owned account, apart from the tools' one.
            await until(
                "the tools and intake connections to be open",
                () => started.workServer.openConnections() === 2,
                { timeoutMs: WAIT_MS },
            );

            started.mail.control.stopAccount(WORK.name);
            await until("the stopped account's connection to close", () => started.workServer.openConnections() === 0, {
                timeoutMs: WAIT_MS,
            });
            await started.run(conversationId, [{ name: "mail_list_folders", arguments: { account: WATCH.name } }]);
            await until("the watch connection to be open", () => started.watchServer.openConnections() === 1, {
                timeoutMs: WAIT_MS,
            });
            await started.daemon.stop();

            await until("the daemon's connections to close", () => started.watchServer.openConnections() === 0, {
                timeoutMs: WAIT_MS,
            });
        });
    });
});

describe("the mail tools' connections", () => {
    const account = { name: "work", imapHost: "h", imapPort: 1, imapSecurity: "none", checkIntervalSeconds: 60 };
    it("keeps a connection that only listed folders open past the client's quiet-socket timeout", {
        timeout: scaled(60_000),
    }, async () => {
        const server = await mailServer(WORK.address);
        const tools = createToolConnections({
            account: () =>
                ({ ...account, imapHost: "127.0.0.1", imapPort: server.imapPort, checkIntervalSeconds: 60 }) as never,
            status: () => "ready",
            credential: async () => ({ user: WORK.address, password: PASSWORD }),
            connectionTimeoutMs: () => SHORT_CONNECTION_TIMEOUT_MS,
        });
        await tools.use("work", (imap) => imap.listFolders());
        const noopsBefore = server.commandsAnswered("NOOP");

        // The client answers its quiet-socket timeout with a NOOP, so the server's answer to one shows that the
        // timeout has run on the quiet connection.
        await until("the quiet-socket timeout to run", () => server.commandsAnswered("NOOP") > noopsBefore, {
            timeoutMs: WAIT_MS,
        });
        const folders = await tools.use("work", (imap) => imap.listFolders());

        assert.equal(folders.length, 4);
        assert.equal(server.openConnections(), 1);
        await tools.closeAll();
    });
});

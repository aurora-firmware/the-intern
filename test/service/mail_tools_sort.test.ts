/**
 * The mail tools that sort and draft (S-009 REQ-011, REQ-010: AC-011.2, AC-010.2): `mail_move`, `mail_set_flags` and
 * `mail_save_draft`, on the fake model against the fake mail server, for an owned and a monitored account. The rules of
 * the three tools are held in `test/unit/mail_sort_tools.test.ts`; this file keeps the two criteria whose Verification
 * line asks for a service test, and the repeated tool call id as pi passes it.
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
import { composeMessage, parseMessage } from "../../src/mail/mime.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { type FakeMailServer, startFakeMailServer } from "../support/fake_mail_server.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const WAIT_MS = scaled(20_000);
const SCRIPT_INPUT = "script";
const WORK = { name: "work", address: "bob@example.test" };
const WATCH = { name: "watch", address: "inbox@example.test" };
const PASSWORD = "s3cret";
const quietLogger = createLogger({ stream: { write: () => true } });
const cliCaller: Caller = { actor: { kind: "team_member", wayIn: "command line" } };

type Call = { name: string; arguments: Record<string, unknown>; id?: string };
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
        return fauxAssistantMessage(
            [fauxToolCall(next.name, next.arguments as never, next.id === undefined ? undefined : { id: next.id })],
            { stopReason: "toolUse" },
        );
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
            '[roles.sorter]\ninstructions = "Sort the mail."\ntools = ["read", "mail"]\n',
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
        async seat(role: string, isLead = false): Promise<{ conversationId: string; workspace: string }> {
            assert.ok(!seatedKeys.has(role), "seat a role once");
            seatedKeys.add(role);
            const seat = agents.runtime().catalog.seatFor(role);
            const { conversationId } = await createSeatedConversation(ctx.host, {
                scope: "mail-tools-sort-test",
                key: role,
                job: {
                    jobId: job.id,
                    isLead,
                    origin: { kind: "schedule", entry: "sorting", fireTime: "2026-03-02T08:00:00Z" },
                    depth: 1,
                },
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

const jsonOf = (result: Seen | undefined) => JSON.parse(result?.text ?? "null");

type Found = { messages: { folder: string; uidValidity: number; uid: number; subject: string }[] };

async function deliverMessage(server: FakeMailServer, to: string, input: { subject: string; text: string }) {
    const { raw } = await composeMessage({ from: "ann@example.test", to: [to], ...input });
    server.deliver(to, raw);
}

async function deliverAll(server: FakeMailServer, address: string, subjects: string[]): Promise<void> {
    for (const subject of subjects) await deliverMessage(server, address, { subject, text: `${subject} body` });
}

/** The folder's messages as `mail_search` names them, newest first. */
async function inFolder(started: Started, conversationId: string, account: string, folder = "INBOX") {
    const [found] = await started.run(conversationId, [{ name: "mail_search", arguments: { account, folder } }]);
    return (jsonOf(found) as Found).messages;
}

const subjectsIn = async (server: FakeMailServer, address: string, folder: string) =>
    (await Promise.all(server.mailbox(address, folder).map((message) => parseMessage(message.raw)))).map(
        (message) => message.subject,
    );

describe("the mail tools that sort and draft", { timeout: TEST_TIMEOUT_MS }, () => {
    it("moves a message to Trash without expunging it and refuses a folder that doesn't exist (AC-1)", async () => {
        const started = await start();
        await deliverAll(started.workServer, WORK.address, ["keep", "bin"]);
        const { conversationId } = await started.seat("sorter");
        const [bin] = (await inFolder(started, conversationId, WORK.name)).filter((m) => m.subject === "bin");

        const [moved, refused] = await started.run(conversationId, [
            {
                name: "mail_move",
                arguments: {
                    account: WORK.name,
                    folder: "INBOX",
                    uidValidity: bin?.uidValidity,
                    uids: [bin?.uid],
                    target: "Trash",
                },
            },
            {
                name: "mail_move",
                arguments: {
                    account: WORK.name,
                    folder: "INBOX",
                    uidValidity: bin?.uidValidity,
                    uids: [bin?.uid],
                    target: "Nowhere",
                },
            },
        ]);

        assert.equal(moved?.isError, false, moved?.text);
        assert.deepEqual(await subjectsIn(started.workServer, WORK.address, "Trash"), ["bin"]);
        assert.deepEqual(await subjectsIn(started.workServer, WORK.address, "INBOX"), ["keep"]);
        assert.ok(!started.workServer.mailbox(WORK.address, "Trash").some((m) => m.flags.includes("\\Deleted")));
        assert.equal(refused?.isError, true);
        assert.match(refused?.text ?? "", /Nowhere/);
        assert.deepEqual(await subjectsIn(started.workServer, WORK.address, "INBOX"), ["keep"]);
    });
    describe("mail_save_draft", () => {
        async function drafter() {
            const started = await start();
            await deliverAll(started.workServer, WORK.address, ["question"]);
            const seat = await started.seat("sorter");
            const [question] = await inFolder(started, seat.conversationId, WORK.name);
            const draft = (extra: Record<string, unknown> = {}, id?: string): Call => ({
                name: "mail_save_draft",
                id,
                arguments: {
                    account: WORK.name,
                    to: ["ann@example.test"],
                    subject: "Re: question",
                    text: "Here.",
                    ...extra,
                },
            });
            const drafts = async () =>
                Promise.all(started.workServer.mailbox(WORK.address, "Drafts").map((m) => parseMessage(m.raw)));
            return { started, ...seat, question, draft, drafts };
        }

        it("saves one draft for a repeated tool call id and sends nothing (AC-4)", async () => {
            const { started, conversationId, draft, drafts } = await drafter();

            const [first, repeated] = await started.run(conversationId, [draft({}, "call-1"), draft({}, "call-1")]);
            await started.run(conversationId, [draft({}, "call-2")]);

            assert.equal(first?.isError, false, first?.text);
            assert.equal(repeated?.isError, false, repeated?.text);
            const held = await drafts();
            assert.equal(held.length, 2);
            assert.notEqual(held[0]?.messageId, held[1]?.messageId);
            assert.deepEqual(started.workServer.received(), []);
        });
    });

    it("sorts and drafts a monitored mailbox for a scheduled job's lead without sending or starting a job (AC-2)", async () => {
        const started = await start();
        const subjects = ["a", "b", "c", "d", "e"];
        await deliverAll(started.watchServer, WATCH.address, subjects);
        const { conversationId } = await started.seat("sorter", true);
        const messages = await inFolder(started, conversationId, WATCH.name);
        const named = (subject: string) => messages.find((message) => message.subject === subject);
        const location = { account: WATCH.name, folder: "INBOX", uidValidity: messages[0]?.uidValidity };

        const results = await started.run(conversationId, [
            {
                name: "mail_move",
                arguments: { ...location, uids: ["a", "b", "c"].map((s) => named(s)?.uid), target: "Sent" },
            },
            {
                name: "mail_set_flags",
                arguments: { ...location, uids: [named("d")?.uid, named("e")?.uid], seen: true, flagged: true },
            },
            {
                name: "mail_save_draft",
                arguments: {
                    account: WATCH.name,
                    to: ["ann@example.test"],
                    subject: "Re: d",
                    text: "one",
                    replyTo: named("d"),
                },
            },
            {
                name: "mail_save_draft",
                arguments: {
                    account: WATCH.name,
                    to: ["ann@example.test"],
                    subject: "Re: e",
                    text: "two",
                    replyTo: named("e"),
                },
            },
        ]);

        for (const result of results) assert.equal(result.isError, false, result.text);
        assert.deepEqual(await subjectsIn(started.watchServer, WATCH.address, "Sent"), ["a", "b", "c"]);
        assert.deepEqual(await subjectsIn(started.watchServer, WATCH.address, "INBOX"), ["d", "e"]);
        assert.deepEqual(
            started.watchServer.mailbox(WATCH.address, "INBOX").map((message) => message.flags.toSorted()),
            [
                ["\\Flagged", "\\Seen"],
                ["\\Flagged", "\\Seen"],
            ],
        );
        assert.deepEqual(await subjectsIn(started.watchServer, WATCH.address, "Drafts"), ["Re: d", "Re: e"]);
        assert.deepEqual(started.watchServer.received(), []);
        const jobs = (await started.invoke("jobs.list", {})) as { jobs: unknown[] };
        assert.equal(jobs.jobs.length, 1, "only the probe job exists");
    });
});

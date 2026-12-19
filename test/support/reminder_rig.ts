/**
 * A daemon of this process as `bob serve` wires it, with the fake model, the fake mail server and a clock the test
 * moves, for the tests of reminders (S-011). A team member's input names the tool calls the agent's model makes, in the
 * front desk and in a job.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAccounts } from "../../src/accounts/accounts.ts";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { createClient } from "../../src/client/client.ts";
import { nodeTransport } from "../../src/client/node_transport.ts";
import type { Timings } from "../../src/daemon/constants.ts";
import type { DaemonComponent, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createDeskComponent } from "../../src/desk/desk_component.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createLocalSocketComponent } from "../../src/listeners/local_socket.ts";
import { createNetworkListenerComponent } from "../../src/listeners/network_listener.ts";
import { localSocketPath } from "../../src/listeners/socket_path.ts";
import { createMailComponent } from "../../src/mail/mail_component.ts";
import { type ParsedMessage, parseMessage } from "../../src/mail/mime.ts";
import type { ReminderView } from "../../src/reminders/reminder_feed.ts";
import { createRemindersComponent, type ReminderMail } from "../../src/reminders/reminders_component.ts";
import type { JobView } from "../../src/service/job_operations.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "./cleanup.ts";
import { freeLoopbackPort } from "./daemon_process.ts";
import { type FakeMailServer, startFakeMailServer } from "./fake_mail_server.ts";
import { createHermeticEnv, type HermeticEnv } from "./hermetic_env.ts";
import { runTestDaemon, stopTestDaemon } from "./in_process_daemon.ts";
import { createTestClock } from "./schedule_rig.ts";
import { scaled } from "./time_scale.ts";
import { until } from "./wait.ts";

const WAIT_MS = scaled(20_000);
// The fake model of `daemon_child.ts`, which a front desk that a child daemon created goes on with.
const CHILD_MODEL = "faux-1";
const CALLS_PREFIX = "calls: ";
const CALLS_LINE = new RegExp(`^${CALLS_PREFIX}(.*)$`, "m");
const IN_PROCESS: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
export const INTERN = "intern@example.com";
export const NOTICE = "ops@example.com";
const PASSWORD = "pw";

/** A tool call the model makes; `id` is a new one when left out. */
export type ScriptedCall = { name: string; arguments: Record<string, unknown>; id?: string };
export type CallResult = { text: string; isError: boolean };

export const NOTICE_TOML = `[mail]\nnotice_to = "${NOTICE}"\nnotice_from = "intern"\n\n`;

/** Where the daemon reaches a mail server: the fake one's own ports, or those of a relay before it. */
export type MailPorts = Pick<FakeMailServer, "imapPort" | "smtpPort">;

export type MailRelay = MailPorts & {
    /** Nothing listens on the two ports any more, and every connection through them is cut. */
    stop(): Promise<void>;
    /** Listens again, on the same two ports. */
    start(): Promise<void>;
    /** Takes connections and passes nothing on in either direction, as a server that hangs. */
    pause(): void;
    /** Passes on what the pause held back, and what comes after it. */
    resume(): void;
};

/**
 * Stands between the daemon and the fake server, so that a test can make the server unreachable for a while.
 * `isAnswerHeld` is asked at each piece the server sends: true keeps it from the daemon for good.
 */
export async function startMailRelay(
    server: MailPorts,
    options: { isAnswerHeld?: () => boolean } = {},
): Promise<MailRelay> {
    const sockets = new Set<Socket>();
    let isPaused = false;
    const track = (socket: Socket, other: Socket): void => {
        socket.setNoDelay(true);
        sockets.add(socket);
        socket.on("error", () => undefined);
        socket.once("close", () => {
            sockets.delete(socket);
            other.destroy();
        });
    };
    const relayTo = (target: number): Server =>
        createServer((client) => {
            const upstream = connect(target, "127.0.0.1");
            track(client, upstream);
            track(upstream, client);
            client.on("data", (chunk) => upstream.write(chunk));
            upstream.on("data", (chunk) => {
                if (!options.isAnswerHeld?.()) client.write(chunk);
            });
            // After the listeners, which set a socket going.
            if (isPaused) for (const socket of [client, upstream]) socket.pause();
        });
    const [imapPort, smtpPort] = [await freeLoopbackPort(), await freeLoopbackPort()];
    let servers: Server[] = [];
    const listen = async (target: number, port: number): Promise<void> => {
        const relay = relayTo(target);
        await new Promise<void>((resolve, reject) => {
            relay.once("error", reject);
            relay.listen(port, "127.0.0.1", resolve);
        });
        servers.push(relay);
    };
    const start = async (): Promise<void> => {
        await listen(server.imapPort, imapPort);
        await listen(server.smtpPort, smtpPort);
    };
    const stop = async (): Promise<void> => {
        const closed = servers.map((relay) => new Promise((resolve) => relay.close(resolve)));
        servers = [];
        for (const socket of sockets) socket.destroy();
        await Promise.all(closed);
    };
    deferCleanup(stop);
    await start();
    const pause = (): void => {
        isPaused = true;
        for (const socket of sockets) socket.pause();
    };
    const resume = (): void => {
        isPaused = false;
        for (const socket of sockets) socket.resume();
    };
    return { imapPort, smtpPort, start, stop, pause, resume };
}

export type AccountToml = {
    name: string;
    address: string;
    server: MailPorts;
    /** An owned account when left out. */
    kind?: "owned" | "monitored";
    /** `false` leaves the SMTP host out, so an owned account can't send. */
    hasSmtp?: boolean;
    allow?: string[];
    /** The role of the lead of an owned account's jobs; `triage`, which has the mail tools, when left out. */
    triageRole?: string;
};

/** A mail account's section, for a server that knows its address with the rig's password. */
export function accountToml({
    name,
    address,
    server,
    kind = "owned",
    hasSmtp,
    allow,
    triageRole,
}: AccountToml): string {
    const isOwned = kind === "owned";
    const smtp = `smtp_host = "127.0.0.1"\nsmtp_port = ${server.smtpPort}\nsmtp_security = "none"\n`;
    return (
        `[[mail_account]]\nname = "${name}"\nkind = "${kind}"\naddress = "${address}"\nimap_host = "127.0.0.1"\n` +
        `imap_port = ${server.imapPort}\nimap_security = "none"\n${isOwned && hasSmtp !== false ? smtp : ""}` +
        `${isOwned ? `allow = ${JSON.stringify(allow ?? [])}\n` : ""}` +
        `${triageRole === undefined ? "" : `triage_role = "${triageRole}"\n`}` +
        `auth = "password_command"\npassword_command = ["printf", "%s", "${PASSWORD}"]\n\n`
    );
}

/** The owned account `intern` on the fake server; it can't send without an SMTP host. */
export const internToml = (
    server: MailPorts,
    options: Pick<AccountToml, "hasSmtp" | "allow" | "triageRole"> = {},
): string => accountToml({ name: "intern", address: INTERN, server, ...options });

/** A team role's section, with the tools its tool set names. */
export const roleToml = (name: string, tools: string[]): string =>
    `[roles.${name}]\ntools = ${JSON.stringify(tools)}\nskills = []\n\n`;

/**
 * The fake server behind a relay that holds both directions of every connection from `pause` to `resume`. The fake's
 * own `pause` holds no SMTP connection that opens after it, because its SMTP library sets the paused socket going
 * again, and a reminder's email always opens one.
 */
async function startHoldableServer(): Promise<FakeMailServer> {
    const server = await startFakeMailServer();
    const { pause, resume, imapPort, smtpPort } = await startMailRelay(server);
    return { ...server, pause, resume, imapPort, smtpPort };
}

/** Another fake server, for a second account: one server serves one address. */
export async function startServerOf(address: string): Promise<FakeMailServer> {
    const server = await startHoldableServer();
    server.addAccount({ address, login: address, password: PASSWORD });
    return server;
}

export type EmailFields = {
    from?: string;
    subject?: string;
    date?: string;
    messageId?: string;
    /** More header lines, such as `Auto-Submitted: auto-replied`. */
    headers?: string[];
    text?: string;
};

/** A raw email with only the headers given. */
export const rawEmail = ({ from, subject, date, messageId, headers = [], text = "hello" }: EmailFields): string =>
    [
        ...(from === undefined ? [] : [`From: ${from}`]),
        ...(subject === undefined ? [] : [`Subject: ${subject}`]),
        ...(date === undefined ? [] : [`Date: ${date}`]),
        ...(messageId === undefined ? [] : [`Message-ID: ${messageId}`]),
        ...headers,
        "",
        text,
        "",
    ].join("\r\n");

/** The input, or the line of one, that makes an agent's model make the calls, one for each model request. */
export const callsText = (...calls: ScriptedCall[]): string => `${CALLS_PREFIX}${JSON.stringify(calls)}`;

export type ReminderRigOptions = {
    /** The clock's first moment. */
    clockStart: Date;
    /** The text of `config.toml`; the account `intern` and the notice settings when left out. */
    configToml?: (server: FakeMailServer) => string;
    /** The fake server to use, for a test that puts a relay before it; a new one when left out. */
    server?: FakeMailServer;
    /** `false` leaves `intern` out of the fake server, so its logins fail until `letInternIn`. */
    isInternKnown?: boolean;
    /** A test's own functions in place of Email's, such as a send that throws; Email's serve where it gives none. */
    wrapMail?: (mail: ReminderMail) => Partial<ReminderMail>;
    /** Runs once Email and Reminders have started, while the daemon is still starting. */
    whileStarting?: (rig: Pick<ReminderRig, "moveClock" | "untilStatus" | "ctx">) => Promise<void>;
    /** Durations the daemon is started with in place of the built-in ones. */
    timings?: Partial<Timings>;
    /** Serves the web interface on a free port of the loopback address, which the rig's `port` gives. */
    hasNetworkListener?: boolean;
    /** The directories, with their configuration, and the server of an earlier daemon, to start again on them. */
    restartOf?: { env: HermeticEnv; server: FakeMailServer };
};

const textOf = (content: unknown): string =>
    typeof content === "string" ? content : (content as { text?: string }[]).map((block) => block.text ?? "").join("");

function toolNamesOf(context: Parameters<FauxResponseFactory>[0]): string[] {
    const inEffect = new Set<string>();
    for (const message of context.messages) {
        if (message.role !== "system") continue;
        // In this order, as pi does: a tool whose declaration changed is in both.
        for (const tool of message.toolsRemoved ?? []) inEffect.delete(tool.name);
        for (const tool of message.toolsAdded ?? []) inEffect.add(tool.name);
    }
    return [...inEffect];
}

export async function startReminderRig(options: ReminderRigOptions) {
    const env = options.restartOf?.env ?? (await createHermeticEnv());
    const server = options.restartOf?.server ?? options.server ?? (await startHoldableServer());
    const letInternIn = () => server.addAccount({ address: INTERN, login: INTERN, password: PASSWORD });
    if (options.restartOf === undefined) {
        if (options.isInternKnown !== false) letInternIn();
        // The configured port is never used: the listener takes a free one.
        const network = options.hasNetworkListener === true ? `[network]\naddress = "127.0.0.1"\nport = 1\n\n` : "";
        const toml = network + (options.configToml?.(server) ?? `${NOTICE_TOML}${internToml(server)}`);
        await writeFile(join(env.configDir, "config.toml"), toml);
        // A role of the team's own can't be seated without its instruction file.
        const folder = join(env.dataDir, "instructions/roles");
        for (const [, role] of toml.matchAll(/^\[roles\.(\w+)\]$/gm)) {
            await mkdir(folder, { recursive: true });
            await writeFile(join(folder, `${role}.md`), "Do the work.\n");
        }
    }

    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }, { id: CHILD_MODEL }] });
    deferCleanup(() => fake.unregister());
    let modelRequests = 0;
    // By the input that names the calls, as the agent's latest model request showed them.
    const runs = new Map<string, { results: CallResult[]; tools: string[] }>();
    // Makes the calls the latest input names, one for each request, then ends the run.
    const respond: FauxResponseFactory = (context) => {
        fake.appendResponses([respond]);
        modelRequests += 1;
        const inputAt = context.messages.findLastIndex((message) => message.role === "user");
        const input = context.messages[inputAt];
        const [line, calls] = CALLS_LINE.exec(input?.role === "user" ? textOf(input.content) : "") ?? [];
        if (line === undefined || calls === undefined) return fauxAssistantMessage("done");
        const results = context.messages
            .slice(inputAt)
            .flatMap((message) =>
                message.role === "toolResult" ? [{ text: textOf(message.content), isError: message.isError }] : [],
            );
        runs.set(line.trim(), { results, tools: toolNamesOf(context) });
        const call = (JSON.parse(calls) as ScriptedCall[])[results.length];
        if (call === undefined) return fauxAssistantMessage("finished");
        const id = call.id === undefined ? undefined : { id: call.id };
        return fauxAssistantMessage([fauxToolCall(call.name, call.arguments as never, id)], { stopReason: "toolUse" });
    };
    fake.setResponses([respond]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );

    const clock = createTestClock(options.clockStart);
    let log = "";
    const logger = createLogger({
        stream: {
            write: (chunk) => {
                log += chunk;
                return true;
            },
        },
    });
    const agents = await createAgentsComponent({ logger });
    const jobs = await createJobsComponent({ agents, logger, turnEndRule: false });
    const desk = await createDeskComponent({ agents, jobs, logger });
    const accounts = createAccounts({ clock });
    const mail = await createMailComponent({ logger, accounts });
    const reminders = createRemindersComponent({
        logger,
        clock: accounts.clock,
        reminderMail: { ...mail.reminderMail, ...options.wrapMail?.(mail.reminderMail) },
    });
    const setClock = async (to: Date): Promise<void> => {
        clock.set(to);
        // The clock's waits end in promise callbacks, which all run before the next turn of the event loop.
        await nextTurn();
    };
    const moveClock = async (to: Date): Promise<void> => {
        await setClock(to);
        await reminders.settled();
    };
    const untilStatus = (name: string, status: string) =>
        until(`${name} to be ${status}`, () => accounts.status.get("mail", name)?.status === status, {
            timeoutMs: WAIT_MS,
        });
    let captured: ServiceContext | undefined;
    const probe: DaemonComponent = {
        name: "probe",
        start: async (ctx) => {
            captured = ctx;
            await options.whileStarting?.({ moveClock, untilStatus, ctx });
        },
    };
    const network =
        options.hasNetworkListener === true ? createNetworkListenerComponent({ freePort: true }) : undefined;
    const daemon = runTestDaemon({
        agents,
        jobs,
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger,
        sections: agents.sections,
        components: [
            agents.component,
            jobs.component,
            desk.component,
            mail.component,
            reminders.component,
            probe,
            createLocalSocketComponent(),
            ...(network ? [network] : []),
        ],
        operations: [...agents.operations, ...jobs.operations, ...desk.operations],
        accounts,
        ...(options.timings && { timings: options.timings }),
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
    const port =
        network === undefined
            ? undefined
            : await until("the network listener", () => network.address()?.port, { timeoutMs: WAIT_MS });
    const client = createClient(nodeTransport({ socketPath: localSocketPath(env.runtimeDir) }));
    const invoke = (name: string, input: unknown = {}, caller: Caller = IN_PROCESS) =>
        daemon.catalogue.invoke(name, input, caller);
    let inputs = 0;

    /** A team member's input to the conversation over the local socket; settles with the results of the calls. */
    async function askIn(conversationId: string, calls: ScriptedCall[]): Promise<CallResult[]> {
        const content = callsText(...calls);
        runs.delete(content);
        inputs += 1;
        const { submissionId } = (await client.invoke("conversations.submit", {
            conversationId,
            content,
            requestId: `input-${inputs}-${options.clockStart.getTime()}`,
        })) as { submissionId: string };
        const waited = (await client.invoke("submissions.wait", { submissionId, timeoutMs: WAIT_MS })) as {
            state: string;
        };
        assert.equal(waited.state, "done", "the agent's run goes on to its end");
        return runs.get(content)?.results ?? [];
    }

    const jobsNow = async () => ((await invoke("jobs.list")) as { jobs: JobView[] }).jobs;

    return {
        env,
        port,
        server,
        ctx,
        reminders,
        invoke,
        letInternIn,
        modelRequests: () => modelRequests,
        reminder: async (number: number) => (await invoke("reminders.get", { number })) as ReminderView,
        listed: async () => ((await invoke("reminders.list")) as { reminders: ReminderView[] }).reminders,
        reminderMail: mail.reminderMail,
        /** An input to the front desk; settles with the results of its calls, in order. */
        async ask(...calls: ScriptedCall[]): Promise<CallResult[]> {
            const { conversationId } = (await client.invoke("desk.get", {})) as { conversationId: string };
            return askIn(conversationId, calls);
        },
        /** An input to the job's lead; settles with the results of its calls, in order. */
        async askLead(job: Pick<JobView, "id">, ...calls: ScriptedCall[]): Promise<CallResult[]> {
            const lead = await ctx.jobs.leadConversation(job.id);
            assert.ok(lead, "the job has a lead");
            return askIn(lead, calls);
        },
        /** The tools the model was offered in the request that answered the input naming these calls. */
        toolsOffered: (...calls: ScriptedCall[]): string[] | undefined => runs.get(callsText(...calls))?.tools,
        /** Settles with the job that an email makes, which an owned account's server gets. */
        async emailJob(
            email: EmailFields,
            to: { server: FakeMailServer; address: string } = { server, address: INTERN },
        ) {
            const before = new Set((await jobsNow()).map(({ id }) => id));
            to.server.deliver(to.address, rawEmail(email));
            return until("the email's job", async () => (await jobsNow()).find(({ id }) => !before.has(id)), {
                timeoutMs: WAIT_MS,
            });
        },
        /** Settles with the saved email of that `Message-ID` once intake has taken it in. */
        untilSaved: (messageId: string) =>
            until(
                `the email ${messageId} to be taken in`,
                () =>
                    ctx.jobStore.read((tx) =>
                        tx.get<{ id: string }>(
                            "SELECT id FROM intern_mail_messages WHERE message_id = ? AND outcome IS NOT NULL",
                            messageId,
                        ),
                    ),
                { timeoutMs: WAIT_MS },
            ),
        /** Settles once the intake of the account watches its inbox; mail that arrived before is left alone. */
        untilWatching: (name = "intern") =>
            until(
                `the intake of ${name} to watch its inbox`,
                () => log.split("\n").some((line) => line.includes("mail intake watching") && line.includes(name)),
                { timeoutMs: WAIT_MS },
            ),
        /** Moves the clock; settles once the look this started, if any, and every send have ended. */
        moveClock,
        /** Moves the clock; settles once a look this started, if any, has begun. */
        setClock,
        logs: () => log,
        status: (name: string) => accounts.status.get("mail", name),
        untilStatus,
        /** The emails the server took, in order, each with the address it went to. */
        emails: (): Promise<(ParsedMessage & { recipients: string[] })[]> =>
            Promise.all(
                server
                    .received()
                    .map(async ({ raw, envelope }) => ({ ...(await parseMessage(raw)), recipients: envelope.to })),
            ),
        stop: () => stopTestDaemon(daemon),
    };
}

export type ReminderRig = Awaited<ReturnType<typeof startReminderRig>>;

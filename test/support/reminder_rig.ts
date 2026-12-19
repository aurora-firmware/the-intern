/**
 * A daemon of this process as `bob serve` wires it, with the fake model, the fake mail server and a clock the test
 * moves, for the tests of reminders (S-011). A team member's input names the tool calls the front desk's model makes.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAccounts } from "../../src/accounts/accounts.ts";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { createClient } from "../../src/client/client.ts";
import { nodeTransport } from "../../src/client/node_transport.ts";
import type { DaemonComponent, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createDeskComponent } from "../../src/desk/desk_component.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createLocalSocketComponent } from "../../src/listeners/local_socket.ts";
import { localSocketPath } from "../../src/listeners/socket_path.ts";
import { createMailComponent } from "../../src/mail/mail_component.ts";
import { type ParsedMessage, parseMessage } from "../../src/mail/mime.ts";
import type { ReminderView } from "../../src/reminders/reminder_feed.ts";
import { createRemindersComponent, type ReminderMail } from "../../src/reminders/reminders_component.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "./cleanup.ts";
import { type FakeMailServer, startFakeMailServer } from "./fake_mail_server.ts";
import { createHermeticEnv, type HermeticEnv } from "./hermetic_env.ts";
import { runTestDaemon, stopTestDaemon } from "./in_process_daemon.ts";
import { createTestClock } from "./schedule_rig.ts";
import { scaled } from "./time_scale.ts";
import { until } from "./wait.ts";

const WAIT_MS = scaled(20_000);
const CALLS_PREFIX = "calls: ";
const IN_PROCESS: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
export const INTERN = "intern@example.com";
export const NOTICE = "ops@example.com";
const PASSWORD = "pw";

/** A tool call the model makes; `id` is a new one when left out. */
export type ScriptedCall = { name: string; arguments: Record<string, unknown>; id?: string };
export type CallResult = { text: string; isError: boolean };

export const NOTICE_TOML = `[mail]\nnotice_to = "${NOTICE}"\nnotice_from = "intern"\n\n`;

/** The owned account `intern` on the fake server; it can't send without an SMTP host. */
export function internToml(server: FakeMailServer, options: { hasSmtp?: boolean; allow?: string[] } = {}): string {
    const smtp = `smtp_host = "127.0.0.1"\nsmtp_port = ${server.smtpPort}\nsmtp_security = "none"\n`;
    return (
        `[[mail_account]]\nname = "intern"\nkind = "owned"\naddress = "${INTERN}"\nimap_host = "127.0.0.1"\n` +
        `imap_port = ${server.imapPort}\nimap_security = "none"\n${options.hasSmtp === false ? "" : smtp}` +
        `allow = ${JSON.stringify(options.allow ?? [])}\n` +
        `auth = "password_command"\npassword_command = ["printf", "%s", "${PASSWORD}"]\n`
    );
}

export type ReminderRigOptions = {
    /** The clock's first moment. */
    clockStart: Date;
    /** The text of `config.toml`; the account `intern` and the notice settings when left out. */
    configToml?: (server: FakeMailServer) => string;
    /** `false` leaves `intern` out of the fake server, so its logins fail until `letInternIn`. */
    isInternKnown?: boolean;
    /** Puts a test's own functions before Email's, such as a send that throws. */
    wrapMail?: (mail: ReminderMail) => ReminderMail;
    /** Runs once Email and Reminders have started, while the daemon is still starting. */
    whileStarting?: (rig: Pick<ReminderRig, "moveClock" | "untilStatus">) => Promise<void>;
    /** The directories and the server of a stopped rig, for a daemon that starts again on them. */
    restartOf?: { env: HermeticEnv; server: FakeMailServer };
};

const textOf = (content: unknown): string =>
    typeof content === "string" ? content : (content as { text?: string }[]).map((block) => block.text ?? "").join("");

export async function startReminderRig(options: ReminderRigOptions) {
    const env = options.restartOf?.env ?? (await createHermeticEnv());
    const server = options.restartOf?.server ?? (await startFakeMailServer());
    const letInternIn = () => server.addAccount({ address: INTERN, login: INTERN, password: PASSWORD });
    if (options.restartOf === undefined) {
        if (options.isInternKnown !== false) letInternIn();
        const toml = options.configToml?.(server) ?? `${NOTICE_TOML}${internToml(server)}`;
        await writeFile(join(env.configDir, "config.toml"), toml);
    }

    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    let modelRequests = 0;
    let results: CallResult[] = [];
    // Makes the calls the latest input names, one for each request, then ends the run.
    const respond: FauxResponseFactory = (context) => {
        fake.appendResponses([respond]);
        modelRequests += 1;
        const inputAt = context.messages.findLastIndex((message) => message.role === "user");
        const input = context.messages[inputAt];
        const text = input?.role === "user" ? textOf(input.content) : "";
        if (!text.startsWith(CALLS_PREFIX)) return fauxAssistantMessage("done");
        results = context.messages
            .slice(inputAt)
            .flatMap((message) =>
                message.role === "toolResult" ? [{ text: textOf(message.content), isError: message.isError }] : [],
            );
        const call = (JSON.parse(text.slice(CALLS_PREFIX.length)) as ScriptedCall[])[results.length];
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
        reminderMail: options.wrapMail?.(mail.reminderMail) ?? mail.reminderMail,
    });
    const moveClock = async (to: Date): Promise<void> => {
        clock.set(to);
        // The clock's waits end in promise callbacks, which all run before the next turn of the event loop.
        await nextTurn();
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
            await options.whileStarting?.({ moveClock, untilStatus });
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
        components: [
            agents.component,
            jobs.component,
            desk.component,
            mail.component,
            reminders.component,
            probe,
            createLocalSocketComponent(),
        ],
        operations: [...agents.operations, ...jobs.operations, ...desk.operations],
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
    const client = createClient(nodeTransport({ socketPath: localSocketPath(env.runtimeDir) }));
    const invoke = (name: string, input: unknown = {}) => daemon.catalogue.invoke(name, input, IN_PROCESS);
    let inputs = 0;

    return {
        env,
        server,
        ctx,
        reminders,
        invoke,
        letInternIn,
        modelRequests: () => modelRequests,
        reminder: async (number: number) => (await invoke("reminders.get", { number })) as ReminderView,
        listed: async () => ((await invoke("reminders.list")) as { reminders: ReminderView[] }).reminders,
        /** A team member's input over the local socket; settles with the results of the front desk's calls, in order. */
        async ask(...calls: ScriptedCall[]): Promise<CallResult[]> {
            const { conversationId } = (await client.invoke("desk.get", {})) as { conversationId: string };
            inputs += 1;
            const { submissionId } = (await client.invoke("conversations.submit", {
                conversationId,
                content: `${CALLS_PREFIX}${JSON.stringify(calls)}`,
                requestId: `input-${inputs}`,
            })) as { submissionId: string };
            const waited = (await client.invoke("submissions.wait", { submissionId, timeoutMs: WAIT_MS })) as {
                state: string;
            };
            assert.equal(waited.state, "done", "the front desk's run goes on to its end");
            return results;
        },
        /** Moves the clock; settles once the look this started, if any, has ended. */
        moveClock,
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

/**
 * A daemon with the agents, jobs and mail components over a fake mail server that serves the owned account `intern`,
 * for the tests of a removed account's held mail (S-009 REQ-003, REQ-009): the lead is scripted on the fake model.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAccounts } from "../../src/accounts/accounts.ts";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { DaemonComponent, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createDeskComponent } from "../../src/desk/desk_component.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createLocalSocketComponent } from "../../src/listeners/local_socket.ts";
import { createNetworkListenerComponent } from "../../src/listeners/network_listener.ts";
import { createMailComponent } from "../../src/mail/mail_component.ts";
import { readMail, writeMail } from "../../src/mail/mail_store.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "./cleanup.ts";
import { type FakeMailServer, startFakeMailServer } from "./fake_mail_server.ts";
import { createHermeticEnv, type HermeticEnv } from "./hermetic_env.ts";
import { runTestDaemon } from "./in_process_daemon.ts";
import { scaled } from "./time_scale.ts";
import { until } from "./wait.ts";

export const TEST_TIMEOUT_MS = scaled(60_000);
export const WAIT_MS = scaled(20_000);
export const OWNED = "bob@example.test";
export const PASSWORD = "pw";
export const ANA = "ana@example.com";
export const webCaller: Caller = { actor: { kind: "team_member", wayIn: "web interface" } };
const LEAD_STEPS_UNTIL_ANSWER = [
    { name: "update_job", arguments: { definitionOfDone: "The request is answered" } },
] as const;

export type Call = { name: string; arguments: Record<string, unknown> };
// A hold waits, then the lead goes on with `afterwards`, or with the step after the hold when it has none.
export type Step = { calls: Call[] } | { hold: Promise<unknown>; afterwards?: Step };
export type JobView = { id: string; status: string };

export const calls = (...named: Call[]): Step => ({ calls: named });
export const completeWith = (answer: string): Step =>
    calls({ name: "complete_job", arguments: { answer, justification: "Internal: done" } });
export const untilAnswerSteps = (...more: Call[]): Step => calls(...LEAD_STEPS_UNTIL_ANSWER, ...more);

const textOf = (content: unknown): string =>
    typeof content === "string"
        ? content
        : (content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("");

/**
 * A daemon with the agents, jobs and mail components over a fake mail server that serves the owned account `intern`.
 * `scripts` maps a key in the first message of a job to the lead's steps, one for each of its model replies.
 */
export async function startDaemonWorld(
    scripts: Record<string, Step[]>,
    options: {
        turnEndRule?: boolean;
        hasDesk?: boolean;
        /** Serves `bob.sock`, so `bob` runs as a child process against the daemon. */
        hasSocket?: boolean;
        /** Serves the web interface on a free port of the loopback address, which the world's `port` gives. */
        hasNetworkListener?: boolean;
        restartOf?: { env: HermeticEnv; server: FakeMailServer };
    } = {},
) {
    // A restart keeps the files and the mail server of the world it follows, and the configuration file as the test left it.
    const env = options.restartOf?.env ?? (await createHermeticEnv());
    const server = options.restartOf?.server ?? (await startFakeMailServer());
    if (options.restartOf === undefined) {
        server.addAccount({ address: OWNED, login: OWNED, password: PASSWORD });
        await writeFile(
            join(env.configDir, "config.toml"),
            (options.hasNetworkListener === true ? `[network]\naddress = "127.0.0.1"\nport = 1\n\n` : "") +
                `[[mail_account]]\nname = "intern"\nkind = "owned"\naddress = "${OWNED}"\n` +
                `imap_host = "127.0.0.1"\nimap_port = ${server.imapPort}\nimap_security = "none"\n` +
                `smtp_host = "127.0.0.1"\nsmtp_port = ${server.smtpPort}\nsmtp_security = "none"\n` +
                `auth = "password_command"\npassword_command = ["printf", "%s", "${PASSWORD}"]\n`,
        );
    }
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    // How many lead requests the `hold` steps have held.
    const holds = { reached: 0 };
    // How many requests each scripted job's lead has made.
    const requests: Record<string, number> = {};
    // The text of the newest tool result each scripted conversation has been given.
    const toolResults: Record<string, string> = {};
    const respond: FauxResponseFactory = async (context, streamOptions) => {
        fake.appendResponses([respond]);
        const first = context.messages.find((message) => message.role === "user");
        const text = first === undefined ? "" : textOf(first.content);
        const key = Object.keys(scripts).find((candidate) => text.includes(candidate));
        if (key === undefined) return fauxAssistantMessage("done");
        requests[key] = (requests[key] ?? 0) + 1;
        // A prompt section that changed, as the account's does when its account is removed, follows as a system message.
        const lastMessage = context.messages.findLast((message) => message.role !== "system");
        if (lastMessage?.role === "toolResult") toolResults[key] = textOf(lastMessage.content);
        const replies = context.messages.filter((m) => m.role === "assistant").length;
        let step = (scripts[key] as Step[])[replies];
        if (step !== undefined && "hold" in step) {
            const afterwards = step.afterwards;
            holds.reached += 1;
            // An abort ends the held request, as it ends a real one.
            const isAborted = new Promise((resolve) => streamOptions?.signal?.addEventListener("abort", resolve));
            await Promise.race([step.hold, isAborted]);
            step = afterwards ?? (scripts[key] as Step[])[replies + 1];
        }
        if (step === undefined || "hold" in step) return fauxAssistantMessage("finished");
        return fauxAssistantMessage(
            step.calls.map((c) => fauxToolCall(c.name, c.arguments as never)),
            { stopReason: "toolUse" },
        );
    };
    fake.setResponses([respond]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    const log: string[] = [];
    const logger = createLogger({ stream: { write: (line) => log.push(String(line)) > 0 } });
    const agents = await createAgentsComponent({ logger });
    const jobs = await createJobsComponent({ agents, logger, turnEndRule: options.turnEndRule ?? false });
    const desk = options.hasDesk === true ? await createDeskComponent({ agents, jobs, logger }) : undefined;
    const accounts = createAccounts();
    const mail = await createMailComponent({ logger, accounts });
    let captured: ServiceContext | undefined;
    const probe: DaemonComponent = {
        name: "probe",
        checkModels: async (ctx) => {
            captured = ctx;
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
            mail.component,
            probe,
            ...(desk ? [desk.component] : []),
            ...(options.hasSocket === true ? [createLocalSocketComponent()] : []),
            ...(network ? [network] : []),
        ],
        operations: [...agents.operations, ...jobs.operations, ...(desk?.operations ?? [])],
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
    // With the account removed from the file, intake watches no inbox: the daemon is ready once it has started.
    await until(
        "the daemon to start",
        () =>
            log.join("").includes(options.restartOf === undefined ? "mail intake watching" : " INFO ready")
                ? true
                : undefined,
        { timeoutMs: WAIT_MS },
    );
    const ctx = captured as ServiceContext;
    const port =
        network === undefined
            ? undefined
            : await until("the network listener", () => network.address()?.port, { timeoutMs: WAIT_MS });
    // The jobs `heldJobOf` has returned, so a second call finds the next one.
    const seen = new Set<string>();
    const invoke = (op: string, input: unknown) => daemon.catalogue.invoke(op, input, webCaller);
    return {
        env,
        port,
        daemon,
        log,
        server,
        ctx,
        holds,
        requests,
        toolResults,
        invoke,
        // Adds an owned account that sends through the fake server, as the team member's `mail.accounts.create` does.
        createAccount: (name: string, on: FakeMailServer, address: string, extra: Record<string, unknown> = {}) =>
            invoke("mail.accounts.create", {
                name,
                kind: "owned",
                address,
                imap_host: "127.0.0.1",
                imap_port: on.imapPort,
                imap_security: "none",
                smtp_host: "127.0.0.1",
                smtp_port: on.smtpPort,
                smtp_security: "none",
                auth: "password",
                password: PASSWORD,
                ...extra,
            }),
        untilReady: (name: string) =>
            until(
                `the account ${name} to be ready`,
                async () => {
                    const { accounts } = (await invoke("mail.accounts.list", {})) as {
                        accounts: { name: string; status: string }[];
                    };
                    return accounts.find((candidate) => candidate.name === name)?.status === "ready" ? true : undefined;
                },
                { timeoutMs: WAIT_MS },
            ),
        jobOptions: jobs.options,
        // The job of an email with the subject, once it is In progress with the lead's request held.
        async heldJobOf(subject: string): Promise<JobView> {
            const before = holds.reached;
            server.deliver(
                OWNED,
                `From: ${ANA}\r\nTo: ${OWNED}\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replaceAll(" ", "-")}@example.test>\r\n\r\nplease look\r\n`,
            );
            await until("the lead's request to be held", () => (holds.reached > before ? true : undefined), {
                timeoutMs: WAIT_MS,
            });
            const { jobs: listed } = (await invoke("jobs.list", {})) as { jobs: JobView[] };
            const job = listed.find((candidate) => candidate.status === "in_progress" && !seen.has(candidate.id));
            seen.add((job as JobView).id);
            return job as JobView;
        },
        untilBlocked: (id: string) =>
            until(
                "the job to be Blocked",
                async () => {
                    const job = await ctx.jobStore.getJob(id);
                    return job.status === "blocked" ? job : undefined;
                },
                { timeoutMs: WAIT_MS },
            ),
        untilDone: (id: string) =>
            until(
                "the job to be Done",
                async () => {
                    const job = await ctx.jobStore.getJob(id);
                    return job.status === "done" ? job : undefined;
                },
                { timeoutMs: WAIT_MS },
            ),
        outbox: (id: string) =>
            readMail(ctx.jobStore, (tx) =>
                tx.outboxRowsOfJob(id, ["owed", "sending", "sent", "held", "held_back", "account_removed"]),
            ),
        history: async (id: string) => (await ctx.jobStore.listHistory(id, { limit: 100 })).entries,
    };
}

export type DaemonWorld = Awaited<ReturnType<typeof startDaemonWorld>>;

// The status entry that blocked the job, and the author of its Blocked reason.
export const blockEntryOf = async (world: DaemonWorld, id: string) =>
    (await world.history(id)).findLast((entry) => entry.field === "status" && entry.new === "blocked");

export const OTHER = "other@example.test";
export const REPORT = "The report is made.";

/** A second fake mail server with the owned address `other@example.test`, for the account a team member names. */
export async function startOtherServer(): Promise<FakeMailServer> {
    const server = await startFakeMailServer();
    server.addAccount({ address: OTHER, login: OTHER, password: PASSWORD });
    return server;
}

// A job whose lead completed with a result reply while `intern` was removed: Blocked, with the completion held.
export async function heldCompletion(world: DaemonWorld, release: () => void, subject = "Make the report") {
    const job = await world.heldJobOf(subject);
    await world.invoke("mail.accounts.remove", { name: "intern" });
    release();
    return world.untilBlocked(job.id);
}

export const heldCompletionScript = (hold: Promise<unknown>): Record<string, Step[]> => ({
    "Make the report": [
        calls({ name: "mark_request", arguments: { marked: true } }),
        untilAnswerSteps(),
        { hold },
        completeWith(REPORT),
    ],
});

export const refusedWith = (code: string) => (error: unknown) => (error as { code?: string }).code === code;

const LEAD = { kind: "agent", conversationId: "lead-1", role: "lead" } as const;

// A Done job that came by `intern`, with its result reply still owed.
export async function doneJobOwingResultReply(world: DaemonWorld): Promise<string> {
    const store = world.ctx.jobStore;
    const { job } = await store.insertJob({
        letter: "E",
        requestText: "a request",
        origin: { kind: "request", wayIn: "email" },
        leadStart: { role: "lead" },
        email: { account: "intern", savedId: "saved-1" },
    });
    await store.applyAction(job.id, "start", {}, { kind: "daemon" });
    await store.applyAction(
        job.id,
        "complete",
        { justification: "done", definitionOfDone: "done when done", answer: { text: "Here." } },
        LEAD,
    );
    await writeMail(store, (tx) =>
        tx.insertOutbox({
            key: "result:1",
            job: job.id,
            account: "intern",
            kind: "result",
            recipients: ["ann@example.org"],
            subject: "Result",
            mailText: "Here.",
            inReplyTo: null,
            references: null,
        }),
    );
    return job.number;
}

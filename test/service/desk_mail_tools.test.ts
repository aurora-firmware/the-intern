/**
 * The front desk's mail settings tools (S-001 REQ-022, AC-022.1, AC-022.8, AC-022.9): a team member's request to the
 * front desk lists, reads, creates, changes, tests or removes a mail account, or reads or sets the notice settings,
 * through the same operations as `bob mail`. No tool takes a password, a client secret or a password command, and none
 * starts a sign-in.
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAccounts } from "../../src/accounts/accounts.ts";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createDeskComponent } from "../../src/desk/desk_component.ts";
import { steerConversation } from "../../src/host/steering.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createMailComponent } from "../../src/mail/mail_component.ts";
import { readMail, writeMail } from "../../src/mail/mail_store.ts";
import { MAIL_TOOL_NAMES } from "../../src/roles/role_model.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { startFakeMailServer } from "../support/fake_mail_server.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const TEST_TIMEOUT_MS = scaled(60_000);
const SCRIPT_INPUT = "script";
const LOOPBACK = "127.0.0.1";
const MAIL_PASSWORD = "pw";
const PASSWORD_COMMAND = ["printf", "%s", MAIL_PASSWORD];
const NOTICE_TO = "ops@example.com";
const INTERN = "intern@example.test";
const SALES = "sales@example.test";
const SUPPORT = "support@example.test";
const ANN = "ann@example.org";
const GIVEN_PASSWORD = "hunter2-given-in-the-chat";
const GIVEN_CLIENT_SECRET = "client-secret-given-in-the-chat";
const GIVEN_COMMAND = ["command-given-in-the-chat", "--print"];
const INSTRUCTIONS = "Answer in Dutch. Invoices go to Bo.\n";
const CATEGORIES = [
    { name: "Invoices", description: "A bill or a payment reminder.", action: "record" },
    { name: "Leads", description: "Someone asks about buying.", action: "draft" },
];
const MAIL_SETTINGS_TOOLS = [
    "list_mail_accounts",
    "read_mail_account",
    "create_mail_account",
    "change_mail_account",
    "test_mail_account",
    "remove_mail_account",
    "read_mail_notices",
    "set_mail_notices",
];
const SECRET_FIELD = /^(password|client_?secret|secret|token|refresh_?token|access_?token|password_?command)$/i;
const quietLogger = createLogger({ stream: { write: () => true } });
const commandLine: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
const email: Caller = { actor: { kind: "team_member", wayIn: "email" } };
const LEAD = { kind: "agent", conversationId: "lead-1", role: "lead" } as const;

type Call = { name: string; arguments: Record<string, unknown>; id?: string };
type Seen = { text: string; isError: boolean };
type ModelContext = Parameters<FauxResponseFactory>[0];
type OfferedTool = { name: string; description: string; parameters: unknown };
type Account = {
    name: string;
    kind: string;
    login: string;
    passwordCommand?: string[];
    checkIntervalSeconds: number;
    triage?: boolean;
    blocked: string[];
    trusted: string[];
    categories: unknown[];
    categoriesDefault: boolean;
    instructions?: string;
    instructionsVersion?: string;
};
type Refusal = { code: string; message: string };

const textOf = (content: unknown): string =>
    typeof content === "string"
        ? content
        : (content as { type: string; text?: string }[]).map((block) => block.text ?? "").join("");

// pi-durable sends the tools as changes on system messages; the tools in effect are the fold of them.
function toolsOf(context: ModelContext): OfferedTool[] {
    const inEffect = new Map<string, OfferedTool>();
    for (const message of context.messages) {
        if (message.role !== "system") continue;
        for (const tool of message.toolsAdded ?? []) inEffect.set(tool.name, tool);
        for (const tool of message.toolsRemoved ?? []) inEffect.delete(tool.name);
    }
    return [...inEffect.values()];
}

// Every property name of a parameter schema, at any depth.
function fieldsOf(schema: unknown): string[] {
    if (typeof schema !== "object" || schema === null) return [];
    if (Array.isArray(schema)) return schema.flatMap(fieldsOf);
    const { properties, ...rest } = schema as Record<string, unknown>;
    const own = typeof properties === "object" && properties !== null ? Object.keys(properties) : [];
    return [...own, ...fieldsOf(Object.values(properties ?? {})), ...fieldsOf(Object.values(rest))];
}

/**
 * A daemon with the agents, jobs, desk and mail components over fake mail servers. The notice mail goes to
 * `ops@example.com` from the owned account `intern`. The owned account `sales` has no SMTP server, so the mail a job
 * owes through it stays owed. A third server serves `support@example.test`, which no account uses yet.
 */
async function start() {
    const env = await createHermeticEnv();
    // A fake mail server serves one address, so each account has its own.
    const serverOf = async (address: string) => {
        const server = await startFakeMailServer();
        server.addAccount({ address, login: address, password: MAIL_PASSWORD });
        return server;
    };
    const [intern, sales, support] = [await serverOf(INTERN), await serverOf(SALES), await serverOf(SUPPORT)];
    const imap = (port: number) => `imap_host = "${LOOPBACK}"\nimap_port = ${port}\nimap_security = "none"\n`;
    const auth = `auth = "password_command"\npassword_command = ${JSON.stringify(PASSWORD_COMMAND)}\n`;
    await writeFile(
        join(env.configDir, "config.toml"),
        `[mail]\nnotice_to = "${NOTICE_TO}"\nnotice_from = "intern"\n\n` +
            `[[mail_account]]\nname = "intern"\nkind = "owned"\naddress = "${INTERN}"\n${imap(intern.imapPort)}` +
            `smtp_host = "${LOOPBACK}"\nsmtp_port = ${intern.smtpPort}\nsmtp_security = "none"\n${auth}\n` +
            `[[mail_account]]\nname = "sales"\nkind = "owned"\naddress = "${SALES}"\n${imap(sales.imapPort)}${auth}`,
    );
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    let script: Call[] = [];
    let step = 0;
    let seen: Seen[] = [];
    let deskOffered: OfferedTool[] = [];
    let leadOffered: OfferedTool[] = [];
    // Only the front desk's run follows the script; every other conversation answers "done".
    const respond: FauxResponseFactory = async (context) => {
        fake.appendResponses([respond]);
        const isScripted = context.messages.some(
            (message) => message.role === "user" && textOf(message.content) === SCRIPT_INPUT,
        );
        if (!isScripted) {
            leadOffered = toolsOf(context);
            return fauxAssistantMessage("done");
        }
        deskOffered = toolsOf(context);
        const results = context.messages.flatMap((message) =>
            message.role === "toolResult" ? [{ text: textOf(message.content), isError: message.isError }] : [],
        );
        seen = results.slice(results.length - step);
        const call = script[step];
        step += 1;
        if (call === undefined) return fauxAssistantMessage("finished");
        const callOptions = call.id === undefined ? undefined : { id: call.id };
        return fauxAssistantMessage([fauxToolCall(call.name, call.arguments as never, callOptions)], {
            stopReason: "toolUse",
        });
    };
    fake.setResponses([respond]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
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
        sections: agents.sections,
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
    const invoke = (name: string, input: unknown = {}, caller: Caller = commandLine) =>
        daemon.catalogue.invoke(name, input, caller);
    const deskId = ((await invoke("desk.get")) as { conversationId: string }).conversationId;
    const isIdle = async (id: string) => (await ctx.host.conversationInfo(id))?.busy === false;
    let turn = 0;
    // The front desk's model makes `calls` in one run, begun by `begin`: a team member's input unless a test says not.
    async function run(calls: Call[], begin: "team member" | "agent" = "team member"): Promise<Seen[]> {
        script = calls;
        step = 0;
        turn += 1;
        const requestId = `script-${turn}`;
        if (begin === "agent") {
            const actor = { kind: "agent" as const, conversationId: "9999", role: "bob" };
            await steerConversation(ctx.host, deskId, { content: SCRIPT_INPUT, mode: "followUp", actor, requestId });
            await until("the front desk's run to end", () => isIdle(deskId), { timeoutMs: WAIT_MS });
            return seen;
        }
        const input = { conversationId: deskId, content: SCRIPT_INPUT, requestId };
        const { submissionId } = (await invoke("conversations.submit", input)) as { submissionId: string };
        const waited = (await invoke("submissions.wait", { submissionId, timeoutMs: WAIT_MS })) as { state: string };
        assert.equal(waited.state, "done");
        return seen;
    }
    const account = async (name: string) =>
        ((await invoke("mail.accounts.get", { name })) as { account: Account }).account;
    const accountNames = async () =>
        ((await invoke("mail.accounts.list")) as { accounts: Account[] }).accounts.map((listed) => listed.name);
    async function refusal(operation: string, input: unknown): Promise<Refusal> {
        try {
            await invoke(operation, input);
        } catch (error) {
            const { code, message } = error as Refusal;
            return { code, message };
        }
        return assert.fail(`${operation} was not refused`);
    }
    // A Done job that came by `sales`, with its result reply still owed.
    async function doneJobOwingResultReply(): Promise<{ id: string; number: string }> {
        const store = ctx.jobStore;
        const { job } = await store.insertJob({
            letter: "E",
            requestText: "a request",
            origin: { kind: "request", wayIn: "email" },
            leadStart: { role: "lead" },
            email: { account: "sales", savedId: "saved-1" },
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
                account: "sales",
                kind: "result",
                recipients: [ANN],
                subject: "Result",
                mailText: "Here.",
                inReplyTo: null,
                references: null,
            }),
        );
        return { id: job.id, number: job.number };
    }
    // The input of create_mail_account for the monitored account `support`: it waits for its password, which only a
    // team member gives.
    const supportInput = (extra: Record<string, unknown> = {}) => ({
        name: "support",
        kind: "monitored",
        address: SUPPORT,
        imap_host: LOOPBACK,
        imap_port: support.imapPort,
        imap_security: "none",
        auth: "password",
        ...extra,
    });
    return {
        env,
        ctx,
        accounts,
        invoke,
        run,
        deskId,
        isIdle,
        account,
        accountNames,
        refusal,
        doneJobOwingResultReply,
        supportInput,
        configText: () => readFile(join(env.configDir, "config.toml"), "utf8"),
        deskOffered: () => deskOffered,
        leadOffered: () => leadOffered,
    };
}

const jsonOf = (result: Seen | undefined) => JSON.parse(result?.text ?? "null");
const errorsOf = (results: Seen[]) => results.map((result) => result.isError);

describe("the front desk's mail settings tools", { timeout: TEST_TIMEOUT_MS }, () => {
    it("offers the front desk the eight mail settings tools and no mail tool, and a lead none of them, ac_022_1", async () => {
        const fixture = await start();
        await fixture.invoke("jobs.create", { text: "do it" }, email);

        await fixture.run([]);
        await until("the lead's first run", async () => fixture.leadOffered().length > 0, { timeoutMs: WAIT_MS });

        const deskNames = fixture.deskOffered().map((tool) => tool.name);
        assert.deepEqual(deskNames.filter((name) => name.includes("mail")).sort(), [...MAIL_SETTINGS_TOOLS].sort());
        for (const name of MAIL_TOOL_NAMES) assert.ok(!deskNames.includes(name), `${name} is not offered`);
        const leadNames = fixture.leadOffered().map((tool) => tool.name);
        assert.deepEqual(
            leadNames.filter((name) => MAIL_SETTINGS_TOOLS.includes(name)),
            [],
        );
    });

    it("creates, changes and reads a monitored account, and removes accounts as a team member does, ac_022_8", async () => {
        const fixture = await start();
        const job = await fixture.doneJobOwingResultReply();
        const change = {
            name: "support",
            triage: true,
            categories: CATEGORIES,
            blocked: ["@spam.example"],
            trusted: ["ana@example.com"],
            instructions: INSTRUCTIONS,
        };

        const results = await fixture.run([
            { name: "create_mail_account", arguments: fixture.supportInput() },
            { name: "change_mail_account", arguments: change },
            { name: "read_mail_account", arguments: { name: "support" } },
            { name: "remove_mail_account", arguments: { name: "intern" } },
            { name: "remove_mail_account", arguments: { name: "sales" } },
        ]);

        assert.deepEqual(errorsOf(results), [false, false, false, true, false], JSON.stringify(results));
        assert.equal(jsonOf(results[0]).account.kind, "monitored");
        const support = await fixture.account("support");
        assert.equal(support.triage, true);
        assert.deepEqual(support.categories, CATEGORIES);
        assert.equal(support.categoriesDefault, false);
        assert.deepEqual(support.blocked, ["@spam.example"]);
        assert.deepEqual(support.trusted, ["ana@example.com"]);
        assert.equal(support.instructions, INSTRUCTIONS);
        const read = jsonOf(results[2]).account as Account;
        assert.equal(read.instructions, INSTRUCTIONS);
        assert.equal(typeof read.instructionsVersion, "string");
        assert.equal(read.instructionsVersion, support.instructionsVersion);
        assert.deepEqual(read.categories, CATEGORIES);
        // The notice account is still there, so a team member's removal gets the refusal the tool's result holds.
        const asTeamMember = await fixture.refusal("mail.accounts.remove", { name: "intern" });
        assert.equal(asTeamMember.code, "conflict");
        assert.equal(results[3]?.text, `remove_mail_account was refused: ${asTeamMember.message}`);
        assert.deepEqual(jsonOf(results[4]), { heldResultReplies: [job.number] });
        assert.deepEqual((await fixture.accountNames()).sort(), ["intern", "support"]);
        // The reply is held and the job's history says so, as after a team member's removal (S-009 REQ-003).
        const row = await readMail(fixture.ctx.jobStore, (tx) => tx.outboxByKey("result:1"));
        assert.equal(row?.state, "held");
        assert.equal((await fixture.ctx.jobStore.getJob(job.id)).status, "done");
        const { entries } = await fixture.ctx.jobStore.listHistory(job.number, {});
        assert.deepEqual(
            entries.filter((entry) => entry.field === "mail").map((entry) => entry.new),
            [{ mail: "account_removed", from: SALES, to: [ANN], subject: "Result", text: "not sent: account removed" }],
        );
    });

    it("has no field for a secret and no sign-in, and refuses a call that carries a secret or a password command, ac_022_9", async () => {
        const fixture = await start();
        const secrets = { password: GIVEN_PASSWORD, clientSecret: GIVEN_CLIENT_SECRET };
        const command = { auth: "password_command", password_command: GIVEN_COMMAND };
        const internBefore = await fixture.account("intern");

        const results = await fixture.run([
            { name: "create_mail_account", arguments: fixture.supportInput(secrets) },
            { name: "change_mail_account", arguments: { name: "intern", login: "someone-else", ...secrets } },
            { name: "create_mail_account", arguments: fixture.supportInput({ password: GIVEN_PASSWORD }) },
            { name: "change_mail_account", arguments: { name: "intern", clientSecret: GIVEN_CLIENT_SECRET } },
            { name: "create_mail_account", arguments: fixture.supportInput(command) },
            { name: "change_mail_account", arguments: { name: "intern", password_command: GIVEN_COMMAND } },
            { name: "change_mail_account", arguments: { name: "intern", password_command: null } },
            { name: "list_mail_accounts", arguments: {} },
        ]);

        const offered = fixture.deskOffered();
        assert.ok(offered.length > MAIL_SETTINGS_TOOLS.length);
        for (const tool of offered) {
            const secretFields = fieldsOf(tool.parameters).filter((field) => SECRET_FIELD.test(field));
            assert.deepEqual(secretFields, [], `${tool.name} has no field for a secret or a password command`);
            assert.doesNotMatch(tool.name, /sign_?in|login|oauth/i);
        }
        assert.deepEqual(errorsOf(results), [true, true, true, true, true, true, true, false], JSON.stringify(results));
        const listed = (jsonOf(results[7]).accounts as Account[]).map((account) => account.name);
        assert.deepEqual(listed.sort(), ["intern", "sales"]);
        const internNow = await fixture.account("intern");
        assert.equal(internNow.login, internBefore.login);
        assert.deepEqual(internNow.passwordCommand, PASSWORD_COMMAND);
        assert.deepEqual(await fixture.accounts.secrets.keys(), []);
        const config = await fixture.configText();
        assert.ok(!config.includes(GIVEN_PASSWORD) && !config.includes(GIVEN_CLIENT_SECRET), config);
        assert.ok(!config.includes(GIVEN_COMMAND[0] as string), config);
    });

    it("changes the instructions with the version token of the read, and is refused without it", async () => {
        const fixture = await start();
        await fixture.invoke("mail.accounts.create", fixture.supportInput({ instructions: INSTRUCTIONS }));
        const [read] = await fixture.run([{ name: "read_mail_account", arguments: { name: "support" } }]);
        const { instructionsVersion } = jsonOf(read).account as Account;

        const results = await fixture.run([
            { name: "change_mail_account", arguments: { name: "support", instructions: "Without the token." } },
            {
                name: "change_mail_account",
                arguments: { name: "support", instructions: "Answer in French.", instructionsVersion },
            },
            {
                name: "change_mail_account",
                arguments: { name: "support", instructions: "From a stale read.", instructionsVersion },
            },
        ]);

        assert.deepEqual(errorsOf(results), [true, false, true], JSON.stringify(results));
        assert.match(results[0]?.text ?? "", /instructionsVersion/);
        assert.equal((await fixture.account("support")).instructions, "Answer in French.");
    });

    it("removes a setting with null: the categories return to the default set and a list is emptied", async () => {
        const fixture = await start();
        await fixture.invoke(
            "mail.accounts.create",
            fixture.supportInput({ categories: CATEGORIES, blocked: ["@spam.example"], check_interval_seconds: 30 }),
        );

        const results = await fixture.run([
            {
                name: "change_mail_account",
                arguments: { name: "support", categories: null, blocked: null, check_interval_seconds: null },
            },
            { name: "change_mail_account", arguments: { name: "support", kind: "owned" } },
            { name: "change_mail_account", arguments: { name: "sales", check_interval_seconds: 30 } },
        ]);

        assert.deepEqual(errorsOf(results), [false, true, false], JSON.stringify(results));
        // A change through the front desk leaves the password command the account has.
        const sales = await fixture.account("sales");
        assert.equal(sales.checkIntervalSeconds, 30);
        assert.deepEqual(sales.passwordCommand, PASSWORD_COMMAND);
        const support = await fixture.account("support");
        assert.equal(support.categoriesDefault, true);
        assert.deepEqual(support.blocked, []);
        assert.equal(support.checkIntervalSeconds, 60);
        assert.equal(support.kind, "monitored");
    });

    it("reads and sets the notice settings and tests an account's login", async () => {
        const fixture = await start();

        const results = await fixture.run([
            { name: "read_mail_notices", arguments: {} },
            { name: "set_mail_notices", arguments: { to: "team@example.com", from: "intern" } },
            { name: "set_mail_notices", arguments: { to: "team@example.com" } },
            { name: "set_mail_notices", arguments: { to: "team@example.com", from: "missing" } },
            { name: "test_mail_account", arguments: { name: "intern" } },
            { name: "test_mail_account", arguments: { name: "missing" } },
        ]);

        assert.deepEqual(errorsOf(results), [false, false, true, true, false, true], JSON.stringify(results));
        assert.deepEqual(jsonOf(results[0]), { notice: { to: NOTICE_TO, from: "intern" } });
        assert.deepEqual(await fixture.invoke("mail.notices.get"), {
            notice: { to: "team@example.com", from: "intern" },
        });
        assert.deepEqual(jsonOf(results[4]), { imap: { ok: true }, smtp: { ok: true } });
    });

    it("acts once for a repeated call id and returns the first result, for every tool that records its result", async () => {
        const fixture = await start();
        const create = { name: "create_mail_account", arguments: fixture.supportInput(), id: "same-create" };
        const changeTo = (seconds: number) => ({
            name: "change_mail_account",
            arguments: { name: "support", check_interval_seconds: seconds },
            id: "same-change",
        });
        const noticeTo = (to: string) => ({
            name: "set_mail_notices",
            arguments: { to, from: "intern" },
            id: "same-notice",
        });
        const remove = { name: "remove_mail_account", arguments: { name: "support" }, id: "same-remove" };

        await fixture.run([create]);
        const created = await fixture.run([create]);
        await fixture.run([changeTo(30)]);
        const changed = await fixture.run([changeTo(45)]);
        await fixture.run([noticeTo("first@example.com")]);
        const noticed = await fixture.run([noticeTo("second@example.com")]);
        await fixture.run([remove]);
        await fixture.invoke("mail.accounts.create", fixture.supportInput());
        const removed = await fixture.run([remove]);

        assert.equal(created[0]?.isError, false, created[0]?.text);
        assert.equal(jsonOf(changed[0]).account.checkIntervalSeconds, 30);
        assert.deepEqual(jsonOf(noticed[0]), { notice: { to: "first@example.com", from: "intern" } });
        assert.deepEqual(await fixture.invoke("mail.notices.get"), {
            notice: { to: "first@example.com", from: "intern" },
        });
        assert.equal(removed[0]?.isError, false, removed[0]?.text);
        assert.ok((await fixture.accountNames()).includes("support"), "the second remove acted on nothing");
    });

    it("refuses the tools that act while no team member has written to the front desk", async () => {
        const fixture = await start();

        const results = await fixture.run(
            [
                { name: "create_mail_account", arguments: fixture.supportInput() },
                { name: "change_mail_account", arguments: { name: "sales", login: "someone-else" } },
                { name: "test_mail_account", arguments: { name: "sales" } },
                { name: "remove_mail_account", arguments: { name: "sales" } },
                { name: "set_mail_notices", arguments: {} },
                { name: "list_mail_accounts", arguments: {} },
                { name: "read_mail_account", arguments: { name: "sales" } },
                { name: "read_mail_notices", arguments: {} },
            ],
            "agent",
        );

        assert.deepEqual(
            errorsOf(results),
            [true, true, true, true, true, false, false, false],
            JSON.stringify(results),
        );
        assert.match(results[0]?.text ?? "", /no team member has written/);
        assert.deepEqual((await fixture.accountNames()).sort(), ["intern", "sales"]);
        assert.deepEqual(await fixture.invoke("mail.notices.get"), { notice: { to: NOTICE_TO, from: "intern" } });
    });
});

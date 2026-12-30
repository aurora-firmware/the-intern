/**
 * No internals in mail (S-009 REQ-016, AC-016.1): The Intern sends each kind of email it can send, from leads whose
 * Blocked reasons and justifications hold short numbers and saved-mail paths, and a scan reads every message the fake
 * mail server received or holds in Drafts and Sent. The leads follow scripts of the fake model, each chosen by a key in
 * the first message of its job.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAccounts } from "../../src/accounts/accounts.ts";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createMailComponent } from "../../src/mail/mail_component.ts";
import { MAIL_HEADERS } from "../../src/mail/mail_model.ts";
import { parseMessage } from "../../src/mail/mime.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { startFakeMailServer } from "../support/fake_mail_server.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(90_000);
const WAIT_MS = scaled(30_000);
const OWNED = "bob@example.test";
const PASSWORD = "pw";
const ANA = "ana@example.com";
const OPS = "ops@example.com";
const OUTSIDER = "bo@other.org";
const UNKNOWN = "nobody@example.com";
const SORTER = "sorter";
const SENDING_TOOLS = ["mail_send", "mail_save_draft"];
const LEAD_TOOLS = ["block_job", "complete_job", "mark_request", "update_job"];
const CLI_TITLE = "Fix the C-7 regression";
const SEND_TITLE = "Tidy the Q-9 drafts";
const commandLineCaller: Caller = { actor: { kind: "team_member", wayIn: "command line" } };

/** Written for the team, with short numbers and a saved-mail path, and never to be mailed. */
const EMAIL_QUESTION_REASON = "Waiting on E-7 after S-3 and C-7 failed; see /var/lib/intern/mail/m-5/message.eml";
const NOTICE_QUESTION_REASON = "C-7 needs the staging answer from E-7, see /var/lib/intern/mail/m-6/message.eml";
const JUSTIFICATION = "Done for E-8 per S-4, the saved mail /var/lib/intern/mail/m-8/message.eml agrees";
const MAIL_QUESTION = "Which server do you mean?";
const CLI_QUESTION = "Which environment should the fix go to?";
const RESULT_REPLY = "The change is made.";
const ATTACHED_NAME = "report.pdf";
/** The provider message the lead of the job `E model error` fails with. */
const MODEL_ERROR = "The model is not offered to this account.";
const ISO_INSTANT = /\d{4}-\d{2}-\d{2}T[\d:.]+Z/g;

type Call = { name: string; arguments: Record<string, unknown>; id?: string };
type JobView = { id: string; number: string; leadConversation: string };

const textOf = (content: unknown): string =>
    typeof content === "string"
        ? content
        : (content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("");

const call = (name: string, arguments_: Record<string, unknown>, id?: string): Call => ({
    name,
    arguments: arguments_,
    ...(id !== undefined && { id }),
});
const send = (id: string, to: string[], subject: string, text: string) =>
    call("mail_send", { account: "work", to, subject, text }, id);

/** The steps of each lead, one for each of its model replies; the result's answer attaches the file at `attached`. */
const scriptsFor = (attached: string): Record<string, Call[]> => ({
    "A question": [call("block_job", { reason: EMAIL_QUESTION_REASON, mailText: MAIL_QUESTION }, "call-block-email")],
    "B result": [
        call("mark_request", { marked: true }, "call-mark"),
        call("update_job", { definitionOfDone: "The change is made" }, "call-define"),
        call(
            "complete_job",
            { answer: RESULT_REPLY, justification: JUSTIFICATION, files: [attached] },
            "call-complete",
        ),
    ],
    "C notice question": [
        call("block_job", { reason: NOTICE_QUESTION_REASON, mailText: CLI_QUESTION }, "call-block-notice"),
    ],
    "D sending": [
        send("call-held", [ANA, OUTSIDER], "Held one", "This one has a recipient off the allowlist."),
        send("call-refused", [ANA, UNKNOWN], "Partly refused", "One of the recipients is unknown."),
        send("call-plain", [ANA], "Plain send", "Here it is."),
        call(
            "mail_save_draft",
            { account: "work", to: [ANA], subject: "Draft answer", text: "To be checked first." },
            "call-draft",
        ),
    ],
});

/** A daemon with the agents, jobs and mail components over a fake mail server that serves the owned account. */
async function start() {
    const env = await createHermeticEnv();
    const server = await startFakeMailServer();
    server.addAccount({ address: OWNED, login: OWNED, password: PASSWORD });
    server.refuseRecipient(UNKNOWN, "550 5.1.1 no such user");
    const attachedDir = join(env.root, "workspace-out");
    const attached = join(attachedDir, ATTACHED_NAME);
    await mkdir(attachedDir);
    await writeFile(attached, "%PDF kept");
    const SCRIPTS = scriptsFor(attached);
    await writeFile(
        join(env.configDir, "config.toml"),
        `[mail]\nnotice_to = "${OPS}"\nnotice_from = "work"\n\n` +
            `[roles.${SORTER}]\ninstructions = "Send and draft mail."\ntools = ["read", "mail"]\n\n` +
            `[[mail_account]]\nname = "work"\nkind = "owned"\naddress = "${OWNED}"\n` +
            `imap_host = "127.0.0.1"\nimap_port = ${server.imapPort}\nimap_security = "none"\n` +
            `smtp_host = "127.0.0.1"\nsmtp_port = ${server.smtpPort}\nsmtp_security = "none"\n` +
            `allow = ["@example.com"]\n` +
            `auth = "password_command"\npassword_command = ["printf", "%s", "${PASSWORD}"]\n`,
    );
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    const respond: FauxResponseFactory = async (context) => {
        fake.appendResponses([respond]);
        const first = context.messages.find((message) => message.role === "user");
        const text = first === undefined ? "" : textOf(first.content);
        if (text.includes("E model error")) {
            return fauxAssistantMessage([], { stopReason: "error", errorMessage: MODEL_ERROR });
        }
        const key = Object.keys(SCRIPTS).find((candidate) => text.includes(candidate));
        if (key === undefined) return fauxAssistantMessage("done");
        const next = (SCRIPTS[key] as Call[])[context.messages.filter((m) => m.role === "assistant").length];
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
    const log: string[] = [];
    const logger = createLogger({ stream: { write: (line) => log.push(String(line)) > 0 } });
    const agents = await createAgentsComponent({ logger });
    const jobs = await createJobsComponent({ agents, logger, turnEndRule: false });
    const accounts = createAccounts();
    const mail = await createMailComponent({ logger, accounts });
    let captured: ServiceContext | undefined;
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
            {
                name: "probe",
                checkModels: async (ctx) => {
                    captured = ctx;
                },
            },
        ],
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
    await until("intake to watch the inbox", () => (log.join("").includes("mail intake watching") ? true : undefined), {
        timeoutMs: WAIT_MS,
    });
    const invoke = (op: string, input: unknown) => daemon.catalogue.invoke(op, input, commandLineCaller);
    return { server, ctx: captured as ServiceContext, invoke, attachedDir };
}

type World = Awaited<ReturnType<typeof start>>;

const rawMail = (subject: string): string =>
    `From: ${ANA}\r\nTo: ${OWNED}\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replaceAll(" ", "-")}@example.test>\r\n\r\nplease look\r\n`;

type Scanned = {
    where: string;
    subject: string;
    text: string;
    headers: { name: string; value: string }[];
    attachmentNames: string[];
    /** The message as written, every part of it. */
    raw: string;
};

/** The header lines of a message as written, with folded lines joined. */
function headersOf(raw: Buffer): { name: string; value: string }[] {
    const [head = ""] = raw.toString("latin1").split(/\r?\n\r?\n/, 1);
    return head
        .replace(/\r?\n[ \t]+/g, " ")
        .split(/\r?\n/)
        .filter((line) => line !== "")
        .map((line) => {
            const colon = line.indexOf(":");
            return { name: line.slice(0, colon), value: line.slice(colon + 1).trim() };
        });
}

async function scan(world: World): Promise<Scanned[]> {
    const holders = [
        ...world.server.received().map((mail, index) => ({ where: `received #${index + 1}`, raw: mail.raw })),
        ...["Drafts", "Sent"].flatMap((folder) =>
            world.server
                .mailbox(OWNED, folder)
                .map((mail, index) => ({ where: `${folder} #${index + 1}`, raw: mail.raw })),
        ),
    ];
    return Promise.all(
        holders.map(async ({ where, raw }) => {
            const parsed = await parseMessage(raw);
            return {
                where,
                subject: parsed.subject,
                text: parsed.text,
                headers: headersOf(raw),
                attachmentNames: parsed.attachments.map((attachment) => attachment.filename ?? ""),
                raw: raw.toString("latin1"),
            };
        }),
    );
}

const wholeOf = (mail: Scanned): string =>
    [mail.subject, mail.text, ...mail.headers.map((header) => `${header.name}: ${header.value}`)].join("\n");

describe("no internals in mail", { timeout: TEST_TIMEOUT_MS }, () => {
    it("shows no reason, justification or title, and no header outside the standard ones, in any email (AC-016.1)", async () => {
        const world = await start();
        world.server.deliver(OWNED, rawMail("A question"));
        world.server.deliver(OWNED, rawMail("B result"));
        const cliJob = (await world.invoke("jobs.create", {
            text: "C notice question",
            title: CLI_TITLE,
        })) as JobView;
        const sendJob = (await world.invoke("jobs.create", {
            text: "D sending",
            title: SEND_TITLE,
            role: SORTER,
        })) as JobView;
        await world.invoke("jobs.create", { text: "E model error" });
        // The two question mails, the result reply, the three sends' mails, the two notices and the pi agent error's.
        await until("every email to be received", () => (world.server.received().length >= 8 ? true : undefined), {
            timeoutMs: WAIT_MS,
        });
        await until(
            "the draft and the copies in Sent",
            () =>
                world.server.mailbox(OWNED, "Drafts").length >= 1 && world.server.mailbox(OWNED, "Sent").length >= 2
                    ? true
                    : undefined,
            { timeoutMs: WAIT_MS },
        );
        const mails = await scan(world);
        const { jobs } = (await world.invoke("jobs.list", {})) as { jobs: JobView[] };
        assert.equal(jobs.length, 5);
        const whole = mails.map(wholeOf);
        const recipientsOf = () => world.server.received().map((mail) => mail.envelope.to.join(","));
        assert.deepEqual(
            recipientsOf().filter((to) => to === OPS).length,
            4,
            "a question, two notices and the pi agent error's email to the notice address",
        );
        assert.deepEqual(
            recipientsOf().filter((to) => to === ANA).length,
            4,
            "a question, the result reply and two sends",
        );
        // AC-016.1: the result reply's one attachment is under its name only.
        assert.deepEqual(
            mails.flatMap((mail) => mail.attachmentNames),
            [ATTACHED_NAME],
        );
        const kinds = (pattern: RegExp) => mails.filter((mail) => pattern.test(mail.subject)).length;
        assert.ok(kinds(/^Email held back/) >= 1, "a held-back notice was sent");
        assert.ok(kinds(/^Email refused/) >= 1, "a refused-mail notice was sent");
        const [errorMail, ...otherErrorMails] = mails.filter((mail) => /^pi agent error on /.test(mail.subject));
        assert.ok(errorMail?.text.includes(MODEL_ERROR), "the pi agent error's email was sent");
        assert.deepEqual(otherErrorMails, []);
        // AC-016.1: no role name in what the daemon says of the error.
        assert.doesNotMatch(`${errorMail.subject}\n${errorMail.text}`, /\b(desk|triage|bob|sorter)\b/i);

        // AC-1: nothing written for the team, no title.
        for (const secret of [EMAIL_QUESTION_REASON, NOTICE_QUESTION_REASON, JUSTIFICATION, CLI_TITLE, SEND_TITLE]) {
            mails.forEach((mail, index) => {
                assert.ok(!(whole[index] as string).includes(secret), `${mail.where} holds "${secret}"`);
            });
        }

        // AC-2: every header is a standard one.
        const allowed = new Set(MAIL_HEADERS.map((name) => name.toLowerCase()));
        for (const mail of mails) {
            for (const header of mail.headers) {
                assert.ok(allowed.has(header.name.toLowerCase()), `${mail.where} has the header ${header.name}`);
            }
        }

        // AC-3: no number, ID, name or path of the daemon's in anything it wrote.
        const internals = [
            ...jobs.flatMap((job) => [job.number, job.id]),
            SORTER,
            ...SENDING_TOOLS,
            ...LEAD_TOOLS,
            ...["call-block-email", "call-mark", "call-define", "call-complete", "call-block-notice"],
            ...["call-held", "call-refused", "call-plain", "call-draft"],
            world.ctx.dirs.mailDir,
            "message.eml",
            world.attachedDir,
        ];
        // A conversation's ID is a short number, so it is looked for as a whole word and outside the Date, a clock reading.
        const conversations = new Set([cliJob.leadConversation, sendJob.leadConversation]);
        mails.forEach((mail, index) => {
            const text = whole[index] as string;
            // The `Date` header and the time a pi agent error started are clock readings.
            const headers = mail.headers.filter((header) => header.name !== "Date");
            const undated = wholeOf({ ...mail, headers }).replace(ISO_INSTANT, "");
            for (const id of conversations) {
                assert.doesNotMatch(
                    undated,
                    new RegExp(`(?<![\\w.-])${id}(?![\\w.-])`),
                    `${mail.where} holds conversation ${id}`,
                );
            }
            assert.doesNotMatch(text, /\b[A-Z]{1,3}-\d+\b/, `${mail.where} holds a short number`);
            for (const internal of internals) {
                assert.ok(!text.includes(internal), `${mail.where} holds "${internal}"`);
                assert.ok(!mail.raw.includes(internal), `${mail.where} holds "${internal}" in a part`);
            }
        });
    });
});

/**
 * The email of a pi agent error (S-009 REQ-013, REQ-022; ADR-019 decision 8): one to the notice address as an error
 * starts, against the fake mail server on the fake model. The `steps` script fails the requests an input names.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { parseMessage } from "../../src/mail/mime.ts";
import { whatToDo } from "../../src/models/model_error_text.ts";
import type { DaemonStatus } from "../../src/service/status_operation.ts";
import { SHORT_READ_PERIOD_MS, stepsInput } from "../support/daemon_process.ts";
import type { ReceivedMail } from "../support/fake_mail_server.ts";
import { type MailRig, type MailRigOptions, startMailRig } from "../support/mail_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(120_000);
const WAIT_MS = scaled(30_000);
const OWNED = "bob@example.test";
const PASSWORD = "pw";
const OPS = "ops@example.com";
const NOTICE = { to: OPS, from: "intern" };
const FAKE_MODEL = "faux/faux-1";
const UNKNOWN_MODEL = "faux/not-there";
const NEXT_UNKNOWN_MODEL = "faux/not-there-either";
const FIRST = "The account has no access to this model.";
const SECOND = "The session of this account ended.";
const THIRD = "The usage limit of this account is reached.";
const REFUSAL = "550 5.1.1 no such user";

type Job = { id: string; status: string };

const ACCOUNT = { name: "intern", address: OWNED, password: PASSWORD };

async function start(options: Partial<MailRigOptions> = {}): Promise<MailRig> {
    const rig = await startMailRig({ accounts: [ACCOUNT], script: "steps", notice: NOTICE, ...options });
    if (options.accounts === undefined) await rig.waitForStatus("intern", "ready");
    return rig;
}

const invoke = <T = unknown>(rig: MailRig, op: string, input: unknown): Promise<T> =>
    rig.process().invoke(op, input) as Promise<T>;

const errorsOf = async (rig: MailRig) => (await invoke<DaemonStatus>(rig, "daemon.status", {})).modelErrors;

const untilError = (rig: MailRig, message: string) =>
    until(`the pi agent error "${message}"`, async () => (await errorsOf(rig)).find((e) => e.message === message), {
        timeoutMs: WAIT_MS,
    });

/** Sends the front desk a message whose model request fails with the provider's message. */
async function failAtTheDesk(rig: MailRig, message: string): Promise<void> {
    const { conversationId } = await invoke<{ conversationId: string }>(rig, "desk.get", {});
    const content = stepsInput({ modelError: message });
    await invoke(rig, "conversations.submit", { conversationId, content, requestId: content });
}

/** Creates a job whose lead's model request fails, and settles once the job is Blocked for the error. */
async function blockedJob(rig: MailRig, message: string): Promise<Job> {
    const created = await invoke<Job>(rig, "jobs.create", { text: stepsInput({ modelError: message }) });
    return rig.waitForJob((job) => job.id === created.id && job.status === "blocked");
}

/** Checks the connection, which the fake model answers, so the errors clear. */
async function clearErrors(rig: MailRig): Promise<void> {
    await invoke(rig, "models.check", {});
    assert.deepEqual(await errorsOf(rig), []);
}

const untilReceived = (rig: MailRig, count: number): Promise<ReceivedMail[]> =>
    until(
        `${count} emails received`,
        () => (rig.server.received().length >= count ? rig.server.received() : undefined),
        { timeoutMs: WAIT_MS },
    );

async function read(mail: ReceivedMail | undefined) {
    assert.ok(mail);
    const parsed = await parseMessage(mail.raw);
    const { envelope } = mail;
    return { from: envelope.from, to: envelope.to, subject: parsed.subject, text: parsed.text.trimEnd() };
}

/** The email of the error the status reports, from the notice account to the notice address. */
async function emailOfTheError(rig: MailRig, kind: "failed" | "unknown") {
    const [error, ...others] = await errorsOf(rig);
    assert.ok(error);
    assert.deepEqual(others, []);
    const { model, message, since } = error;
    return {
        from: OWNED,
        to: [OPS],
        subject: `pi agent error on ${model}`,
        text: [`The Intern can't use the model ${model} since ${since}.`, `Error: ${message}`, whatToDo(kind)].join("\n"),
    };
}

const jobsHistories = async (rig: MailRig): Promise<string[]> => {
    const { jobs } = await invoke<{ jobs: Job[] }>(rig, "jobs.list", {});
    const fields: string[] = [];
    for (const job of jobs) {
        const input = { job: job.id, limit: 200 };
        const { entries } = await invoke<{ entries: { field: string }[] }>(rig, "jobs.history.list", input);
        fields.push(...entries.map((entry) => entry.field));
    }
    return fields;
};

const logLines = (rig: MailRig, message: string): string[] =>
    rig
        .process()
        .stderr()
        .split("\n")
        .filter((line) => line.includes(message));

const untilLogged = (rig: MailRig, message: string, count: number) =>
    until(`${count} log lines "${message}"`, () => (logLines(rig, message).length >= count ? true : undefined), {
        timeoutMs: WAIT_MS,
    });

describe("the email of a pi agent error", { timeout: TEST_TIMEOUT_MS }, () => {
    it("is one for two leads that fail on a model, and one more once the error cleared and started again, ac_013_3", async () => {
        const rig = await start();
        const first = await blockedJob(rig, FIRST);
        const email = await emailOfTheError(rig, "failed");
        const second = await blockedJob(rig, SECOND);
        const [mail] = await untilReceived(rig, 1);
        assert.deepEqual(await read(mail), email);

        for (const job of [first, second]) await invoke(rig, "jobs.cancel", { job: job.id, justification: "not needed" });
        await clearErrors(rig);
        await failAtTheDesk(rig, THIRD);
        await untilError(rig, THIRD);
        const next = await emailOfTheError(rig, "failed");

        // The sender takes the oldest row first, so an email owed for the second lead would arrive before this one.
        const mails = await untilReceived(rig, 2);
        assert.equal(mails.length, 2);
        assert.deepEqual(await read(mails[1]), next);
    });

    it("is none while no notice address is set, nor once one is set, and the status reports the error, ac_013_3", async () => {
        const rig = await start({ notice: undefined });
        await blockedJob(rig, FIRST);
        assert.deepEqual(
            (await errorsOf(rig)).map(({ model, message }) => ({ model, message })),
            [{ model: FAKE_MODEL, message: FIRST }],
        );

        await invoke(rig, "mail.notices.set", NOTICE);
        await failAtTheDesk(rig, SECOND);
        await untilError(rig, SECOND);
        await clearErrors(rig);
        await failAtTheDesk(rig, THIRD);
        await untilError(rig, THIRD);

        // An email owed for the error that started without an address would arrive before this one. A job that reruns
        // after the check sends none of its own.
        const [mail] = await untilReceived(rig, 1);
        assert.match((await read(mail)).text, new RegExp(`^Error: ${THIRD}$`, "m"));
    });

    it("is sent for the unknown default model a start finds, and not again at the next start, req_013", async () => {
        const rig = await start({
            defaultModel: UNKNOWN_MODEL,
            timings: { piAgentReadPeriodMs: SHORT_READ_PERIOD_MS },
        });
        const [mail] = await untilReceived(rig, 1);
        assert.deepEqual(await read(mail), await emailOfTheError(rig, "unknown"));

        await rig.restart();
        await rig.waitForStatus("intern", "ready");
        // Another unknown default is another error. An email owed again at the restart would arrive before its email.
        const [defaultProvider, defaultModel] = NEXT_UNKNOWN_MODEL.split("/");
        const settings = JSON.stringify({ defaultProvider, defaultModel });
        await writeFile(join(rig.env.piAgentDir, "settings.json"), settings);

        const mails = await untilReceived(rig, 2);
        assert.equal(mails.length, 2);
        assert.equal((await read(mails[1])).subject, `pi agent error on ${NEXT_UNKNOWN_MODEL}`);
    });

    it("is tried once when the server refuses it, with a log line and nothing in a job's history, ac_022_4", async () => {
        const rig = await start();
        rig.server.refuseRecipient(OPS, REFUSAL);
        const job = await blockedJob(rig, FIRST);
        const refused = "pi agent error email refused by the mail server";
        await untilLogged(rig, refused, 1);
        assert.match(logLines(rig, refused)[0] as string, /5\.1\.1 no such user/);
        assert.ok(!(await jobsHistories(rig)).includes("mail"));

        // A second error's email is sent after anything the first one left to send.
        await invoke(rig, "jobs.cancel", { job: job.id, justification: "not needed" });
        await clearErrors(rig);
        await failAtTheDesk(rig, THIRD);
        await untilLogged(rig, refused, 2);

        rig.process().signal("SIGTERM");
        await rig.process().exited;
        const database = new DatabaseSync(join(rig.env.stateDir, "the-intern.sqlite"), { readOnly: true });
        const rows = database.prepare("SELECT key, state FROM intern_mail_outbox ORDER BY rowid").all();
        database.close();
        assert.deepEqual(
            rows.map(({ key, state }) => [String(key).slice(0, `model-error:${FAKE_MODEL}:`.length), state]),
            [
                [`model-error:${FAKE_MODEL}:`, "refused"],
                [`model-error:${FAKE_MODEL}:`, "refused"],
            ],
        );
        assert.equal(logLines(rig, refused).length, 2);
    });

    it("is sent once after the next start when the daemon is killed before it was sent, ac_022_4", async () => {
        // The mail server doesn't know the account yet, so the account can't send and the email stays owed.
        const rig = await start({ accounts: [{ ...ACCOUNT, isKnownToServer: false }] });
        await rig.waitForStatus("intern", "failing");
        await failAtTheDesk(rig, FIRST);
        await untilError(rig, FIRST);
        const email = await emailOfTheError(rig, "failed");
        rig.process().kill9();
        await rig.process().exited;
        assert.equal(rig.server.received().length, 0);

        rig.server.addAccount({ address: OWNED, login: OWNED, password: PASSWORD });
        await rig.restart();

        const [mail] = await untilReceived(rig, 1);
        assert.deepEqual(await read(mail), email);
        await clearErrors(rig);
        await failAtTheDesk(rig, THIRD);
        const mails = await untilReceived(rig, 2);
        assert.equal(mails.length, 2);
        assert.match((await read(mails[1])).text, new RegExp(`^Error: ${THIRD}$`, "m"));
    });

    it("is not sent again when the daemon is killed while it is in flight, and the log says so, ac_022_4", async () => {
        const rig = await start({ mailCrashAt: "mail-sending" });
        // The daemon kills itself as the email goes out, so the call that fails the request may not be answered.
        await failAtTheDesk(rig, FIRST).catch(() => undefined);
        await rig.process().exited;

        await rig.restart();
        await rig.waitForStatus("intern", "ready");

        await untilLogged(rig, "pi agent error email may not have gone out", 1);
        await clearErrors(rig);
        await failAtTheDesk(rig, THIRD);
        // The first email, sent again, would arrive before this one.
        const [mail, ...others] = await untilReceived(rig, 1);
        assert.match((await read(mail)).text, new RegExp(`^Error: ${THIRD}$`, "m"));
        assert.deepEqual(others, []);
    });
});

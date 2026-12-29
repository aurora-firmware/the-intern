/**
 * Reminders set from an email by the agents of a job (S-011 REQ-001, REQ-004, REQ-006, REQ-008, REQ-016), on the fake
 * model against the fake mail server under the test clock.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAIL_HEADERS } from "../../src/mail/mail_model.ts";
import type { JobView } from "../../src/service/job_operations.ts";
import type { Caller } from "../../src/service/operations.ts";
import {
    accountToml,
    type CallResult,
    callsText,
    INTERN,
    internToml,
    NOTICE,
    NOTICE_TOML,
    type ReminderRig,
    type ReminderRigOptions,
    rawEmail,
    roleToml,
    type ScriptedCall,
    startReminderRig,
    startServerOf,
} from "../support/reminder_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const WAIT_MS = scaled(20_000);
const ANA = "ana@example.com";
const BOSS = "boss@example.com";
const UID_VALIDITY = 7;
/** A local time in November 2026, whose 13th is a Friday. */
const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute);

const scenario = (name: string, run: () => Promise<void>) => it(name, { timeout: TEST_TIMEOUT_MS }, run);

const SENT_AT = at(12, 9, 30);
const INVOICE = {
    from: `Ana <${ANA}>`,
    subject: "Invoice 12",
    date: SENT_AT.toUTCString(),
    messageId: "<invoice-12@example.com>",
};

/** A ready rig whose account `intern` takes in the email that arrives from now on. */
async function startReady(clockStart = at(12, 10), options: Partial<ReminderRigOptions> = {}): Promise<ReminderRig> {
    const rig = await startReminderRig({ clockStart, ...options });
    await rig.untilStatus("intern", "ready");
    await rig.untilWatching();
    return rig;
}

/** A ready rig that also has the monitored account `boss`, whose mailbox holds the emails with the UIDs from 1 on. */
async function startWithBoss(...emails: string[]) {
    const server = await startServerOf(BOSS);
    server.setUidValidity(BOSS, UID_VALIDITY);
    for (const email of emails) server.deliver(BOSS, email);
    const rig = await startReady(at(12, 10), {
        configToml: (own) =>
            `${NOTICE_TOML}${internToml(own)}` +
            accountToml({ name: "boss", address: BOSS, server, kind: "monitored" }),
    });
    await rig.untilStatus("boss", "ready");
    return rig;
}

const inBoss = (uid: number) => ({ account: "boss", folder: "INBOX", uidValidity: UID_VALIDITY, uid });

describe("reading the original email (REQ-004)", () => {
    const FACTS = { isAutomatic: false, isReminderEmail: false, answersReminderEmail: false };
    const INVOICE_READ = {
        account: { name: "intern", kind: "owned" },
        messageId: INVOICE.messageId,
        references: [],
        sender: ANA,
        subject: INVOICE.subject,
        date: SENT_AT.toISOString(),
        ...FACTS,
    };

    scenario("gives the email that started the job, or another one the job received, by its saved path", async () => {
        const rig = await startReady();
        const job = await rig.emailJob(INVOICE);
        rig.server.deliver(
            INTERN,
            rawEmail({
                from: ANA,
                subject: "Re: Invoice 12",
                messageId: "<second@example.com>",
                headers: [`In-Reply-To: ${INVOICE.messageId}`, `References: <older@example.com> ${INVOICE.messageId}`],
            }),
        );
        const second = await rig.untilSaved("<second@example.com>");

        assert.deepEqual(await rig.reminderMail.readOriginal({ job: job.id }), { kind: "read", email: INVOICE_READ });
        const path = `${rig.ctx.dirs.mailDir}/${second.id}/message.eml`;
        assert.deepEqual(await rig.reminderMail.readOriginal({ job: job.id, savedPath: path }), {
            kind: "read",
            email: {
                account: { name: "intern", kind: "owned" },
                messageId: "<second@example.com>",
                references: ["<older@example.com>", INVOICE.messageId],
                sender: ANA,
                subject: "Re: Invoice 12",
                ...FACTS,
            },
        });
    });

    scenario("finds a job's email before its intake has recorded the job on it", async () => {
        const rig = await startReady();
        const job = await rig.emailJob(INVOICE);
        await rig.ctx.jobStore.transaction((tx) => tx.run("UPDATE intern_mail_messages SET job = NULL"));

        const read = await rig.reminderMail.readOriginal({ job: job.id });

        assert.deepEqual(read, { kind: "read", email: INVOICE_READ });
    });

    scenario("refuses a job with no email, and a path of no email the job received (REQ-006)", async () => {
        const rig = await startReady();
        const job = await rig.emailJob(INVOICE);
        const other = await rig.emailJob({ ...INVOICE, messageId: "<other@example.com>" });
        const otherEmail = await rig.untilSaved("<other@example.com>");
        const typed = (await rig.invoke("jobs.create", { text: "a job" })) as { id: string };
        assert.notEqual(other.id, job.id);

        const reasonOf = async (which: Parameters<typeof rig.reminderMail.readOriginal>[0]) => {
            const read = await rig.reminderMail.readOriginal(which);
            assert.ok(read.kind === "refused");
            return read.reason;
        };

        assert.match(await reasonOf({ job: typed.id }), /didn't come by email/);
        for (const savedPath of ["/nowhere/message.eml", `${rig.ctx.dirs.mailDir}/${otherEmail.id}/message.eml`]) {
            assert.match(await reasonOf({ job: job.id, savedPath }), /no email saved at/);
        }
    });

    scenario(
        "gives a message of a monitored account, with its mailbox's address and only the parts it has",
        async () => {
            const rig = await startWithBoss(rawEmail({ subject: "No sender" }));

            assert.deepEqual(await rig.reminderMail.readOriginal(inBoss(1)), {
                kind: "read",
                email: {
                    account: { name: "boss", kind: "monitored", address: BOSS },
                    references: [],
                    subject: "No sender",
                    ...FACTS,
                },
            });
        },
    );

    scenario("refuses a message that isn't there, and one of an unknown account (REQ-006)", async () => {
        const rig = await startWithBoss();

        for (const [which, reason] of [
            [inBoss(9), /no message with UID 9/],
            [{ ...inBoss(1), folder: "Nowhere" }, /no folder "Nowhere"/],
            [{ ...inBoss(1), account: "gone" }, /no mail account named "gone"/],
        ] as const) {
            const read = await rig.reminderMail.readOriginal(which);
            assert.ok(read.kind === "refused", "the message isn't read");
            assert.match(read.reason, reason);
        }
    });

    scenario("tells an automatic email, a reminder email and one that answers a reminder (REQ-015)", async () => {
        const server = await startServerOf(INTERN);
        server.setUidValidity(INTERN, UID_VALIDITY);
        const rig = await startReady(at(12, 10), { server, isInternKnown: false });
        await rig.ask({ name: "set_reminder", arguments: { text: "Renew it.", date: "2026-11-13" } });
        await rig.moveClock(at(13, 9));
        const [own] = await rig.emails();
        const reminderId = own?.messageId;
        assert.ok(reminderId, "a reminder email went out");
        const factsOf = async (fields: { messageId: string; headers?: string[] }) => {
            const job = await rig.emailJob({ from: ANA, subject: "x", ...fields });
            const read = await rig.reminderMail.readOriginal({ job: job.id });
            assert.ok(read.kind === "read");
            const { isAutomatic, isReminderEmail, answersReminderEmail } = read.email;
            return [isAutomatic, isReminderEmail, answersReminderEmail];
        };
        const automatic = (value: string) => `Auto-Submitted: ${value}`;

        assert.deepEqual(await factsOf({ messageId: "<a@x>", headers: [automatic("no")] }), [false, false, false]);
        assert.deepEqual(await factsOf({ messageId: "<b@x>", headers: [automatic("No (a person)")] }), [
            false,
            false,
            false,
        ]);
        assert.deepEqual(await factsOf({ messageId: "<c@x>", headers: [automatic("auto-generated")] }), [
            true,
            false,
            false,
        ]);
        assert.deepEqual(
            await factsOf({ messageId: "<d@x>", headers: [automatic("auto-replied"), `In-Reply-To: ${reminderId}`] }),
            [true, false, true],
        );
        assert.deepEqual(await factsOf({ messageId: "<e@x>", headers: [`References: <z@x> ${reminderId}`] }), [
            false,
            false,
            true,
        ]);
        // Intake leaves a reminder email alone, so an agent reads one in a mailbox.
        rig.server.deliver(INTERN, rig.server.received()[0]?.raw as Buffer);
        const inbox = rig.server.mailbox(INTERN, "INBOX");
        const read = await rig.reminderMail.readOriginal({
            account: "intern",
            folder: "INBOX",
            uidValidity: UID_VALIDITY,
            uid: inbox.at(-1)?.uid as number,
        });
        assert.ok(read.kind === "read", JSON.stringify(read));
        assert.deepEqual([read.email.isAutomatic, read.email.isReminderEmail], [true, true]);
    });
});

/** The call of a job's agent; `senderAsked` is true unless the arguments say otherwise. */
const set = (args: Record<string, unknown> = {}, id?: string): ScriptedCall => ({
    name: "set_email_reminder",
    arguments: { text: "Pay the invoice.", date: "2026-11-13", senderAsked: true, ...args },
    ...(id !== undefined && { id }),
});

const answerOf = (result: CallResult | undefined) => {
    assert.equal(result?.isError, false, result?.text);
    return JSON.parse(result?.text as string);
};

const assertRefused = (result: CallResult | undefined, reason: RegExp): void => {
    assert.equal(result?.isError, true, result?.text);
    assert.match(result?.text ?? "", reason);
};

const jobOf = async (rig: ReminderRig, input: Record<string, unknown>, caller?: Caller) =>
    (await rig.invoke("jobs.create", { text: "a job", ...input }, caller)) as JobView;

const SCHEDULE: Caller = { actor: { kind: "job_source", source: "schedule" } };
const SCHEDULED = { origin: { kind: "schedule", entry: "daily", fireTime: at(12, 9).toISOString() } };
// One role whose tool set names `mail`, and one whose set doesn't.
const ROLES = `${roleToml("mailer", ["read", "mail"])}${roleToml("plain", ["read"])}`;

describe("setting a reminder from the email of a job (REQ-004)", () => {
    scenario("records the job, who decided and the email as the daemon read it (AC-001.1)", async () => {
        const rig = await startReady();
        await rig.emailJob({ from: "someone@example.com", subject: "Earlier", messageId: "<earlier@example.com>" });
        const job = await rig.emailJob(INVOICE);
        assert.equal(job.number, "E-2");

        const [result] = await rig.askLead(job, set());

        assert.deepEqual(answerOf(result), { number: 1, address: ANA, nextDue: "Friday 13 November 2026, 09:00" });
        const { origin, recipient, state, text } = await rig.reminder(1);
        assert.deepEqual(origin, {
            kind: "job",
            job: "E-2",
            asked: true,
            email: {
                messageId: INVOICE.messageId,
                account: "intern",
                sender: ANA,
                subject: INVOICE.subject,
                date: SENT_AT.toISOString(),
            },
        });
        assert.deepEqual([recipient, state, text], [{ kind: "sender", address: ANA }, "waiting", "Pay the invoice."]);
    });

    scenario("goes to the sender who asked, and to the notice address when the agent decided (AC-004.1)", async () => {
        const rig = await startReady();
        const asked = await rig.emailJob(INVOICE);
        const decided = await rig.emailJob({ from: "billing@supplier.example", messageId: "<b@supplier.example>" });

        await rig.askLead(asked, set());
        await rig.askLead(decided, set({ senderAsked: false }));

        const [first, second] = [await rig.reminder(1), await rig.reminder(2)];
        assert.deepEqual(first.recipient, { kind: "sender", address: ANA });
        assert.deepEqual(second.recipient, { kind: "notice", address: NOTICE });
        assert.deepEqual(
            [first, second].map(({ origin }) => origin.kind === "job" && origin.asked),
            [true, false],
        );
    });

    scenario("takes another email the job received, by its saved path (REQ-004)", async () => {
        const rig = await startReady();
        const job = await rig.emailJob(INVOICE);
        const headers = [`In-Reply-To: ${INVOICE.messageId}`];
        rig.server.deliver(INTERN, rawEmail({ from: "bo@example.com", messageId: "<second@example.com>", headers }));
        const second = await rig.untilSaved("<second@example.com>");

        const [result] = await rig.askLead(
            job,
            set({ savedEmail: `${rig.ctx.dirs.mailDir}/${second.id}/message.eml` }),
        );

        assert.equal(answerOf(result).address, "bo@example.com");
    });

    scenario("keeps one reminder for a tool call id, also once its date has passed (AC-019.1)", async () => {
        const rig = await startReady();
        const job = await rig.emailJob(INVOICE);
        const [first, repeated] = await rig.askLead(job, set({}, "the-call"), set({}, "the-call"));
        await rig.moveClock(at(13, 9));
        const [late] = await rig.askLead(job, set({}, "the-call"));

        assert.equal(answerOf(first).number, 1);
        assert.deepEqual(answerOf(repeated), answerOf(first));
        assert.equal(answerOf(late).number, 1);
        assert.equal((await rig.listed()).length, 1);
    });
});

describe("who is offered the tool that sets a reminder from an email (AC-004.2)", () => {
    const DESK_TOOLS = ["set_reminder", "change_reminder", "cancel_reminder", "list_reminders"];
    const JOB_TOOLS = ["set_email_reminder", "read_clock"];

    /** Whether the model was offered the two tools in the request that answered the input naming the calls. */
    const isOffered = (rig: ReminderRig, calls: ScriptedCall[]): boolean => {
        const offered = rig.toolsOffered(...calls) ?? [];
        assert.ok(offered.includes("read_job"), "the request of a job's agent was seen");
        assert.deepEqual(
            DESK_TOOLS.filter((name) => offered.includes(name)),
            [],
        );
        const found = JOB_TOOLS.filter((name) => offered.includes(name));
        assert.ok(found.length === 0 || found.length === JOB_TOOLS.length, `offered only ${found}`);
        return found.length > 0;
    };

    const startWithRoles = () =>
        startReady(at(12, 10), {
            configToml: (server) => `${NOTICE_TOML}${internToml(server, { triageRole: "plain" })}${ROLES}`,
        });

    scenario("is the lead of an email job and each agent whose role names mail, and no other agent", async () => {
        const rig = await startWithRoles();
        const look = { name: "read_job", arguments: {} };
        const emailJob = await rig.emailJob(INVOICE);
        const scheduled = await jobOf(rig, { role: "mailer", ...SCHEDULED }, SCHEDULE);
        const typed = await jobOf(rig, { role: "plain" });

        const invokedCalls = [look, look];
        const invoke = {
            name: "invoke",
            arguments: {
                agents: [{ role: "plain", contextMode: "clean", jobPrompt: callsText(...invokedCalls) }],
                // biome-ignore lint/suspicious/noThenProperty: `then` is the invoke tool's parameter name
                then: "parked",
            },
        };
        await rig.askLead(emailJob, invoke);
        await until("the invoked agent's request", () => rig.toolsOffered(...invokedCalls) !== undefined, {
            timeoutMs: WAIT_MS,
        });
        assert.equal(isOffered(rig, [invoke]), true, "the lead of the email job");
        assert.equal(isOffered(rig, invokedCalls), false, "the agent that lead invoked");

        await rig.askLead(scheduled, look);
        assert.equal(isOffered(rig, [look]), true, "the scheduled job's lead, whose role names mail");
        await rig.askLead(typed, look);
        assert.equal(isOffered(rig, [look]), false, "the command-line job's lead");
    });

    scenario("stays the lead of an email job after a handoff to a role that doesn't name mail", async () => {
        const rig = await startReady(at(12, 10), {
            configToml: (server) => `${NOTICE_TOML}${internToml(server)}${ROLES}`,
        });
        const job = await rig.emailJob(INVOICE);
        const handoff = { name: "handoff", arguments: { role: "plain", contextMode: "full" } };
        const [handedOff] = await rig.askLead(job, handoff);
        assert.equal(handedOff?.isError, false, handedOff?.text);

        const [result] = await rig.askLead(job, set());

        assert.equal(answerOf(result).number, 1);
        assert.equal(isOffered(rig, [set()]), true);
        assert.equal(rig.toolsOffered(set())?.includes("mail_read"), false, "the new agent has no mail tools");
    });

    describe("in the triage job of a monitored account (REQ-004)", () => {
        /** A ready rig whose monitored account `boss` has triage on, led by `plain`, whose tool set names only `read`. */
        const startWithTriage = async () => {
            const server = await startServerOf(BOSS);
            server.setUidValidity(BOSS, UID_VALIDITY);
            const triaged = accountToml({
                name: "boss",
                address: BOSS,
                server,
                kind: "monitored",
                triageRole: "plain",
            });
            const rig = await startReady(at(12, 10), {
                configToml: (own) =>
                    `${NOTICE_TOML}${internToml(own)}${triaged.replace('kind = "monitored"\n', 'kind = "monitored"\ntriage = true\n')}${ROLES}`,
            });
            await rig.untilStatus("boss", "ready");
            await rig.untilWatching("boss");
            return { rig, server };
        };

        scenario(
            "offers the lead the two tools, and no agent it invokes, nor a command-line lead (AC-004.2)",
            async () => {
                const { rig, server } = await startWithTriage();
                const look = { name: "read_job", arguments: {} };
                const job = await rig.emailJob(INVOICE, { server, address: BOSS });
                const typed = await jobOf(rig, { role: "plain" });
                const invokedCalls = [look, look];
                const invoke = {
                    name: "invoke",
                    arguments: {
                        agents: [{ role: "plain", contextMode: "clean", jobPrompt: callsText(...invokedCalls) }],
                        // biome-ignore lint/suspicious/noThenProperty: `then` is the invoke tool's parameter name
                        then: "parked",
                    },
                };

                await rig.askLead(job, invoke);
                await until("the invoked agent's request", () => rig.toolsOffered(...invokedCalls) !== undefined, {
                    timeoutMs: WAIT_MS,
                });
                assert.equal(isOffered(rig, [invoke]), true, "the lead of the triage job");
                assert.equal(isOffered(rig, invokedCalls), false, "the agent that lead invoked");
                await rig.askLead(typed, look);
                assert.equal(isOffered(rig, [look]), false, "the command-line job's lead");
            },
        );

        scenario("sets a reminder the sender asked for, to the monitored mailbox's address (AC-005.2)", async () => {
            const { rig, server } = await startWithTriage();
            const job = await rig.emailJob(INVOICE, { server, address: BOSS });

            const [result] = await rig.askLead(job, set());

            assert.equal(answerOf(result).number, 1);
            const { recipient } = await rig.reminder(1);
            assert.deepEqual(recipient, { kind: "mailbox", address: BOSS });
        });
    });

    scenario("refuses a call that doesn't say who decided, and sets nothing", async () => {
        const rig = await startWithRoles();
        const job = await rig.emailJob(INVOICE);

        const [result] = await rig.askLead(job, {
            name: "set_email_reminder",
            arguments: { text: "Pay it.", date: "2026-11-13" },
        });

        assertRefused(result, /senderAsked/);
        assert.deepEqual(await rig.listed(), []);
    });

    scenario("gives the lead of an email job the clock's local date, weekday and time (AC-016.2)", async () => {
        const rig = await startReady(at(12, 10, 5));
        const job = await rig.emailJob(INVOICE);

        const [result] = await rig.askLead(job, { name: "read_clock", arguments: {} });

        assert.deepEqual(answerOf(result), { date: "2026-11-12", weekday: "Thursday", time: "10:05" });
        assert.deepEqual(await rig.listed(), []);
    });
});

describe("what setting a reminder from an email refuses (REQ-006)", () => {
    scenario("names the missing setting when no email can be sent for it (AC-006.1)", async () => {
        const rig = await startReady(at(12, 10), { configToml: (server) => internToml(server, { hasSmtp: false }) });
        const job = await rig.emailJob(INVOICE);

        const [asked, decided] = await rig.askLead(job, set(), set({ senderAsked: false }));

        for (const result of [asked, decided]) {
            assertRefused(result, /^set_email_reminder was refused: No email can be sent: no mail account can send/);
        }
        assert.deepEqual(await rig.listed(), []);
    });

    scenario("refuses the same email for the same date, naming the cancelled reminder, not another date", async () => {
        const rig = await startReady();
        const job = await rig.emailJob(INVOICE);
        await rig.askLead(job, set());
        await rig.invoke("reminders.cancel", { number: 1 });

        const [repeated, decided, later, weekly, weeklyAgain] = await rig.askLead(
            job,
            set(),
            set({ senderAsked: false, text: "In other words.", time: "09:00" }),
            set({ date: "2026-11-20" }),
            set({ date: undefined, cron: "0 9 * * 1" }),
            set({ date: undefined, cron: "0 9  * * 1" }),
        );

        for (const result of [repeated, decided])
            assertRefused(result, /Reminder 1, which is cancelled, was already set/);
        assert.equal(answerOf(later).number, 2);
        assert.equal(answerOf(weekly).number, 3);
        assertRefused(weeklyAgain, /Reminder 3, which is waiting, was already set/);
        assert.equal((await rig.listed()).length, 3);
    });

    scenario("sets one from each of two emails for the same date (AC-006.2)", async () => {
        const rig = await startReady();
        const first = await rig.emailJob(INVOICE);
        const second = await rig.emailJob({ ...INVOICE, messageId: "<invoice-13@example.com>" });

        assert.equal(answerOf((await rig.askLead(first, set()))[0]).number, 1);
        assert.equal(answerOf((await rig.askLead(second, set()))[0]).number, 2);
    });

    scenario("refuses an original email it can't use, and the agent's run goes on (AC-006.3)", async () => {
        const server = await startServerOf(BOSS);
        server.setUidValidity(BOSS, UID_VALIDITY);
        server.deliver(BOSS, rawEmail({ from: "x@other.org", subject: "No id", date: INVOICE.date }));
        const broken = await startServerOf("broken@example.com");
        await broken.stop();
        const monitored = (name: string, address: string, its: typeof server) =>
            accountToml({ name, address, server: its, kind: "monitored" });
        const rig = await startReady(at(12, 10), {
            configToml: (own) =>
                `${NOTICE_TOML}${internToml(own, { triageRole: "plain" })}${monitored("boss", BOSS, server)}` +
                `${monitored("broken", "broken@example.com", broken)}${ROLES}`,
        });
        await rig.untilStatus("boss", "ready");
        await rig.untilStatus("broken", "failing");
        const typed = await jobOf(rig, { role: "mailer" });

        const results = await rig.askLead(
            typed,
            set(),
            set({ message: inBoss(9) }),
            set({ message: { ...inBoss(1), account: "broken" } }),
            set({ message: inBoss(1), savedEmail: "/nowhere/message.eml" }),
            set({ message: inBoss(1) }),
            set({ message: inBoss(1) }),
        );
        const withoutMail = await rig.askLead(await rig.emailJob(INVOICE), set({ message: inBoss(1) }));

        assert.equal(results.length, 6);
        assertRefused(results[0], /this job didn't come by email/);
        assertRefused(results[1], /no message with UID 9/);
        assertRefused(results[2], /"broken" is failing, not ready/);
        assertRefused(results[3], /not both/);
        assert.equal(answerOf(results[4]).number, 1);
        assertRefused(results[5], /Reminder 1, which is waiting, was already set/);
        assertRefused(withoutMail[0], /you have no mail tools/);
        assert.equal((await rig.listed()).length, 1);
    });
});

describe("the email of a reminder set from an email (AC-008.1)", () => {
    scenario(
        "replies in the thread to the sender, and starts its own thread otherwise, with no internals",
        async () => {
            const rig = await startReady();
            const job = await rig.emailJob({ ...INVOICE, headers: ["References: <older@example.com>"] });
            const { messageId: _messageId, ...withoutId } = INVOICE;
            const second = await rig.emailJob({ ...withoutId, subject: "No id" });
            await rig.askLead(job, set(), set({ text: "The invoice is due.", senderAsked: false, time: "09:01" }));
            await rig.askLead(second, set({ text: "Call Ana.", time: "09:02" }));

            for (const minute of [0, 1, 2]) await rig.moveClock(at(13, 9, minute));

            const bodyOf = (text: string, time: string, subject: string) =>
                `${text}\n\nDue: Friday 13 November 2026, ${time}\n\nOriginal email:\nSubject: ${subject}\n` +
                `From: ${ANA}\nDate: Thursday 12 November 2026, 09:30`;
            const emails = await rig.emails();
            // The subject and the body are compared whole, so they show no Message-ID, number, role or tool name.
            assert.deepEqual(
                emails.map(({ recipients, subject, text, inReplyTo, references, autoSubmitted }) => ({
                    recipients,
                    subject,
                    text: text.trim(),
                    inReplyTo,
                    references,
                    autoSubmitted,
                })),
                [
                    {
                        recipients: [ANA],
                        subject: "Invoice 12",
                        text: bodyOf("Pay the invoice.", "09:00", "Invoice 12"),
                        inReplyTo: INVOICE.messageId,
                        references: ["<older@example.com>", INVOICE.messageId],
                        autoSubmitted: "auto-generated",
                    },
                    {
                        recipients: [NOTICE],
                        subject: "Reminder: The invoice is due.",
                        text: bodyOf("The invoice is due.", "09:01", "Invoice 12"),
                        inReplyTo: null,
                        references: [],
                        autoSubmitted: "auto-generated",
                    },
                    {
                        recipients: [ANA],
                        subject: "No id",
                        text: bodyOf("Call Ana.", "09:02", "No id"),
                        inReplyTo: null,
                        references: [],
                        autoSubmitted: "auto-generated",
                    },
                ],
            );
            // S-009 AC-016.1's check of the headers: standard ones only, and nothing internal in the `Message-ID`.
            const allowed = MAIL_HEADERS.map((name) => name.toLowerCase());
            for (const [index, { raw }] of rig.server.received().entries()) {
                const head = raw.toString("latin1").split("\r\n\r\n", 1)[0] as string;
                const names = head.split("\r\n").flatMap((line) => /^([\w-]+):/.exec(line)?.[1] ?? []);
                assert.deepEqual(
                    names.filter((name) => !allowed.includes(name.toLowerCase())),
                    [],
                );
                assert.match(
                    emails[index]?.messageId ?? "",
                    /^<[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}@example\.com>$/,
                );
            }
        },
    );

    scenario("sends the next one of a recurring reminder in the same thread (REQ-008)", async () => {
        const rig = await startReady();
        const job = await rig.emailJob(INVOICE);
        await rig.askLead(job, set({ date: undefined, cron: "0 9 * * *" }));

        await rig.moveClock(at(13, 9));
        await rig.moveClock(at(14, 9));

        assert.deepEqual(
            (await rig.emails()).map(({ recipients, inReplyTo }) => [recipients, inReplyTo]),
            [
                [[ANA], INVOICE.messageId],
                [[ANA], INVOICE.messageId],
            ],
        );
    });
});

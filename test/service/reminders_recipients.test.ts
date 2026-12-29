/**
 * Where the email of a reminder set from an email goes when it is due (S-011 REQ-005, REQ-010), and sending for several
 * accounts side by side (REQ-020), on the fake model against one fake mail server for each account.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseMessage } from "../../src/mail/mime.ts";
import type { ReminderMail } from "../../src/reminders/reminders_component.ts";
import type { JobView } from "../../src/service/job_operations.ts";
import type { FakeMailServer } from "../support/fake_mail_server.ts";
import {
    accountToml,
    type CallResult,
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
import { pause, until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const WAIT_MS = scaled(20_000);
const ANA = "ana@example.com";
const SALES = "sales@example.com";
const THIRD = "third@example.com";
const BOSS = "boss@example.com";
const OTHER_NOTICE = "new-ops@example.com";
/** A local time on Friday 13 November 2026. */
const at = (hour: number, minute = 0) => new Date(2026, 10, 13, hour, minute);

const scenario = (name: string, run: () => Promise<void>) => it(name, { timeout: TEST_TIMEOUT_MS }, run);

const setFromEmail = (args: Record<string, unknown> = {}): ScriptedCall => ({
    name: "set_email_reminder",
    arguments: { text: "Pay the invoice.", date: "2026-11-13", senderAsked: true, ...args },
});
const setAtDesk = (args: Record<string, unknown>): ScriptedCall => ({
    name: "set_reminder",
    arguments: { date: "2026-11-13", ...args },
});

const answerOf = (result: CallResult | undefined) => {
    assert.equal(result?.isError, false, result?.text);
    return JSON.parse(result?.text as string);
};

/** The reminder emails a server took, in order, without its other mail. */
const sentBy = (server: FakeMailServer) =>
    Promise.all(
        server.received().map(async ({ raw, envelope }) => {
            const { subject, from } = await parseMessage(raw);
            return { to: envelope.to, from, subject };
        }),
    );

/** An address mail is delivered to, on its server. */
type MailTarget = { server: FakeMailServer; address: string };

/** A ready rig at 08:50: the notice account `intern` and the owned accounts `sales` and `third`, one server each. */
async function startWithSales(options: Partial<ReminderRigOptions> = {}) {
    const [sales, third] = [await startServerOf(SALES), await startServerOf(THIRD)];
    const rig = await startReminderRig({
        clockStart: at(8, 50),
        configToml: (own) =>
            `${NOTICE_TOML}${internToml(own)}${accountToml({ name: "sales", address: SALES, server: sales })}` +
            accountToml({ name: "third", address: THIRD, server: third }),
        ...options,
    });
    for (const name of ["intern", "sales", "third"]) {
        await rig.untilStatus(name, "ready");
        await rig.untilWatching(name);
    }
    return { rig, sales, toSales: { server: sales, address: SALES }, toThird: { server: third, address: THIRD } };
}

const invoice = (messageId = "<invoice@example.com>") => ({ from: ANA, subject: "Invoice 12", messageId });

describe("who the email of a reminder set from an email goes to (REQ-005)", () => {
    scenario("goes from the email's account to the sender who asked, else to the notice address", async () => {
        const { rig, sales, toSales } = await startWithSales();
        const job = await rig.emailJob(invoice(), toSales);
        await rig.askLead(job, setFromEmail(), setFromEmail({ senderAsked: false, text: "Decided.", time: "09:01" }));

        await rig.moveClock(at(9));
        await rig.moveClock(at(9, 1));

        assert.deepEqual(await sentBy(sales), [
            { to: [ANA], from: SALES, subject: "Invoice 12" },
            { to: [NOTICE], from: SALES, subject: "Reminder: Decided." },
        ]);
        assert.deepEqual(rig.server.received(), []);
        const last = { dueAt: at(9).toISOString(), at: at(9).toISOString(), outcome: "sent", to: ANA, from: SALES };
        assert.deepEqual((await rig.reminder(1)).last, last);
    });

    scenario(
        "goes to a monitored mailbox's own address from the notice account, never its sender (AC-005.1)",
        async () => {
            const boss = await startServerOf(BOSS);
            boss.setUidValidity(BOSS, 7);
            boss.deliver(BOSS, rawEmail(invoice()));
            const rig = await startReminderRig({
                clockStart: at(8, 50),
                configToml: (own) =>
                    `${NOTICE_TOML}${internToml(own)}` +
                    `${accountToml({ name: "boss", address: BOSS, server: boss, kind: "monitored" })}` +
                    roleToml("mailer", ["mail"]),
            });
            await rig.untilStatus("intern", "ready");
            await rig.untilStatus("boss", "ready");
            const job = (await rig.invoke("jobs.create", { text: "a job", role: "mailer" })) as JobView;
            const message = { account: "boss", folder: "INBOX", uidValidity: 7, uid: 1 };
            const [asked, decided] = await rig.askLead(
                job,
                setFromEmail({ message }),
                setFromEmail({ message, senderAsked: false, time: "09:01", text: "Decided." }),
            );
            assert.equal(answerOf(asked).address, BOSS);
            assert.equal(answerOf(decided).address, BOSS);

            await rig.moveClock(at(9));
            await rig.moveClock(at(9, 1));

            assert.deepEqual(await sentBy(rig.server), [
                { to: [BOSS], from: INTERN, subject: "Reminder: Pay the invoice." },
                { to: [BOSS], from: INTERN, subject: "Reminder: Decided." },
            ]);
            assert.deepEqual(boss.received(), []);
        },
    );

    scenario("follows the settings as they are when it is due (AC-005.3)", async () => {
        const { rig, sales, toSales } = await startWithSales();
        const removed = await startServerOf("gone@example.com");
        await rig.invoke("mail.accounts.create", {
            name: "gone",
            kind: "owned",
            address: "gone@example.com",
            imap_host: "127.0.0.1",
            imap_port: removed.imapPort,
            imap_security: "none",
            smtp_host: "127.0.0.1",
            smtp_port: removed.smtpPort,
            smtp_security: "none",
            auth: "password_command",
            password_command: ["printf", "%s", "pw"],
        });
        await rig.untilStatus("gone", "ready");
        await rig.untilWatching("gone");
        const fromRemoved = await rig.emailJob(invoice("<a@x>"), { server: removed, address: "gone@example.com" });
        const denied = await rig.emailJob({ ...invoice("<b@x>"), from: "bo@other.example" }, toSales);
        await rig.askLead(fromRemoved, setFromEmail());
        await rig.askLead(
            denied,
            setFromEmail(),
            setFromEmail({ senderAsked: false, text: "Decided.", time: "09:01" }),
        );

        await rig.invoke("mail.accounts.remove", { name: "gone" });
        await rig.invoke("mail.notices.set", { to: OTHER_NOTICE, from: "intern" });
        await rig.invoke("mail.accounts.change", { name: "sales", allow: ["@example.com"] });
        await rig.untilStatus("sales", "ready");
        await rig.moveClock(at(9));
        await rig.moveClock(at(9, 1));

        assert.deepEqual(await sentBy(rig.server), [{ to: [ANA], from: INTERN, subject: "Invoice 12" }]);
        assert.deepEqual(await sentBy(sales), [
            { to: [OTHER_NOTICE], from: SALES, subject: "Reminder: Pay the invoice." },
            { to: [OTHER_NOTICE], from: SALES, subject: "Reminder: Decided." },
        ]);
        assert.deepEqual(removed.received(), []);
        assert.equal((await rig.reminder(2)).recipient.kind, "sender", "the kind stays when it falls back");
        const lasts = [await rig.reminder(1), await rig.reminder(2), await rig.reminder(3)].map(({ last }) => last);
        assert.deepEqual(
            lasts.map((last) => [last?.to, last?.from]),
            [
                [ANA, INTERN],
                [OTHER_NOTICE, SALES],
                [OTHER_NOTICE, SALES],
            ],
        );
    });

    scenario(
        "goes to the sender from the notice account when a Done job's account is removed (S-009 AC-030.1)",
        async () => {
            const { rig, sales, toSales } = await startWithSales();
            const job = await rig.emailJob(invoice(), toSales);
            await rig.askLead(job, setFromEmail());
            await rig.invoke("jobs.update", { job: job.id, definitionOfDone: "The invoice is paid." });
            await rig.invoke("jobs.complete", { job: job.id, justification: "Done.", answer: "It is done." });
            const jobNow = async () => [
                // The stored job: `jobs.get` also shows the address of the email's account, which the settings hold.
                await rig.ctx.jobStore.getJob(job.id),
                await rig.invoke("jobs.history.list", { job: job.id }),
            ];
            const before = await jobNow();

            const removal = await rig.invoke("mail.accounts.remove", { name: "sales" });
            await rig.moveClock(at(9));

            assert.deepEqual(removal, { heldResultReplies: [] });
            assert.deepEqual(await sentBy(rig.server), [{ to: [ANA], from: INTERN, subject: "Invoice 12" }]);
            assert.deepEqual(await jobNow(), before);
            assert.deepEqual(sales.received(), []);
        },
    );
});

describe("a reminder a sender the trusted list doesn't name asked for (AC-005.4)", () => {
    scenario("goes to the notice address, and one a trusted sender asked for goes to that sender", async () => {
        const rig = await startReminderRig({
            clockStart: at(8, 50),
            configToml: (own) => `${NOTICE_TOML}${internToml(own).trimEnd()}\ntrusted = ["@example.com"]\n\n`,
        });
        await rig.untilStatus("intern", "ready");
        await rig.untilWatching("intern");
        const untrusted = await rig.emailJob({ ...invoice("<a@x>"), from: "x@other.org" });
        const trusted = await rig.emailJob(invoice("<b@x>"));
        await rig.askLead(untrusted, setFromEmail({ text: "Untrusted." }));
        await rig.askLead(trusted, setFromEmail({ text: "Trusted." }));

        await rig.moveClock(at(9));

        const sent = await sentBy(rig.server);
        assert.deepEqual(sent.map(({ to }) => to).sort(), [[ANA], [NOTICE]]);
        assert.equal((await rig.reminder(1)).last?.to, NOTICE);
        assert.equal((await rig.reminder(2)).last?.to, ANA);
        assert.equal((await rig.reminder(1)).recipient.kind, "sender", "the kind stays when it goes elsewhere");
    });
});

describe("a reminder set from an email of a removed monitored account (AC-005.5)", () => {
    scenario("goes to the notice address from the notice account, never to the sender", async () => {
        const support = await startServerOf(BOSS);
        const rig = await startReminderRig({
            clockStart: at(8, 50),
            configToml: (own) =>
                `${NOTICE_TOML}${internToml(own)}` +
                `${accountToml({ name: "support", address: BOSS, server: support, kind: "monitored" })}triage = true\n\n`,
        });
        for (const name of ["intern", "support"]) {
            await rig.untilStatus(name, "ready");
            await rig.untilWatching(name);
        }
        const job = await rig.emailJob({ ...invoice(), from: "x@other.org" }, { server: support, address: BOSS });

        await rig.invoke("mail.accounts.remove", { name: "support" });
        const [set] = await rig.askLead(job, setFromEmail());
        await rig.moveClock(at(9));

        assert.equal(answerOf(set).address, NOTICE);
        assert.deepEqual(await sentBy(rig.server), [
            { to: [NOTICE], from: INTERN, subject: "Reminder: Pay the invoice." },
        ]);
        assert.deepEqual(support.received(), []);
    });
});

describe("the front desk and a reminder set from an email (AC-010.1)", () => {
    const changeCall = (args: Record<string, unknown>): ScriptedCall => ({
        name: "change_reminder",
        arguments: { number: 1, ...args },
    });

    scenario("keeps the recipient with a new date, and refuses another address", async () => {
        const { rig, sales, toSales } = await startWithSales();
        const job = await rig.emailJob(invoice(), toSales);
        await rig.askLead(job, setFromEmail());

        const [dated, addressed, both] = await rig.ask(
            changeCall({ date: "2026-11-13", time: "09:05" }),
            changeCall({ address: "bo@example.com" }),
            changeCall({ text: "Other text.", address: "bo@example.com" }),
        );

        assert.equal(answerOf(dated).address, ANA);
        for (const refusal of [addressed, both]) {
            assert.equal(refusal?.isError, true, refusal?.text);
            assert.match(refusal?.text ?? "", /Reminder 1 was set from an email, which decides its address/);
        }
        const changed = await rig.reminder(1);
        assert.deepEqual([changed.recipient, changed.text], [{ kind: "sender", address: ANA }, "Pay the invoice."]);
        await rig.moveClock(at(9));
        assert.deepEqual(sales.received(), []);
        await rig.moveClock(at(9, 5));
        assert.deepEqual(await sentBy(sales), [{ to: [ANA], from: SALES, subject: "Invoice 12" }]);
    });
});

describe("a change of date and the repeat rule (REQ-010, REQ-006)", () => {
    const changeTo = (number: number, args: Record<string, unknown>): ScriptedCall => ({
        name: "change_reminder",
        arguments: { number, ...args },
    });
    const ON_THE_DAY = { date: "2026-11-13", time: "09:00" };
    const WEEKLY = { date: undefined, cron: "0 9 * * 1" };

    const assertRepeats = (result: CallResult | undefined, reason: RegExp): void => {
        assert.equal(result?.isError, true, result?.text);
        assert.match(result?.text ?? "", reason);
    };

    scenario("refuses the date of another reminder from the same email, in any state, naming that one", async () => {
        const { rig, sales, toSales } = await startWithSales();
        const job = await rig.emailJob(invoice(), toSales);
        await rig.askLead(job, setFromEmail(), setFromEmail({ time: "09:05" }), setFromEmail(WEEKLY));

        const [onWaiting, onWeekly] = await rig.ask(changeTo(2, ON_THE_DAY), changeTo(2, { cron: "0 9 * * 1" }));
        await rig.invoke("reminders.cancel", { number: 1 });
        const [onCancelled] = await rig.ask(changeTo(2, { ...ON_THE_DAY, text: "Reworded." }));

        assertRepeats(onWaiting, /Reminder 1, which is waiting, was already set from this email for the same date/);
        assertRepeats(onWeekly, /Reminder 3, which is waiting, was already set from this email for the same date/);
        assertRepeats(onCancelled, /Reminder 1, which is cancelled, was already set from this email/);
        const second = await rig.reminder(2);
        assert.deepEqual([second.nextDueAt, second.text], [at(9, 5).toISOString(), "Pay the invoice."]);
        await rig.moveClock(at(9));
        assert.deepEqual(sales.received(), []);
    });

    scenario("never refuses a reminder because of itself", async () => {
        const { rig, toSales } = await startWithSales();
        const job = await rig.emailJob(invoice(), toSales);
        await rig.askLead(job, setFromEmail(), setFromEmail(WEEKLY));

        const results = await rig.ask(
            changeTo(1, { text: "Only the text." }),
            changeTo(1, { ...ON_THE_DAY, text: "The same date." }),
            changeTo(2, { cron: "0 9 * * 1", text: "The same cron." }),
        );

        for (const result of results) answerOf(result);
        assert.equal(results.length, 3);
        assert.deepEqual(
            [(await rig.reminder(1)).text, (await rig.reminder(2)).text],
            ["The same date.", "The same cron."],
        );
    });

    scenario("takes the date of a reminder from another email, and of one set in the front desk", async () => {
        const { rig, toSales } = await startWithSales();
        const first = await rig.emailJob(invoice(), toSales);
        const other = await rig.emailJob(invoice("<other@example.com>"), toSales);
        await rig.askLead(first, setFromEmail());
        await rig.askLead(other, setFromEmail({ time: "09:05" }));
        await rig.ask(setAtDesk({ text: "One." }), setAtDesk({ text: "Two.", time: "09:05" }));

        const results = await rig.ask(changeTo(2, ON_THE_DAY), changeTo(4, ON_THE_DAY));

        assert.equal(results.length, 2);
        for (const result of results) answerOf(result);
    });
});

describe("the sends of several accounts (REQ-020)", () => {
    const sendingRowsOf = (rig: ReminderRig, account: string) =>
        rig.ctx.jobStore.read((tx) =>
            tx.all("SELECT recipients FROM intern_mail_outbox WHERE account = ? AND state = 'sending'", account),
        );

    const untilSending = (rig: ReminderRig, account: string) =>
        until(`a send of ${account} to begin`, async () => (await sendingRowsOf(rig, account)).length === 1, {
            timeoutMs: WAIT_MS,
        });

    const untilReceived = (server: FakeMailServer, count: number) =>
        until(`the server to have ${count} emails`, () => server.received().length === count, { timeoutMs: WAIT_MS });

    /** Sets a reminder from an email of its own that came through the account, whose subject is the one it sends. */
    async function setThrough(rig: ReminderRig, to: MailTarget, subject: string, time: string): Promise<void> {
        const job = await rig.emailJob({ from: ANA, subject, messageId: `<${subject}@example.com>` }, to);
        answerOf((await rig.askLead(job, setFromEmail({ time })))[0]);
    }

    const DESK = (text: string, time = "09:00") => setAtDesk({ text, time });

    /** Holds the sends of the accounts until `release`, and tells of each send that began. */
    function holdSends(...accounts: string[]) {
        const released = Promise.withResolvers<void>();
        const begun: string[] = [];
        const wrapMail = (mail: ReminderMail): Partial<ReminderMail> => ({
            send: async (email) => {
                begun.push(`${email.account}: ${email.subject}`);
                if (accounts.includes(email.account)) await released.promise;
                return mail.send(email);
            },
        });
        const untilBegun = (count: number) =>
            until(`${count} sends to begin`, () => begun.length === count, { timeoutMs: WAIT_MS });
        return { wrapMail, begun, untilBegun, release: () => released.resolve() };
    }

    scenario("goes on with one account while another's send hangs, which begins no other of its own", async () => {
        // Longer than the waits of this test, so nothing but `resume` ends the held send.
        const { rig, sales, toSales } = await startWithSales({ timings: { mailConnectionTimeoutMs: 10 * WAIT_MS } });
        await rig.ask(DESK("First."), DESK("Second."));
        await setThrough(rig, toSales, "at-nine", "09:00");
        await setThrough(rig, toSales, "a-minute-later", "09:01");

        rig.server.pause();
        await rig.setClock(at(9));
        await untilReceived(sales, 1);
        await untilSending(rig, "intern");
        await rig.setClock(at(9, 1));
        await untilReceived(sales, 2);

        assert.equal((await sendingRowsOf(rig, "intern")).length, 1);
        assert.deepEqual([(await rig.reminder(1)).state, (await rig.reminder(2)).state], ["waiting", "waiting"]);
        rig.server.resume();
        await untilReceived(rig.server, 2);
        await rig.reminders.settled();
        assert.deepEqual(
            (await sentBy(rig.server)).map(({ subject }) => subject),
            ["Reminder: First.", "Reminder: Second."],
        );
        assert.deepEqual(
            (await sentBy(sales)).map(({ subject }) => subject),
            ["at-nine", "a-minute-later"],
        );
    });

    scenario("leaves a reminder alone whose email is being sent, though Email can't tell its outcome yet", async () => {
        const { rig, sales, toSales } = await startWithSales({ timings: { mailConnectionTimeoutMs: 10 * WAIT_MS } });
        await rig.ask(DESK("First."));
        await setThrough(rig, toSales, "a-minute-later", "09:01");
        rig.server.pause();
        await rig.setClock(at(9));
        await untilSending(rig, "intern");

        // A look begins its sends once it has gone over every reminder, so this email shows that it did.
        await rig.setClock(at(9, 1));
        await untilReceived(sales, 1);

        const during = await rig.reminder(1);
        assert.deepEqual([during.state, during.last], ["waiting", undefined]);
        rig.server.resume();
        await rig.reminders.settled();
        assert.equal((await rig.reminder(1)).last?.outcome, "sent");
        assert.equal(rig.server.received().length, 1);
    });

    scenario("sends what came due during an account's sends as soon as they end, not a minute later", async () => {
        const held = holdSends("intern");
        const { rig, toSales } = await startWithSales({ wrapMail: held.wrapMail });
        await rig.ask(DESK("First."), DESK("Second.", "09:01"));
        await setThrough(rig, toSales, "a-minute-later", "09:01");
        await rig.setClock(at(9));
        await held.untilBegun(1);
        await rig.setClock(at(9, 1));
        await held.untilBegun(2);
        assert.deepEqual(held.begun, ["intern: Reminder: First.", "sales: a-minute-later"]);

        held.release();
        await rig.reminders.settled();

        assert.deepEqual(held.begun.slice(2), ["intern: Reminder: Second."]);
        assert.equal((await rig.reminder(2)).state, "sent");
    });

    scenario("starts no look of its own after sends that no look passed over", async () => {
        let sends = 0;
        const { rig } = await startWithSales({
            wrapMail: () => ({
                send: async () => {
                    sends += 1;
                    return { kind: "waiting", reason: "The server is down." };
                },
            }),
        });
        await rig.ask(DESK("First."));

        await rig.moveClock(at(9));

        assert.equal(sends, 1);
        assert.equal((await rig.reminder(1)).late?.reason, "The server is down.");
    });

    scenario("ends the looks of two accounts that can't send, after one more for each passed over", async () => {
        const sends: { account: string; fail(): void }[] = [];
        const { rig, toSales, toThird } = await startWithSales({
            wrapMail: (mail) => ({
                send: async (email) => {
                    if (email.account === "third") return mail.send(email);
                    const failed = Promise.withResolvers<void>();
                    sends.push({ account: email.account, fail: failed.resolve });
                    await failed.promise;
                    return { kind: "waiting", reason: "The server is down." };
                },
            }),
        });
        await rig.ask(DESK("First."));
        await setThrough(rig, toSales, "of-sales", "09:00");
        await setThrough(rig, toThird, "a-minute-later", "09:01");
        const fail = (number: number) => sends[number - 1]?.fail();
        const untilSends = (count: number) =>
            until(`${count} sends`, () => sends.length === count, { timeoutMs: WAIT_MS });
        await rig.setClock(at(9));
        await untilSends(2);
        await rig.setClock(at(9, 1));
        await untilReceived(toThird.server, 1);

        // Each failed send is followed by one more while the other account is busy, and that one by none.
        fail(1);
        await untilSends(3);
        fail(2);
        await untilSends(4);
        fail(3);
        fail(4);
        await rig.reminders.settled();

        assert.equal(sends.length, 4);
    });

    scenario("runs another look after one that a later minute found running", async () => {
        const released = Promise.withResolvers<void>();
        const reading = Promise.withResolvers<void>();
        const { rig } = await startWithSales({
            wrapMail: (mail) => ({
                outcomeOf: async (key) => {
                    reading.resolve();
                    await released.promise;
                    return mail.outcomeOf(key);
                },
            }),
        });
        await rig.ask(DESK("First."), DESK("Second.", "09:01"));
        await rig.setClock(at(9));
        await reading.promise;

        // The look at 09:00 has read which reminders are due, so only another look finds the second one.
        await rig.setClock(at(9, 1));
        released.resolve();
        await rig.reminders.settled();

        assert.deepEqual(
            (await sentBy(rig.server)).map(({ subject }) => subject),
            ["Reminder: First.", "Reminder: Second."],
        );
    });

    scenario(
        "sends from the other account a reminder whose account can't send any more when its turn comes",
        async () => {
            const held = holdSends("sales");
            const { rig, toSales } = await startWithSales({ wrapMail: held.wrapMail });
            await setThrough(rig, toSales, "first", "09:00");
            await setThrough(rig, toSales, "second", "09:00");
            await rig.setClock(at(9));
            await held.untilBegun(1);
            await rig.invoke("mail.accounts.change", { name: "sales", smtp_host: null, smtp_port: null });

            held.release();
            await rig.reminders.settled();

            assert.ok(held.begun.includes("intern: second"), held.begun.join(", "));
            assert.ok(!held.begun.includes("sales: second"), held.begun.join(", "));
            assert.deepEqual((await rig.reminder(2)).last?.outcome, "sent");
        },
    );

    scenario("begins no other send once the daemon stops, and records the one in flight before it has", async () => {
        const held = holdSends("intern");
        const { rig } = await startWithSales({ wrapMail: held.wrapMail });
        await rig.ask(DESK("First."), DESK("Second."));
        await rig.setClock(at(9));
        await held.untilBegun(1);

        const stopped = rig.stop().then(() => "stopped");
        const waiting = pause(scaled(200), "nothing tells that the stop waits for a send").then(() => "waiting");
        const first = await Promise.race([stopped, waiting]);
        held.release();
        await stopped;

        assert.equal(first, "waiting");
        assert.deepEqual(held.begun, ["intern: Reminder: First."]);
        const again = await startReminderRig({ clockStart: at(9, 0), restartOf: rig });
        assert.equal((await again.reminder(1)).last?.outcome, "sent");
        assert.equal((await again.reminder(2)).state, "waiting");
    });
});

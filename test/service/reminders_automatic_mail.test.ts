/**
 * Reminders cause no loop of mail (S-011 REQ-015): the lead of a job and an agent with the mail tools set reminders from
 * automatic mail and from a reminder email, on the fake model against the fake mail server under the test clock.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    accountToml,
    type CallResult,
    internToml,
    NOTICE,
    NOTICE_TOML,
    type ReminderRig,
    roleToml,
    type ScriptedCall,
    startReminderRig,
    startServerOf,
} from "../support/reminder_rig.ts";
import { scaled } from "../support/time_scale.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const ANA = "ana@example.com";
const BOSS = "boss@example.com";
const UID_VALIDITY = 7;
/** A local time in November 2026, whose 13th is a Friday. */
const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute);

const scenario = (name: string, run: () => Promise<void>) => it(name, { timeout: TEST_TIMEOUT_MS }, run);

const INVOICE = {
    from: `Ana <${ANA}>`,
    subject: "Invoice 12",
    date: at(12, 9, 30).toUTCString(),
    messageId: "<invoice-12@example.com>",
};

/** The call of a job's agent; the sender asked unless the arguments say otherwise. */
const set = (args: Record<string, unknown> = {}): ScriptedCall => ({
    name: "set_email_reminder",
    arguments: { text: "Pay the invoice.", date: "2026-11-14", senderAsked: true, ...args },
});

const decided = (args: Record<string, unknown> = {}): ScriptedCall => set({ senderAsked: false, ...args });

const assertRefused = (result: CallResult | undefined, reason: RegExp): void => {
    assert.equal(result?.isError, true, result?.text);
    assert.match(result?.text ?? "", reason);
};

const numberOf = (result: CallResult | undefined): number => {
    assert.equal(result?.isError, false, result?.text);
    return JSON.parse(result?.text as string).number;
};

/** A ready rig with the account `intern`, whose first reminder email went to Ana from her invoice, in her thread. */
async function startWithReminderEmail(): Promise<{ rig: ReminderRig; reminderId: string }> {
    const rig = await startReminderRig({ clockStart: at(12, 10) });
    await rig.untilStatus("intern", "ready");
    await rig.untilWatching();
    await rig.askLead(await rig.emailJob(INVOICE), set({ date: "2026-11-13" }));
    await rig.moveClock(at(13, 9));
    const [reminder] = await rig.emails();
    assert.ok(reminder?.messageId, "the reminder email went out");
    assert.deepEqual(reminder.recipients, [ANA]);
    return { rig, reminderId: reminder.messageId };
}

describe("an automatic reply to a reminder email (AC-015.1)", () => {
    scenario("sets no reminder, as asked or as decided, and no further email goes out", async () => {
        const { rig, reminderId } = await startWithReminderEmail();
        const reply = await rig.emailJob({
            from: ANA,
            subject: "Automatic reply: Invoice 12",
            messageId: "<auto-reply@example.com>",
            headers: ["Auto-Submitted: auto-replied", `In-Reply-To: ${reminderId}`],
        });

        const [asked, byDecision] = await rig.askLead(reply, set(), decided());
        await rig.moveClock(at(14, 9));

        for (const result of [asked, byDecision]) {
            assertRefused(result, /automatic reply to a reminder email, so no reminder is set from it/);
        }
        assert.equal((await rig.listed()).length, 1);
        assert.equal((await rig.emails()).length, 1);
    });
});

describe("a person's reply to a reminder email (REQ-015)", () => {
    scenario("is ordinary mail: a reminder set from it is not refused for that", async () => {
        const { rig, reminderId } = await startWithReminderEmail();
        const reply = await rig.emailJob({
            from: ANA,
            subject: "Re: Invoice 12",
            messageId: "<person-reply@example.com>",
            headers: [`In-Reply-To: ${reminderId}`],
        });

        const [asked] = await rig.askLead(reply, set());

        assert.equal(numberOf(asked), 2);
        assert.deepEqual((await rig.reminder(2)).recipient, { kind: "sender", address: ANA });
    });
});

describe("other automatic mail, and a reminder email in a monitored mailbox (AC-015.2)", () => {
    const ROLES = roleToml("mailer", ["read", "mail"]);
    const SUPPLIER = {
        from: "billing@supplier.example",
        subject: "Your invoice",
        messageId: "<supplier@example.com>",
        headers: ["Auto-Submitted: auto-generated"],
    };

    scenario(
        "refuses one the sender asked for, sets one decided on, and refuses a reminder email in a mailbox",
        async () => {
            const server = await startServerOf(BOSS);
            server.setUidValidity(BOSS, UID_VALIDITY);
            const rig = await startReminderRig({
                clockStart: at(12, 10),
                configToml: (own) =>
                    `${NOTICE_TOML}${internToml(own, { triageRole: "plain" })}` +
                    `${accountToml({ name: "boss", address: BOSS, server, kind: "monitored" })}${ROLES}${roleToml("plain", ["read"])}`,
            });
            await rig.untilStatus("intern", "ready");
            await rig.untilStatus("boss", "ready");
            await rig.untilWatching();
            await rig.ask({ name: "set_reminder", arguments: { text: "Renew it.", date: "2026-11-13" } });
            await rig.moveClock(at(13, 9));
            const [own] = await rig.emails();
            assert.ok(own, "a reminder email went out");
            // Intake leaves a reminder email alone, so only an agent that reads the mailbox meets it.
            server.deliver(BOSS, rig.server.received()[0]?.raw as Buffer);
            const uid = server.mailbox(BOSS, "INBOX").at(-1)?.uid as number;
            const automatic = await rig.emailJob(SUPPLIER);
            const mailer = (await rig.invoke("jobs.create", { text: "a job", role: "mailer" })) as { id: string };
            const inBoss = { account: "boss", folder: "INBOX", uidValidity: UID_VALIDITY, uid };

            const [asked, byDecision] = await rig.askLead(automatic, set(), decided());
            const [fromMailbox] = await rig.askLead(mailer, decided({ message: inBoss }));

            assertRefused(asked, /automatic email, so its sender didn't ask for a reminder/);
            const number = numberOf(byDecision);
            assert.deepEqual((await rig.reminder(number)).recipient, { kind: "notice", address: NOTICE });
            assertRefused(fromMailbox, /reminder email The Intern sent, so no reminder is set from it/);
            assert.equal((await rig.listed()).length, 2);
        },
    );
});

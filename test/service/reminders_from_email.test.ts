/**
 * Reminders set from an email by the agents of a job (S-011 REQ-001, REQ-004, REQ-006, REQ-008, REQ-016), on the fake
 * model against the fake mail server under the test clock.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    accountToml,
    INTERN,
    internToml,
    NOTICE_TOML,
    type ReminderRig,
    type ReminderRigOptions,
    rawEmail,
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
            `${NOTICE_TOML}${internToml(own)}${accountToml({ name: "boss", address: BOSS, server, kind: "monitored" })}`,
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

/**
 * The text the `bob reminders` commands print (S-011 REQ-012, AC-012.1): a pure function of the service's answers, with
 * every time in the machine's local time zone and every value of a reminder through `terminal_text.ts`.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { localTime, remindersText, reminderText } from "../../src/cli/reminder_text.ts";
import type { ReminderView } from "../../src/reminders/reminder_feed.ts";

// Kolkata is UTC+5:30 all year, so a local time differs from the UTC one by hours and minutes.
const TIME_ZONE = "Asia/Kolkata";
let zoneBefore: string | undefined;
before(() => {
    zoneBefore = process.env.TZ;
    process.env.TZ = TIME_ZONE;
});
after(() => {
    if (zoneBefore === undefined) delete process.env.TZ;
    else process.env.TZ = zoneBefore;
});

const FRONT_DESK = { kind: "front_desk", wayIn: "command line" } as const;
const reminder = (fields: Partial<ReminderView> = {}): ReminderView => ({
    number: 3,
    text: "Renew the certificate.",
    at: "2026-11-13T03:30:00.000Z",
    nextDueAt: "2026-11-13T03:30:00.000Z",
    recipient: { kind: "notice", address: "ops@example.com" },
    origin: FRONT_DESK,
    state: "waiting",
    createdAt: "2026-11-10T04:00:00.000Z",
    ...fields,
});
const list = (...reminders: ReminderView[]) => ({ reminders, late: 0, notSent: 0 });

describe("the time of a reminder (REQ-012)", () => {
    it("is written in the machine's local time zone, to the minute, REQ-012", () => {
        assert.equal(localTime("2026-11-13T03:30:00.000Z"), "2026-11-13 09:00");
        assert.equal(localTime("2026-11-12T20:00:00.000Z"), "2026-11-13 01:30");
    });

    it("is printed as it came when it is no time, REQ-012", () => {
        assert.equal(localTime("not a time"), "not a time");
    });
});

describe("the list of reminders (AC-012.1)", () => {
    it("has one line with the number, the first line of the text, the recipient, the next due time and the state, AC-012.1", () => {
        const text = remindersText(list(reminder({ text: "First line.\nSecond line." })));

        assert.equal(text, "3  First line.  to ops@example.com  next 2026-11-13 09:00  waiting");
    });

    it("has one line for each reminder, in the order given, AC-012.1", () => {
        const text = remindersText(list(reminder({ number: 9 }), reminder({ number: 2 })));

        assert.deepEqual(
            text.split("\n").map((line) => line.split("  ")[0]),
            ["9", "2"],
        );
    });

    it("says late with the due time it owes and the reason, and the next due time of a recurring one, AC-012.1", () => {
        const late = reminder({
            at: undefined,
            cron: "0 9 * * *",
            nextDueAt: "2026-11-14T03:30:00.000Z",
            late: { dueAt: "2026-11-13T03:30:00.000Z", reason: "The server is down." },
        });

        assert.equal(
            remindersText(list(late)),
            "3  Renew the certificate.  to ops@example.com  next 2026-11-14 09:00  waiting, late since 2026-11-13 09:00: The server is down.",
        );
    });

    it("says late without a reason when no look has found one, and (none) for a late one-time reminder's next, AC-012.1", () => {
        const late = reminder({ nextDueAt: undefined, late: { dueAt: "2026-11-13T03:30:00.000Z" } });

        assert.equal(
            remindersText(list(late)),
            "3  Renew the certificate.  to ops@example.com  next (none)  waiting, late since 2026-11-13 09:00",
        );
    });

    it("says not sent with the reason of the last outcome, AC-012.1", () => {
        const notSent = reminder({
            state: "not_sent",
            nextDueAt: undefined,
            last: {
                dueAt: "2026-11-13T03:30:00.000Z",
                at: "2026-11-13T03:31:00.000Z",
                to: "ana@example.com",
                from: "intern@example.com",
                outcome: "not_sent",
                reason: "550 No such user",
            },
        });

        assert.equal(
            remindersText(list(notSent)),
            "3  Renew the certificate.  to ops@example.com  next (none)  not sent: 550 No such user",
        );
    });

    it("names the states sent and cancelled, AC-012.1", () => {
        const text = remindersText(
            list(
                reminder({ state: "sent", nextDueAt: undefined }),
                reminder({ state: "cancelled", nextDueAt: undefined }),
            ),
        );

        assert.deepEqual(
            text.split("\n").map((line) => line.split("  ").at(-1)),
            ["sent", "cancelled"],
        );
    });

    it("says no address while none can be used, AC-012.1", () => {
        const text = remindersText(list(reminder({ recipient: { kind: "notice" } })));

        assert.match(text, /^3 {2}Renew the certificate\. {2}to \(no address\) {2}next/);
    });

    it("keeps control sequences and line breaks of the data off the screen, AC-012.1", () => {
        const text = remindersText(
            list(reminder({ text: "Pay\u001b[31m now", recipient: { kind: "address", address: "a@b\n9  fake line" } })),
        );

        assert.equal(text.split("\n").length, 1);
        assert.ok(!text.includes("\u001b"), JSON.stringify(text));
    });
});

describe("one reminder (AC-012.1)", () => {
    it("shows the whole text, the schedule, the recipient and the dates of a reminder set in the front desk, AC-012.1", () => {
        const text = reminderText(reminder({ text: "Renew it.\nCall Ana." }));

        assert.equal(
            text,
            [
                "Reminder 3",
                "Text: Renew it.",
                "    Call Ana.",
                "Recipient: ops@example.com (notice)",
                "When: once, 2026-11-13 09:00",
                "Next due: 2026-11-13 09:00",
                "State: waiting",
                "Origin: front desk, way in command line",
                "Set: 2026-11-10 09:30",
            ].join("\n"),
        );
    });

    it("shows the cron expression of a recurring reminder, AC-012.1", () => {
        const text = reminderText(reminder({ at: undefined, cron: "0 9 * * *" }));

        assert.match(text, /^When: recurring, 0 9 \* \* \*$/m);
    });

    it("shows late with the due time and the reason, AC-012.1", () => {
        const text = reminderText(
            reminder({ late: { dueAt: "2026-11-13T03:30:00.000Z", reason: "The server is down.\nTry later." } }),
        );

        assert.match(text, /^State: waiting, late$/m);
        assert.match(text, /^Late: since 2026-11-13 09:00 - The server is down\.\n {4}Try later\.$/m);
    });

    it("shows the job's short number and the original email of a reminder set from an email, AC-012.1", () => {
        const text = reminderText(
            reminder({
                recipient: { kind: "sender", address: "ana@example.com" },
                origin: {
                    kind: "job",
                    job: "E-3",
                    asked: true,
                    email: {
                        account: "intern",
                        messageId: "<invoice-12@example.com>",
                        sender: "ana@example.com",
                        subject: "Invoice 12",
                        date: "2026-11-12T04:00:00.000Z",
                    },
                },
            }),
        );

        assert.match(text, /^Origin: job E-3, set because the sender asked$/m);
        assert.match(text, /^Email: "Invoice 12" from ana@example\.com on 2026-11-12 09:30$/m);
        assert.match(text, /^Message-ID: <invoice-12@example\.com>$/m);
        assert.match(text, /^Mail account: intern$/m);
    });

    it("says the agent decided when the sender didn't ask, and leaves out the parts the email lacks, AC-012.1", () => {
        const text = reminderText(
            reminder({
                origin: { kind: "job", job: "E-3", asked: false, email: { account: "intern" } },
            }),
        );

        assert.match(text, /^Origin: job E-3, set because the agent decided$/m);
        assert.ok(!/^(Email|Message-ID)/m.test(text), text);
        assert.match(text, /^Mail account: intern$/m);
    });

    it("shows a sent last outcome with both addresses, AC-012.1", () => {
        const text = reminderText(
            reminder({
                last: {
                    dueAt: "2026-11-13T03:30:00.000Z",
                    at: "2026-11-13T03:31:00.000Z",
                    to: "ana@example.com",
                    from: "intern@example.com",
                    outcome: "sent",
                },
            }),
        );

        assert.match(
            text,
            /^Last: sent for 2026-11-13 09:00 at 2026-11-13 09:01, to ana@example\.com from intern@example\.com$/m,
        );
    });

    it("shows a not sent last outcome with its reason, AC-012.1", () => {
        const text = reminderText(
            reminder({
                state: "not_sent",
                last: {
                    dueAt: "2026-11-13T03:30:00.000Z",
                    at: "2026-11-13T03:31:00.000Z",
                    to: "ana@example.com",
                    from: "intern@example.com",
                    outcome: "not_sent",
                    reason: "550 No such user",
                },
            }),
        );

        assert.match(
            text,
            /^Last: not sent for 2026-11-13 09:00 at 2026-11-13 09:01, to ana@example\.com from intern@example\.com - 550 No such user$/m,
        );
    });

    it("prints no Late, Last, Email or Message-ID line for a reminder with none, AC-012.1", () => {
        const text = reminderText(reminder());

        assert.ok(!/^(Late|Last|Email|Message-ID|Mail account)/m.test(text), text);
    });
});

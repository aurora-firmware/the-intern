/**
 * The pure rules of reminders: when one is due (S-011 REQ-002), who one goes to (REQ-005, REQ-006), when it repeats an
 * earlier one (REQ-006), and the email it sends (REQ-008).
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
    destinationOf,
    draftEmailReminder,
    draftReminder,
    dueTimeText,
    latestDueAt,
    nextDueAfter,
    type OriginalEmail,
    originKeyOf,
    type ReminderMailSettings,
    type ReminderRecipient,
    ReminderRefusal,
    type ReminderRequest,
    readDueTime,
    recipientOf,
    reminderEmail,
} from "../../src/reminders/reminder_model.ts";
import { localTimeText } from "../../src/time/due_times.ts";

const originalZone = process.env.TZ;

// Clocks change on 28 March 2027 (02:00 to 03:00) and on 31 October 2027 (03:00 back to 02:00).
beforeEach(() => {
    process.env.TZ = "Europe/Madrid";
});

afterEach(() => {
    if (originalZone === undefined) delete process.env.TZ;
    else process.env.TZ = originalZone;
});

const NOW = new Date("2026-11-12T10:00:00+01:00"); // A Thursday.

const refusalOf = (action: () => unknown): string => {
    try {
        action();
    } catch (error) {
        assert.ok(error instanceof ReminderRefusal, String(error));
        return error.message;
    }
    assert.fail("expected a refusal");
};

describe("when a reminder is due (AC-002.1)", () => {
    const dueOf = (when: Parameters<typeof readDueTime>[0], now = NOW) => localTimeText(readDueTime(when, now).dueAt);

    it("is 09:00 on a date with no time", () => {
        assert.equal(dueOf({ date: "2026-11-13" }), "2026-11-13T09:00:00.000+01:00");
    });

    it("is the time given on a date with a time", () => {
        assert.equal(dueOf({ date: "2026-11-12", time: "10:01" }), "2026-11-12T10:01:00.000+01:00");
    });

    it("is the next Monday at 09:00 for 0 9 * * 1", () => {
        assert.equal(dueOf({ cron: "0 9 * * 1" }), "2026-11-16T09:00:00.000+01:00");
    });

    it("is once, the first time, in an hour the clocks repeat, for a one-time and for a daily reminder", () => {
        const before = new Date("2027-10-30T12:00:00+02:00");
        assert.equal(dueOf({ date: "2027-10-31", time: "02:30" }, before), "2027-10-31T02:30:00.000+02:00");

        const daily = readDueTime({ cron: "30 2 * * *" }, before);
        assert.equal(localTimeText(daily.dueAt), "2027-10-31T02:30:00.000+02:00");
        const next = nextDueAfter(daily, daily.dueAt);
        assert.equal(next && localTimeText(next), "2027-11-01T02:30:00.000+01:00");
    });

    it("leaves a daily reminder out on the day its hour doesn't exist", () => {
        const before = new Date("2027-03-27T12:00:00+01:00");
        assert.equal(dueOf({ cron: "30 2 * * *" }, before), "2027-03-29T02:30:00.000+02:00");
    });

    it("ends a one-time reminder after its due time", () => {
        assert.equal(nextDueAfter(readDueTime({ date: "2026-11-13" }, NOW), new Date("2026-11-13T09:00+01:00")), null);
    });
});

describe("the latest due time that has passed (REQ-007)", () => {
    const monday = new Date("2026-11-09T09:00:00+01:00");
    const latest = (date: Parameters<typeof latestDueAt>[0], now: string) =>
        localTimeText(latestDueAt(date, monday, new Date(now)));

    it("is the last one a recurring reminder missed, also when it comes due this very minute", () => {
        const daily = { cron: "0 9 * * *" };
        assert.equal(latest(daily, "2026-11-12T12:00:00+01:00"), "2026-11-12T09:00:00.000+01:00");
        assert.equal(latest(daily, "2026-11-12T09:00:00+01:00"), "2026-11-12T09:00:00.000+01:00");
        assert.equal(latest(daily, "2026-11-12T08:59:59+01:00"), "2026-11-11T09:00:00.000+01:00");
    });

    it("is the one owed while no later one has passed", () => {
        assert.equal(latest({ cron: "0 9 * * 1" }, "2026-11-15T12:00:00+01:00"), localTimeText(monday));
    });

    it("is a one-time reminder's only due time, however long ago it was", () => {
        assert.equal(latest({ at: monday }, "2028-11-12T12:00:00+01:00"), localTimeText(monday));
    });
});

describe("dates a reminder refuses (AC-002.2)", () => {
    for (const [name, when, reason, now] of [
        ["yesterday", { date: "2026-11-11" }, /11 November 2026, 09:00 isn't later than now/],
        ["today with no time, after 09:00", { date: "2026-11-12" }, /12 November 2026, 09:00 isn't later than now/],
        ["this very minute", { date: "2026-11-12", time: "10:00" }, /isn't later than now/],
        [
            "a local time a clock change leaves out",
            { date: "2027-03-28", time: "02:30" },
            /02:30 doesn't exist on 2027-03-28, because the clocks change/,
        ],
        ["a date the calendar doesn't have", { date: "2027-02-30" }, /no date 2027-02-30/],
        ["a date in another form", { date: "13/11/2026" }, /YYYY-MM-DD/],
        ["a time that isn't one", { date: "2026-11-13", time: "24:00" }, /HH:MM/],
        ["every five minutes", { cron: "*/5 * * * *" }, /minute and hour fields must each be one number/],
        ["two hours a day", { cron: "0 9,17 * * *" }, /minute and hour fields must each be one number/],
        ["text that is no cron expression", { cron: "not cron" }, /five fields/],
        ["a day that never comes", { cron: "0 9 31 2 *" }, /never due/],
        ["no date at all", {}, /date or a cron expression/],
        ["a date and a cron expression", { date: "2026-11-13", cron: "0 9 * * 1" }, /not both/],
        ["a time beside a cron expression", { time: "10:00", cron: "0 9 * * 1" }, /time goes with a date/],
    ] as [string, Parameters<typeof readDueTime>[0], RegExp, Date?][]) {
        it(`refuses ${name}, with the reason`, () => {
            assert.match(
                refusalOf(() => readDueTime(when, now ?? NOW)),
                reason,
            );
        });
    }
});

const INTERN = { name: "intern", address: "intern@example.com", kind: "owned", canSend: true } as const;

const settingsWith = (changes: Partial<ReminderMailSettings> = {}): ReminderMailSettings => ({
    accounts: [INTERN],
    notice: { from: "intern", to: "ops@example.com" },
    allows: () => true,
    ...changes,
});

const request = (changes: Partial<ReminderRequest> = {}): ReminderRequest => ({
    text: "Renew the certificate.",
    date: "2026-11-13",
    ...changes,
});

describe("what setting a reminder in the front desk keeps and refuses (REQ-005, REQ-006)", () => {
    const draft = (changes: Partial<ReminderRequest>, settings = settingsWith()) =>
        draftReminder(request(changes), settings, NOW);

    it("keeps the address named, or the notice address's kind with no address", () => {
        assert.deepEqual(draft({ address: " ana@example.com " }).recipient, {
            kind: "address",
            address: "ana@example.com",
        });
        assert.deepEqual(draft({}).recipient, { kind: "notice" });
    });

    it("refuses an empty text", () => {
        assert.match(
            refusalOf(() => draft({ text: " \n " })),
            /text is empty/,
        );
    });

    it("names the missing setting when no account can send, or when the notice settings are missing", () => {
        const cantSend = { ...INTERN, canSend: false };
        const missing = { allows: () => true };
        assert.match(
            refusalOf(() => draft({}, { ...missing, accounts: [] })),
            /no mail account can send.*smtp_host/,
        );
        assert.match(
            refusalOf(() => draft({ address: "ana@example.com" }, { ...missing, accounts: [cantSend] })),
            /no mail account can send.*smtp_host/,
        );
        for (const address of [undefined, "ana@example.com"]) {
            const changes = address === undefined ? {} : { address };
            assert.match(
                refusalOf(() => draft(changes, { ...missing, accounts: [INTERN] })),
                /notice_from.*notice_to/,
            );
        }
    });

    it("refuses an address that isn't one email address, isn't allowed, or is an owned account's", () => {
        const settings = settingsWith({
            allows: (account, address) => account === "intern" && address.endsWith("@example.com"),
        });
        const refused = (address: string) => refusalOf(() => draft({ address }, settings));

        assert.match(refused("not an address"), /"not an address" isn't one email address/);
        assert.match(refused("ana@example.com, bo@example.com"), /isn't one email address/);
        assert.match(refused("bo@other.org"), /allowlist of the mail account intern doesn't allow bo@other.org/);
        assert.match(refused("Intern@Example.com"), /Intern@Example.com is the address of an owned mail account/);
    });

    it("allows the notice address whatever the allowlist holds (S-009 REQ-012)", () => {
        const settings = settingsWith({ allows: () => false });
        assert.equal(draft({ address: "Ops@Example.com" }, settings).recipient.address, "Ops@Example.com");
    });
});

describe("where a front desk reminder goes at its due time (REQ-005)", () => {
    const ana = { kind: "address", address: "ana@example.com" } as const;

    it("goes to the address named, or to the notice address, from the notice account", () => {
        const from = { account: "intern", from: "intern@example.com" };
        assert.deepEqual(destinationOf(ana, settingsWith()), { ...from, to: "ana@example.com" });
        assert.deepEqual(destinationOf({ kind: "notice" }, settingsWith()), { ...from, to: "ops@example.com" });
    });

    it("falls back to the notice address for one no longer allowed, or now an owned account's", () => {
        const owned = { ...INTERN, name: "ana", address: "Ana@Example.com" };
        for (const settings of [settingsWith({ allows: () => false }), settingsWith({ accounts: [INTERN, owned] })]) {
            assert.equal(destinationOf(ana, settings)?.to, "ops@example.com");
        }
    });

    it("has no destination while no account can send for it", () => {
        assert.equal(destinationOf(ana, { accounts: [INTERN], allows: () => true }), undefined);
    });
});

describe("the email of a front desk reminder (REQ-008)", () => {
    const dueAt = new Date("2026-11-13T09:00:00+01:00");

    it("has the subject 'Reminder: ' and the text's first line, and holds the text and the due time", () => {
        const text = "\nRenew the certificate.\r\nAsk Ana for the key.\n";

        assert.deepEqual(reminderEmail(text, dueAt), {
            subject: "Reminder: Renew the certificate.",
            text: "Renew the certificate.\r\nAsk Ana for the key.\n\nDue: Friday 13 November 2026, 09:00",
        });
    });

    it("writes a due time in local time with its weekday", () => {
        assert.equal(dueTimeText(new Date("2027-07-04T05:05:00Z")), "Sunday 4 July 2027, 07:05");
    });
});

const ANA = "ana@example.com";
const BOSS = { name: "boss", address: "boss@example.com", kind: "monitored", canSend: false } as const;
const SALES = { name: "sales", address: "sales@example.com", kind: "owned", canSend: true } as const;
const CANT_SEND = { ...SALES, canSend: false };

const original = (changes: Partial<OriginalEmail> = {}): OriginalEmail => ({
    account: { name: "sales", kind: "owned" },
    messageId: "<invoice@example.com>",
    references: [],
    sender: ANA,
    subject: "Invoice 12",
    date: "2026-11-12T08:30:00.000Z",
    isAutomatic: false,
    isReminderEmail: false,
    answersReminderEmail: false,
    ...changes,
});
const inMailbox = { account: { name: "boss", kind: "monitored", address: BOSS.address } } as const;
const withoutSender = (): OriginalEmail => {
    const { sender: _sender, ...rest } = original();
    return rest;
};

describe("who a reminder set from an email goes to, and from which account (AC-005.2)", () => {
    const TO_SENDER: ReminderRecipient = { kind: "sender", address: ANA, account: "sales" };
    const DECIDED: ReminderRecipient = { kind: "notice", account: "sales" };
    const TO_MAILBOX: ReminderRecipient = { kind: "mailbox", address: BOSS.address };
    const fromSales = { account: "sales", from: SALES.address };
    const fromNotice = { account: "intern", from: INTERN.address };
    const accounts = [INTERN, SALES, BOSS];
    /** Allows every address but for the account named. */
    const denying = (denied: string) => ({ allows: (account: string) => account !== denied });

    it("fixes the kind by the account and by who decided", () => {
        assert.deepEqual(recipientOf(original(), true), TO_SENDER);
        assert.deepEqual(recipientOf(original(), false), DECIDED);
        assert.deepEqual(recipientOf(original(inMailbox), true), TO_MAILBOX);
        assert.deepEqual(recipientOf(original(inMailbox), false), TO_MAILBOX);
        assert.deepEqual(recipientOf(withoutSender(), true), { kind: "sender", account: "sales" });
    });

    for (const [name, recipient, changes, expected] of [
        ["the sender, from the email's account", TO_SENDER, {}, { ...fromSales, to: ANA }],
        ["the notice address, from the email's account", DECIDED, {}, { ...fromSales, to: "ops@example.com" }],
        ["the mailbox, from the notice account", TO_MAILBOX, {}, { ...fromNotice, to: BOSS.address }],
        [
            "the sender from the notice account when the email's account has no SMTP host",
            TO_SENDER,
            { accounts: [INTERN, CANT_SEND] },
            { ...fromNotice, to: ANA },
        ],
        [
            "the notice address from the notice account when the email's account has no SMTP host",
            DECIDED,
            { accounts: [INTERN, CANT_SEND] },
            { ...fromNotice, to: "ops@example.com" },
        ],
        [
            "the sender from the notice account when the email's account is removed",
            TO_SENDER,
            { accounts: [INTERN] },
            { ...fromNotice, to: ANA },
        ],
        [
            "the notice address, still from the email's account, when that account doesn't allow the sender",
            TO_SENDER,
            denying("sales"),
            { ...fromSales, to: "ops@example.com" },
        ],
        [
            "the sender when only the notice account, which doesn't send it, doesn't allow them",
            TO_SENDER,
            denying("intern"),
            { ...fromSales, to: ANA },
        ],
        [
            "the notice address when the notice account sends it and doesn't allow the sender",
            TO_SENDER,
            { accounts: [INTERN], ...denying("intern") },
            { ...fromNotice, to: "ops@example.com" },
        ],
        [
            "the notice address when the notice account doesn't allow the mailbox",
            TO_MAILBOX,
            denying("intern"),
            { ...fromNotice, to: "ops@example.com" },
        ],
        [
            "the notice address, from the email's account, when the email names no sender",
            { kind: "sender", account: "sales" },
            {},
            { ...fromSales, to: "ops@example.com" },
        ],
        [
            "the notice address when the sender's address has become an owned account's",
            TO_SENDER,
            { accounts: [...accounts, { ...CANT_SEND, name: "ana", address: "Ana@Example.com" }] },
            { ...fromSales, to: "ops@example.com" },
        ],
        [
            "the notice address when the mailbox's address has become an owned account's",
            TO_MAILBOX,
            { accounts: [INTERN, { ...CANT_SEND, name: "boss", address: BOSS.address }] },
            { ...fromNotice, to: "ops@example.com" },
        ],
    ] as [string, ReminderRecipient, Partial<ReminderMailSettings>, unknown][]) {
        it(`goes to ${name}`, () => {
            assert.deepEqual(destinationOf(recipient, settingsWith({ accounts, ...changes })), expected);
        });
    }

    it("reaches the sender with no notice settings, and nobody when it would fall back to the notice address", () => {
        const settings = { accounts, allows: () => true };
        assert.deepEqual(destinationOf(TO_SENDER, settings), { ...fromSales, to: ANA });
        for (const recipient of [DECIDED, TO_MAILBOX, { kind: "sender", account: "sales" } as const]) {
            assert.equal(destinationOf(recipient, settings), undefined, recipient.kind);
        }
        assert.equal(destinationOf(TO_SENDER, { ...settings, accounts: [CANT_SEND] }), undefined);
    });
});

describe("a reminder a sender the trusted list doesn't name asked for (AC-005.4)", () => {
    const TO_SENDER: ReminderRecipient = { kind: "sender", address: ANA, account: "sales" };
    const fromSales = { account: "sales", from: SALES.address };
    const salesTrusting = (trusted: string[]) => settingsWith({ accounts: [INTERN, { ...SALES, trusted }] });

    it("goes to the notice address, still from the email's account, when the list doesn't name the sender", () => {
        assert.deepEqual(destinationOf(TO_SENDER, salesTrusting(["@other.org", "bo@example.com"])), {
            ...fromSales,
            to: "ops@example.com",
        });
    });

    it("goes to the sender the list names, by address or by domain, in any letter case", () => {
        for (const trusted of [["Ana@Example.com"], ["@EXAMPLE.com"]]) {
            assert.deepEqual(destinationOf(TO_SENDER, salesTrusting(trusted)), { ...fromSales, to: ANA });
        }
    });

    it("goes to the sender while the list is empty, or once the account is removed", () => {
        assert.equal(destinationOf(TO_SENDER, salesTrusting([]))?.to, ANA);
        assert.equal(destinationOf(TO_SENDER, settingsWith({ accounts: [INTERN] }))?.to, ANA);
    });

    it("reads only the list of the account the email came through", () => {
        const settings = settingsWith({ accounts: [{ ...INTERN, trusted: ["@other.org"] }, SALES] });
        assert.equal(destinationOf(TO_SENDER, settings)?.to, ANA);
    });

    it("keeps the sender's kind when it is set", () => {
        const draft = draftEmailReminder(
            { text: "Pay it.", date: "2026-11-13", isAsked: true },
            original(),
            salesTrusting(["@other.org"]),
            NOW,
        );
        assert.deepEqual(draft.recipient, TO_SENDER);
    });
});

describe("a reminder set from an email of a removed monitored account (AC-005.5)", () => {
    const gone = original({ account: { name: "support", kind: "monitored" } });
    const notices = { ...SALES, name: "notices", address: "notices@example.com" };
    const settings = settingsWith({ accounts: [INTERN, notices], notice: { from: "notices", to: "ops@example.com" } });
    const draft = (isAsked: boolean, using: ReminderMailSettings) =>
        draftEmailReminder({ text: "Pay it.", date: "2026-11-13", isAsked }, gone, using, NOW);

    it("goes to the notice address with no account, as asked and as decided", () => {
        assert.deepEqual(recipientOf(gone, true), { kind: "notice" });
        assert.deepEqual(recipientOf(gone, false), { kind: "notice" });
    });

    it("is sent to the notice address from the notice account", () => {
        for (const isAsked of [true, false]) {
            assert.deepEqual(destinationOf(draft(isAsked, settings).recipient, settings), {
                account: "notices",
                from: "notices@example.com",
                to: "ops@example.com",
            });
        }
    });

    it("is refused without the notice settings", () => {
        const { notice: _notice, ...noNotice } = settings;
        assert.match(
            refusalOf(() => draft(true, noNotice)),
            /notice_from.*notice_to/,
        );
    });
});

describe("what setting a reminder from an email refuses (REQ-006)", () => {
    const settings = settingsWith({ accounts: [INTERN, SALES, BOSS] });
    const draft = (email: OriginalEmail, isAsked: boolean, using = settings, text = "Pay it.") =>
        draftEmailReminder({ text, date: "2026-11-13", isAsked }, email, using, NOW);

    it("keeps the text, the date and the recipient otherwise", () => {
        const dueAt = new Date("2026-11-13T09:00:00+01:00");
        assert.deepEqual(draft(original(), true), {
            text: "Pay it.",
            date: { at: dueAt },
            dueAt,
            recipient: { kind: "sender", address: ANA, account: "sales" },
        });
    });

    it("refuses an empty text, and a date that has passed", () => {
        assert.match(
            refusalOf(() => draft(original(), true, settings, " \n")),
            /text is empty/,
        );
        assert.match(
            refusalOf(() =>
                draftEmailReminder({ text: "x", date: "2026-11-11", isAsked: true }, original(), settings, NOW),
            ),
            /isn't later than now/,
        );
    });

    it("refuses the address of an owned account, in any letter case, only when it is the recipient", () => {
        const fromOwned = original({ sender: "Intern@Example.com" });
        assert.match(
            refusalOf(() => draft(fromOwned, true)),
            /Intern@Example.com is the address of an owned mail account/,
        );
        assert.equal(draft(fromOwned, false).recipient.kind, "notice");
    });

    it("names the missing setting when no email can be sent for it", () => {
        const noNotice = { accounts: [INTERN, SALES], allows: () => true };
        assert.equal(draft(original(), true, noNotice).recipient.kind, "sender");
        assert.match(
            refusalOf(() => draft(original(), false, noNotice)),
            /notice_from.*notice_to/,
        );
        assert.match(
            refusalOf(() => draft(original(), true, { ...noNotice, accounts: [CANT_SEND] })),
            /no mail account can send.*smtp_host/,
        );
    });
});

describe("what setting a reminder from automatic mail refuses (REQ-015)", () => {
    const settings = settingsWith({ accounts: [INTERN, SALES, BOSS] });
    const draft = (email: OriginalEmail, isAsked: boolean) =>
        draftEmailReminder({ text: "Pay it.", date: "2026-11-13", isAsked }, email, settings, NOW);
    const AUTOMATIC = { isAutomatic: true };
    const REMINDER_REPLY = { ...AUTOMATIC, answersReminderEmail: true };

    it("refuses a reminder email, as asked and as decided, in a monitored mailbox too (AC-015.2)", () => {
        for (const email of [original({ isReminderEmail: true }), original({ ...inMailbox, isReminderEmail: true })]) {
            for (const isAsked of [true, false]) {
                assert.match(
                    refusalOf(() => draft(email, isAsked)),
                    /reminder email.*no reminder is set from it/,
                );
            }
        }
    });

    it("refuses an automatic reply to a reminder email, as asked and as decided (AC-015.1)", () => {
        for (const isAsked of [true, false]) {
            assert.match(
                refusalOf(() => draft(original(REMINDER_REPLY), isAsked)),
                /automatic reply to a reminder email.*no reminder is set from it/,
            );
        }
    });

    it("refuses other automatic mail as asked, and sets the reminder for the notice address as decided (AC-015.2)", () => {
        const email = original({ ...AUTOMATIC, sender: "billing@supplier.example" });
        assert.match(
            refusalOf(() => draft(email, true)),
            /automatic email.*sender didn't ask/,
        );
        assert.deepEqual(draft(email, false).recipient, { kind: "notice", account: "sales" });
    });

    it("treats a person's reply to a reminder email as ordinary mail (REQ-015)", () => {
        const reply = original({ answersReminderEmail: true });
        assert.deepEqual(draft(reply, true).recipient, { kind: "sender", address: ANA, account: "sales" });
        assert.equal(draft(reply, false).recipient.kind, "notice");
    });

    it("does not refuse ordinary mail for the facts it lacks (REQ-015)", () => {
        assert.equal(draft(original(), true).recipient.kind, "sender");
        assert.equal(draft(original(AUTOMATIC), false).recipient.kind, "notice");
    });
});

describe("the identity of an original email, for the repeat rule (REQ-006)", () => {
    const withoutId = (changes: Partial<OriginalEmail> = {}): OriginalEmail => {
        const { messageId: _messageId, ...rest } = original(changes);
        return rest;
    };

    it("is its account and Message-ID, whatever else differs", () => {
        const key = originKeyOf(original());
        assert.equal(originKeyOf(original({ sender: "bo@example.com", subject: "Other" })), key);
        assert.notEqual(originKeyOf(original({ messageId: "<other@example.com>" })), key);
        assert.notEqual(originKeyOf(original({ account: { name: "intern", kind: "owned" } })), key);
    });

    it("is its account, sender, subject and date when it has no Message-ID", () => {
        const key = originKeyOf(withoutId());
        assert.equal(originKeyOf(withoutId()), key);
        for (const changes of [
            { account: { name: "intern", kind: "owned" } },
            { sender: "bo@example.com" },
            { subject: "Other" },
            { date: "2026-11-12T08:31:00.000Z" },
        ] as Partial<OriginalEmail>[]) {
            assert.notEqual(originKeyOf(withoutId(changes)), key, JSON.stringify(changes));
        }
    });
});

describe("the email of a reminder set from an email (REQ-008)", () => {
    const dueAt = new Date("2026-11-13T09:00:00+01:00");
    const about = "Original email:\nSubject: Invoice 12\nFrom: ana@example.com\nDate: Thursday 12 November 2026, 09:30";
    const text = `Pay it.\n\nDue: Friday 13 November 2026, 09:00\n\n${about}`;

    it("replies in the original email's thread, with its subject, when it goes to its sender", () => {
        const email = original({ references: ["<older@example.com>"] });
        assert.deepEqual(reminderEmail("Pay it.", dueAt, { email, isReply: true }), {
            subject: "Invoice 12",
            text,
            inReplyTo: "<invoice@example.com>",
            references: ["<older@example.com>", "<invoice@example.com>"],
        });
    });

    it("starts a thread of its own when it goes to someone else", () => {
        assert.deepEqual(reminderEmail("Pay it.", dueAt, { email: original(), isReply: false }), {
            subject: "Reminder: Pay it.",
            text,
        });
    });

    it("keeps the subject and names no earlier email when the original has no Message-ID", () => {
        const { messageId: _messageId, ...email } = original({ references: ["<older@example.com>"] });
        assert.deepEqual(reminderEmail("Pay it.", dueAt, { email, isReply: true }), { subject: "Invoice 12", text });
    });

    it("leaves out each part the original email lacks", () => {
        const lines = (email: Parameters<typeof reminderEmail>[2] & object) =>
            reminderEmail("Pay it.", dueAt, email).text.split("\n").slice(4);
        assert.deepEqual(lines({ email: { subject: "Invoice 12" }, isReply: false }), [
            "Original email:",
            "Subject: Invoice 12",
        ]);
        assert.deepEqual(lines({ email: {}, isReply: false }), []);
        assert.deepEqual(reminderEmail("Pay it.", dueAt, { email: {}, isReply: true }).subject, "Reminder: Pay it.");
    });

    it("shows a date it can't read as the email wrote it", () => {
        const { text: shown } = reminderEmail("Pay it.", dueAt, { email: { date: "yesterday" }, isReply: false });
        assert.match(shown, /\nDate: yesterday$/);
    });
});

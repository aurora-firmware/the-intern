/**
 * The pure rules of reminders: when one is due (S-011 REQ-002), who a front desk reminder goes to (REQ-005, REQ-006),
 * and the email it sends (REQ-008).
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
    destinationOf,
    draftReminder,
    dueTimeText,
    latestDueAt,
    nextDueAfter,
    type ReminderMailSettings,
    ReminderRefusal,
    type ReminderRequest,
    readDueTime,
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

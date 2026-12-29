/**
 * The decision logic of the Reminders page and of the Front desk's reminders card (S-011 REQ-013, REQ-014): which feed
 * deltas make them read again, how many reminders the next read asks for, and the words each reminder is shown in.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    countsText,
    dueOnCardText,
    firstLine,
    kindText,
    lastOutcomeText,
    limitToRead,
    nextDueText,
    originOf,
    PAGE_SIZE,
    type ReminderItem,
    reasonText,
    recipientText,
    shouldReadReminders,
    stateText,
} from "../../web/ui/model/reminders.ts";
import { timeText } from "../../web/ui/model/time_text.ts";

const NOW = new Date("2026-11-13T09:00:00.000Z");
const DUE = "2026-11-13T09:00:00.000Z";
const NEXT = "2026-11-14T09:00:00.000Z";

const reminder = (extra: Partial<ReminderItem> = {}): ReminderItem => ({
    number: 1,
    text: "Renew the certificate.",
    at: NEXT,
    recipient: { kind: "mailbox", address: "ops@example.com" },
    origin: { kind: "front_desk", wayIn: "web interface" },
    state: "waiting",
    nextDueAt: NEXT,
    createdAt: DUE,
    ...extra,
});

describe("which deltas make the reminders read again (S-011 AC-013.1)", () => {
    it("a reminder's change does, and so does no other delta", () => {
        assert.equal(shouldReadReminders({ type: "reminder_changed" }), true);
        for (const type of ["job_created", "settings_changed", "schedule_fire_skipped", "job_done"]) {
            assert.equal(shouldReadReminders({ type }), false, type);
        }
    });
});

describe("how many reminders the next read asks for (S-011 AC-013.1, REQ-014 more on request)", () => {
    it("asks for one page at first and for every reminder already shown after more were loaded", () => {
        assert.equal(limitToRead(0), PAGE_SIZE);
        assert.equal(limitToRead(PAGE_SIZE), PAGE_SIZE);
        assert.equal(limitToRead(PAGE_SIZE * 2), PAGE_SIZE * 2);
    });

    it("never asks for more than the service allows", () => {
        assert.equal(limitToRead(10_000), 500);
    });
});

describe("the counts the card and the page say (S-011 AC-013.1)", () => {
    it("names each count that is not 0, and nothing when both are", () => {
        assert.deepEqual(countsText({ late: 2, notSent: 1 }), ["2 late", "1 not sent in the last 7 days"]);
        assert.deepEqual(countsText({ late: 0, notSent: 3 }), ["3 not sent in the last 7 days"]);
        assert.deepEqual(countsText({ late: 1, notSent: 0 }), ["1 late"]);
        assert.deepEqual(countsText({ late: 0, notSent: 0 }), []);
    });
});

describe("the words of a reminder (S-011 AC-014.1)", () => {
    it("shows the first line of the text that holds something", () => {
        assert.equal(firstLine("\nRenew it.\nAsk Ana."), "Renew it.");
        assert.equal(firstLine("   "), "");
    });

    it("says whether it is one-time or recurring", () => {
        assert.equal(kindText(reminder()), "One-time");
        assert.equal(kindText(reminder({ at: undefined, cron: "0 9 * * *" })), "Recurring, 0 9 * * *");
    });

    it("says where it goes, and that no address can be used when none can", () => {
        assert.equal(recipientText(reminder()), "ops@example.com");
        assert.equal(recipientText(reminder({ recipient: { kind: "sender" } })), "No address can be used");
    });

    it("says the state, late while it is", () => {
        assert.equal(stateText(reminder()), "Waiting");
        assert.equal(stateText(reminder({ late: { dueAt: DUE } })), "Waiting, late");
        assert.equal(stateText(reminder({ state: "sent" })), "Sent");
        assert.equal(stateText(reminder({ state: "not_sent" })), "Not sent");
        assert.equal(stateText(reminder({ state: "cancelled" })), "Cancelled");
    });

    it("says the next due time, or that there is none once it ended or while a one-time one is late", () => {
        assert.equal(nextDueText(reminder(), NOW), timeText(NEXT, NOW));
        assert.equal(nextDueText(reminder({ nextDueAt: undefined, state: "sent" }), NOW), "None");
    });

    it("says on the card when a reminder is due, and that a late one is late since its owed due time (REQ-013)", () => {
        assert.equal(dueOnCardText(reminder(), NOW), timeText(NEXT, NOW));
        assert.equal(
            dueOnCardText(reminder({ late: { dueAt: DUE }, nextDueAt: NEXT }), NOW),
            `Late since ${timeText(DUE, NOW)}`,
        );
    });

    it("gives the late reason, or the late time alone when no look has found one", () => {
        assert.equal(reasonText(reminder(), NOW), undefined);
        assert.equal(reasonText(reminder({ late: { dueAt: DUE } }), NOW), `Late since ${timeText(DUE, NOW)}`);
        assert.equal(
            reasonText(reminder({ late: { dueAt: DUE, reason: "The server is down." } }), NOW),
            `Late since ${timeText(DUE, NOW)}: The server is down.`,
        );
    });

    it("gives the reason a reminder was not sent", () => {
        const last = { dueAt: DUE, at: DUE, outcome: "not_sent", to: "a@example.com", from: "b@example.com" } as const;
        assert.equal(
            reasonText(reminder({ state: "not_sent", last: { ...last, reason: "550 No such user" } }), NOW),
            "550 No such user",
        );
    });

    it("says the last outcome with where it went, or that there is none yet", () => {
        assert.equal(lastOutcomeText(reminder(), NOW), "None yet");
        const last = { dueAt: DUE, at: DUE, to: "a@example.com", from: "b@example.com" };
        assert.equal(
            lastOutcomeText(reminder({ last: { ...last, outcome: "sent" } }), NOW),
            `Sent for ${timeText(DUE, NOW)} to a@example.com from b@example.com`,
        );
        assert.equal(
            lastOutcomeText(reminder({ last: { ...last, outcome: "not_sent", reason: "no" } }), NOW),
            `Not sent for ${timeText(DUE, NOW)} to a@example.com from b@example.com`,
        );
    });
});

describe("where a reminder was set (S-011 AC-014.1)", () => {
    it("names the front desk and the way in, with no job to link", () => {
        assert.deepEqual(originOf(reminder(), NOW), { text: "Front desk, by web interface" });
    });

    it("links the job and names the email's subject, sender and date, and who decided", () => {
        const origin = {
            kind: "job",
            job: "E-1",
            asked: true,
            email: { account: "intern", subject: "Invoice 12", sender: "Ana <ana@example.com>", date: DUE },
        } as const;
        assert.deepEqual(originOf(reminder({ origin }), NOW), {
            job: "E-1",
            text:
                'Set because the sender asked, in the email "Invoice 12" from Ana <ana@example.com> ' +
                `on ${timeText(DUE, NOW)}`,
        });
        assert.match(
            originOf(reminder({ origin: { ...origin, asked: false } }), NOW).text,
            /^Set because the agent decided/,
        );
    });

    it("leaves out a part of the email that is missing", () => {
        const origin = { kind: "job", job: "E-2", asked: false, email: { account: "intern" } } as const;
        assert.deepEqual(originOf(reminder({ origin }), NOW), { job: "E-2", text: "Set because the agent decided" });
    });
});

/**
 * Changing and cancelling reminders (S-011 REQ-010, REQ-019; S-002 REQ-012): through the front desk's tools and
 * through `reminders.cancel`, on the fake model against the fake mail server under the test clock.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ReminderView } from "../../src/reminders/reminder_feed.ts";
import type { ReminderMail } from "../../src/reminders/reminders_component.ts";
import { ServiceError } from "../../src/service/operations.ts";
import {
    type CallResult,
    internToml,
    NOTICE_TOML,
    type ReminderRig,
    type ReminderRigOptions,
    type ScriptedCall,
    startReminderRig,
} from "../support/reminder_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const WAIT_MS = scaled(20_000);
const ANA = "ana@example.com";
/** A local time in November 2026, whose 13th is a Friday. */
const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute);
const iso = (day: number, hour: number, minute = 0) => at(day, hour, minute).toISOString();

const scenario = (name: string, run: () => Promise<void>) => it(name, { timeout: TEST_TIMEOUT_MS }, run);

const set = (args: Record<string, unknown>): ScriptedCall => ({
    name: "set_reminder",
    arguments: { text: "Renew the certificate.", ...args },
});
const change = (number: number, args: Record<string, unknown>, id?: string): ScriptedCall => ({
    name: "change_reminder",
    arguments: { number, ...args },
    ...(id !== undefined && { id }),
});
const cancel = (number: number, id?: string): ScriptedCall => ({
    name: "cancel_reminder",
    arguments: { number },
    ...(id !== undefined && { id }),
});

const answerOf = (result: CallResult | undefined) => {
    assert.equal(result?.isError, false, result?.text);
    return JSON.parse(result?.text as string);
};

async function startReady(clockStart: Date, options: Partial<ReminderRigOptions> = {}): Promise<ReminderRig> {
    const rig = await startReminderRig({ clockStart, ...options });
    await rig.untilStatus("intern", "ready");
    return rig;
}

/** Settles once Email has written the row of the one email being sent. */
const untilSendBegins = (rig: ReminderRig) =>
    until(
        "the send to begin",
        async () => (await rig.ctx.jobStore.read((tx) => tx.all("SELECT key FROM intern_mail_outbox"))).length === 1,
        { timeoutMs: WAIT_MS },
    );

/** A server that can't be reached while `isDown()`: the send waits, and its reminder turns late. */
const downWhile =
    (isDown: () => boolean) =>
    (mail: ReminderMail): Partial<ReminderMail> => ({
        send: async (email) => (isDown() ? { kind: "waiting", reason: "The server is down." } : mail.send(email)),
    });

/** What a cancel answered, by whichever way it was made. */
type Cancelled = { state: string } | { refused: string; code?: string };

type CancelWay = { name: string; cancel(rig: ReminderRig, number: number): Promise<Cancelled> };

const CANCEL_WAYS: readonly CancelWay[] = [
    {
        name: "reminders.cancel",
        async cancel(rig, number) {
            try {
                return { state: ((await rig.invoke("reminders.cancel", { number })) as ReminderView).state };
            } catch (error) {
                assert.ok(error instanceof ServiceError, String(error));
                return { refused: error.message, code: error.code };
            }
        },
    },
    {
        name: "the front desk's cancel tool",
        async cancel(rig, number) {
            const [result] = await rig.ask(cancel(number));
            return result?.isError ? { refused: result.text } : { state: answerOf(result).state };
        },
    },
];

describe("changing a waiting reminder in the front desk (AC-010.1)", () => {
    scenario("sends it once, on the new date, with the new text and to the new address", async () => {
        const rig = await startReady(at(12, 10));
        await rig.ask(set({ text: "Old text.", date: "2026-11-13" }));

        const [result] = await rig.ask(
            change(1, { text: "New text.", date: "2026-11-14", time: "10:30", address: ANA }),
        );

        assert.deepEqual(answerOf(result), {
            number: 1,
            address: ANA,
            nextDue: "Saturday 14 November 2026, 10:30",
        });
        await rig.moveClock(at(13, 9));
        await rig.moveClock(at(13, 9, 1));
        assert.deepEqual(rig.server.received(), [], "nothing goes out on the old date");
        await rig.moveClock(at(14, 10, 30));
        await rig.moveClock(at(14, 10, 31));
        const emails = await rig.emails();
        assert.deepEqual(
            emails.map(({ recipients, subject }) => [recipients, subject]),
            [[[ANA], "Reminder: New text."]],
        );
        assert.match(emails[0]?.text ?? "", /^New text\./);
        assert.equal((await rig.reminder(1)).state, "sent");
    });

    scenario("refuses the change of a reminder that is sent, naming its state", async () => {
        const rig = await startReady(at(13, 8, 59));
        await rig.ask(set({ date: "2026-11-13" }));
        await rig.moveClock(at(13, 9));
        const sent = await rig.reminder(1);
        assert.equal(sent.state, "sent");

        const [result] = await rig.ask(change(1, { date: "2026-11-20" }));

        assert.equal(result?.isError, true);
        assert.match(result?.text ?? "", /^change_reminder was refused: Reminder 1 is sent/);
        assert.deepEqual(await rig.reminder(1), sent);
    });

    scenario("refuses a change that breaks a rule of setting one, and changes nothing", async () => {
        const rig = await startReady(at(12, 10), {
            configToml: (server) => `${NOTICE_TOML}${internToml(server, { allow: ["@example.com"] })}`,
        });
        await rig.ask(set({ date: "2026-11-13" }), set({ date: "2026-11-14" }));
        await rig.ask(cancel(2));
        const before = await rig.listed();

        const results = await rig.ask(
            change(1, { text: "  " }),
            change(1, { date: "2026-11-10" }),
            change(1, { address: "bo@other.org" }),
            change(1, { cron: "0 9 * * 1", date: "2026-11-20" }),
            change(1, {}),
            change(99, { text: "Nobody's." }),
            change(2, { text: "Too late." }),
        );

        const reasons = [
            /text is empty/,
            /isn't later than now/,
            /allowlist/,
            /not both/,
            /Name what to change/,
            /There is no reminder 99/,
            /Reminder 2 is cancelled/,
        ];
        assert.equal(results.length, reasons.length);
        for (const [index, reason] of reasons.entries()) {
            assert.equal(results[index]?.isError, true, results[index]?.text);
            assert.match(results[index]?.text ?? "", reason);
        }
        assert.deepEqual(await rig.listed(), before);
    });
});

describe("changing the due time of a late reminder (AC-010.1, REQ-010)", () => {
    scenario("drops the email it still owes, and a change of its text leaves it owed", async () => {
        let isDown = true;
        const rig = await startReady(at(13, 8, 59), { wrapMail: downWhile(() => isDown) });
        await rig.ask(set({ text: "Moved.", date: "2026-11-13" }), set({ text: "Kept.", date: "2026-11-13" }));
        await rig.moveClock(at(13, 9));
        assert.equal((await rig.reminder(1)).late?.dueAt, iso(13, 9));
        assert.equal((await rig.reminder(2)).late?.dueAt, iso(13, 9));

        await rig.ask(change(1, { date: "2026-11-15" }), change(2, { text: "Kept, and reworded." }));

        const [moved, kept] = [await rig.reminder(1), await rig.reminder(2)];
        assert.deepEqual([moved.late, moved.nextDueAt], [undefined, iso(15, 9)]);
        assert.equal(kept.late?.dueAt, iso(13, 9));
        isDown = false;
        await rig.moveClock(at(13, 9, 1));
        assert.deepEqual(
            (await rig.emails()).map(({ subject }) => subject),
            ["Reminder: Kept, and reworded."],
        );
        assert.equal((await rig.reminder(1)).state, "waiting");
        await rig.moveClock(at(15, 9));
        assert.deepEqual(
            (await rig.emails()).map(({ subject }) => subject),
            ["Reminder: Kept, and reworded.", "Reminder: Moved."],
        );
    });
});

for (const way of CANCEL_WAYS) {
    describe(`cancelling through ${way.name} (AC-010.2)`, () => {
        scenario("cancels a waiting, a recurring and a late reminder, and nothing is sent for them", async () => {
            let isDown = true;
            const rig = await startReady(at(13, 8, 59), { wrapMail: downWhile(() => isDown) });
            await rig.ask(
                set({ text: "Late one.", date: "2026-11-13" }),
                set({ text: "Waiting one.", date: "2026-11-13", time: "10:00" }),
                set({ text: "Recurring one.", cron: "0 12 * * *" }),
            );
            await rig.moveClock(at(13, 9));
            assert.ok((await rig.reminder(1)).late, "the first is late");

            for (const number of [1, 2, 3]) assert.deepEqual(await way.cancel(rig, number), { state: "cancelled" });
            const again = await way.cancel(rig, 2);

            assert.ok("refused" in again, "a second cancel is refused");
            assert.match(again.refused, /Reminder 2 is cancelled/);
            if (way.name === "reminders.cancel") assert.equal(again.code, "conflict");
            isDown = false;
            for (const time of [at(13, 10), at(13, 12), at(14, 9), at(14, 12)]) await rig.moveClock(time);
            assert.deepEqual(rig.server.received(), []);
            for (const reminder of await rig.listed()) {
                assert.deepEqual(
                    [reminder.state, reminder.late, reminder.nextDueAt],
                    ["cancelled", undefined, undefined],
                );
            }
        });

        scenario("refuses a reminder that is sent or not sent, and one that doesn't exist", async () => {
            const rig = await startReady(at(13, 8, 59));
            rig.server.refuseRecipient(ANA, "550 5.1.1 No such user");
            await rig.ask(set({ date: "2026-11-13" }), set({ date: "2026-11-13", address: ANA }));
            await rig.moveClock(at(13, 9));
            assert.equal((await rig.reminder(2)).state, "not_sent");

            const sent = await way.cancel(rig, 1);
            const notSent = await way.cancel(rig, 2);
            const missing = await way.cancel(rig, 99);

            assert.ok("refused" in sent && "refused" in notSent && "refused" in missing);
            assert.match(sent.refused, /Reminder 1 is sent/);
            assert.match(notSent.refused, /Reminder 2 is not sent, and only a waiting reminder/);
            assert.match(missing.refused, /There is no reminder 99/);
            if (way.name === "reminders.cancel") assert.deepEqual([sent.code, missing.code], ["conflict", "not_found"]);
            assert.equal((await rig.reminder(1)).state, "sent");
        });
    });
}

describe("a reminder whose email is being sent (AC-010.2, REQ-010)", () => {
    scenario("refuses the change and the cancel of a one-time reminder, and the email goes out as it was", async () => {
        const rig = await startReady(at(13, 8, 59));
        await rig.ask(set({ text: "As it was.", date: "2026-11-13" }));
        rig.server.pause();
        const look = rig.moveClock(at(13, 9));
        await untilSendBegins(rig);

        const [changed, cancelledByTool] = await rig.ask(change(1, { text: "Too late." }), cancel(1));
        const cancelledByOperation = await CANCEL_WAYS[0]?.cancel(rig, 1);

        for (const result of [changed, cancelledByTool]) {
            assert.equal(result?.isError, true, result?.text);
            assert.match(result?.text ?? "", /Reminder 1 is waiting, and its email is being sent/);
        }
        assert.deepEqual(cancelledByOperation, {
            refused: "Reminder 1 is waiting, and its email is being sent.",
            code: "conflict",
        });
        rig.server.resume();
        await look;
        assert.equal((await rig.reminder(1)).state, "sent");
        assert.deepEqual(
            (await rig.emails()).map(({ subject }) => subject),
            ["Reminder: As it was."],
        );
    });

    scenario(
        "lets a recurring reminder's email go out as it was and applies a change of text from the next due time",
        async () => {
            const rig = await startReady(at(13, 8, 59));
            await rig.ask(set({ text: "Daily as it was.", cron: "0 9 * * *" }));
            rig.server.pause();
            const look = rig.moveClock(at(13, 9));
            await untilSendBegins(rig);

            const [result] = await rig.ask(change(1, { text: "Daily reworded." }));
            rig.server.resume();
            await look;

            assert.equal(result?.isError, false, result?.text);
            const sent = await rig.reminder(1);
            assert.deepEqual(
                [sent.state, sent.text, sent.nextDueAt, sent.last?.outcome, sent.last?.dueAt],
                ["waiting", "Daily reworded.", iso(14, 9), "sent", iso(13, 9)],
            );
            await rig.moveClock(at(14, 9));
            assert.deepEqual(
                (await rig.emails()).map(({ subject }) => subject),
                ["Reminder: Daily as it was.", "Reminder: Daily reworded."],
            );
        },
    );

    scenario("keeps the new date of a recurring reminder changed during the send", async () => {
        const rig = await startReady(at(13, 8, 59));
        await rig.ask(set({ cron: "0 9 * * *" }));
        rig.server.pause();
        const look = rig.moveClock(at(13, 9));
        await untilSendBegins(rig);

        const [result] = await rig.ask(change(1, { date: "2026-11-16", time: "10:00" }));
        rig.server.resume();
        await look;

        assert.equal(result?.isError, false, result?.text);
        const sent = await rig.reminder(1);
        assert.deepEqual(
            [sent.state, sent.cron, sent.at, sent.nextDueAt, sent.last?.outcome, sent.last?.dueAt],
            ["waiting", undefined, iso(16, 10), iso(16, 10), "sent", iso(13, 9)],
        );
        assert.equal(rig.server.received().length, 1);
        await rig.moveClock(at(16, 10));
        assert.equal(rig.server.received().length, 2);
        assert.equal((await rig.reminder(1)).state, "sent");
    });

    for (const [name, interfere] of [
        ["a change of its date", (rig: ReminderRig) => rig.ask(change(1, { date: "2026-11-16" }))],
        ["a cancel", (rig: ReminderRig) => rig.ask(cancel(1))],
    ] as const) {
        scenario(`drops the wait of a send that has to wait when ${name} came meanwhile`, async () => {
            const sending = Promise.withResolvers<void>();
            const released = Promise.withResolvers<void>();
            const rig = await startReady(at(13, 8, 59), {
                wrapMail: () => ({
                    send: async () => {
                        sending.resolve();
                        await released.promise;
                        return { kind: "waiting", reason: "The server is down." };
                    },
                }),
            });
            await rig.ask(set({ cron: "0 9 * * *" }));
            const look = rig.moveClock(at(13, 9));
            await sending.promise;

            const [result] = await interfere(rig);
            released.resolve();
            await look;

            assert.equal(result?.isError, false, result?.text);
            const after = await rig.reminder(1);
            assert.equal(after.late, undefined);
            assert.equal(((await rig.invoke("reminders.list")) as { late: number }).late, 0);
        });
    }

    scenario("sends nothing of a recurring reminder after the email it was cancelled during", async () => {
        const rig = await startReady(at(13, 8, 59));
        await rig.ask(set({ cron: "0 9 * * *" }));
        rig.server.pause();
        const look = rig.moveClock(at(13, 9));
        await untilSendBegins(rig);

        assert.deepEqual(await CANCEL_WAYS[0]?.cancel(rig, 1), { state: "cancelled" });
        rig.server.resume();
        await look;

        const ended = await rig.reminder(1);
        assert.deepEqual(
            [ended.state, ended.nextDueAt, ended.late, ended.last?.outcome],
            ["cancelled", undefined, undefined, "sent"],
        );
        await rig.moveClock(at(14, 9));
        await rig.moveClock(at(15, 9));
        assert.equal(rig.server.received().length, 1);
    });
});

describe("a look that has reminders waiting for their turn (REQ-010)", () => {
    scenario(
        "starts no email of one that was cancelled or put off meanwhile, and sends a change made meanwhile",
        async () => {
            const rig = await startReady(at(13, 8, 59));
            await rig.ask(
                set({ text: "First.", date: "2026-11-13" }),
                set({ text: "Cancelled meanwhile.", date: "2026-11-13", address: ANA }),
                set({ text: "Changed meanwhile.", date: "2026-11-13" }),
                set({ text: "Put off meanwhile.", date: "2026-11-13" }),
            );
            rig.server.pause();
            const look = rig.moveClock(at(13, 9));
            await untilSendBegins(rig);

            assert.deepEqual(await CANCEL_WAYS[0]?.cancel(rig, 2), { state: "cancelled" });
            const [result, putOff] = await rig.ask(
                change(3, { text: "Changed, and then sent." }),
                change(4, { date: "2026-11-16" }),
            );
            rig.server.resume();
            await look;

            assert.equal(result?.isError, false, result?.text);
            assert.equal(putOff?.isError, false, putOff?.text);
            assert.deepEqual(
                (await rig.emails()).map(({ subject }) => subject),
                ["Reminder: First.", "Reminder: Changed, and then sent."],
            );
            assert.doesNotMatch(rig.logs(), /a reminder could not be sent/);
        },
    );

    // Both moments read the mail settings inside the serial section, before their first write. A cancel that starts
    // there meets them half way, and without the section would write while they still go on from the row they read.
    for (const { moment, read, outcome, state, sent } of [
        {
            moment: "takes a cancel that meets the look, which then sends nothing",
            read: 1,
            outcome: { state: "cancelled" },
            state: "cancelled",
            sent: 0,
        },
        {
            moment: "refuses a cancel that meets the claim of its send, which leaves no email after a cancel",
            read: 2,
            outcome: { refused: "Reminder 1 is waiting, and its email is being sent.", code: "conflict" },
            state: "sent",
            sent: 1,
        },
    ]) {
        scenario(moment, async () => {
            let reads = Number.POSITIVE_INFINITY;
            let cancelling: Promise<Cancelled> | undefined;
            const rig: ReminderRig = await startReady(at(13, 8, 59), {
                wrapMail: (mail) => ({
                    settings: () => {
                        reads -= 1;
                        if (reads === 0) cancelling = CANCEL_WAYS[0]?.cancel(rig, 1);
                        return mail.settings();
                    },
                }),
            });
            await rig.ask(set({ date: "2026-11-13" }));
            reads = read;

            await rig.moveClock(at(13, 9));

            assert.deepEqual(await cancelling, outcome);
            assert.equal((await rig.reminder(1)).state, state);
            assert.equal(rig.server.received().length, sent);
        });
    }
});

describe("a change or a cancel tool call that is repeated with its tool call id (AC-019.1)", () => {
    scenario("acts once and returns the first call's result", async () => {
        const rig = await startReady(at(12, 10));
        await rig.ask(set({ text: "First text.", date: "2026-11-13" }), set({ text: "Other.", date: "2026-11-14" }));

        const [first, repeated, cancelled, cancelledAgain] = await rig.ask(
            change(1, { text: "Second text." }, "change-call"),
            change(1, { text: "Third text." }, "change-call"),
            cancel(2, "cancel-call"),
            cancel(2, "cancel-call"),
        );

        assert.equal(first?.isError, false, first?.text);
        assert.deepEqual(repeated, first);
        assert.deepEqual(cancelledAgain, cancelled);
        assert.equal(cancelled?.isError, false, cancelled?.text);
        assert.deepEqual(
            (await rig.listed()).map(({ number, text, state }) => [number, text, state]),
            [
                [1, "Second text.", "waiting"],
                [2, "Other.", "cancelled"],
            ],
        );
    });

    scenario("returns the refusal of the first call, and not a change that would work now", async () => {
        const rig = await startReady(at(12, 10));
        await rig.ask(set({ text: "First.", date: "2026-11-13" }));

        const [first] = await rig.ask(change(2, { text: "Changed." }, "refused-call"));
        await rig.ask(set({ text: "Second.", date: "2026-11-14" }));
        // The same call id again, when reminder 2 exists: a refusal stays the answer to that call.
        const [repeated] = await rig.ask(change(2, { text: "Changed." }, "refused-call"));

        assert.equal(first?.isError, true);
        assert.match(first?.text ?? "", /There is no reminder 2/);
        assert.deepEqual(repeated, first);
        assert.equal((await rig.reminder(2)).text, "Second.");
    });
});

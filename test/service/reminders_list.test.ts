/**
 * Reading reminders (S-011 REQ-011): `reminders.list` and the front desk's `list_reminders`, with the order, the pages
 * and the two counts, and the `reminder_changed` delta of each change. On the fake model against the fake mail server
 * under the test clock.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ReminderView } from "../../src/reminders/reminder_feed.ts";
import type { ReminderMail } from "../../src/reminders/reminders_component.ts";
import { ServiceError } from "../../src/service/operations.ts";
import {
    type CallResult,
    type ReminderRig,
    type ReminderRigOptions,
    type ScriptedCall,
    startReminderRig,
} from "../support/reminder_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until, within } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const WAIT_MS = scaled(20_000);
const REFUSED = "ana@example.com";
const DOWN = "down@example.com";
const NO_SUCH_USER = "550 5.1.1 No such user";
/** A local time in November 2026, whose 13th is a Friday. */
const at = (day: number, hour: number, minute = 0, second = 0) => new Date(2026, 10, day, hour, minute, second);
const iso = (day: number, hour: number, minute = 0) => at(day, hour, minute).toISOString();

const scenario = (name: string, run: () => Promise<void>) => it(name, { timeout: TEST_TIMEOUT_MS }, run);

const set = (args: Record<string, unknown>): ScriptedCall => ({
    name: "set_reminder",
    arguments: { text: "Renew the certificate.", ...args },
});

type Listed = { reminders: ReminderView[]; cursor?: string; late: number; notSent: number };

const answerOf = (result: CallResult | undefined) => {
    assert.equal(result?.isError, false, result?.text);
    return JSON.parse(result?.text as string);
};

async function startReady(clockStart: Date, options: Partial<ReminderRigOptions> = {}): Promise<ReminderRig> {
    const rig = await startReminderRig({ clockStart, ...options });
    await rig.untilStatus("intern", "ready");
    return rig;
}

/** Sets the reminders in the front desk, numbered from 1 in their order. */
async function setAll(rig: ReminderRig, ...reminders: Record<string, unknown>[]): Promise<void> {
    for (const result of await rig.ask(...reminders.map(set))) assert.equal(result.isError, false, result.text);
}

/** An email to `DOWN` can't be sent: its reminder turns late. */
const downFor =
    (address: string) =>
    (mail: ReminderMail): Partial<ReminderMail> => ({
        send: async (email) =>
            email.to === address ? { kind: "waiting", reason: "The server is down." } : mail.send(email),
    });

const list = async (rig: ReminderRig, input: Record<string, unknown> = {}) =>
    (await rig.invoke("reminders.list", input)) as Listed;

const numbers = ({ reminders }: Listed) => reminders.map(({ number }) => number);

/** Settles once Email has written the row of the one email being sent. */
const untilSendBegins = (rig: ReminderRig) =>
    until(
        "the send to begin",
        async () => (await rig.ctx.jobStore.read((tx) => tx.all("SELECT key FROM intern_mail_outbox"))).length === 1,
        { timeoutMs: WAIT_MS },
    );

/** The reminder as each `reminder_changed` delta carried it while `during` ran. */
async function changesWhile(rig: ReminderRig, during: () => Promise<void>): Promise<ReminderView[]> {
    const subscription = rig.ctx.instanceFeed.subscribe();
    await during();
    // Published after all the others, so every delta of a reminder comes before it.
    await rig.invoke("jobs.create", { text: "a job" });
    const changed: ReminderView[] = [];
    const reading = (async () => {
        for (;;) {
            const read = await subscription.next();
            assert.ok("delta" in read, "the feed goes on");
            if (read.delta.type === "job_created") return;
            if (read.delta.type === "reminder_changed") changed.push(read.delta.reminder);
        }
    })();
    await within(reading, WAIT_MS, "the job's delta");
    subscription.close();
    return changed;
}

/**
 * Eight reminders at 09:00 on Friday 13 November 2026: 1 sent, 2 not sent, 3 cancelled, 4 recurring at noon, 5 and 6
 * waiting for later dates, 7 late, and 8 recurring with its last outcome not sent.
 */
async function startWithEachState(): Promise<ReminderRig> {
    const rig = await startReady(at(13, 8, 59), { wrapMail: downFor(DOWN) });
    rig.server.refuseRecipient(REFUSED, NO_SUCH_USER);
    await setAll(
        rig,
        { date: "2026-11-13" },
        { date: "2026-11-13", address: REFUSED },
        { date: "2026-11-18" },
        { cron: "0 12 * * *" },
        { date: "2026-11-20" },
        { date: "2026-11-16" },
        { date: "2026-11-13", address: DOWN },
        { cron: "0 9 * * *", address: REFUSED },
    );
    await rig.invoke("reminders.cancel", { number: 3 });
    await rig.moveClock(at(13, 9));
    return rig;
}

describe("reading the list of reminders (AC-011.1)", () => {
    scenario("lists the waiting ones first, soonest first, a late one by the due time it owes", async () => {
        const rig = await startWithEachState();

        const all = await list(rig);

        assert.deepEqual(numbers(all), [7, 4, 8, 6, 5, 3, 2, 1]);
        const late = all.reminders[0];
        assert.deepEqual(
            [late?.late?.dueAt, late?.nextDueAt],
            [iso(13, 9), undefined],
            "a one-time reminder has no next",
        );
    });

    scenario("lists the reminders of each state, with the counts of all of them", async () => {
        const rig = await startWithEachState();

        for (const [state, expected] of [
            ["waiting", [7, 4, 8, 6, 5]],
            ["sent", [1]],
            ["not_sent", [2]],
            ["cancelled", [3]],
        ] as const) {
            const listed = await list(rig, { state });
            assert.deepEqual(numbers(listed), expected, state);
            assert.deepEqual([listed.late, listed.notSent], [1, 2], `${state}: the counts cover all reminders`);
        }
    });

    scenario("returns each reminder once over its pages, with the counts on each", async () => {
        const rig = await startWithEachState();

        const pages: Listed[] = [await list(rig, { limit: 3 })];
        for (let cursor = pages[0]?.cursor; cursor !== undefined; cursor = pages.at(-1)?.cursor) {
            pages.push(await list(rig, { limit: 3, cursor }));
        }

        assert.deepEqual(pages.map(numbers), [
            [7, 4, 8],
            [6, 5, 3],
            [2, 1],
        ]);
        assert.deepEqual(
            pages.map(({ cursor }) => cursor !== undefined),
            [true, true, false],
        );
        for (const { late, notSent } of pages) assert.deepEqual([late, notSent], [1, 2]);
    });

    scenario("pages through the reminders of one state", async () => {
        const rig = await startWithEachState();

        const first = await list(rig, { state: "waiting", limit: 2 });
        const second = await list(rig, { state: "waiting", limit: 2, cursor: first.cursor });
        const third = await list(rig, { state: "waiting", limit: 2, cursor: second.cursor });

        assert.deepEqual([numbers(first), numbers(second), numbers(third)], [[7, 4], [8, 6], [5]]);
        assert.equal(third.cursor, undefined);
    });

    scenario("refuses an unknown state, a limit out of range and a cursor it didn't return", async () => {
        const rig = await startWithEachState();

        for (const input of [{ state: "done" }, { limit: 0 }, { limit: 501 }, { limit: 1.5 }, { cursor: "nonsense" }]) {
            await assert.rejects(
                rig.invoke("reminders.list", input),
                (error) => error instanceof ServiceError && error.code === "invalid_input",
                JSON.stringify(input),
            );
        }
    });

    scenario("is what the front desk's list tool returns for the same input", async () => {
        const rig = await startWithEachState();
        const inputs = [{}, { state: "waiting" }, { limit: 3 }, { state: "waiting", limit: 2 }];

        for (const input of inputs) {
            const [result] = await rig.ask({ name: "list_reminders", arguments: input });
            const expected = JSON.parse(JSON.stringify(await list(rig, input)));
            assert.deepEqual(answerOf(result), expected, JSON.stringify(input));
        }
        const first = await list(rig, { limit: 3 });
        const [next] = await rig.ask({ name: "list_reminders", arguments: { limit: 3, cursor: first.cursor } });
        assert.deepEqual(
            answerOf(next),
            JSON.parse(JSON.stringify(await list(rig, { limit: 3, cursor: first.cursor }))),
        );
    });

    scenario("refuses, in the list tool, an unknown state and a cursor it didn't return", async () => {
        const rig = await startWithEachState();

        const results = await rig.ask(
            { name: "list_reminders", arguments: { state: "done" } },
            { name: "list_reminders", arguments: { cursor: "nonsense" } },
        );

        assert.deepEqual(
            results.map(({ isError }) => isError),
            [true, true],
        );
        assert.match(results[0]?.text ?? "", /^list_reminders was refused: state must be one of/);
        assert.match(results[1]?.text ?? "", /^list_reminders was refused: cursor is not one/);
    });
});

describe("the counts of late and not sent reminders (AC-011.1)", () => {
    scenario("count a not sent reminder for 7 days of the daemon's clock, and then no more", async () => {
        const rig = await startReady(at(13, 8, 59));
        rig.server.refuseRecipient(REFUSED, NO_SUCH_USER);
        await setAll(rig, { date: "2026-11-13", address: REFUSED });
        await rig.moveClock(at(13, 9));

        await rig.moveClock(at(20, 8, 59, 59));
        const inside = await list(rig);
        await rig.moveClock(at(20, 9, 0, 1));
        const outside = await list(rig);

        assert.deepEqual([inside.notSent, outside.notSent], [1, 0]);
        assert.deepEqual(numbers(outside), [1], "the list still shows it");
        assert.equal(outside.reminders[0]?.last?.outcome, "not_sent");
    });

    scenario("don't count a reminder whose email is being sent, which has no outcome yet", async () => {
        const rig = await startReady(at(13, 8, 59));
        await setAll(rig, { date: "2026-11-13" });
        rig.server.pause();
        const look = rig.moveClock(at(13, 9));
        await untilSendBegins(rig);

        const sending = await list(rig);
        rig.server.resume();
        await look;

        assert.deepEqual([sending.late, sending.notSent], [0, 0]);
        assert.deepEqual(numbers(sending), [1]);
    });

    scenario("don't count a late reminder once it is cancelled", async () => {
        const rig = await startReady(at(13, 8, 59), { wrapMail: downFor(DOWN) });
        await setAll(rig, { date: "2026-11-13", address: DOWN });
        await rig.moveClock(at(13, 9));
        assert.equal((await list(rig)).late, 1);

        await rig.invoke("reminders.cancel", { number: 1 });

        assert.equal((await list(rig)).late, 0);
    });
});

describe("the reminder_changed delta (AC-011.1)", () => {
    scenario("comes for each change of a reminder, in order, with the reminder as it then is", async () => {
        let result: Awaited<ReturnType<ReminderMail["send"]>> = { kind: "waiting", reason: "The server is down." };
        const rig = await startReady(at(13, 8, 58), { wrapMail: () => ({ send: async () => result }) });

        const changes = await changesWhile(rig, async () => {
            await setAll(rig, { text: "Daily.", cron: "0 9 * * *" });
            await rig.ask({ name: "change_reminder", arguments: { number: 1, text: "Daily, changed." } });
            await rig.moveClock(at(13, 9));
            result = { kind: "waiting", reason: "It needs signing in." };
            await rig.moveClock(at(13, 9, 1));
            await rig.moveClock(at(14, 9));
            result = { kind: "sent" };
            await rig.moveClock(at(14, 9, 1));
            await setAll(rig, { text: "Other.", date: "2026-11-20" });
            await rig.invoke("reminders.cancel", { number: 2 });
        });

        assert.deepEqual(
            changes.map(({ number, state, text, late, nextDueAt, last }) => [
                number,
                state,
                text,
                late?.reason,
                nextDueAt,
                last?.dueAt,
            ]),
            [
                [1, "waiting", "Daily.", undefined, iso(13, 9), undefined],
                [1, "waiting", "Daily, changed.", undefined, iso(13, 9), undefined],
                [1, "waiting", "Daily, changed.", "The server is down.", iso(14, 9), undefined],
                [1, "waiting", "Daily, changed.", "It needs signing in.", iso(14, 9), undefined],
                [1, "waiting", "Daily, changed.", "It needs signing in.", iso(15, 9), undefined],
                [1, "waiting", "Daily, changed.", undefined, iso(15, 9), iso(14, 9)],
                [2, "waiting", "Other.", undefined, iso(20, 9), undefined],
                [2, "cancelled", "Other.", undefined, undefined, undefined],
            ],
        );
    });
});

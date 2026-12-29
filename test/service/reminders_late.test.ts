/**
 * Reminders whose email can't go out on time (S-011 REQ-007, REQ-009, REQ-011): late after the machine was off, while
 * the server can't be reached and while the settings are gone, and not sent when the server refuses the email or the
 * connection is lost. On the fake model against the fake mail server under the test clock.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ReminderView } from "../../src/reminders/reminder_feed.ts";
import type { ReminderMail } from "../../src/reminders/reminders_component.ts";
import { startFakeMailServer } from "../support/fake_mail_server.ts";
import {
    INTERN,
    internToml,
    NOTICE,
    NOTICE_TOML,
    type ReminderRig,
    type ReminderRigOptions,
    startMailRelay,
    startReminderRig,
} from "../support/reminder_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until, within } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const WAIT_MS = scaled(20_000);
const ANA = "ana@example.com";
const NO_SUCH_USER = "550 5.1.1 No such user";
const DAILY = { text: "Daily.", cron: "0 9 * * *" };
/** A local time in November 2026, whose 9th is a Monday. */
const at = (day: number, hour: number, minute = 0, second = 0) => new Date(2026, 10, day, hour, minute, second);
const iso = (day: number, hour: number, minute = 0) => at(day, hour, minute).toISOString();

const scenario = (name: string, run: () => Promise<void>) => it(name, { timeout: TEST_TIMEOUT_MS }, run);

/** Sets the reminders in the front desk, numbered from 1 in their order. */
async function setAll(rig: ReminderRig, ...reminders: Record<string, unknown>[]): Promise<void> {
    const calls = reminders.map((args) => ({ name: "set_reminder", arguments: { text: "Once.", ...args } }));
    for (const result of await rig.ask(...calls)) assert.equal(result.isError, false, result.text);
}

/** A ready rig whose account `intern` is ready too. */
async function startReady(clockStart: Date, options: Partial<ReminderRigOptions> = {}): Promise<ReminderRig> {
    const rig = await startReminderRig({ clockStart, ...options });
    await rig.untilStatus("intern", "ready");
    return rig;
}

/** A ready rig that reaches its mail server through a relay, which can make the server unreachable. */
async function startBehindRelay(clockStart: Date) {
    const server = await startFakeMailServer();
    const relay = await startMailRelay(server);
    const rig = await startReady(clockStart, { server, configToml: () => `${NOTICE_TOML}${internToml(relay)}` });
    return { rig, relay };
}

const untilSent = (rig: ReminderRig, number: number) =>
    until(`reminder ${number} to be sent`, async () => (await rig.reminder(number)).last?.outcome === "sent", {
        timeoutMs: WAIT_MS,
    });

const dueLines = async (rig: ReminderRig) =>
    (await rig.emails()).map(({ text }) => text.trim().split(/\r?\n/).at(-1)).sort();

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

/** Sends through Email and then fails, so the reminder's row never learns of the email that went out. */
const losingOutcomes = (mail: ReminderMail): Partial<ReminderMail> => ({
    send: async (email) => {
        await mail.send(email);
        throw new Error("the outcome was lost");
    },
});

describe("a reminder whose due time passed while the daemon wasn't running", () => {
    scenario("is late from the first read, and sends one email once the server answers (AC-007.2)", async () => {
        const { rig: first, relay } = await startBehindRelay(at(8, 10));
        await setAll(first, { date: "2026-11-09" }, DAILY);
        await first.stop();
        await relay.stop();
        let markedWhileStarting: unknown[] = [];

        const rig = await startReminderRig({
            clockStart: at(12, 12),
            restartOf: first,
            whileStarting: async ({ ctx }) => {
                markedWhileStarting = await ctx.jobStore.read((tx) =>
                    tx.all("SELECT number FROM intern_reminders_entries WHERE late_since IS NOT NULL"),
                );
            },
        });

        const [once, daily] = [await rig.reminder(1), await rig.reminder(2)];
        assert.deepEqual([once.state, once.late, once.nextDueAt], ["waiting", { dueAt: iso(9, 9) }, undefined]);
        assert.deepEqual([daily.state, daily.late, daily.nextDueAt], ["waiting", { dueAt: iso(12, 9) }, iso(13, 9)]);
        assert.equal(markedWhileStarting.length, 2, "both are late before the listeners open");

        await rig.untilStatus("intern", "failing");
        await relay.start();
        await rig.moveClock(at(12, 12, 1));
        await untilSent(rig, 1);
        await untilSent(rig, 2);
        await rig.moveClock(at(12, 12, 2));

        assert.deepEqual(await dueLines(rig), [
            "Due: Monday 9 November 2026, 09:00",
            "Due: Thursday 12 November 2026, 09:00",
        ]);
        const [sent, next] = [await rig.reminder(1), await rig.reminder(2)];
        assert.deepEqual([sent.state, sent.late, sent.nextDueAt], ["sent", undefined, undefined]);
        assert.deepEqual([next.state, next.late, next.nextDueAt], ["waiting", undefined, iso(13, 9)]);
        assert.equal(next.last?.dueAt, iso(12, 9));
    });

    scenario("is listed by the due time it owes, not by its next one (REQ-011)", async () => {
        const first = await startReady(at(8, 10));
        await setAll(first, { date: "2026-11-12", time: "14:00" }, DAILY);
        await first.stop();

        const rig = await startReminderRig({ clockStart: at(12, 12), restartOf: first });

        assert.deepEqual(
            (await rig.listed()).map(({ number, late }) => [number, late?.dueAt]),
            [
                [2, iso(12, 9)],
                [1, undefined],
            ],
        );
        const page = (await rig.invoke("reminders.list", { limit: 1 })) as { cursor: string };
        const rest = (await rig.invoke("reminders.list", { cursor: page.cursor })) as { reminders: ReminderView[] };
        assert.deepEqual(
            rest.reminders.map(({ number }) => number),
            [1],
        );
    });

    scenario("keeps an outcome Email knows, and owes only a due time after it (REQ-019)", async () => {
        const first = await startReady(at(8, 10), { wrapMail: losingOutcomes });
        await setAll(first, { date: "2026-11-09" }, DAILY);
        await first.moveClock(at(9, 9));
        assert.equal(first.server.received().length, 2);
        assert.equal((await first.reminder(1)).last, undefined);
        await first.stop();

        const rig = await startReminderRig({ clockStart: at(12, 12), restartOf: first });

        const [once, daily] = [await rig.reminder(1), await rig.reminder(2)];
        const last = { dueAt: iso(9, 9), at: iso(12, 12), outcome: "sent", to: NOTICE, from: INTERN };
        assert.deepEqual([once.state, once.late, once.last], ["sent", undefined, last]);
        assert.deepEqual([daily.state, daily.late, daily.last], ["waiting", { dueAt: iso(12, 9) }, last]);
    });

    scenario("doesn't stop the start, or the others, when one of them fails (REQ-007)", async () => {
        const first = await startReady(at(8, 10));
        await setAll(first, { date: "2026-11-09" }, DAILY);
        await first.stop();

        const rig = await startReminderRig({
            clockStart: at(12, 12),
            restartOf: first,
            wrapMail: (mail) => ({
                outcomeOf: async (key) => {
                    if (key.startsWith("reminder:1:")) throw new Error("the outbox broke");
                    return mail.outcomeOf(key);
                },
            }),
        });

        assert.match(rig.logs(), /a reminder could not be sent.*the outbox broke/);
        assert.equal((await rig.reminder(2)).late?.dueAt, iso(12, 9));
    });
});

describe("a reminder whose server is down at its due time", () => {
    scenario("is late with the server's error, and sent once the server answers again (AC-009.1)", async () => {
        const { rig, relay } = await startBehindRelay(at(13, 8, 59, 30));
        await setAll(rig, { date: "2026-11-13", address: ANA });
        await relay.stop();

        await rig.moveClock(at(13, 9));

        const late = await rig.reminder(1);
        assert.equal(late.state, "waiting");
        assert.equal(late.late?.dueAt, iso(13, 9));
        assert.match(late.late?.reason ?? "", /ECONNREFUSED/);
        assert.equal(rig.status("intern")?.status, "failing");
        assert.equal(late.last, undefined);

        await relay.start();
        await rig.moveClock(at(13, 10));
        await untilSent(rig, 1);

        const sent = await rig.reminder(1);
        assert.deepEqual([sent.state, sent.late], ["sent", undefined]);
        assert.equal(rig.server.received().length, 1);
    });
});

describe("a due time that ends as not sent", () => {
    scenario("is tried once when the server refuses it, with one notice or none (AC-009.2)", async () => {
        const tried: string[] = [];
        const rig = await startReady(at(13, 8, 59), {
            wrapMail: (mail) => ({
                send: (email) => {
                    tried.push(email.key);
                    return mail.send(email);
                },
            }),
        });
        rig.server.refuseRecipient(ANA, NO_SUCH_USER);
        rig.server.refuseRecipient(NOTICE, NO_SUCH_USER);
        await setAll(rig, { date: "2026-11-13", address: ANA }, { ...DAILY, address: ANA }, { date: "2026-11-13" });

        await rig.moveClock(at(13, 9));
        const outbox = async () =>
            (
                await rig.ctx.jobStore.read((tx) =>
                    tx.all<{ kind: string; recipients: string; state: string }>(
                        "SELECT kind, recipients, state FROM intern_mail_outbox",
                    ),
                )
            ).map(({ kind, recipients, state }) => [kind, ...(JSON.parse(recipients) as string[]), state]);
        // A refusal and the notice it owes are one write, so every notice is in the outbox by now.
        await until("each notice to be tried", async () => (await outbox()).every((row) => row.at(-1) === "refused"), {
            timeoutMs: WAIT_MS,
        });
        await rig.moveClock(at(13, 9, 1));

        const due = iso(13, 9);
        assert.deepEqual(tried, [`reminder:1:${due}`, `reminder:2:${due}`, `reminder:3:${due}`]);
        assert.deepEqual((await outbox()).sort(), [
            ["notice", NOTICE, "refused"],
            ["notice", NOTICE, "refused"],
            ["reminder", ANA, "refused"],
            ["reminder", ANA, "refused"],
            ["reminder", NOTICE, "refused"],
        ]);
        const [once, daily, toNotice] = [await rig.reminder(1), await rig.reminder(2), await rig.reminder(3)];
        const reason = once.last?.outcome === "not_sent" ? once.last.reason : "";
        assert.match(reason, /550 5\.1\.1 No such user/);
        const last = { dueAt: due, at: due, outcome: "not_sent", to: ANA, from: INTERN, reason };
        assert.deepEqual([once.state, once.nextDueAt, once.late, once.last], ["not_sent", undefined, undefined, last]);
        assert.deepEqual(
            [daily.state, daily.nextDueAt, daily.late, daily.last],
            ["waiting", iso(14, 9), undefined, last],
        );
        assert.deepEqual([toNotice.state, toNotice.last], ["not_sent", { ...last, to: NOTICE }]);

        await rig.moveClock(at(14, 9));
        assert.deepEqual(tried.slice(3), [`reminder:2:${iso(14, 9)}`]);
    });

    scenario("says that it may or may not have gone out when the connection is lost (REQ-009)", async () => {
        const rig = await startReady(at(13, 8, 59));
        rig.server.dropAfterData(true);
        await setAll(rig, { date: "2026-11-13", address: ANA }, DAILY);

        await rig.moveClock(at(13, 9));
        await rig.moveClock(at(13, 9, 1));

        assert.equal(rig.server.received().length, 2);
        const [once, daily] = [await rig.reminder(1), await rig.reminder(2)];
        assert.deepEqual([once.state, once.late], ["not_sent", undefined]);
        assert.deepEqual([daily.state, daily.late, daily.nextDueAt], ["waiting", undefined, iso(14, 9)]);
        for (const { last } of [once, daily]) {
            assert.ok(last?.outcome === "not_sent");
            assert.match(last.reason, /may or may not have gone out/);
        }
    });
});

describe("a reminder whose settings are gone at its due time", () => {
    const notice = { to: NOTICE, from: "intern" };

    scenario("is late with the missing setting, and sent once it is set again (AC-009.3)", async () => {
        const rig = await startReady(at(13, 8, 59));
        await setAll(rig, { date: "2026-11-13" });
        await rig.invoke("mail.notices.set", {});

        await rig.moveClock(at(13, 9));

        const late = await rig.reminder(1);
        assert.deepEqual([late.state, late.late?.dueAt], ["waiting", iso(13, 9)]);
        assert.match(late.late?.reason ?? "", /notice_from and notice_to/);

        await rig.invoke("mail.notices.set", notice);
        await rig.moveClock(at(13, 9, 1));
        await rig.moveClock(at(13, 9, 2));

        const sent = await rig.reminder(1);
        assert.deepEqual([sent.state, sent.late], ["sent", undefined]);
        assert.equal(rig.server.received().length, 1);
    });

    scenario("keeps the reason the last look found across a restart (REQ-009)", async () => {
        const first = await startReady(at(13, 8, 59));
        await setAll(first, DAILY);
        await first.invoke("mail.notices.set", {});
        await first.moveClock(at(13, 9));
        const reason = (await first.reminder(1)).late?.reason;
        assert.ok(reason);
        await first.stop();

        const rig = await startReminderRig({ clockStart: at(15, 12), restartOf: first });

        assert.deepEqual((await rig.reminder(1)).late, { dueAt: iso(15, 9), reason });
    });

    scenario("ends as sent when its email had gone out before they went (REQ-019)", async () => {
        let hasSettings = true;
        const rig = await startReady(at(13, 8, 59), {
            wrapMail: (mail) => ({
                ...losingOutcomes(mail),
                settings: () => (hasSettings ? mail.settings() : { accounts: [], allows: () => true }),
            }),
        });
        await setAll(rig, { date: "2026-11-13" });
        await rig.moveClock(at(13, 9));
        assert.equal((await rig.reminder(1)).state, "waiting");
        hasSettings = false;

        await rig.moveClock(at(13, 9, 1));

        const sent = await rig.reminder(1);
        assert.deepEqual([sent.state, sent.late], ["sent", undefined]);
        assert.deepEqual(sent.last, {
            dueAt: iso(13, 9),
            at: iso(13, 9, 1),
            outcome: "sent",
            to: NOTICE,
            from: INTERN,
        });
        assert.equal(rig.server.received().length, 1);
    });

    scenario("keeps the address it went to when an earlier look had another one (REQ-009)", async () => {
        const other = "other@example.com";
        let isDown = true;
        const rig = await startReady(at(13, 8, 59), {
            wrapMail: (mail) => ({
                send: async (email) =>
                    isDown
                        ? { kind: "waiting", reason: "The server is down." }
                        : (losingOutcomes(mail).send as ReminderMail["send"])(email),
            }),
        });
        await setAll(rig, { date: "2026-11-13" });
        await rig.moveClock(at(13, 9));
        isDown = false;
        await rig.invoke("mail.notices.set", { ...notice, to: other });
        await rig.moveClock(at(13, 9, 1));
        assert.deepEqual(
            (await rig.emails()).map(({ recipients }) => recipients),
            [[other]],
        );
        await rig.invoke("mail.notices.set", notice);

        await rig.moveClock(at(13, 9, 2));

        assert.equal((await rig.reminder(1)).last?.to, other);
    });
});

describe("the reminder_changed delta of a late reminder", () => {
    scenario(
        "comes when it turns late and when its reason or owed due time changes, and only then (REQ-011)",
        async () => {
            let result: Awaited<ReturnType<ReminderMail["send"]>> = { kind: "waiting", reason: "The server is down." };
            const asked: string[] = [];
            const rig = await startReady(at(13, 8, 59), {
                wrapMail: () => ({
                    send: async ({ key }) => {
                        asked.push(key);
                        return result;
                    },
                }),
            });
            await setAll(rig, DAILY);

            const changes = await changesWhile(rig, async () => {
                await rig.moveClock(at(13, 9));
                await rig.moveClock(at(13, 9, 1));
                result = { kind: "waiting", reason: "It needs signing in." };
                await rig.moveClock(at(13, 9, 2));
                await rig.moveClock(at(13, 9, 3));
                await rig.moveClock(at(14, 9));
                await rig.moveClock(at(14, 9, 1));
                result = { kind: "sent" };
                await rig.moveClock(at(14, 9, 2));
                result = { kind: "waiting", reason: "The server is down." };
                await rig.moveClock(at(15, 9));
            });

            assert.equal(asked.length, 8, "each look asked Email");
            assert.deepEqual(
                changes.map(({ late, nextDueAt, last }) => [late, nextDueAt, last?.dueAt]),
                [
                    [{ dueAt: iso(13, 9), reason: "The server is down." }, iso(14, 9), undefined],
                    [{ dueAt: iso(13, 9), reason: "It needs signing in." }, iso(14, 9), undefined],
                    [{ dueAt: iso(14, 9), reason: "It needs signing in." }, iso(15, 9), undefined],
                    [undefined, iso(15, 9), iso(14, 9)],
                    [{ dueAt: iso(15, 9), reason: "The server is down." }, iso(16, 9), iso(14, 9)],
                ],
            );
        },
    );
});

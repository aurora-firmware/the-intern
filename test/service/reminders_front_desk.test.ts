/**
 * Reminders set in the front desk and sent at their due time (S-011 REQ-001, REQ-003, REQ-006, REQ-007, REQ-011,
 * REQ-016, REQ-020), on the fake model against the fake mail server under the test clock.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ReminderView } from "../../src/reminders/reminder_feed.ts";
import {
    type CallResult,
    INTERN,
    internToml,
    NOTICE,
    NOTICE_TOML,
    type ReminderRig,
    type ScriptedCall,
    startReminderRig,
} from "../support/reminder_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until, within } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const WAIT_MS = scaled(20_000);
const ANA = "ana@example.com";
/** A local time in November 2026, whose 12th is a Thursday. */
const at = (day: number, hour: number, minute = 0, second = 0) => new Date(2026, 10, day, hour, minute, second);
const THURSDAY = at(12, 10);

const scenario = (name: string, run: () => Promise<void>) => it(name, { timeout: TEST_TIMEOUT_MS }, run);

const set = (args: Record<string, unknown>, id?: string): ScriptedCall => ({
    name: "set_reminder",
    arguments: { text: "Renew the certificate.", ...args },
    ...(id !== undefined && { id }),
});

const answerOf = (result: CallResult | undefined) => {
    assert.equal(result?.isError, false, result?.text);
    return JSON.parse(result?.text as string);
};

/** A ready rig whose account `intern` is ready too. */
async function startReady(clockStart = THURSDAY): Promise<ReminderRig> {
    const rig = await startReminderRig({ clockStart });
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

describe("setting a reminder in the front desk", () => {
    scenario("keeps one for a named address and a weekly one for the notice address (AC-003.1)", async () => {
        const rig = await startReady();

        const results = await rig.ask(
            set({ address: ANA, date: "2026-11-13", time: "14:30" }),
            set({ text: "Check the backups.", cron: "0 9 * * 1" }),
        );

        assert.deepEqual(results.map(answerOf), [
            { number: 1, address: ANA, nextDue: "Friday 13 November 2026, 14:30" },
            { number: 2, address: NOTICE, nextDue: "Monday 16 November 2026, 09:00" },
        ]);
        // The origin's way in is that of the socket the team member asked over (AC-001.1).
        const shared = {
            origin: { kind: "front_desk", wayIn: "command line" },
            state: "waiting",
            createdAt: THURSDAY.toISOString(),
        };
        assert.deepEqual(await rig.reminder(1), {
            number: 1,
            text: "Renew the certificate.",
            at: at(13, 14, 30).toISOString(),
            nextDueAt: at(13, 14, 30).toISOString(),
            recipient: { kind: "address", address: ANA },
            ...shared,
        });
        assert.deepEqual(await rig.reminder(2), {
            number: 2,
            text: "Check the backups.",
            cron: "0 9 * * 1",
            nextDueAt: at(16, 9).toISOString(),
            recipient: { kind: "notice", address: NOTICE },
            ...shared,
        });
    });

    scenario("refuses a date and keeps no reminder (AC-002.2)", async () => {
        const rig = await startReady();

        const [past, cron] = await rig.ask(set({ date: "2026-11-11" }), set({ cron: "*/5 * * * *" }));

        assert.equal(past?.isError, true);
        assert.match(past?.text ?? "", /^set_reminder was refused: .*isn't later than now/);
        assert.equal(cron?.isError, true);
        assert.match(cron?.text ?? "", /^set_reminder was refused: .*must each be one number/);
        assert.deepEqual(await rig.listed(), []);
    });

    scenario("refuses, naming the missing setting, when no email can be sent (AC-006.1)", async () => {
        const noAccount = await startReminderRig({ clockStart: THURSDAY, configToml: () => "" });
        const noSmtpHost = await startReminderRig({
            clockStart: THURSDAY,
            configToml: (server) => internToml(server, { hasSmtp: false }),
        });
        const noNotice = await startReminderRig({ clockStart: THURSDAY, configToml: (server) => internToml(server) });

        for (const [rig, setting] of [
            [noAccount, /smtp_host/],
            [noSmtpHost, /smtp_host/],
            [noNotice, /notice_from and notice_to/],
        ] as const) {
            for (const result of await rig.ask(
                set({ date: "2026-11-13" }),
                set({ date: "2026-11-13", address: ANA }),
            )) {
                assert.equal(result.isError, true);
                assert.match(result.text, setting);
            }
            assert.deepEqual(await rig.listed(), []);
        }
    });

    scenario("refuses an address it can't write to and an empty text (AC-006.2)", async () => {
        const rig = await startReminderRig({
            clockStart: THURSDAY,
            configToml: (server) => `${NOTICE_TOML}${internToml(server, { allow: ["@example.com"] })}`,
        });
        const date = "2026-11-13";

        const results = await rig.ask(
            set({ date, address: "bo@other.org" }),
            set({ date, address: "Intern@Example.com" }),
            set({ date, address: "not an address" }),
            set({ date, text: "  " }),
        );

        const reasons = [/allowlist/, /owned mail account/, /isn't one email address/, /text is empty/];
        assert.equal(results.length, reasons.length);
        for (const [index, reason] of reasons.entries()) {
            assert.equal(results[index]?.isError, true);
            assert.match(results[index]?.text ?? "", reason);
        }
        assert.deepEqual(await rig.listed(), []);
    });

    scenario("refuses while no team member has written to the conversation (REQ-001)", async () => {
        const rig = await startReady();
        const { leadConversation } = (await rig.invoke("jobs.create", { text: "a job" })) as {
            leadConversation: string;
        };
        const tool = rig.reminders.component.tools?.find(({ name }) => name === "set_reminder");

        const result = await tool?.execute(set({ date: "2026-11-13" }).arguments, {
            conversationId: leadConversation,
            callId: "call-1",
            cwd: undefined,
            signal: undefined,
        });

        assert.deepEqual(result, {
            text: "set_reminder was refused: no team member has written to you.",
            isError: true,
        });
    });

    scenario("acts once for a tool call id, also once its date has passed (REQ-019)", async () => {
        const rig = await startReady();
        const call = set({ date: "2026-11-13", address: ANA }, "same-call");
        const [first] = await rig.ask(call);
        await rig.moveClock(at(13, 10));

        const [second] = await rig.ask(call);

        assert.equal(answerOf(first).number, 1);
        assert.equal(answerOf(second).number, 1);
        assert.equal((await rig.listed()).length, 1);
    });
});

describe("the current date tool", () => {
    scenario("returns the clock's local date, weekday and time, and sets nothing (AC-016.2)", async () => {
        const rig = await startReady(at(12, 8, 5, 30));

        const [result] = await rig.ask({ name: "read_clock", arguments: {} });

        assert.deepEqual(answerOf(result), { date: "2026-11-12", weekday: "Thursday", time: "08:05" });
        assert.deepEqual(await rig.listed(), []);
    });
});

describe("reading reminders", () => {
    scenario("lists the waiting ones soonest first, then the others newest first, in pages (REQ-011)", async () => {
        const rig = await startReady();
        await rig.ask(
            set({ date: "2026-11-13" }),
            set({ date: "2026-11-13", time: "09:01" }),
            set({ date: "2026-11-20" }),
            set({ cron: "0 9 18 * *" }),
            set({ date: "2026-11-18" }),
        );
        await rig.moveClock(at(13, 9));
        await rig.moveClock(at(13, 9, 1));
        const numbersOf = (page: { reminders: ReminderView[] }) => page.reminders.map(({ number }) => number);
        type Page = { reminders: ReminderView[]; cursor?: string };
        const list = async (input: object) => (await rig.invoke("reminders.list", input)) as Page;

        const pages: number[][] = [];
        let cursor: string | undefined;
        do {
            const page = await list({ limit: 1, ...(cursor !== undefined && { cursor }) });
            pages.push(numbersOf(page));
            cursor = page.cursor;
        } while (cursor !== undefined);

        assert.deepEqual(numbersOf(await list({})), [4, 5, 3, 2, 1]);
        assert.deepEqual(pages, [[4], [5], [3], [2], [1]]);
        assert.deepEqual(numbersOf(await list({ state: "sent" })), [2, 1]);
    });

    scenario("refuses an unknown state, a bad limit or cursor, and an unknown number (REQ-011)", async () => {
        const rig = await startReady();

        for (const input of [{ state: "late" }, { limit: 0 }, { limit: 501 }, { cursor: "nonsense" }]) {
            await assert.rejects(rig.invoke("reminders.list", input), { code: "invalid_input" });
        }
        await assert.rejects(rig.invoke("reminders.get", { number: "1" }), { code: "invalid_input" });
        await assert.rejects(rig.invoke("reminders.get", { number: 1 }), { code: "not_found" });
    });
});

describe("sending a reminder at its due time", () => {
    scenario("sends one email for each, with no job and no model request (AC-007.1)", async () => {
        const rig = await startReady();
        await rig.ask(set({ date: "2026-11-13", address: ANA }), set({ text: "Daily.", cron: "0 9 * * *" }));
        const requestsBefore = rig.modelRequests();

        await rig.moveClock(at(13, 9));

        const emails = await rig.emails();
        assert.deepEqual(
            emails.map(({ recipients, subject, text, autoSubmitted, inReplyTo }) => ({
                recipients,
                subject,
                text: text.trim(),
                autoSubmitted,
                inReplyTo,
            })),
            [
                {
                    recipients: [ANA],
                    subject: "Reminder: Renew the certificate.",
                    text: "Renew the certificate.\n\nDue: Friday 13 November 2026, 09:00",
                    autoSubmitted: "auto-generated",
                    inReplyTo: null,
                },
                {
                    recipients: [NOTICE],
                    subject: "Reminder: Daily.",
                    text: "Daily.\n\nDue: Friday 13 November 2026, 09:00",
                    autoSubmitted: "auto-generated",
                    inReplyTo: null,
                },
            ],
        );
        const due = at(13, 9).toISOString();
        const last = { dueAt: due, at: due, outcome: "sent", from: INTERN };
        const [once, daily] = [await rig.reminder(1), await rig.reminder(2)];
        assert.deepEqual([once.state, once.nextDueAt, once.last], ["sent", undefined, { ...last, to: ANA }]);
        assert.deepEqual(
            [daily.state, daily.nextDueAt, daily.last],
            ["waiting", at(14, 9).toISOString(), { ...last, to: NOTICE }],
        );
        assert.deepEqual(((await rig.invoke("jobs.list")) as { jobs: unknown[] }).jobs, []);
        assert.equal(rig.modelRequests(), requestsBefore);
    });

    scenario("sends nothing before the due time, and by the next whole minute after it (AC-020.1)", async () => {
        const rig = await startReady(at(13, 8, 30));
        // The first shows that the look of 08:59 sends what is due then.
        await rig.ask(set({ date: "2026-11-13", time: "08:59" }), set({ date: "2026-11-13", address: ANA }));

        await rig.moveClock(at(13, 8, 59));
        assert.deepEqual(
            (await rig.emails()).map(({ recipients }) => recipients),
            [[NOTICE]],
        );

        await rig.moveClock(at(13, 9, 1));
        assert.deepEqual(
            (await rig.emails()).map(({ recipients }) => recipients),
            [[NOTICE], [ANA]],
        );
    });

    scenario(
        "keeps one waiting while its account fails, and sends it once the account is ready (REQ-020)",
        async () => {
            // The half minute keeps the account's retries, a minute after its first check and then two, off the looks.
            const rig = await startReminderRig({ clockStart: at(13, 8, 58, 30), isInternKnown: false });
            await rig.untilStatus("intern", "failing");
            await rig.ask(set({ date: "2026-11-13", address: ANA }));

            const firstCheck = rig.status("intern")?.lastCheck?.getTime() ?? 0;
            await rig.moveClock(at(13, 9, 0, 30));
            await until(
                "the second login check",
                () => (rig.status("intern")?.lastCheck?.getTime() ?? 0) > firstCheck,
                {
                    timeoutMs: WAIT_MS,
                },
            );
            assert.equal((await rig.reminder(1)).state, "waiting");
            assert.deepEqual(rig.server.received(), []);

            rig.letInternIn();
            await rig.moveClock(at(13, 9, 2, 10));
            assert.equal((await rig.reminder(1)).state, "waiting");
            // No whole minute passes from here on, so only the account turning ready can start the look.
            await rig.moveClock(at(13, 9, 2, 30));
            await until("the reminder to be sent", async () => (await rig.reminder(1)).state === "sent", {
                timeoutMs: WAIT_MS,
            });
            assert.equal(rig.server.received().length, 1);
        },
    );

    scenario("sends nothing while the daemon starts, and looks again once it is ready (REQ-020)", async () => {
        const first = await startReady(at(13, 8, 50));
        await first.ask(set({ date: "2026-11-13", address: ANA }));
        await first.stop();
        let sentWhileStarting: number | undefined;

        const second = await startReminderRig({
            clockStart: at(13, 8, 59),
            restartOf: first,
            whileStarting: async ({ moveClock, untilStatus }) => {
                await untilStatus("intern", "ready");
                await moveClock(at(13, 9));
                sentWhileStarting = first.server.received().length;
            },
        });

        assert.equal(sentWhileStarting, 0);
        await second.moveClock(at(13, 9, 1));
        assert.equal(first.server.received().length, 1);
    });

    scenario("looks again after a look that a later minute found running (REQ-020)", async () => {
        const rig = await startReady(at(13, 8, 59));
        await rig.ask(set({ date: "2026-11-13" }), set({ date: "2026-11-13", time: "09:01", address: ANA }));
        rig.server.pause();
        const firstLook = rig.moveClock(at(13, 9));
        await untilSendBegins(rig);

        const secondLook = rig.moveClock(at(13, 9, 1));
        rig.server.resume();
        await Promise.all([firstLook, secondLook]);

        assert.deepEqual(
            (await rig.emails()).map(({ recipients }) => recipients),
            [[NOTICE], [ANA]],
        );
    });

    scenario("sends the others of a look when one of them fails, and logs the failure (REQ-020)", async () => {
        const rig = await startReminderRig({
            clockStart: at(13, 8, 59),
            wrapMail: (mail) => ({
                settings: () => mail.settings(),
                send: async (email) => {
                    if (email.to === NOTICE) throw new Error("the composer broke");
                    return mail.send(email);
                },
            }),
        });
        await rig.untilStatus("intern", "ready");
        await rig.ask(set({ date: "2026-11-13" }), set({ date: "2026-11-13", address: ANA }));

        await rig.moveClock(at(13, 9));

        assert.equal((await rig.reminder(1)).state, "waiting");
        assert.equal((await rig.reminder(2)).state, "sent");
        assert.match(rig.logs(), /a reminder could not be sent.*the composer broke/);
    });

    scenario("goes on with the next look after one that can't read the reminders (REQ-020)", async () => {
        const rig = await startReady(at(13, 8, 59));
        await rig.ask(set({ date: "2026-11-13", address: ANA }));
        const writeOrigin = (origin: string) =>
            rig.ctx.jobStore.transaction((tx) => tx.run("UPDATE intern_reminders_entries SET origin = ?", origin));
        await writeOrigin("not JSON");
        await rig.moveClock(at(13, 9));
        assert.match(rig.logs(), /the look for due reminders failed/);

        await writeOrigin('{"kind":"front_desk","wayIn":"command line"}');
        await rig.moveClock(at(13, 9, 1));

        assert.equal((await rig.reminder(1)).state, "sent");
    });

    scenario("ends a send in flight before the daemon stops (REQ-019)", async () => {
        const rig = await startReady(at(13, 8, 59));
        await rig.ask(set({ date: "2026-11-13", address: ANA }));
        rig.server.pause();
        const moved = rig.moveClock(at(13, 9));
        await untilSendBegins(rig);

        const stopped = rig.stop();
        rig.server.resume();
        await Promise.all([stopped, moved]);

        assert.equal(rig.server.received().length, 1);
        const next = await startReminderRig({ clockStart: at(13, 9, 0, 10), restartOf: rig });
        assert.equal((await next.reminder(1)).state, "sent");
    });
});

describe("the reminder_changed delta", () => {
    scenario("is published once when a reminder is set and once when its due time ends (REQ-011)", async () => {
        const rig = await startReady();
        const subscription = rig.ctx.instanceFeed.subscribe();
        await rig.ask(set({ date: "2026-11-13", address: ANA }));
        const asSet = await rig.reminder(1);
        await rig.moveClock(at(13, 9));
        const asSent = await rig.reminder(1);
        // Published after both, so every delta of the reminder comes before it.
        await rig.invoke("jobs.create", { text: "a job" });

        const changed: unknown[] = [];
        const reading = (async () => {
            for (;;) {
                const read = await subscription.next();
                assert.ok("delta" in read, "the feed goes on");
                const { delta } = read;
                if (delta.type === "job_created") return;
                if (delta.type === "reminder_changed") changed.push(delta.reminder);
            }
        })();
        await within(reading, WAIT_MS, "the job's delta");
        subscription.close();

        assert.deepEqual(changed, [asSet, asSent]);
        assert.equal(asSent.state, "sent");
    });
});

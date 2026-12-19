/**
 * Reminders in the export and the import (S-011 REQ-021; S-004 REQ-016, REQ-017): the table travels with the database,
 * so a reminder keeps its number, origin and state, and one that comes due in an instance with no mail account is late
 * until the account and the notice settings are set up. Two instances on the fake mail server under the test clock.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ReminderView } from "../../src/reminders/reminder_feed.ts";
import { runBob } from "../support/bob_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { INTERN, NOTICE, type ReminderRig, startReminderRig } from "../support/reminder_rig.ts";
import { scaled } from "../support/time_scale.ts";

const TEST_TIMEOUT_MS = scaled(90_000);
const PASSWORD = "pw";
/** A local time in November 2026, whose 13th is a Friday. */
const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute);
const iso = (day: number, hour: number, minute = 0) => at(day, hour, minute).toISOString();

const set = (args: Record<string, unknown>) => ({
    name: "set_reminder",
    arguments: { text: "Renew the certificate.", ...args },
});

/** What an export must keep of a reminder, whatever the mail settings of the instance reading it. */
const kept = ({ number, text, at, cron, origin, state, createdAt }: ReminderView) => ({
    number,
    text,
    at,
    cron,
    origin,
    state,
    createdAt,
});

function importInto(target: HermeticEnv, file: string) {
    const { configDir, stateDir, dataDir, runtimeDir } = target;
    const flags = ["--config-dir", configDir, "--state-dir", stateDir, "--data-dir", dataDir];
    return runBob(["import", file, ...flags, "--runtime-dir", runtimeDir], { env: target.env, cwd: target.root });
}

/** The account `intern` and the notice settings, as a team member sets them up. */
async function setUpMail(rig: ReminderRig): Promise<void> {
    await rig.invoke("mail.accounts.create", {
        name: "intern",
        kind: "owned",
        address: INTERN,
        imap_host: "127.0.0.1",
        imap_port: rig.server.imapPort,
        imap_security: "none",
        smtp_host: "127.0.0.1",
        smtp_port: rig.server.smtpPort,
        smtp_security: "none",
        auth: "password",
        password: PASSWORD,
    });
    await rig.invoke("mail.notices.set", { to: NOTICE, from: "intern" });
    await rig.untilStatus("intern", "ready");
}

describe("reminders in the export and the import (AC-021.1)", () => {
    it("keeps each reminder's number, origin and state, holds the due one late, and sends it once", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const source = await startReminderRig({ clockStart: at(12, 10) });
        await source.untilStatus("intern", "ready");
        const results = await source.ask(
            set({ text: "Waiting.", date: "2026-11-14" }),
            set({ text: "Recurring.", cron: "0 9 * * 1" }),
            set({ text: "Sent.", date: "2026-11-12", time: "11:00" }),
            set({ text: "Cancelled.", date: "2026-11-20" }),
        );
        for (const result of results) assert.equal(result.isError, false, result.text);
        await source.invoke("reminders.cancel", { number: 4 });
        await source.moveClock(at(12, 11));
        await source.moveClock(at(12, 11, 1));
        const before = await source.listed();
        assert.deepEqual(before.map(({ number, state }) => [number, state]).sort(), [
            [1, "waiting"],
            [2, "waiting"],
            [3, "sent"],
            [4, "cancelled"],
        ]);
        const file = join(source.env.root, "backup.db");
        await source.invoke("jobs.export", { path: file });
        await source.stop();
        const target = await createHermeticEnv();
        const imported = await importInto(target, file);
        assert.equal(imported.status, 0, imported.stderr);

        const rig = await startReminderRig({
            clockStart: at(14, 8, 59),
            restartOf: { env: target, server: source.server },
        });

        const after = await rig.listed();
        assert.deepEqual(after.map(kept), before.map(kept));
        const sentBefore = rig.server.received().length;
        await rig.moveClock(at(14, 9));
        const late = await rig.reminder(1);
        assert.equal(late.state, "waiting");
        assert.equal(late.late?.dueAt, iso(14, 9));
        assert.match(late.late?.reason ?? "", /smtp_host/);
        assert.equal(rig.server.received().length, sentBefore, "nothing is sent without mail settings");

        await setUpMail(rig);
        await rig.moveClock(at(14, 9, 1));
        await rig.moveClock(at(14, 9, 2));

        const sent = await rig.reminder(1);
        assert.deepEqual([sent.state, sent.late, sent.last?.outcome], ["sent", undefined, "sent"]);
        assert.equal(rig.server.received().length, sentBefore + 1, "the email went out once");
        // The imported front desk's conversation still names the source's fake model, so its tool is called directly.
        const { conversationId } = (await rig.invoke("desk.get", {})) as { conversationId: string };
        const tool = rig.reminders.component.tools?.find(({ name }) => name === "set_reminder");
        const next = await tool?.execute(set({ date: "2026-11-25" }).arguments as never, {
            conversationId,
            callId: "after-the-import",
            cwd: undefined,
            signal: undefined,
        });
        assert.equal(next?.isError, undefined, next?.text);
        assert.equal(JSON.parse(next?.text as string).number, 5, "the next reminder takes the next number");
    });
});

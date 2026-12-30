/**
 * Reminders across a real `kill -9` (S-011 REQ-019): a set call acts once, and each due time sends at most one email.
 * A child daemon is killed at the point a test names, then a daemon of this process starts on the same directories.
 */
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { JobView } from "../../src/service/job_operations.ts";
import { type DaemonProcess, type StartDaemonOptions, startDaemon } from "../support/daemon_process.ts";
import { type FakeMailServer, startFakeMailServer } from "../support/fake_mail_server.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { untilKilled } from "../support/jobs_crash_support.ts";
import {
    INTERN,
    internToml,
    type MailPorts,
    NOTICE,
    NOTICE_TOML,
    rawEmail,
    startMailRelay,
    startReminderRig,
} from "../support/reminder_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(90_000);
const WAIT_MS = scaled(30_000);
/** A local time on Friday 13 November 2026. */
const at = (hour: number, minute = 0, second = 0) => new Date(2026, 10, 13, hour, minute, second);
const DUE = at(9).toISOString();
const REMINDER = { text: "Renew the certificate.", date: "2026-11-13" };

const scenario = (name: string, run: () => Promise<void>) => it(name, { timeout: TEST_TIMEOUT_MS }, run);

type Instance = { env: HermeticEnv; server: FakeMailServer };

async function startChild(env: HermeticEnv, switches: Partial<StartDaemonOptions>): Promise<DaemonProcess> {
    // The child writes its own fake model as the default, unless the file is there.
    await rm(join(env.piAgentDir, "settings.json"), { force: true });
    const child = startDaemon({
        hermetic: env,
        mailClock: at(8, 59, 30).toISOString(),
        // The rig seated the front desk on this model. Without it the child mails a pi agent error (S-009 REQ-013).
        moreModels: ["model-one"],
        ...switches,
    });
    await child.ready;
    await until(
        "the account intern to be ready",
        async () => {
            const { accounts } = (await child.invoke("mail.accounts.list", {})) as { accounts: { status: string }[] };
            return accounts[0]?.status === "ready";
        },
        { timeoutMs: WAIT_MS },
    );
    return child;
}

/** A stopped instance whose one-time reminder is due at 09:00. */
async function instanceWithReminder(server: FakeMailServer, ports: MailPorts = server): Promise<Instance> {
    const rig = await startReminderRig({
        clockStart: at(8),
        server,
        configToml: () => `${NOTICE_TOML}${internToml(ports)}`,
    });
    const [result] = await rig.ask({ name: "set_reminder", arguments: REMINDER });
    assert.equal(result?.isError, false, result?.text);
    await rig.stop();
    return { env: rig.env, server };
}

/** Moves the child's clock to the due time; the child may die before it answers. */
const reachDueTime = (child: DaemonProcess): Promise<unknown> =>
    child.invoke("test.mail.clock.set", { time: DUE }).catch(() => undefined);

const restart = (instance: Instance) => startReminderRig({ clockStart: at(9, 0, 10), restartOf: instance });

describe("kill -9 around the email of a reminder (AC-019.2)", () => {
    scenario("sends once after the restart an email whose sending never began", async () => {
        const instance = await instanceWithReminder(await startFakeMailServer());
        const child = await startChild(instance.env, { reminderCrashAt: "reminder-due" });
        await reachDueTime(child);
        await untilKilled(child);
        assert.deepEqual(instance.server.received(), []);

        const rig = await restart(instance);
        await rig.untilStatus("intern", "ready");
        await rig.moveClock(at(9, 1));
        await until("the reminder to be sent", async () => (await rig.reminder(1)).state === "sent", {
            timeoutMs: WAIT_MS,
        });
        await rig.moveClock(at(9, 2));

        assert.equal(instance.server.received().length, 1);
    });

    scenario("never sends again an email the server took and whose answer wasn't recorded", async () => {
        const server = await startFakeMailServer();
        let isAnswerHeld = true;
        const relay = await startMailRelay(server, {
            isAnswerHeld: () => isAnswerHeld && server.received().length > 0,
        });
        const instance = await instanceWithReminder(server, relay);
        const child = await startChild(instance.env, {});
        await reachDueTime(child);
        await until("the server to take the email", () => server.received().length === 1, { timeoutMs: WAIT_MS });
        child.kill9();
        await untilKilled(child);
        isAnswerHeld = false;

        const rig = await restart(instance);
        const atFirst = await rig.reminder(1);
        await rig.untilStatus("intern", "ready");
        await rig.moveClock(at(9, 1));

        assert.equal(atFirst.state, "not_sent");
        assert.equal(atFirst.late, undefined);
        assert.ok(atFirst.last?.outcome === "not_sent");
        assert.match(atFirst.last.reason, /may or may not have gone out/);
        assert.deepEqual([atFirst.last.to, atFirst.last.from], [NOTICE, INTERN]);
        assert.deepEqual(await rig.reminder(1), atFirst);
        assert.equal(server.received().length, 1);
        assert.ok(server.received()[0]?.raw.toString().includes(REMINDER.text), "the one email is the reminder's");
    });

    scenario("shows as sent, to where it went, an email whose outcome only Email had recorded", async () => {
        const instance = await instanceWithReminder(await startFakeMailServer());
        const child = await startChild(instance.env, { mailCrashAt: "mail-sent" });
        await reachDueTime(child);
        await untilKilled(child);
        const configFile = join(instance.env.configDir, "config.toml");
        const changed = (await readFile(configFile, "utf8")).replace(NOTICE, "other@example.com");
        assert.match(changed, /other@example.com/);
        await writeFile(configFile, changed);

        const rig = await restart(instance);
        const atFirst = await rig.reminder(1);
        await rig.untilStatus("intern", "ready");
        await rig.moveClock(at(9, 1));

        const last = { dueAt: DUE, at: at(9, 0, 10).toISOString(), outcome: "sent", to: NOTICE, from: INTERN };
        assert.deepEqual([atFirst.state, atFirst.late, atFirst.last], ["sent", undefined, last]);
        assert.equal(instance.server.received().length, 1);
    });
});

describe("kill -9 between writing a reminder and answering its set call (AC-019.1)", () => {
    scenario("keeps one reminder when the call is repeated with its tool call id", async () => {
        const env = await createHermeticEnv();
        const server = await startFakeMailServer();
        server.addAccount({ address: INTERN, login: INTERN, password: "pw" });
        await writeFile(join(env.configDir, "config.toml"), `${NOTICE_TOML}${internToml(server)}`);
        const child = await startChild(env, { script: "desk-set-reminder", reminderCrashAt: "reminder-set" });
        const { conversationId } = (await child.invoke("desk.get", {})) as { conversationId: string };
        const content = `set reminder ${JSON.stringify(REMINDER)}`;
        await child
            .invoke("conversations.submit", { conversationId, content, requestId: "input-of-the-child" })
            .catch(() => undefined);
        await untilKilled(child);

        const rig = await restart({ env, server });
        const callKeys = await rig.ctx.jobStore.read((tx) =>
            tx.all<{ call_key: string }>("SELECT call_key FROM intern_reminders_entries"),
        );
        assert.equal(callKeys.length, 1);
        const callId = callKeys[0]?.call_key.slice(`${conversationId}:`.length);
        assert.ok(callId, "the reminder holds the call's id");
        const [repeated] = await rig.ask({ name: "set_reminder", arguments: REMINDER, id: callId });

        assert.equal(repeated?.isError, false, repeated?.text);
        assert.equal(JSON.parse(repeated?.text as string).number, 1);
        assert.equal((await rig.listed()).length, 1);
    });

    scenario("keeps one reminder set from an email when a job's agent repeats the call with its id", async () => {
        const env = await createHermeticEnv();
        const server = await startFakeMailServer();
        server.addAccount({ address: INTERN, login: INTERN, password: "pw" });
        await writeFile(join(env.configDir, "config.toml"), `${NOTICE_TOML}${internToml(server)}`);
        const child = await startChild(env, { script: "desk-set-reminder", reminderCrashAt: "reminder-set" });
        const options = { timeoutMs: WAIT_MS };
        await until("intake to watch", () => child.stderr().includes("mail intake watching"), options);
        server.deliver(INTERN, rawEmail({ from: "ana@example.com", messageId: "<invoice@example.com>" }));
        const job = await until(
            "the email's job",
            async () => ((await child.invoke("jobs.list", {})) as { jobs: JobView[] }).jobs[0],
            options,
        );
        const conversationId = await until(
            "the job's lead",
            async () => ((await child.invoke("jobs.get", { job: job.id })) as JobView).leadConversation,
            options,
        );
        const content = `set email reminder ${JSON.stringify({ ...REMINDER, senderAsked: true })}`;
        await child
            .invoke("conversations.submit", { conversationId, content, requestId: "input-of-the-child" })
            .catch(() => undefined);
        await untilKilled(child);

        const rig = await restart({ env, server });
        const [row] = await rig.ctx.jobStore.read((tx) =>
            tx.all<{ call_key: string }>("SELECT call_key FROM intern_reminders_entries"),
        );
        const callId = row?.call_key.slice(`${conversationId}:`.length);
        assert.ok(callId, "the reminder holds the call's id");
        const [repeated] = await rig.askLead(job, {
            name: "set_email_reminder",
            arguments: { ...REMINDER, senderAsked: true },
            id: callId,
        });

        assert.equal(repeated?.isError, false, repeated?.text);
        assert.equal(JSON.parse(repeated?.text as string).number, 1);
        assert.equal((await rig.listed()).length, 1);
    });
});

/**
 * The `bob reminders` commands against a daemon (S-011 REQ-012, AC-012.1; S-005 REQ-007): `list`, `show` and `cancel`
 * with the text and with `--json`, the refusals with S-005's exit code, the options that reach `reminders.list`, and
 * `bob follow` printing nothing for a reminder's change. The daemon is the reminder rig's, on the fake model against
 * the fake mail server under the test clock.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ReminderView } from "../../src/reminders/reminder_feed.ts";
import type { ReminderMail } from "../../src/reminders/reminders_component.ts";
import { type BobChild, type BobResult, runBob, spawnBob } from "../support/bob_process.ts";
import { type ReminderRig, startReminderRig } from "../support/reminder_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const WAIT_MS = scaled(20_000);
const ANA = "ana@example.com";
const DOWN = "down@example.com";
const NO_SUCH_USER = "550 5.1.1 No such user";
const EXIT_REFUSED = 1;
const EXIT_USAGE = 2;
const LONG_TEXT = "Renew the certificate.\nAsk Ana first.";
/** A local time in November 2026, whose 13th is a Friday. */
const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute);
const INVOICE = {
    from: `Ana <${ANA}>`,
    subject: "Invoice 12",
    date: at(12, 9, 30).toUTCString(),
    messageId: "<invoice-12@example.com>",
};

const scenario = (name: string, run: () => Promise<void>) => it(name, { timeout: TEST_TIMEOUT_MS }, run);

/** An email to `DOWN` can't be sent: its reminder turns late. */
const downFor =
    (address: string) =>
    (mail: ReminderMail): Partial<ReminderMail> => ({
        send: async (email) =>
            email.to === address ? { kind: "waiting", reason: "The server is down." } : mail.send(email),
    });

/**
 * At 09:00 on Friday 13 November 2026: 1 sent, 2 not sent, 3 late, 4 waiting with a text of two lines, and 5 waiting,
 * set by the lead of the job E-1 from the email `INVOICE`.
 */
async function startWithEachState(): Promise<ReminderRig> {
    const rig = await startReminderRig({ clockStart: at(13, 8, 59), wrapMail: downFor(DOWN) });
    await rig.untilStatus("intern", "ready");
    await rig.untilWatching();
    rig.server.refuseRecipient(ANA, NO_SUCH_USER);
    const front = (args: Record<string, unknown>) => ({
        name: "set_reminder",
        arguments: { text: "Renew the certificate.", ...args },
    });
    const results = await rig.ask(
        front({ date: "2026-11-13" }),
        front({ date: "2026-11-13", address: ANA }),
        front({ date: "2026-11-13", address: DOWN }),
        front({ date: "2026-11-20", text: LONG_TEXT }),
    );
    for (const result of results) assert.equal(result.isError, false, result.text);
    const job = await rig.emailJob(INVOICE);
    const [fromEmail] = await rig.askLead(job, {
        name: "set_email_reminder",
        arguments: { text: "Pay the invoice.", date: "2026-11-25", senderAsked: true },
    });
    assert.equal(fromEmail?.isError, false, fromEmail?.text);
    await rig.moveClock(at(13, 9));
    await until("reminder 2 to be ended", async () => (await rig.reminder(2)).state === "not_sent", {
        timeoutMs: WAIT_MS,
    });
    return rig;
}

const bob = (rig: ReminderRig, args: string[]): Promise<BobResult> =>
    runBob(["reminders", ...args], { runtimeDir: rig.env.runtimeDir, env: rig.env.env });

const linesOf = (result: BobResult): string[] => result.stdout.trimEnd().split("\n");

describe("bob reminders --help (AC-012.1)", () => {
    scenario("lists list, show and cancel, AC-012.1", async () => {
        const result = await runBob(["reminders", "--help"]);

        assert.equal(result.status, 0, result.stderr);
        for (const verb of ["list", "show", "cancel"]) assert.ok(result.stdout.includes(verb), result.stdout);
    });
});

describe("bob reminders list (AC-012.1)", () => {
    scenario(
        "prints a line for each reminder, soonest first, with late and not sent and their reasons, AC-012.1",
        async () => {
            const rig = await startWithEachState();

            const result = await bob(rig, ["list"]);

            assert.equal(result.status, 0, result.stderr);
            const lines = linesOf(result);
            assert.deepEqual(
                lines.map((line) => line.split("  ")[0]),
                ["3", "4", "5", "2", "1"],
            );
            assert.equal(
                lines[0],
                `3  Renew the certificate.  to ${DOWN}  next (none)  waiting, late since 2026-11-13 09:00: The server is down.`,
            );
            assert.equal(lines[1], "4  Renew the certificate.  to ops@example.com  next 2026-11-20 09:00  waiting");
            assert.match(
                lines[3] ?? "",
                new RegExp(`^2 {2}.* to ${ANA} {2}next \\(none\\) {2}not sent: .*No such user`),
            );
            assert.match(lines[4] ?? "", /^1 {2}.* {2}sent$/);
        },
    );

    scenario("prints the service's answer unchanged with --json, AC-012.1", async () => {
        const rig = await startWithEachState();

        const result = await bob(rig, ["list", "--json"]);

        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), JSON.parse(JSON.stringify(await rig.invoke("reminders.list"))));
    });

    scenario("passes the state, the limit and the cursor to reminders.list, AC-012.1", async () => {
        const rig = await startWithEachState();

        const waiting = await bob(rig, ["list", "--state", "waiting"]);
        const first = await bob(rig, ["list", "--limit", "2"]);
        const cursor = /--cursor (\S+)/.exec(first.stdout)?.[1];
        assert.ok(cursor, first.stdout);
        const second = await bob(rig, ["list", "--limit", "2", "--cursor", cursor]);
        const json = await bob(rig, ["list", "--state", "sent", "--limit", "1", "--json"]);

        assert.deepEqual(
            linesOf(waiting).map((line) => line.split("  ")[0]),
            ["3", "4", "5"],
        );
        assert.deepEqual(
            linesOf(first)
                .filter((line) => !line.startsWith("More"))
                .map((line) => line.split("  ")[0]),
            ["3", "4"],
        );
        assert.deepEqual(
            linesOf(second)
                .filter((line) => !line.startsWith("More"))
                .map((line) => line.split("  ")[0]),
            ["5", "2"],
        );
        assert.deepEqual(
            (JSON.parse(json.stdout) as { reminders: ReminderView[] }).reminders.map(({ number }) => number),
            [1],
        );
    });

    scenario(
        "refuses a state the service doesn't know, with its reason on standard error and exit code 1, AC-012.1",
        async () => {
            const rig = await startWithEachState();

            const result = await bob(rig, ["list", "--state", "done"]);

            assert.equal(result.status, EXIT_REFUSED);
            assert.equal(result.stdout, "");
            assert.match(result.stderr, /state must be one of/);
        },
    );
});

describe("bob reminders show (AC-012.1)", () => {
    scenario("prints the whole text, the origin and the last outcome of a not sent reminder, AC-012.1", async () => {
        const rig = await startWithEachState();

        const result = await bob(rig, ["show", "2"]);

        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /^Reminder 2$/m);
        assert.match(result.stdout, /^State: not sent$/m);
        assert.match(result.stdout, /^Origin: front desk, way in command line$/m);
        assert.match(
            result.stdout,
            new RegExp(
                `^Last: not sent for 2026-11-13 09:00 at 2026-11-13 09:00, to ${ANA} from intern@example.com - .*No such user`,
                "m",
            ),
        );
    });

    scenario("prints the whole text over several lines, AC-012.1", async () => {
        const rig = await startWithEachState();

        const result = await bob(rig, ["show", "4"]);

        assert.match(result.stdout, /^Text: Renew the certificate\.\n {4}Ask Ana first\.$/m);
        assert.match(result.stdout, /^When: once, 2026-11-20 09:00$/m);
    });

    scenario("prints the late reason of a late reminder, AC-012.1", async () => {
        const rig = await startWithEachState();

        const result = await bob(rig, ["show", "3"]);

        assert.match(result.stdout, /^State: waiting, late$/m);
        assert.match(result.stdout, /^Late: since 2026-11-13 09:00 - The server is down\.$/m);
    });

    scenario(
        "prints the job's short number and the original email of a reminder set from an email, AC-012.1",
        async () => {
            const rig = await startWithEachState();

            const result = await bob(rig, ["show", "5"]);

            assert.match(result.stdout, /^Origin: job E-1, set because the sender asked$/m);
            assert.match(result.stdout, new RegExp(`^Email: "Invoice 12" from ${ANA} on 2026-11-12 09:30$`, "m"));
            assert.match(result.stdout, /^Message-ID: <invoice-12@example\.com>$/m);
            assert.match(result.stdout, /^Mail account: intern$/m);
        },
    );

    scenario("prints the service's answer unchanged with --json, AC-012.1", async () => {
        const rig = await startWithEachState();

        const result = await bob(rig, ["show", "5", "--json"]);

        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), JSON.parse(JSON.stringify(await rig.reminder(5))));
    });

    scenario("refuses an unknown number with the service's reason and exit code 1, AC-012.1", async () => {
        const rig = await startWithEachState();

        const result = await bob(rig, ["show", "99"]);

        assert.equal(result.status, EXIT_REFUSED);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /There is no reminder 99\./);
    });

    scenario("exits with the usage code and no call when the number is missing, AC-012.1", async () => {
        const rig = await startWithEachState();

        const result = await bob(rig, ["show"]);

        assert.equal(result.status, EXIT_USAGE);
    });
});

describe("bob reminders cancel (AC-012.1)", () => {
    scenario("cancels a waiting reminder and says so, AC-012.1", async () => {
        const rig = await startWithEachState();

        const result = await bob(rig, ["cancel", "4"]);

        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), "4 cancelled");
        assert.equal((await rig.reminder(4)).state, "cancelled");
    });

    scenario("prints the service's answer unchanged with --json, AC-012.1", async () => {
        const rig = await startWithEachState();

        const result = await bob(rig, ["cancel", "5", "--json"]);

        assert.equal(result.status, 0, result.stderr);
        const answer = JSON.parse(result.stdout) as ReminderView;
        assert.deepEqual(answer, JSON.parse(JSON.stringify(await rig.reminder(5))));
        assert.equal(answer.state, "cancelled");
    });

    scenario(
        "refuses a sent reminder with the service's reason and exit code 1, and changes nothing, AC-012.1",
        async () => {
            const rig = await startWithEachState();
            const before = await rig.reminder(1);

            const result = await bob(rig, ["cancel", "1"]);

            assert.equal(result.status, EXIT_REFUSED);
            assert.equal(result.stdout, "");
            assert.match(result.stderr, /Reminder 1 is sent, and only a waiting reminder can be cancelled\./);
            assert.deepEqual(await rig.reminder(1), before);
        },
    );

    scenario("refuses an unknown number with the service's reason and exit code 1, AC-012.1", async () => {
        const rig = await startWithEachState();

        const result = await bob(rig, ["cancel", "99"]);

        assert.equal(result.status, EXIT_REFUSED);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /There is no reminder 99\./);
    });
});

describe("bob follow and a reminder's change (S-005 AC-007.1)", () => {
    // The text output has no marker of a subscription, so jobs are created until one shows as a line.
    async function untilFollowing(rig: ReminderRig, child: BobChild): Promise<void> {
        await until(
            "the follow to print a probe job",
            async () => {
                if (child.stdout().includes(" created ")) return true;
                await rig.invoke("jobs.create", { text: "probe" });
                return false;
            },
            { timeoutMs: WAIT_MS, pollMs: 200 },
        );
    }

    scenario("prints nothing for reminder_changed and goes on with the next event, S-005 AC-007.1", async () => {
        const rig = await startWithEachState();
        const child = spawnBob(["follow"], { runtimeDir: rig.env.runtimeDir, env: rig.env.env });
        await untilFollowing(rig, child);
        const seenBefore = child.stdout();

        const cancelled = await bob(rig, ["cancel", "4"]);
        const after = (await rig.invoke("jobs.create", { text: "after the change" })) as { number: string };
        await child.waitFor("stdout", `${after.number} created`);

        assert.equal(cancelled.status, 0, cancelled.stderr);
        const printedSince = child.stdout().slice(seenBefore.length);
        assert.ok(!/remind|cancel|Renew/i.test(printedSince), printedSince);
        assert.match(printedSince, new RegExp(`${after.number} created`));
    });
});

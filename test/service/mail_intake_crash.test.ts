/**
 * Intake across a real `kill -9` (S-009 REQ-021, AC-021.1; ADR-001 decision 4): the child daemon kills itself at a
 * write point of the mail component (`mailCrashAt`), the next child starts on the same instance while the fake server
 * is paused, and each email still ends as exactly one triage job, or as one input to the open job's lead, or as one
 * counted skip when its sender is blocked.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MailWritePoint } from "../../src/mail/mail_component.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { TEST_CA_FILE } from "../support/fake_mail_server.ts";
import { type MailRig, startMailRig } from "../support/mail_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { pause, until, within } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(180_000);
const WAIT_MS = scaled(30_000);
const SERVER_DOWN_MS = scaled(300);
const EMAIL_COUNT = 20;
const KILL_COUNT = 3;
const CLOCK_START = "2026-03-02T09:00:00.000Z";
const ADDRESS = "bob@example.test";
const SENDER = "ann@example.test";
const PASSWORD = "s3cret";
const BLOCKED_SENDER = "x@spam.example";
/** Every fourth email, from the second on, comes from the blocked sender: 5 of the 20. */
const isFromBlocked = (n: number): boolean => n % 4 === 1;

type Job = { id: string; leadConversation?: string; status: string; request: { text: string } };
type Entry = { kind: string; data: { content?: string } };

const rawMail = (subject: string, headers: string[] = [], sender = SENDER): string =>
    `From: ${sender}\r\nTo: ${ADDRESS}\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replaceAll(" ", "-")}@example.test>\r\n` +
    `${headers.map((header) => `${header}\r\n`).join("")}\r\nbody of ${subject}\r\n`;

const subjectOf = (job: Job): string | undefined => /Subject: (.*)/.exec(job.request.text)?.[1];

/** A rig whose own daemon is replaced by the tests' children, which take the crash switch the rig cannot pass. */
async function startRig(blocked: string[] = []): Promise<MailRig> {
    const rig = await startMailRig({ accounts: [{ name: "work", address: ADDRESS, password: PASSWORD }] });
    if (blocked.length > 0) await rig.process().invoke("mail.accounts.change", { name: "work", blocked });
    await rig.waitForStatus("work", "ready");
    rig.process().kill9();
    await rig.process().exited;
    return rig;
}

/** Starts a child on the rig's instance that dies at `mailCrashAt`, and waits until it is ready. */
async function launch(rig: MailRig, mailCrashAt?: MailWritePoint): Promise<DaemonProcess> {
    const daemon = startDaemon({
        hermetic: { ...rig.env, env: { ...rig.env.env, NODE_EXTRA_CA_CERTS: TEST_CA_FILE } },
        mailClock: CLOCK_START,
        oauthEndpoints: rig.oauth.endpoints,
        ...(mailCrashAt !== undefined && { mailCrashAt }),
    });
    await daemon.ready;
    return daemon;
}

const untilWatching = (daemon: DaemonProcess) =>
    until(
        "intake to watch the inbox",
        async () => (daemon.stderr().includes("mail intake watching") ? true : undefined),
        { timeoutMs: WAIT_MS },
    );

async function untilKilled(daemon: DaemonProcess): Promise<void> {
    const outcome = await within(daemon.exited, WAIT_MS, "the daemon to be killed");
    assert.equal(outcome.signal, "SIGKILL");
}

const jobsOf = async (daemon: DaemonProcess) => ((await daemon.invoke("jobs.list", {})) as { jobs: Job[] }).jobs;

/** Kills a child at `point` as it takes in mail, `KILL_COUNT` times, with the server down while each next one starts. */
async function killRepeatedly(rig: MailRig, point: MailWritePoint, first: DaemonProcess): Promise<void> {
    let daemon = first;
    for (let kill = 1; kill <= KILL_COUNT; kill++) {
        await untilKilled(daemon);
        if (kill === KILL_COUNT) return;
        rig.server.pause();
        daemon = await launch(rig, point);
        await pause(
            SERVER_DOWN_MS,
            "the server must stay down while the next daemon starts, and no event marks that the start met the outage",
        );
        rig.server.resume();
    }
}

describe("intake across a kill", () => {
    for (const point of ["mail-saved", "mail-routed"] as const) {
        it(`ends with one triage job for each of ${EMAIL_COUNT} emails after kills at ${point} (AC-1)`, {
            timeout: TEST_TIMEOUT_MS,
        }, async () => {
            const rig = await startRig();
            const first = await launch(rig, point);
            await untilWatching(first);
            const subjects = Array.from({ length: EMAIL_COUNT }, (_, n) => `email ${n}`);
            for (const subject of subjects) rig.deliver(ADDRESS, rawMail(subject));
            await killRepeatedly(rig, point, first);

            const last = await launch(rig);
            await untilWatching(last);
            const jobs = await until(
                "every email to have a job",
                async () => {
                    const found = await jobsOf(last);
                    return found.length >= EMAIL_COUNT ? found : undefined;
                },
                { timeoutMs: WAIT_MS },
            );
            rig.deliver(ADDRESS, rawMail("marker"));
            await until(
                "the marker's job",
                async () => ((await jobsOf(last)).some((job) => subjectOf(job) === "marker") ? true : undefined),
                { timeoutMs: WAIT_MS },
            );
            const taken = (await jobsOf(last)).map(subjectOf).filter((subject) => subject !== "marker");
            assert.equal(jobs.length >= EMAIL_COUNT, true);
            assert.deepEqual(taken.toSorted(), subjects.toSorted());
        });
    }

    for (const point of ["mail-skipped", "mail-saved"] as const) {
        it(`ends with 15 triage jobs and a skip count of 5 for ${EMAIL_COUNT} emails, 5 from a blocked sender, after kills at ${point} (AC-021.1)`, {
            timeout: TEST_TIMEOUT_MS,
        }, async () => {
            const rig = await startRig(["@spam.example"]);
            const first = await launch(rig, point);
            await untilWatching(first);
            const numbers = Array.from({ length: EMAIL_COUNT }, (_, n) => n);
            for (const n of numbers) {
                rig.deliver(ADDRESS, rawMail(`email ${n}`, [], isFromBlocked(n) ? BLOCKED_SENDER : SENDER));
            }
            await killRepeatedly(rig, point, first);

            const last = await launch(rig);
            await untilWatching(last);
            // The marker is a later email, so its job exists only once intake has gone past all twenty.
            rig.deliver(ADDRESS, rawMail("marker"));
            await until(
                "the marker's job",
                async () => ((await jobsOf(last)).some((job) => subjectOf(job) === "marker") ? true : undefined),
                { timeoutMs: WAIT_MS },
            );
            const taken = (await jobsOf(last)).map(subjectOf).filter((subject) => subject !== "marker");
            const { account } = (await last.invoke("mail.accounts.get", { name: "work" })) as {
                account: { skipped: { count: number } };
            };
            const expected = numbers.filter((n) => !isFromBlocked(n)).map((n) => `email ${n}`);
            assert.deepEqual(taken.toSorted(), expected.toSorted());
            assert.equal(taken.length, 15);
            assert.equal(account.skipped.count, 5);
            assert.equal(taken.length + account.skipped.count, EMAIL_COUNT);
        });
    }

    it("gives the lead of an open job a reply once after a kill at mail-routed (AC-2)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const rig = await startRig();
        const opener = await launch(rig);
        await untilWatching(opener);
        rig.deliver(ADDRESS, rawMail("question"));
        const job = await until(
            "the question's job to block",
            async () => {
                const [listed] = await jobsOf(opener);
                if (listed === undefined) return undefined;
                const found = (await opener.invoke("jobs.get", { job: listed.id })) as Job;
                return found.status === "blocked" ? found : undefined;
            },
            { timeoutMs: WAIT_MS },
        );
        opener.kill9();
        await opener.exited;

        const crashing = await launch(rig, "mail-routed");
        await untilWatching(crashing);
        rig.deliver(ADDRESS, rawMail("Re: question", ["In-Reply-To: <question@example.test>"]));
        await untilKilled(crashing);

        const restarted = await launch(rig);
        const steers = async () =>
            (
                (await restarted.invoke("conversations.entries", {
                    conversationId: job.leadConversation,
                    limit: 500,
                })) as { entries: Entry[] }
            ).entries.filter((entry) => entry.kind === "intern.steer" && entry.data.content?.includes("body of Re"));
        // The marker is a later email, so its job exists only once intake has gone past the reply and any repeat of it.
        rig.deliver(ADDRESS, rawMail("marker"));
        await until(
            "the marker's job",
            async () => ((await jobsOf(restarted)).some((listed) => subjectOf(listed) === "marker") ? true : undefined),
            { timeoutMs: WAIT_MS },
        );
        assert.equal((await steers()).length, 1);
        assert.deepEqual((await jobsOf(restarted)).map(subjectOf).toSorted(), ["marker", "question"]);
    });
});

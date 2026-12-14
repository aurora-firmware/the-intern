// biome-ignore-all lint/suspicious/noThenProperty: `then` is the field name S-004 gives the job's hold
/**
 * A held job's lead across a real `kill -9` (S-004 REQ-018 as CR-011 amends it; S-009 AC-003.10): the child daemon kills
 * itself at the `job-blocked` write point of a `jobs.complete` that the removal of the job's mail account holds, a
 * second child starts on the same instance, and the first calls after `ready` see the state the repair left.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type DaemonProcess, RESUME_MARKER, startDaemon } from "../support/daemon_process.ts";
import { type FakeMailServer, startFakeMailServer } from "../support/fake_mail_server.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import {
    type HistoryEntry,
    type JobView,
    jobOf,
    listingOf,
    TEST_TIMEOUT_MS,
    untilKilled,
    untilStatus,
    userInputsWith,
} from "../support/jobs_crash_support.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const OWNED = "bob@example.test";
const SENDER = "ana@example.com";
const PASSWORD = "pw";
const SUBJECT = "Make the report";
const STEER = "take this note into account";
const FAKE_PROVIDER = "faux";
const FAKE_MODEL = "faux-1";
const HELD_LINE_PART = "intern";

type HeldJob = JobView & { definitionOfDone?: string; hold?: { line: string; then: string } };
type ModelRequest = { firstUserText: string; phase: string };

/** An instance whose account `intern` is on a fake mail server, with the fake model as the pi agent folder's default. */
async function instance(): Promise<{ env: HermeticEnv; server: FakeMailServer }> {
    const env = await createHermeticEnv();
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: FAKE_PROVIDER, defaultModel: FAKE_MODEL }),
    );
    const server = await startFakeMailServer();
    server.addAccount({ address: OWNED, login: OWNED, password: PASSWORD });
    await writeFile(
        join(env.configDir, "config.toml"),
        `[[mail_account]]\nname = "intern"\nkind = "owned"\naddress = "${OWNED}"\n` +
            `imap_host = "127.0.0.1"\nimap_port = ${server.imapPort}\nimap_security = "none"\n` +
            `smtp_host = "127.0.0.1"\nsmtp_port = ${server.smtpPort}\nsmtp_security = "none"\n` +
            `auth = "password_command"\npassword_command = ["printf", "%s", "${PASSWORD}"]\n`,
    );
    return { env, server };
}

const launch = (env: HermeticEnv, jobCrashAt?: "job-blocked"): DaemonProcess =>
    startDaemon({
        hermetic: env,
        script: "mail-request-complete",
        turnEndRule: false,
        ...(jobCrashAt !== undefined && { jobCrashAt }),
    });

/**
 * Starts a daemon that dies at the `job-blocked` write point of the held complete of a request job of `intern`, and
 * leaves the job's number and its lead's id. `queued` is input the lead is given while its last request is pending.
 */
async function crashAtHeldComplete(
    env: HermeticEnv,
    server: FakeMailServer,
    queued?: string,
): Promise<{ jobId: string; leadId: string }> {
    const first = launch(env, "job-blocked");
    await first.ready;
    await until(
        "intake to watch the inbox",
        async () => (first.stderr().includes("mail intake watching") ? true : undefined),
        {
            timeoutMs: WAIT_MS,
        },
    );
    server.deliver(
        OWNED,
        `From: ${SENDER}\r\nTo: ${OWNED}\r\nSubject: ${SUBJECT}\r\nMessage-ID: <report@example.test>\r\n\r\nplease look\r\n`,
    );
    const job = await until(
        "the lead to define the work",
        async () => {
            const { jobs } = (await first.invoke("jobs.list", {})) as { jobs: JobView[] };
            const [listed] = jobs;
            if (listed === undefined) return undefined;
            const found = (await jobOf(first, listed.id)) as HeldJob;
            return found.definitionOfDone === undefined ? undefined : found;
        },
        { timeoutMs: WAIT_MS },
    );
    const leadId = job.leadConversation as string;
    await untilStatus(first, leadId, "running");
    await first.invoke("mail.accounts.remove", { name: "intern" });
    if (queued !== undefined) {
        await first.invoke("conversations.submit", {
            conversationId: leadId,
            content: queued,
            requestId: "note-1",
            busyMode: "followUp",
        });
    }
    first.releaseRuns();
    await untilKilled(first);
    return { jobId: job.id, leadId };
}

/** The repair entries of the job, by rule. */
async function repairRules(daemon: DaemonProcess, job: string): Promise<number[]> {
    const { entries } = (await daemon.invoke("jobs.history.list", { job, limit: 200 })) as { entries: HistoryEntry[] };
    return entries.filter((entry) => entry.field === "repair").map((entry) => (entry.new as { rule: number }).rule);
}

/** The model requests the daemon received after the host resumed. */
async function requestsAfterResume(daemon: DaemonProcess): Promise<ModelRequest[]> {
    const requests = (await daemon.invoke("test.modelRequests", {})) as ModelRequest[];
    return requests.slice(requests.findIndex((request) => request.firstUserText === RESUME_MARKER) + 1);
}

describe("kill -9 after a held complete and before the lead's run is aborted", () => {
    it("aborts the lead's run at the next start, keeps the job held and makes no model request (AC-1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const { env, server } = await instance();
        const { jobId, leadId } = await crashAtHeldComplete(env, server);

        const second = launch(env);
        await second.ready;

        const stored = (await jobOf(second, jobId)) as HeldJob;
        assert.equal(stored.status, "blocked");
        assert.equal(stored.hold?.then, "complete");
        assert.ok(stored.hold?.line.includes(HELD_LINE_PART), stored.hold?.line);
        await untilStatus(second, leadId, "parked");
        assert.deepEqual(
            await second.invoke("tasks.live", { conversationId: leadId }),
            [],
            "the lead's run is aborted",
        );
        assert.deepEqual(await requestsAfterResume(second), [], "the lead makes no model request");
        assert.equal((await jobOf(second, jobId)).status, "blocked", "the job is still Blocked");
    });

    it("leaves the job Blocked with its hold and the lead's untaken input untaken (AC-2)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const { env, server } = await instance();
        const { jobId, leadId } = await crashAtHeldComplete(env, server, STEER);

        const second = launch(env);
        await second.ready;
        await untilStatus(second, leadId, "parked");

        const stored = (await jobOf(second, jobId)) as HeldJob;
        assert.equal(stored.status, "blocked");
        assert.equal(stored.hold?.then, "complete");
        assert.equal(await userInputsWith(second, leadId, STEER), 0, "the lead took no input");
        assert.ok(!(await repairRules(second, jobId)).includes(3), "rule 3 did not apply");
        assert.deepEqual(await requestsAfterResume(second), [], "the lead makes no model request");
        assert.equal((await listingOf(second, leadId)).status, "parked");
    });
});

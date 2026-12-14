import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { writeMail } from "../../src/mail/mail_store.ts";
import { leadConversationOf } from "../../src/service/job_operations.ts";
import { runBob } from "../support/bob_process.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import {
    ANA,
    type DaemonWorld,
    heldCompletion,
    heldCompletionScript,
    OTHER,
    REPORT,
    startDaemonWorld,
    startOtherServer,
    TEST_TIMEOUT_MS,
    WAIT_MS as WORLD_WAIT_MS,
} from "../support/held_mail_world.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const ANSWER_TEXT = "use the staging database";
const BLOCKED_REASON = "which database should I use?";

type JobView = { id: string; number: string; status: string; leadConversation?: string };
type Fixture = { env: HermeticEnv; daemon: DaemonProcess };

async function readyDaemon(): Promise<Fixture> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({ hermetic: env, turnEndRule: false });
    await daemon.ready;
    return { env, daemon };
}

const getJob = async (daemon: DaemonProcess, job: string) => (await daemon.invoke("jobs.get", { job })) as JobView;

async function waitForStatus(daemon: DaemonProcess, job: string, status: string): Promise<void> {
    await until(`${job} to be ${status}`, async () => (await getJob(daemon, job)).status === status, {
        timeoutMs: WAIT_MS,
    });
}

async function startedJob(daemon: DaemonProcess): Promise<JobView> {
    const created = (await daemon.invoke("jobs.create", { text: "Pick the database" })) as JobView;
    await waitForStatus(daemon, created.id, "in_progress");
    return getJob(daemon, created.id);
}

async function blockedJob(daemon: DaemonProcess): Promise<JobView> {
    const job = await startedJob(daemon);
    await daemon.invoke("test.blockJob", { job: job.id, reason: BLOCKED_REASON });
    await waitForStatus(daemon, job.id, "blocked");
    return job;
}

const bob = (fixture: Fixture, args: string[]) =>
    runBob(args, { runtimeDir: fixture.env.runtimeDir, env: fixture.env.env });

async function transcriptOf(daemon: DaemonProcess, conversationId: string): Promise<string> {
    return JSON.stringify(await daemon.invoke("conversations.entries", { conversationId, limit: 500 }));
}

describe("bob jobs answer", () => {
    it("sends the text to the lead of a Blocked job, records the command line way in and resumes the job", async () => {
        const fixture = await readyDaemon();
        const job = await blockedJob(fixture.daemon);

        const result = await bob(fixture, ["jobs", "answer", job.number, ANSWER_TEXT]);

        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, `sent to ${job.number}'s lead\n`);
        const transcript = await transcriptOf(fixture.daemon, job.leadConversation as string);
        assert.ok(transcript.includes(ANSWER_TEXT), transcript);
        assert.ok(transcript.includes("command line"), transcript);
        await waitForStatus(fixture.daemon, job.id, "in_progress");
    });

    it("prints the service's code and message on standard error and exits 1 for an unknown job", async () => {
        const fixture = await readyDaemon();

        const result = await bob(fixture, ["jobs", "answer", "C-999", ANSWER_TEXT]);

        assert.equal(result.status, 1);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /^not_found: /);
    });

    it("prints exactly the answer of conversations.submit with --json", async () => {
        const fixture = await readyDaemon();
        const job = await blockedJob(fixture.daemon);

        const result = await bob(fixture, ["jobs", "answer", job.number, ANSWER_TEXT, "--json"]);

        assert.equal(result.status, 0, result.stderr);
        const printed = JSON.parse(result.stdout) as Record<string, unknown>;
        assert.deepEqual(Object.keys(printed).sort(), ["submissionId"]);
        assert.equal(typeof printed.submissionId, "string");
    });

    it("prints conflict and the service's message on standard error and exits 1 for a Done job", async () => {
        const fixture = await readyDaemon();
        const job = await startedJob(fixture.daemon);
        await fixture.daemon.invoke("jobs.cancel", { job: job.id, justification: "Not needed" });

        const result = await bob(fixture, ["jobs", "answer", job.number, ANSWER_TEXT]);

        assert.equal(result.status, 1);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /^conflict: .+\n$/);
    });

    it("submits nothing and exits 1 saying the job has no lead conversation when it was cancelled before its lead", async () => {
        const fixture = await readyDaemon();
        const job = (await fixture.daemon.invoke("test.createJobCancelledBeforeLead", {
            text: "Pick the database",
        })) as JobView;
        assert.equal(job.leadConversation, undefined);

        const result = await bob(fixture, ["jobs", "answer", job.number, ANSWER_TEXT]);

        assert.equal(result.status, 1);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /no lead conversation/);
    });
});

const HELPDESK = "helpdesk";

type HeldWorld = { world: DaemonWorld; other: Awaited<ReturnType<typeof startOtherServer>> };

const bobIn = (world: DaemonWorld, args: string[]) =>
    runBob(args, { runtimeDir: world.env.runtimeDir, env: world.env.env });

// The account a team member names to release a held job: ready and sending through the second fake mail server.
async function withHelpdesk(world: DaemonWorld): Promise<HeldWorld["other"]> {
    const other = await startOtherServer();
    await world.createAccount(HELPDESK, other, OTHER);
    await world.untilReady(HELPDESK);
    return other;
}

describe("bob jobs answer of a held job", { timeout: TEST_TIMEOUT_MS }, () => {
    it("prints the conflict refusal and exits 1 when given a text for a job held for the removed account, ac_1", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const world = await startDaemonWorld(heldCompletionScript(hold), { hasSocket: true });
        const held = await heldCompletion(world, release);
        const { number } = await world.ctx.jobStore.getJob(held.id);

        const result = await bobIn(world, ["jobs", "answer", number, "any news?"]);

        assert.equal(result.status, 1, result.stderr);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /^conflict: .+\n$/);
        assert.equal((await world.ctx.jobStore.getJob(held.id)).status, "blocked");
    });

    it("resumes a job held with its result reply, sends the reply from the named account and completes the job, ac_2", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const world = await startDaemonWorld(heldCompletionScript(hold), { hasSocket: true });
        const held = await heldCompletion(world, release);
        const { number } = await world.ctx.jobStore.getJob(held.id);
        const other = await withHelpdesk(world);

        const result = await bobIn(world, ["jobs", "answer", number, "--mail-account", HELPDESK]);

        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, `${number} resumed\n`);
        await world.untilDone(held.id);
        await until(
            "the held reply to be sent from the named account",
            () => (other.received().some((mail) => mail.raw.toString().includes(REPORT)) ? true : undefined),
            { timeoutMs: WORLD_WAIT_MS },
        );
    });

    it("delivers the text to the lead of a job held at a turn end and exits 0, ac_3", async () => {
        const { promise: hold, resolve: release } = Promise.withResolvers<void>();
        const world = await startDaemonWorld({ "Running work": [{ hold }] }, { turnEndRule: true, hasSocket: true });
        const job = await world.heldJobOf("Running work");
        await writeMail(world.ctx.jobStore, (tx) =>
            tx.insertOutbox({
                key: `question:${job.id}:1`,
                job: job.id,
                account: "intern",
                kind: "question",
                recipients: [ANA],
                subject: "Owed",
                mailText: "Owed text",
                inReplyTo: null,
                references: null,
            }),
        );
        await world.invoke("mail.accounts.remove", { name: "intern" });
        release();
        const held = await world.untilBlocked(job.id);
        assert.equal(held.hold?.then, "resume");
        await withHelpdesk(world);

        const result = await bobIn(world, ["jobs", "answer", held.number, "go on", "--mail-account", HELPDESK]);

        assert.equal(result.status, 0, result.stderr);
        const lead = (await leadConversationOf(world.ctx.host, job.id)) as string;
        const { entries } = await world.ctx.host.readEntries(lead, { limit: 1000 });
        assert.ok(JSON.stringify(entries).includes("go on"));
    });

    it("prints the usage error and exits 2 when given neither a text nor --mail-account, ac_4", async () => {
        const fixture = await readyDaemon();
        const job = await blockedJob(fixture.daemon);

        const result = await bob(fixture, ["jobs", "answer", job.number]);

        assert.equal(result.status, 2);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /^Missing argument <text>/);
        assert.match(result.stderr, /Usage: bob jobs <command> \[options\]/);
        assert.equal((await getJob(fixture.daemon, job.id)).status, "blocked");
    });
});

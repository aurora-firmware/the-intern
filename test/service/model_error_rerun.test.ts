/**
 * The jobs a pi agent error blocked run again by themselves (S-004 REQ-006, ADR-019 decision 5): once the error is
 * cleared, once the lead moves to a model without one, and once a removed mail account no longer holds the job. The
 * crash cases are in `jobs_crash.test.ts`.
 */
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolveInstanceDirs } from "../../src/daemon/state_layout.ts";
import { openHostDatabase } from "../../src/host/harness_host.ts";
import { changeSeat, readConversationMeta } from "../../src/host/seating.ts";
import { blockJob, RERUN_NOTE } from "../../src/jobs/job_actions.ts";
import { writeMail } from "../../src/mail/mail_store.ts";
import { CHECK_TEXT, type ModelCheckResult } from "../../src/models/model_errors.ts";
import { leadConversationOf } from "../../src/service/job_operations.ts";
import type { DaemonStatus } from "../../src/service/status_operation.ts";
import {
    type AnswerSwitch,
    type DaemonProcess,
    type ModelRequestRecord,
    SHORT_READ_PERIOD_MS,
    startDaemon,
    stepsInput,
} from "../support/daemon_process.ts";
import { ANA, OTHER, startDaemonWorld, startOtherServer } from "../support/held_mail_world.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { waitForJobStatus } from "../support/job_status.ts";
import {
    DAEMON_AUTHOR,
    entriesOf,
    historyOf,
    type JobView,
    jobOf,
    steersWith,
    TEST_TIMEOUT_MS,
    untilKilled,
    untilStatus,
} from "../support/jobs_crash_support.ts";
import { scaled } from "../support/time_scale.ts";
import { start as startInProcess } from "../support/turn_end_fixture.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const FAUX_1 = "faux/faux-1";
const FAUX_2 = "faux/faux-2";
const FIRST = "the session of this account ended";
const LATER = "the usage limit of this account is reached";
const ASK = stepsInput({ toolCall: { name: "block_job", arguments: { reason: "which build?" } } });

type Start = Partial<Parameters<typeof startDaemon>[0]>;

async function boot(env: HermeticEnv, options: Start = {}): Promise<DaemonProcess> {
    const daemon = startDaemon({ hermetic: env, script: "steps", moreModels: ["faux-2"], ...options });
    await daemon.ready;
    return daemon;
}

/** Sets how the model answers the requests of conversations; a check of the connection is answered. */
const setAnswers = (daemon: DaemonProcess, model: string, answers: Pick<AnswerSwitch, "error" | "isHeld"> = {}) =>
    daemon.invoke("test.setAnswers", { model: model.split("/")[1], requests: "conversations", ...answers });
const failChecks = (daemon: DaemonProcess, model: string) =>
    daemon.invoke("test.setAnswers", { model: model.split("/")[1], requests: "checks", error: LATER });

const check = async (daemon: DaemonProcess) => (await daemon.invoke("models.check", {})) as ModelCheckResult;
const statusOf = async (daemon: DaemonProcess) => (await daemon.invoke("daemon.status", {})) as DaemonStatus;
const modelsWithErrors = async (daemon: DaemonProcess) =>
    (await statusOf(daemon)).modelErrors.map(({ model }) => model);
const requestsOf = async (daemon: DaemonProcess) =>
    (await daemon.invoke("test.modelRequests", {})) as ModelRequestRecord[];
const leadOf = (job: JobView) => job.leadConversation as string;
const notesOf = (daemon: DaemonProcess, job: JobView) => steersWith(daemon, leadOf(job), RERUN_NOTE);

/** A job on the model, once it is Blocked and its lead is parked. */
async function blockedJob(daemon: DaemonProcess, text: string, model = FAUX_1): Promise<JobView> {
    const job = (await daemon.invoke("jobs.create", { text, model })) as JobView;
    await waitForJobStatus(async () => (await jobOf(daemon, job.id)).status, "blocked");
    await untilStatus(daemon, leadOf(job), "parked");
    return job;
}

/** The job is In progress without a reason, by one resume of the daemon with one note. */
async function assertResumed(daemon: DaemonProcess, job: JobView): Promise<void> {
    const stored = await jobOf(daemon, job.id);
    assert.deepEqual([stored.status, stored.blockedReason], ["in_progress", undefined]);
    const change = (await historyOf(daemon, job.id)).findLast((entry) => entry.field === "status");
    assert.deepEqual([change?.old, change?.new, change?.author], ["blocked", "in_progress", DAEMON_AUTHOR]);
    const steers = (await entriesOf(daemon, leadOf(job))).filter(({ kind }) => kind === "intern.steer");
    assert.deepEqual(
        steers.map(({ data }) => data as { actor: unknown; content: string }).map((d) => [d.actor, d.content]),
        [[DAEMON_AUTHOR, RERUN_NOTE]],
    );
}

async function assertStaysBlocked(daemon: DaemonProcess, job: JobView): Promise<void> {
    assert.equal((await jobOf(daemon, job.id)).status, "blocked");
    assert.equal(await notesOf(daemon, job), 0, "the lead got no note");
}

describe("the jobs of a pi agent error that is cleared", () => {
    it("resume with one note, also while a mail account fails, and no other job resumes, ac_006_4", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await createHermeticEnv();
        const account =
            '\n[[mail_account]]\nname = "intern"\nkind = "owned"\naddress = "bob@example.test"\n' +
            'imap_host = "127.0.0.1"\nimap_port = 1\nimap_security = "none"\n' +
            'smtp_host = "127.0.0.1"\nsmtp_port = 1\nsmtp_security = "none"\n' +
            'auth = "password_command"\npassword_command = ["printf", "%s", "pw"]\n';
        await writeFile(join(env.configDir, "config.toml"), account);
        const daemon = await boot(env);
        await until(
            "the failing mail account",
            async () => {
                const { accounts } = (await daemon.invoke("mail.accounts.list", {})) as {
                    accounts: { status: string }[];
                };
                return accounts[0]?.status === "failing";
            },
            { timeoutMs: WAIT_MS },
        );
        const asking = await blockedJob(daemon, ASK);
        for (const model of [FAUX_1, FAUX_2]) await setAnswers(daemon, model, { error: FIRST });
        const jobs = [await blockedJob(daemon, "the first job"), await blockedJob(daemon, "the second job")];
        const other = await blockedJob(daemon, "a job on the other model", FAUX_2);
        await setAnswers(daemon, FAUX_1, { isHeld: true });
        await failChecks(daemon, FAUX_2);

        assert.deepEqual((await check(daemon)).cleared, [FAUX_1]);

        for (const job of jobs) await assertResumed(daemon, job);
        await assertStaysBlocked(daemon, other);
        await assertStaysBlocked(daemon, asking);
        assert.equal((await jobOf(daemon, asking.id)).blockedReason, "which build?");
    });

    it("block again when the rerun fails, and resume only once the new error clears, ac_006_6", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const daemon = await boot(await createHermeticEnv());
        await setAnswers(daemon, FAUX_1, { error: FIRST });
        const job = await blockedJob(daemon, "the job that fails twice");
        await setAnswers(daemon, FAUX_1, { error: LATER });

        assert.deepEqual(await check(daemon), { cleared: [FAUX_1], kept: [] });
        await until("the new error", async () => (await jobOf(daemon, job.id)).blockedReason?.includes(LATER), {
            timeoutMs: WAIT_MS,
        });
        await untilStatus(daemon, leadOf(job), "parked");
        // The turn-end rule and the reruns take the jobs in order, so a later block proves this one was handled.
        const marker = await blockedJob(daemon, "a later job");

        assert.equal((await jobOf(daemon, job.id)).status, "blocked");
        assert.equal(await notesOf(daemon, job), 1);
        assert.deepEqual(
            (await statusOf(daemon)).modelErrors.map(({ model, message }) => [model, message]),
            [[FAUX_1, LATER]],
        );
        await setAnswers(daemon, FAUX_1, { isHeld: true });
        await check(daemon);
        assert.equal((await jobOf(daemon, job.id)).status, "in_progress");
        assert.equal(await notesOf(daemon, job), 2);
        assert.equal(await notesOf(daemon, marker), 1);
    });

    it("resume at a start that knows their model, also when still To do as it blocked them, ac_018_3", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await createHermeticEnv();
        const configFile = join(env.configDir, "config.toml");
        await writeFile(configFile, `[roles.bob]\nmodel = "${FAUX_2}"\n`);
        const first = await boot(env, { jobCrashAt: "lead-created" });
        await first.invoke("jobs.create", { text: "the job to start" }).catch(() => undefined);
        await untilKilled(first);
        await rm(configFile);
        const second = await boot(env, { moreModels: [] });
        const { jobs } = (await second.invoke("jobs.list", {})) as { jobs: JobView[] };
        const job = await jobOf(second, (jobs[0] as JobView).id);
        await untilStatus(second, leadOf(job), "parked");
        assert.deepEqual(await modelsWithErrors(second), [FAUX_2]);
        second.signal("SIGTERM");
        await second.exited;
        // Every answer is held, so the lead's run can't end and block the job again before the test reads it.
        const daemon = await boot(env, { script: "gated" });

        await waitForJobStatus(async () => (await jobOf(daemon, job.id)).status, "in_progress");
        await assertResumed(daemon, job);
        const request = await until(
            "the lead's request",
            async () => (await requestsOf(daemon)).find((r) => r.model === "faux-2"),
            { timeoutMs: WAIT_MS },
        );
        assert.match(request.firstUserText, /the job to start/);
    });

    it("start no run of the front desk, which answers the message that is sent again, ac_027_13", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const daemon = await boot(await createHermeticEnv());
        const { conversationId } = (await daemon.invoke("desk.get", {})) as { conversationId: string };
        const submit = (content: string, requestId: string) =>
            daemon.invoke("conversations.submit", { conversationId, content, requestId });
        await setAnswers(daemon, FAUX_1, { error: FIRST });
        await submit("make me a report", "first");
        await until("the error", async () => (await modelsWithErrors(daemon)).length === 1, { timeoutMs: WAIT_MS });
        await untilStatus(daemon, conversationId, "idle");
        await setAnswers(daemon, FAUX_1);

        assert.deepEqual((await check(daemon)).cleared, [FAUX_1]);
        await submit("make me a report", "again");

        await until(
            "the answer",
            async () => JSON.stringify(await entriesOf(daemon, conversationId)).includes("echo: make me a report"),
            { timeoutMs: WAIT_MS },
        );
        const requests = (await requestsOf(daemon)).filter(({ model }) => model !== "");
        assert.deepEqual(
            requests.map(({ lastUserText }) => lastUserText),
            ["make me a report", CHECK_TEXT, "make me a report"],
        );
    });

    it("stay Blocked when they were Blocked before the version that keeps the errors, req_006", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await createHermeticEnv();
        const first = await boot(env);
        const job = await blockedJob(first, stepsInput({ modelError: FIRST }));
        first.signal("SIGTERM");
        await first.exited;
        // The file as job schema version 12 leaves it.
        const db = await openHostDatabase(
            resolveInstanceDirs({ flags: env, env: env.env, homeDir: env.root }).databaseFile,
        );
        await db.exec("DROP TABLE intern_model_errors; ALTER TABLE intern_jobs DROP COLUMN model_error;");
        await db.run("UPDATE intern_schema SET version = 12");
        await db.close();
        const daemon = await boot(env);
        await assertStaysBlocked(daemon, job);
        const later = await blockedJob(daemon, stepsInput({ modelError: FIRST }));
        await setAnswers(daemon, FAUX_1, { isHeld: true });

        await check(daemon);

        await assertResumed(daemon, later);
        await assertStaysBlocked(daemon, job);
    });
});

describe("a job Blocked for a pi agent error whose lead moves", () => {
    for (const [change, more] of [
        ["a seat change", {}],
        ["a reset with a new seat", { reset: {} }],
    ] as const) {
        it(`resumes alone after ${change} to a model without an error, which keeps the error, ac_006_5`, {
            timeout: TEST_TIMEOUT_MS,
        }, async () => {
            const daemon = await boot(await createHermeticEnv());
            await setAnswers(daemon, FAUX_1, { error: FIRST });
            const moved = await blockedJob(daemon, "the job that moves");
            const other = await blockedJob(daemon, "the job that stays");
            await setAnswers(daemon, FAUX_2, { isHeld: true });

            const seat = { conversationId: leadOf(moved), role: "bob", model: FAUX_2, ...more };
            await daemon.invoke("conversations.seat", seat);

            await assertResumed(daemon, moved);
            await assertStaysBlocked(daemon, other);
            assert.deepEqual(await modelsWithErrors(daemon), [FAUX_1]);
            assert.ok(!(await requestsOf(daemon)).some(({ lastUserText }) => lastUserText === CHECK_TEXT));
        });
    }

    it("stays Blocked when its new seat has no model, req_006", { timeout: TEST_TIMEOUT_MS }, async () => {
        const env = await createHermeticEnv();
        const daemon = await boot(env, { timings: { piAgentReadPeriodMs: SHORT_READ_PERIOD_MS } });
        await setAnswers(daemon, FAUX_1, { error: FIRST });
        const job = await blockedJob(daemon, "the job without a model");
        await writeFile(join(env.piAgentDir, "settings.json"), "{}");
        await until("no default model", async () => (await statusOf(daemon)).defaultModel === null, {
            timeoutMs: WAIT_MS,
        });

        const seat = await daemon.invoke("conversations.seat", { conversationId: leadOf(job), role: "bob" });

        assert.equal((seat as { model: string | null }).model, null);
        await assertStaysBlocked(daemon, job);
    });

    it("resumes once it is Blocked when the lead moved after its run had failed, ac_006_5", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const started = await startInProcess({});
        const { host } = started.ctx;
        const { role } = started.leadSeat();
        let hasMoved = false;
        started.hooks.onWrite = async (point, jobId) => {
            const leadId = (await leadConversationOf(host, jobId)) as string;
            if (point === "lead-created") {
                const seat = { ...started.leadSeat(), model: "gone/model-g" };
                await changeSeat(host, leadId, { seat, actor: { kind: "daemon" } });
            } else if (point === "turn-ended" && !hasMoved) {
                hasMoved = true;
                await started.invoke("conversations.seat", { conversationId: leadId, role });
            }
        };

        const job = await started.createJob("move me");

        const reasonOf = async () => (await started.ctx.jobStore.getJob(job.id)).blockedReason;
        await until("the end of the rerun", async () => (await reasonOf()) === "no definition of done", {
            timeoutMs: WAIT_MS,
        });
        const statuses = (await started.statusChanges(job.id)).map((entry) => entry.new);
        assert.deepEqual(statuses.slice(-4), ["in_progress", "blocked", "in_progress", "blocked"]);
        const notes = (await started.steersOf(job.leadConversation)).map(({ content }) => content);
        assert.deepEqual(notes, [RERUN_NOTE]);
    });
});

describe("a rerun of several jobs", () => {
    const QUESTION = "which build?";
    const TEXT = "use build 42";
    const OTHER_MODEL = "faux/another-model";
    const LEAD_AUTHOR = { kind: "agent", conversationId: "lead", role: "bob" } as const;

    /** Two In progress jobs with idle leads, and the ways to block and answer them. The turn-end rule is off. */
    async function twoJobs() {
        const started = await startInProcess({ "job one": [], "job two": [] }, { turnEndRule: false });
        const { host, jobStore } = started.ctx;
        const untilIdle = (lead: string) => until("the idle lead", () => started.isIdle(lead), { timeoutMs: WAIT_MS });
        const create = async (text: string) => {
            const job = await started.createJob(text);
            await until("the job's start", async () => (await started.status(job.id)) === "in_progress", {
                timeoutMs: WAIT_MS,
            });
            await untilIdle(job.leadConversation);
            return job;
        };
        type Created = Awaited<ReturnType<typeof create>>;
        const one = await create("job one");
        const two = await create("job two");
        // The leads are on this model: with its error the block itself starts no rerun.
        const seatModel = started.leadSeat().model as string;
        const fail = (job: Created, model = seatModel) => {
            const failure = { kind: "failed", model, message: FIRST } as const;
            return blockJob(started.jobDeps, job.id, FIRST, { kind: "daemon" }, undefined, undefined, failure);
        };
        const ask = (job: Created) => blockJob(started.jobDeps, job.id, QUESTION, LEAD_AUTHOR);
        const answer = async (job: Created) => {
            await started.invoke("jobs.resume", { job: job.id, text: TEXT });
            await untilIdle(job.leadConversation);
        };
        const seatOn = async (job: Created, model: string) => {
            const seat = { ...started.leadSeat(), model };
            await changeSeat(host, job.leadConversation, { seat, actor: { kind: "daemon" } });
        };
        const stateOf = async (job: Created) => {
            const { status, blockedReason } = await jobStore.getJob(job.id);
            const steers = (await started.steersOf(job.leadConversation)).map(({ content }) => content);
            return { status, blockedReason, steers };
        };
        return { ...started, model: seatModel, one, two, fail, ask, answer, seatOn, stateOf };
    }

    type World = Awaited<ReturnType<typeof twoJobs>>;

    /** Runs `act` once, at the first arrival at the write point. */
    const once = (world: World, at: string, act: () => Promise<void>): void => {
        let hasRun = false;
        world.hooks.onWrite = async (point) => {
            if (point !== at || hasRun) return;
            hasRun = true;
            await act();
        };
    };

    it("leaves a later job Blocked that was answered and then asked a question meanwhile, ac_006_4", async () => {
        const world = await twoJobs();
        await world.fail(world.one);
        await world.fail(world.two);
        once(world, "model-error-cleared", async () => {
            await world.answer(world.two);
            await world.ask(world.two);
        });

        await world.ctx.modelErrors.remove([world.model]);

        assert.equal((await world.stateOf(world.one)).status, "in_progress");
        const expected = { status: "blocked", blockedReason: QUESTION, steers: [TEXT] };
        assert.deepEqual(await world.stateOf(world.two), expected);
    });

    it("leaves a later job Blocked that was answered and then failed anew meanwhile, ac_006_6", async () => {
        const world = await twoJobs();
        await world.fail(world.one);
        await world.fail(world.two);
        once(world, "model-error-cleared", async () => {
            await world.answer(world.two);
            await world.seatOn(world.two, OTHER_MODEL);
            await world.fail(world.two, OTHER_MODEL);
        });

        await world.ctx.modelErrors.remove([world.model]);
        await world.ctx.modelErrors.rerun();

        assert.equal((await world.stateOf(world.one)).status, "in_progress");
        const { status, steers } = await world.stateOf(world.two);
        assert.deepEqual([status, steers], ["blocked", [TEXT]]);
    });

    it("leaves the question of a job that was answered after its note and asked again, ac_006_4", async () => {
        const world = await twoJobs();
        await world.fail(world.one);
        once(world, "rerun-noted", async () => {
            await world.answer(world.one);
            await world.ask(world.one);
        });

        await world.ctx.modelErrors.remove([world.model]);

        const expected = { status: "blocked", blockedReason: QUESTION, steers: [RERUN_NOTE, TEXT] };
        assert.deepEqual(await world.stateOf(world.one), expected);
    });

    it("keeps a job held that a removed mail account holds after its note, ac_006_7", async () => {
        const world = await twoJobs();
        await world.fail(world.one);
        once(world, "rerun-noted", async () => {
            await world.ctx.jobStore.transaction((tx) => tx.holdBlocked(world.one.id, "the mail is held"));
        });

        await world.ctx.modelErrors.remove([world.model]);

        const { status, hold } = await world.ctx.jobStore.getJob(world.one.id);
        assert.deepEqual([status, hold?.line], ["blocked", "the mail is held"]);
    });

    it("takes the job that has been Blocked the longest first, req_006", async () => {
        const world = await twoJobs();
        await world.fail(world.two);
        const blockedAt = Date.now();
        await until("a later time of the next block", () => Date.now() > blockedAt, { timeoutMs: WAIT_MS });
        await world.fail(world.one);
        await world.invoke("jobs.update", { job: world.two.id, definitionOfDone: "the report is filed" });
        const order: string[] = [];
        world.hooks.onWrite = (point, jobId) => {
            if (point === "model-error-cleared") order.push(jobId);
        };

        await world.ctx.modelErrors.remove([world.model]);

        assert.deepEqual(order, [world.two.id, world.one.id]);
    });
});

describe("a job Blocked for a pi agent error and held for a removed mail account", () => {
    it("stays Blocked when the error clears, and resumes once an account is named, ac_006_7", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const hold = Promise.withResolvers<void>();
        const world = await startDaemonWorld({ "Blocked work": [{ hold: hold.promise }] });
        const { jobStore, host, modelErrors } = world.ctx;
        const job = await world.heldJobOf("Blocked work");
        const lead = (await leadConversationOf(host, job.id)) as string;
        hold.resolve();
        await until("the end of the lead's run", async () => (await host.conversationInfo(lead))?.busy === false, {
            timeoutMs: WAIT_MS,
        });
        const model = (await readConversationMeta(host, lead))?.seat.model as string;
        const deps = { ctx: world.ctx, options: world.jobOptions };
        const failure = { kind: "failed", model, message: FIRST } as const;
        await blockJob(deps, job.id, FIRST, { kind: "daemon" }, undefined, undefined, failure);
        await writeMail(jobStore, (tx) =>
            tx.insertOutbox({
                key: "question:owed",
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
        assert.ok((await jobStore.getJob(job.id)).hold, "the job is held");
        const notes = async () =>
            JSON.stringify((await host.readEntries(lead, { limit: 200 })).entries).split(RERUN_NOTE).length - 1;

        await modelErrors.remove([model]);

        assert.deepEqual(await modelErrors.list(), []);
        assert.equal((await jobStore.getJob(job.id)).status, "blocked");
        assert.equal(await notes(), 0);
        assert.doesNotMatch(world.log.join(""), /could not run a job again/, "the held job is not tried");

        const other = await startOtherServer();
        await world.createAccount("other", other, OTHER);
        await world.untilReady("other");
        const resumed = (await world.invoke("jobs.resume", { job: job.id, mailAccount: "other" })) as JobView;

        assert.equal(resumed.status, "in_progress");
        assert.equal(await notes(), 1);
    });
});

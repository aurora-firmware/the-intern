import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import { openHostDatabase } from "../../src/host/harness_host.ts";
import {
    JobChangeRefusedError,
    type JobStatusChange,
    type JobStatusChangeWork,
    type JobStatusHook,
    type JobTransaction,
} from "../../src/jobs/job_hooks.ts";
import type { JobAuthor } from "../../src/jobs/job_model.ts";
import { createJobStore, type Job, JobRefusedError, migrateJobStore } from "../../src/jobs/job_store.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";

const lead: JobAuthor = { kind: "agent", conversationId: "c-1", role: "lead" };
const daemon: JobAuthor = { kind: "daemon" };

// A component's own table, which the hooks write to.
const NOTES_TABLE = "CREATE TABLE intern_test_notes (job TEXT NOT NULL, note TEXT NOT NULL)";

async function open() {
    const env = await createHermeticEnv();
    const db = await openHostDatabase(join(env.dataDir, "bob.sqlite"));
    deferCleanup(() => db.close());
    await migrateJobStore(db, COMPONENT_SCHEMAS);
    await db.exec(NOTES_TABLE);
    const failures: unknown[] = [];
    const store = createJobStore(db, { onWriteFailure: (error) => failures.push(error) });
    const { job } = await store.insertJob({
        letter: "C",
        requestText: "do it",
        origin: { kind: "request", wayIn: "command line" },
        leadStart: {},
    });
    await store.applyAction(job.id, "start", {}, daemon);
    await store.updateFields(job.id, { definitionOfDone: "it is done" }, daemon);
    const notes = async () =>
        (await db.all<{ job: string; note: string }>("SELECT job, note FROM intern_test_notes")).map((row) => ({
            ...row,
        }));
    const historyLength = async () => (await store.listHistory(job.id, {})).entries.length;
    return { db, store, job, failures, notes, historyLength };
}

// A hook that records each change it is asked about and answers with the given work.
function recording(work?: (change: JobStatusChange) => JobStatusChangeWork | undefined) {
    const asked: JobStatusChange[] = [];
    const hook: JobStatusHook = async (change) => {
        asked.push(change);
        return work?.(change);
    };
    return { asked, hook };
}

const noteWrite =
    (note: string): JobStatusChangeWork["write"] =>
    async (tx, job) => {
        await tx.run("INSERT INTO intern_test_notes (job, note) VALUES (?, ?)", job.id, note);
    };

describe("a job status-change hook", () => {
    it("is asked before the write with the action, the job as it was, the author and the change's text", async () => {
        const { store, job } = await open();
        const { asked, hook } = recording();
        store.onStatusChange(hook);

        await store.applyAction(job.id, "block", { blockedReason: "why", questionText: "Which one?" }, lead);
        await store.applyAction(job.id, "resume", {}, lead);
        await store.applyAction(job.id, "complete", { justification: "done", answer: { text: "Here." } }, lead);

        assert.deepEqual(
            asked.map((change) => [change.action, change.job.status, change.author, change.text]),
            [
                ["block", "in_progress", lead, "Which one?"],
                ["resume", "blocked", lead, undefined],
                ["complete", "in_progress", lead, "Here."],
            ],
        );
    });

    it("refuses the change with nothing written, and the refusal is no failed write", async () => {
        const { store, job, failures, notes, historyLength } = await open();
        const before = await historyLength();
        let committed = 0;
        store.onStatusChange(async () => ({ write: noteWrite("first"), committed: () => committed++ }));
        store.onStatusChange(async ({ job: asked }) => {
            throw new JobChangeRefusedError(asked.id, "needs a text");
        });

        await assert.rejects(store.applyAction(job.id, "block", { blockedReason: "why" }, lead), {
            name: "JobChangeRefusedError",
            message: "needs a text",
        });

        assert.equal((await store.getJob(job.id)).status, "in_progress");
        assert.equal(await historyLength(), before);
        assert.deepEqual(await notes(), []);
        assert.equal(committed, 0);
        assert.deepEqual(failures, []);
    });

    it("writes the hook's work in the status write's transaction, then reports, then calls committed", async () => {
        const { store, job, notes } = await open();
        const order: string[] = [];
        let writtenWith: Job | undefined;
        store.onCommit(() => order.push("reported"));
        store.onStatusChange(async () => ({
            write: async (tx, before) => {
                writtenWith = before;
                order.push("write");
                await tx.run("INSERT INTO intern_test_notes (job, note) VALUES (?, ?)", before.id, "owed");
            },
            committed: () => order.push("committed"),
        }));

        await store.applyAction(job.id, "block", { blockedReason: "why" }, lead);

        assert.deepEqual(order, ["write", "reported", "committed"]);
        assert.equal(writtenWith?.status, "in_progress");
        assert.deepEqual(await notes(), [{ job: job.id, note: "owed" }]);
        assert.equal((await store.getJob(job.id)).status, "blocked");
    });

    it("rolls the hook's write back with the status write when that write fails, and calls no committed", async () => {
        const { store, job, failures, notes, historyLength } = await open();
        const before = await historyLength();
        let committed = 0;
        store.onStatusChange(async () => ({ write: noteWrite("owed"), committed: () => committed++ }));
        store.onStatusChange(async () => ({
            write: async () => {
                throw new Error("the disk is full");
            },
        }));

        await assert.rejects(store.applyAction(job.id, "block", { blockedReason: "why" }, lead), /the disk is full/);

        assert.equal((await store.getJob(job.id)).status, "in_progress");
        assert.equal(await historyLength(), before);
        assert.deepEqual(await notes(), []);
        assert.equal(committed, 0);
        assert.equal(failures.length, 1);
    });

    it("rolls the hook's write back when the job store refuses the rest of the write", async () => {
        const { store, job, failures, notes } = await open();
        store.onStatusChange(async () => ({ write: noteWrite("owed") }));
        const answer = { text: "Here.", stagedFiles: ["not-a-staged-file"] };

        await assert.rejects(
            store.applyAction(job.id, "complete", { justification: "done", answer }, lead),
            JobRefusedError,
        );

        assert.equal((await store.getJob(job.id)).status, "in_progress");
        assert.deepEqual(await notes(), []);
        assert.deepEqual(failures, []);
    });

    it("fails the call with nothing written when a hook's ask throws, and that is no failed write", async () => {
        const { store, job, failures, historyLength } = await open();
        const before = await historyLength();
        store.onStatusChange(async () => {
            throw new Error("could not read");
        });

        await assert.rejects(store.applyAction(job.id, "block", { blockedReason: "why" }, lead), /could not read/);

        assert.equal((await store.getJob(job.id)).status, "in_progress");
        assert.equal(await historyLength(), before);
        assert.deepEqual(failures, []);
    });

    it("is no longer asked once it is removed", async () => {
        const { store, job } = await open();
        const { asked, hook } = recording();
        const remove = store.onStatusChange(hook);

        remove();
        await store.applyAction(job.id, "block", { blockedReason: "why" }, lead);

        assert.deepEqual(asked, []);
        assert.equal((await store.getJob(job.id)).status, "blocked");
    });

    it("keeps the write committed when committed throws, and reports the throw", async () => {
        const env = await createHermeticEnv();
        const db = await openHostDatabase(join(env.dataDir, "bob.sqlite"));
        deferCleanup(() => db.close());
        await migrateJobStore(db, COMPONENT_SCHEMAS);
        const thrown: unknown[] = [];
        const store = createJobStore(db, { onListenerError: (error) => thrown.push(error) });
        const origin = { kind: "request", wayIn: "command line" } as const;
        const { job } = await store.insertJob({ letter: "C", requestText: "r", origin, leadStart: {} });
        store.onStatusChange(async () => ({
            committed: () => {
                throw new Error("the wake failed");
            },
        }));

        const started = await store.applyAction(job.id, "start", {}, daemon);

        assert.equal(started.status, "in_progress");
        assert.equal(thrown.length, 1);
    });
});

describe("a job read hook", () => {
    it("adds its fields to the job, in the order of registration, until it is removed", async () => {
        const { store, job } = await open();
        const removeFirst = store.onRead(async (read) => ({ first: read.number, shared: 1 }));
        store.onRead(async () => ({ shared: 2 }));
        store.onRead(async () => undefined);

        assert.deepEqual(await store.readAdditions(job), { first: job.number, shared: 2 });
        removeFirst();
        assert.deepEqual(await store.readAdditions(job), { shared: 2 });
    });
});

describe("a component's job store transaction", () => {
    it("commits its SQL and its mail history entry together", async () => {
        const { store, job, notes } = await open();

        await store.transaction(async (tx) => {
            await tx.run("INSERT INTO intern_test_notes (job, note) VALUES (?, ?)", job.id, "kept");
            await tx.addMailHistory(job.id, { mail: "not_sent", from: "a@x", to: [], subject: "s" }, daemon);
        });

        assert.deepEqual(await notes(), [{ job: job.id, note: "kept" }]);
        const entries = (await store.listHistory(job.id, {})).entries.filter((entry) => entry.field === "mail");
        assert.deepEqual(
            entries.map((entry) => entry.new),
            [{ mail: "not_sent", from: "a@x", to: [], subject: "s", text: "result reply not sent: no answer" }],
        );
        const read = await store.read((tx) => tx.all<{ note: string }>("SELECT note FROM intern_test_notes"));
        assert.deepEqual(
            read.map(({ note }) => note),
            ["kept"],
        );
    });

    it("rolls back everything it wrote when its work throws, which is a failed write", async () => {
        const { store, job, failures, notes, historyLength } = await open();
        const before = await historyLength();

        await assert.rejects(
            store.transaction(async (tx) => {
                await tx.run("INSERT INTO intern_test_notes (job, note) VALUES (?, ?)", job.id, "lost");
                await tx.addMailHistory(job.id, { mail: "sent", from: "a@x", to: ["b@x"], subject: "s" }, daemon);
                throw new Error("the disk is full");
            }),
            /the disk is full/,
        );

        assert.deepEqual(await notes(), []);
        assert.equal(await historyLength(), before);
        assert.equal(failures.length, 1);
    });
});

describe("a write that commits with a job's creation", () => {
    it("runs in the insert's transaction for a new job, and not for a repeat of its key", async () => {
        const { store, notes } = await open();
        const calls: string[] = [];
        const input = {
            letter: "E" as const,
            requestText: "mail",
            origin: { kind: "request", wayIn: "email" } as const,
            idempotencyKey: "mail:saved-1",
            idempotencyScope: "mail.intake" as const,
            email: { account: "work", savedId: "saved-1" },
            leadStart: {},
            writeOnCreate: async (tx: JobTransaction, jobId: string) => {
                calls.push(jobId);
                await tx.run("INSERT INTO intern_test_notes (job, note) VALUES (?, ?)", jobId, "thread");
            },
        };

        const first = await store.insertJob(input);
        const repeat = await store.insertJob(input);

        assert.equal(repeat.created, false);
        assert.deepEqual(calls, [first.job.id]);
        assert.deepEqual(await notes(), [{ job: first.job.id, note: "thread" }]);
    });

    it("is rolled back with the job when the insert is refused after it", async () => {
        const { db, store, notes } = await open();
        const before = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM intern_jobs");

        await assert.rejects(
            store.insertJob({
                letter: "E",
                requestText: "mail",
                origin: { kind: "request", wayIn: "email" },
                relatedTo: "E-99",
                leadStart: {},
                writeOnCreate: async (tx, jobId) => {
                    await tx.run("INSERT INTO intern_test_notes (job, note) VALUES (?, ?)", jobId, "thread");
                },
            }),
        );

        assert.deepEqual(await notes(), []);
        assert.equal((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM intern_jobs"))?.n, before?.n);
    });
});

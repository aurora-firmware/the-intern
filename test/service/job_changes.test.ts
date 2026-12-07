import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import { openHostDatabase } from "../../src/host/harness_host.ts";
import type { JobStatus } from "../../src/jobs/job_model.ts";
import {
    createJobStore,
    JOB_SCHEMA_VERSION,
    JobSchemaTooNewError,
    migrateJobStore,
    type NewJob,
} from "../../src/jobs/job_store.ts";
import { writeMail } from "../../src/mail/mail_store.ts";
import { BASELINE_JOB_MIGRATIONS } from "../support/baseline_job_schema.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";

type Db = Awaited<ReturnType<typeof openHostDatabase>>;

afterEach(async () => {
    mock.timers.reset();
});

async function openDb(): Promise<Db> {
    const env = await createHermeticEnv();
    const db = await openHostDatabase(join(env.dataDir, "bob.sqlite"));
    deferCleanup(() => db.close());
    return db;
}

async function openMigrated() {
    const db = await openDb();
    await migrateJobStore(db, COMPONENT_SCHEMAS);
    return { db, store: createJobStore(db) };
}

const newJob = (extra: Partial<NewJob> = {}): NewJob => ({
    letter: "C",
    requestText: "a request",
    origin: { kind: "request", wayIn: "command line" },
    leadStart: { role: "lead" },
    ...extra,
});

const lead = { kind: "agent", conversationId: "conv-1", role: "lead" } as const;
const member = { kind: "team_member", wayIn: "command line" } as const;
const daemon = { kind: "daemon" } as const;

const kindsOf = async (db: Db): Promise<string[]> =>
    (await db.all<{ kind: string }>("SELECT kind FROM intern_job_changes ORDER BY seq")).map((row) => row.kind);

describe("job changes written with the change", () => {
    it("writes one row for a creation, a block, an answer and a completion", async () => {
        const { db, store } = await openMigrated();
        const { job } = await store.insertJob(newJob());
        await store.applyAction(job.number, "start", {}, daemon);
        await store.applyAction(job.number, "block", { blockedReason: "need a key" }, lead);
        await store.applyAction(job.number, "resume", {}, daemon);
        await store.applyAction(job.number, "complete", { definitionOfDone: "done", justification: "ok" }, lead);
        assert.deepEqual(await kindsOf(db), ["created", "blocked", "answered", "completed"]);
    });

    it("writes a cancelled row for a cancellation", async () => {
        const { db, store } = await openMigrated();
        const { job } = await store.insertJob(newJob());
        await store.applyAction(job.number, "cancel", { justification: "not needed" }, member);
        assert.deepEqual(await kindsOf(db), ["created", "cancelled"]);
    });

    it("writes none for a start, an edit, a worklog entry, a Related link or a repair or mail entry", async () => {
        const { db, store } = await openMigrated();
        const { job } = await store.insertJob(newJob());
        const other = (await store.insertJob(newJob({ letter: "W" }))).job;
        await store.applyAction(job.number, "start", {}, daemon);
        await store.updateFields(job.number, { title: "Renamed" }, member);
        await store.addWorklog(job.number, "a note", lead);
        await store.relate(job.number, other.number, member);
        await store.recordRepair(job.number, { rule: 1, did: "owed the first input" });
        await writeMail(store, (tx) =>
            tx.addMailHistory(
                job.id,
                { mail: "received", from: "a@example.com", to: ["b@example.com"], subject: "s" },
                daemon,
            ),
        );
        assert.deepEqual(await kindsOf(db), ["created", "created"]);
    });

    it("writes none for a refused action and none for a replayed creation", async () => {
        const { db, store } = await openMigrated();
        const { job } = await store.insertJob(newJob({ idempotencyKey: "k", idempotencyScope: "jobs.create" }));
        await store.insertJob(newJob({ idempotencyKey: "k", idempotencyScope: "jobs.create" }));
        await assert.rejects(store.applyAction(job.number, "resume", {}, daemon));
        assert.deepEqual(await kindsOf(db), ["created"]);
    });
});

describe("listChanges", () => {
    it("lists the changes newest first with kind, time, short number and current title, paged to the last page", async () => {
        const { store } = await openMigrated();
        mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00.000Z") });
        const { job } = await store.insertJob(newJob({ title: "First title" }));
        mock.timers.setTime(Date.parse("2026-01-01T00:00:01.000Z"));
        await store.applyAction(job.number, "start", {}, daemon);
        await store.applyAction(job.number, "block", { blockedReason: "r" }, lead);
        mock.timers.setTime(Date.parse("2026-01-01T00:00:02.000Z"));
        await store.updateFields(job.number, { title: "Current title" }, member);
        await store.applyAction(job.number, "resume", {}, daemon);

        const first = await store.listChanges({ limit: 2 });
        assert.deepEqual(first.changes, [
            { at: "2026-01-01T00:00:02.000Z", kind: "answered", number: job.number, title: "Current title" },
            { at: "2026-01-01T00:00:01.000Z", kind: "blocked", number: job.number, title: "Current title" },
        ]);
        assert.ok(first.cursor);
        const last = await store.listChanges({ limit: 2, cursor: first.cursor });
        assert.deepEqual(last.changes, [
            { at: "2026-01-01T00:00:00.000Z", kind: "created", number: job.number, title: "Current title" },
        ]);
        assert.equal(last.cursor, undefined);
    });

    it("lists equal times newest written first, so a creation lists after the later changes", async () => {
        const { store } = await openMigrated();
        mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00.000Z") });
        const a = (await store.insertJob(newJob())).job;
        const b = (await store.insertJob(newJob({ letter: "W" }))).job;
        await store.applyAction(a.number, "cancel", { justification: "x" }, member);

        const kinds = (await store.listChanges({})).changes.map((change) => `${change.kind} ${change.number}`);
        assert.deepEqual(kinds, [`cancelled ${a.number}`, `created ${b.number}`, `created ${a.number}`]);
        const paged: string[] = [];
        let cursor: string | undefined;
        do {
            const page = await store.listChanges({ limit: 1, cursor });
            paged.push(...page.changes.map((change) => `${change.kind} ${change.number}`));
            cursor = page.cursor;
        } while (cursor !== undefined);
        assert.deepEqual(paged, kinds);
    });

    it("refuses a limit outside 1 to 500 and a cursor it did not return", async () => {
        const { store } = await openMigrated();
        await assert.rejects(store.listChanges({ limit: 0 }), RangeError);
        await assert.rejects(store.listChanges({ limit: 501 }), RangeError);
        await assert.rejects(store.listChanges({ cursor: "nonsense" }), RangeError);
    });
});

describe("countJobs", () => {
    it("counts the jobs in each status, with 0 for a status no job has", async () => {
        const { store } = await openMigrated();
        assert.deepEqual(await store.countJobs(), { to_do: 0, in_progress: 0, blocked: 0, done: 0 });
        const jobs = [];
        for (let i = 0; i < 4; i++) jobs.push((await store.insertJob(newJob())).job);
        await store.applyAction((jobs[0] as { number: string }).number, "start", {}, daemon);
        await store.applyAction((jobs[1] as { number: string }).number, "start", {}, daemon);
        await store.applyAction((jobs[1] as { number: string }).number, "block", { blockedReason: "r" }, lead);
        await store.applyAction((jobs[2] as { number: string }).number, "cancel", { justification: "x" }, member);
        const expected: Record<JobStatus, number> = { to_do: 1, in_progress: 1, blocked: 1, done: 1 };
        assert.deepEqual(await store.countJobs(), expected);
    });
});

describe("migration 7", () => {
    it("fills the changes of a version 6 job created, blocked, answered and completed", async () => {
        const db = await openDb();
        const author = JSON.stringify(daemon);
        await db.transaction(async (tx) => {
            for (let step = 0; step < 6; step++) await tx.exec(BASELINE_JOB_MIGRATIONS[step] as string);
            await tx.run("INSERT INTO intern_schema (id, version) VALUES (1, 6)");
            await tx.run(
                `INSERT INTO intern_jobs (id, letter, n, title, description, definition_of_done, status,
                    resolution_kind, resolution_justification, request_text, origin, lead_start, created_at, updated_at,
                    done_at)
                 VALUES ('j1', 'C', 1, 'Old job', '', 'dod', 'done', 'completed', 'ok', 'r', '{}', 'null',
                    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:04.000Z', '2026-01-01T00:00:04.000Z')`,
            );
            const history: [number, string, string, string][] = [
                [1, "2026-01-01T00:00:01.000Z", "to_do", "in_progress"],
                [2, "2026-01-01T00:00:02.000Z", "in_progress", "blocked"],
                [3, "2026-01-01T00:00:03.000Z", "blocked", "in_progress"],
                [4, "2026-01-01T00:00:04.000Z", "in_progress", "done"],
            ];
            for (const [sequence, at, old, next] of history) {
                await tx.run(
                    `INSERT INTO intern_history (job, sequence, at, author, field, old_value, new_value)
                     VALUES ('j1', ?, ?, ?, 'status', ?, ?)`,
                    sequence,
                    at,
                    author,
                    JSON.stringify(old),
                    JSON.stringify(next),
                );
            }
            await tx.run(
                `INSERT INTO intern_history (job, sequence, at, author, field, old_value, new_value)
                 VALUES ('j1', 5, '2026-01-01T00:00:04.000Z', ?, 'resolution', 'null', '{}')`,
                author,
            );
        });

        await migrateJobStore(db, COMPONENT_SCHEMAS);

        assert.equal(
            (await db.get<{ version: number }>("SELECT version FROM intern_schema"))?.version,
            JOB_SCHEMA_VERSION,
        );
        const { changes } = await createJobStore(db).listChanges({});
        assert.deepEqual(
            changes.map((change) => [change.kind, change.at, change.number, change.title]),
            [
                ["completed", "2026-01-01T00:00:04.000Z", "C-1", "Old job"],
                ["answered", "2026-01-01T00:00:03.000Z", "C-1", "Old job"],
                ["blocked", "2026-01-01T00:00:02.000Z", "C-1", "Old job"],
                ["created", "2026-01-01T00:00:00.000Z", "C-1", "Old job"],
            ],
        );
    });
});

describe("migration 7 for equal times", () => {
    it("fills a creation before a history entry, then each table's rowid, whatever the job IDs sort as", async () => {
        const db = await openDb();
        const author = JSON.stringify(daemon);
        const at = "2026-01-01T00:00:00.000Z";
        await db.transaction(async (tx) => {
            for (let step = 0; step < 6; step++) await tx.exec(BASELINE_JOB_MIGRATIONS[step] as string);
            await tx.run("INSERT INTO intern_schema (id, version) VALUES (1, 6)");
            // The job written first has the ID that sorts last, so neither the ID nor the job number gives the order.
            for (const [id, n] of [
                ["z-job", 1],
                ["a-job", 2],
            ] as const) {
                await tx.run(
                    `INSERT INTO intern_jobs (id, letter, n, title, description, definition_of_done, status, request_text,
                        origin, lead_start, created_at, updated_at)
                     VALUES (?, 'C', ?, ?, '', '', 'blocked', 'r', '{}', 'null', ?, ?)`,
                    id,
                    n,
                    id,
                    at,
                    at,
                );
            }
            for (const [id, sequence] of [
                ["z-job", 1],
                ["a-job", 1],
                ["z-job", 2],
            ] as const) {
                const [old, next] = sequence === 1 ? ["in_progress", "blocked"] : ["blocked", "in_progress"];
                await tx.run(
                    `INSERT INTO intern_history (job, sequence, at, author, field, old_value, new_value)
                     VALUES (?, ?, ?, ?, 'status', ?, ?)`,
                    id,
                    sequence,
                    at,
                    author,
                    JSON.stringify(old),
                    JSON.stringify(next),
                );
            }
        });

        await migrateJobStore(db, COMPONENT_SCHEMAS);

        const rows = await db.all<{ job: string; kind: string }>(
            "SELECT job, kind FROM intern_job_changes ORDER BY seq",
        );
        assert.deepEqual(
            rows.map((row) => `${row.kind} ${row.job}`),
            ["created z-job", "created a-job", "blocked z-job", "blocked a-job", "answered z-job"],
        );
    });
});

describe("job schema version after the current one", () => {
    it("is refused as newer", async () => {
        const db = await openDb();
        await migrateJobStore(db, COMPONENT_SCHEMAS);
        await db.run("UPDATE intern_schema SET version = ?", JOB_SCHEMA_VERSION + 1);
        await assert.rejects(migrateJobStore(db, COMPONENT_SCHEMAS), JobSchemaTooNewError);
    });
});

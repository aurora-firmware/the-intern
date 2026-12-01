import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { openHostDatabase } from "../../src/host/harness_host.ts";
import type { JobAuthor } from "../../src/jobs/job_model.ts";
import {
    createJobStore,
    JOB_MIGRATIONS,
    JOB_SCHEMA_VERSION,
    type JobChange,
    JobRefusedError,
    migrateJobStore,
    type NewJob,
} from "../../src/jobs/job_store.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";

type Db = Awaited<ReturnType<typeof openHostDatabase>>;

const envs: HermeticEnv[] = [];
const databases: Db[] = [];
const author: JobAuthor = { kind: "team_member", wayIn: "web interface" };

afterEach(async () => {
    for (const db of databases.splice(0)) await db.close();
    for (const env of envs.splice(0)) await env.dispose();
});

async function openDb(): Promise<Db> {
    const env = await createHermeticEnv();
    envs.push(env);
    const db = await openHostDatabase(join(env.dataDir, "bob.sqlite"));
    databases.push(db);
    return db;
}

async function openMigrated() {
    const db = await openDb();
    await migrateJobStore(db);
    return { db, store: createJobStore(db) };
}

const newJob = (extra: Partial<NewJob> = {}): NewJob => ({
    letter: "E",
    requestText: "a request",
    origin: { kind: "request", wayIn: "email" },
    leadStart: { role: "lead" },
    ...extra,
});

async function inProgressJob(store: ReturnType<typeof createJobStore>) {
    const { job } = await store.insertJob(newJob());
    await store.applyAction(job.id, "start", {}, author);
    return job;
}

describe("job schema version 8", () => {
    it("migrates a version 7 database, leaves every stored job with no answer and adds the answer tables and index", async () => {
        const db = await openDb();
        await db.transaction(async (tx) => {
            for (let step = 0; step < 7; step++) await tx.exec(JOB_MIGRATIONS[step] as string);
            await tx.run("INSERT INTO intern_schema (id, version) VALUES (1, 7)");
        });
        await db.run(
            `INSERT INTO intern_jobs (id, letter, n, title, description, definition_of_done, status, request_text,
                origin, lead_start, created_at, updated_at)
             VALUES ('j1', 'E', 1, 'Old job', '', '', 'to_do', 'a request', '{"kind":"request","wayIn":"email"}',
                '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        );
        await migrateJobStore(db);

        assert.equal(JOB_SCHEMA_VERSION, 8);
        assert.equal((await db.get<{ version: number }>("SELECT version FROM intern_schema"))?.version, 8);
        const read = await createJobStore(db).getJob("E-1");
        assert.equal("answer" in read, false);
        const columns = (await db.all<{ name: string }>("SELECT name FROM pragma_table_info('intern_jobs')")).map(
            (row) => row.name,
        );
        assert.ok(columns.includes("answer_text"));
        const fileColumns = async (table: string) =>
            (await db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)).map((row) => row.name);
        assert.deepEqual(await fileColumns("intern_answer_files"), ["id", "job", "position", "path", "size"]);
        assert.deepEqual(await fileColumns("intern_answer_chunks"), ["file", "seq", "bytes"]);
        const index = await db.get<{ sql: string }>(
            "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'intern_jobs' AND sql LIKE '%frontDesk%'",
        );
        assert.match(index?.sql ?? "", /WHERE/i);
    });
});

describe("a job's answer in the job store", () => {
    it("returns the answer text with no files from getJob and listJobs, apart from the justification", async () => {
        const { store } = await openMigrated();
        const job = await inProgressJob(store);
        await store.updateFields(job.id, { definitionOfDone: "it ends" }, author);
        const done = await store.applyAction(
            job.id,
            "complete",
            { justification: "checked the report", answer: { text: "The report is ready." } },
            author,
        );

        const expected = { text: "The report is ready.", files: [] };
        assert.deepEqual(done.answer, expected);
        assert.deepEqual((await store.getJob(job.number)).answer, expected);
        assert.deepEqual((await store.listJobs({})).jobs[0]?.answer, expected);
        assert.equal(done.resolution?.justification, "checked the report");
    });

    it("returns no answer for a cancelled job or a job completed with none", async () => {
        const { store } = await openMigrated();
        const cancelled = await inProgressJob(store);
        await store.applyAction(cancelled.id, "cancel", { justification: "not needed" }, author);
        const bare = await inProgressJob(store);
        await store.updateFields(bare.id, { definitionOfDone: "it ends" }, author);
        await store.applyAction(bare.id, "complete", { justification: "finished" }, author);

        assert.equal("answer" in (await store.getJob(cancelled.number)), false);
        assert.equal("answer" in (await store.getJob(bare.number)), false);
    });

    it("does not store an answer given with a cancel", async () => {
        const { store } = await openMigrated();
        const job = await inProgressJob(store);
        await store.applyAction(job.id, "cancel", { justification: "x", answer: { text: "ignored" } }, author);
        assert.equal("answer" in (await store.getJob(job.number)), false);
    });

    it("reports the answer in the job_done change", async () => {
        const { store } = await openMigrated();
        const changes: JobChange[] = [];
        store.onCommit((change) => changes.push(change));
        const job = await inProgressJob(store);
        await store.updateFields(job.id, { definitionOfDone: "it ends" }, author);
        await store.applyAction(job.id, "complete", { justification: "j", answer: { text: "hello" } }, author);

        const done = changes.find((change) => change.type === "job_done");
        assert.deepEqual(done, {
            type: "job_done",
            number: job.number,
            resolution: { kind: "completed", justification: "j" },
            answer: { text: "hello", files: [] },
        });
    });

    it("refuses jobs.update naming answer, invalid_input with the field, and leaves the job unchanged", async () => {
        const { store } = await openMigrated();
        const job = await inProgressJob(store);
        const jobBefore = await store.getJob(job.id);
        const before = await store.listHistory(job.id, {});

        await assert.rejects(store.updateFields(job.id, { answer: "x" } as never, author), (error: unknown) => {
            assert.ok(error instanceof JobRefusedError);
            assert.equal(error.code, "invalid_input");
            assert.equal(error.field, "answer");
            return true;
        });
        assert.deepEqual(await store.getJob(job.id), jobBefore);
        assert.deepEqual(await store.listHistory(job.id, {}), before);
    });
});

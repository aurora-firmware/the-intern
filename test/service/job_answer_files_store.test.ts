import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { openHostDatabase } from "../../src/host/harness_host.ts";
import type { JobAuthor } from "../../src/jobs/job_model.ts";
import {
    AnswerFileNotFoundError,
    createJobStore,
    JobNotFoundError,
    JobRefusedError,
    migrateJobStore,
    type NewJob,
} from "../../src/jobs/job_store.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";

type Db = Awaited<ReturnType<typeof openHostDatabase>>;
type Store = ReturnType<typeof createJobStore>;

const envs: HermeticEnv[] = [];
const databases: Db[] = [];
const author: JobAuthor = { kind: "team_member", wayIn: "web interface" };

afterEach(async () => {
    for (const db of databases.splice(0)) await db.close();
    for (const env of envs.splice(0)) await env.dispose();
});

async function openMigrated() {
    const env = await createHermeticEnv();
    envs.push(env);
    const db = await openHostDatabase(join(env.dataDir, "bob.sqlite"));
    databases.push(db);
    await migrateJobStore(db);
    return { db, store: createJobStore(db) };
}

const newJob = (): NewJob => ({
    letter: "E",
    requestText: "a request",
    origin: { kind: "request", wayIn: "email" },
    leadStart: { role: "lead" },
});

async function inProgressJob(store: Store) {
    const { job } = await store.insertJob(newJob());
    await store.applyAction(job.id, "start", {}, author);
    await store.updateFields(job.id, { definitionOfDone: "it ends" }, author);
    return job;
}

async function stage(store: Store, jobRef: string, path: string, chunks: Uint8Array[]): Promise<string> {
    const id = await store.stageAnswerFile(jobRef, path);
    for (const chunk of chunks) await store.appendAnswerChunk(id, chunk);
    return id;
}

const complete = (store: Store, jobRef: string, stagedFiles: string[]) =>
    store.applyAction(jobRef, "complete", { justification: "done", answer: { text: "here", stagedFiles } }, author);

async function readAll(content: AsyncGenerator<Uint8Array>): Promise<Uint8Array[]> {
    const parts: Uint8Array[] = [];
    for await (const part of content) parts.push(part);
    return parts;
}

describe("the files kept with a job's answer", () => {
    it("returns a file staged in chunks at position 1 with its path and the summed size once the job completes with it", async () => {
        const { store } = await openMigrated();
        const job = await inProgressJob(store);
        const id = await stage(store, job.id, "/work/report.txt", [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]);

        const done = await complete(store, job.id, [id]);

        assert.deepEqual(done.answer, { text: "here", files: [{ path: "/work/report.txt", size: 5 }] });
        assert.deepEqual((await store.getJob(job.number)).answer?.files, [{ path: "/work/report.txt", size: 5 }]);
    });

    it("numbers several staged files from 1 in the given order", async () => {
        const { store } = await openMigrated();
        const job = await inProgressJob(store);
        const first = await stage(store, job.id, "/a.txt", [new Uint8Array([1])]);
        const second = await stage(store, job.id, "/b.txt", [new Uint8Array([2])]);

        const done = await complete(store, job.id, [second, first]);

        assert.deepEqual(done.answer?.files, [
            { path: "/b.txt", size: 1 },
            { path: "/a.txt", size: 1 },
        ]);
        assert.equal((await store.readAnswerFile(job.id, 1)).name, "b.txt");
        assert.equal((await store.readAnswerFile(job.id, 2)).name, "a.txt");
    });

    it("yields the chunks of a kept file in order with the bytes staged", async () => {
        const { store } = await openMigrated();
        const job = await inProgressJob(store);
        const chunks = [new Uint8Array([9, 8]), new Uint8Array([7]), new Uint8Array([0, 255, 6])];
        const id = await stage(store, job.id, "/deep/dir/data.bin", chunks);
        await complete(store, job.number, [id]);

        const read = await store.readAnswerFile(job.number, 1);

        assert.equal(read.name, "data.bin");
        assert.equal(read.size, 6);
        const parts = await readAll(read.content);
        assert.deepEqual(
            parts.map((part) => [...part]),
            chunks.map((chunk) => [...chunk]),
        );
    });

    it("throws JobNotFoundError for an unknown job and AnswerFileNotFoundError for no answer or a missing position", async () => {
        const { store } = await openMigrated();
        const job = await inProgressJob(store);
        await assert.rejects(store.readAnswerFile("E-99", 1), JobNotFoundError);
        await assert.rejects(store.readAnswerFile(job.id, 1), AnswerFileNotFoundError);

        const id = await stage(store, job.id, "/a.txt", [new Uint8Array([1])]);
        await complete(store, job.id, [id]);
        await assert.rejects(store.readAnswerFile(job.id, 2), AnswerFileNotFoundError);
        await assert.rejects(store.readAnswerFile(job.id, 0), AnswerFileNotFoundError);
    });

    it("throws AnswerFileNotFoundError for a job completed with an answer that holds no files", async () => {
        const { store } = await openMigrated();
        const job = await inProgressJob(store);
        await store.applyAction(job.id, "complete", { justification: "j", answer: { text: "t" } }, author);
        await assert.rejects(store.readAnswerFile(job.id, 1), AnswerFileNotFoundError);
    });

    it("refuses a complete that names a staged file of another job and leaves the job In progress", async () => {
        const { store } = await openMigrated();
        const job = await inProgressJob(store);
        const other = await inProgressJob(store);
        const foreign = await stage(store, other.id, "/a.txt", [new Uint8Array([1])]);

        await assert.rejects(complete(store, job.id, [foreign]), JobRefusedError);

        assert.equal((await store.getJob(job.id)).status, "in_progress");
        assert.equal("answer" in (await store.getJob(job.id)), false);
    });

    it("refuses a complete that names a file that already has a position and an unknown file", async () => {
        const { store } = await openMigrated();
        const job = await inProgressJob(store);
        const kept = await stage(store, job.id, "/a.txt", [new Uint8Array([1])]);
        const mine = await stage(store, job.id, "/b.txt", [new Uint8Array([2])]);
        const other = await inProgressJob(store);
        await complete(store, other.id, []);
        await assert.rejects(complete(store, job.id, [mine, "no-such-file"]), JobRefusedError);
        assert.equal((await store.getJob(job.id)).status, "in_progress");

        await complete(store, job.id, [kept]);
        const again = await inProgressJob(store);
        await assert.rejects(complete(store, again.id, [kept]), JobRefusedError);
        assert.equal((await store.getJob(again.id)).status, "in_progress");
    });

    it("removes staged rows that have no position, with their chunks, and keeps linked ones", async () => {
        const { db, store } = await openMigrated();
        const job = await inProgressJob(store);
        const kept = await stage(store, job.id, "/kept.txt", [new Uint8Array([1])]);
        const gone = await stage(store, job.id, "/gone.txt", [new Uint8Array([2])]);
        await complete(store, job.id, [kept]);

        await store.removeStagedAnswerFiles([gone, kept]);

        const ids = (await db.all<{ id: string }>("SELECT id FROM intern_answer_files")).map((row) => row.id);
        assert.deepEqual(ids, [kept]);
        const chunkOwners = (await db.all<{ file: string }>("SELECT file FROM intern_answer_chunks")).map(
            (row) => row.file,
        );
        assert.deepEqual(chunkOwners, [kept]);
    });

    it("removes every row with no position in one call and reports how many", async () => {
        const { db, store } = await openMigrated();
        const job = await inProgressJob(store);
        const kept = await stage(store, job.id, "/kept.txt", [new Uint8Array([1])]);
        await stage(store, job.id, "/a.txt", [new Uint8Array([2])]);
        await stage(store, job.id, "/b.txt", []);
        await complete(store, job.id, [kept]);

        assert.equal(await store.removeUnlinkedAnswerFiles(), 2);

        assert.deepEqual(
            (await db.all<{ id: string }>("SELECT id FROM intern_answer_files")).map((row) => row.id),
            [kept],
        );
        assert.equal((await db.all("SELECT 1 FROM intern_answer_chunks")).length, 1);
    });
});

describe("the jobs component start", () => {
    it("removes the rows with no position before the repair rules run and keeps the linked ones", async () => {
        const { db, store } = await openMigrated();
        const job = await inProgressJob(store);
        const kept = await stage(store, job.id, "/kept.txt", [new Uint8Array([1])]);
        await stage(store, job.id, "/orphan.txt", [new Uint8Array([2])]);
        await complete(store, job.id, [kept]);
        await stage(store, job.id, "/orphan2.txt", [new Uint8Array([3])]);

        const logger = createLogger({ stream: { write: () => true } });
        const jobs = await createJobsComponent({ agents: await createAgentsComponent({ logger }), logger });
        let rowsWhenRepairsRead = -1;
        const jobStore: Store = {
            ...store,
            listJobs: async (filter) => {
                rowsWhenRepairsRead = (await db.all("SELECT 1 FROM intern_answer_files")).length;
                return store.listJobs(filter);
            },
        };
        const ctx = { jobStore, host: { listConversations: async () => [] } } as unknown as ServiceContext;

        await jobs.component.repair?.(ctx);

        assert.equal(rowsWhenRepairsRead, 1);
        assert.deepEqual(
            (await db.all<{ id: string }>("SELECT id FROM intern_answer_files")).map((row) => row.id),
            [kept],
        );
    });
});

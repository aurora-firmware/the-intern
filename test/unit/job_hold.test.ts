// biome-ignore-all lint/suspicious/noThenProperty: `then` is the field name S-004 gives the job's hold
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import { openHostDatabase } from "../../src/host/harness_host.ts";
import type { JobStatusChangeWork } from "../../src/jobs/job_hooks.ts";
import type { JobAuthor } from "../../src/jobs/job_model.ts";
import {
    createJobStore,
    JOB_MIGRATIONS,
    JOB_SCHEMA_VERSION,
    type JobChange,
    JobRefusedError,
    migrateJobStore,
    readJobSchemaVersion,
} from "../../src/jobs/job_store.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";

const lead: JobAuthor = { kind: "agent", conversationId: "c-1", role: "lead" };
const daemon: JobAuthor = { kind: "daemon" };
const LINE = "The mail account was removed.";

async function openDb() {
    const env = await createHermeticEnv();
    const db = await openHostDatabase(join(env.dataDir, "bob.sqlite"));
    deferCleanup(() => db.close());
    return db;
}

async function open() {
    const db = await openDb();
    await migrateJobStore(db, COMPONENT_SCHEMAS);
    const store = createJobStore(db);
    const changes: JobChange[] = [];
    store.onCommit((change) => changes.push(change));
    const { job } = await store.insertJob({
        letter: "C",
        requestText: "do it",
        origin: { kind: "request", wayIn: "command line" },
        leadStart: {},
    });
    await store.applyAction(job.id, "start", {}, daemon);
    changes.length = 0;
    return { db, store, job, changes };
}

describe("the job hold", () => {
    it("brings a version 10 file to version 11 and returns its jobs with no hold, ac_1", async () => {
        const db = await openDb();
        for (const migration of JOB_MIGRATIONS.slice(0, 10)) await db.exec(migration);
        await db.run("INSERT INTO intern_schema (id, version) VALUES (1, 10)");
        await db.run(
            `INSERT INTO intern_jobs (id, letter, n, title, description, definition_of_done, status, request_text,
                origin, created_at, updated_at, blocked_reason, lead_start)
             VALUES ('j-1', 'C', 1, 't', 'd', 'x', 'blocked', 'r', '{"kind":"request","wayIn":"command line"}',
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'why', '{}')`,
        );
        assert.equal(await readJobSchemaVersion(db), 10);

        await migrateJobStore(db, COMPONENT_SCHEMAS);

        assert.equal(JOB_SCHEMA_VERSION, 11);
        assert.equal(await readJobSchemaVersion(db), 11);
        const store = createJobStore(db);
        const job = await store.getJob("C-1");
        assert.equal(job.blockedReason, "why");
        assert.equal("hold" in job, false);
        assert.equal(
            (await store.listJobs({})).jobs.every((listed) => !("hold" in listed)),
            true,
        );
    });

    it("writes a lead's block with the hold's line after its reason and returns the hold, ac_2", async () => {
        const { store, job, changes } = await open();
        const work: JobStatusChangeWork = { hold: { line: LINE } };
        store.onStatusChange(async () => work);

        const blocked = await store.applyAction(job.id, "block", { blockedReason: "Need an answer." }, lead);

        assert.equal(blocked.status, "blocked");
        assert.equal(blocked.blockedReason, `Need an answer.\n\n${LINE}`);
        assert.deepEqual(blocked.hold, { line: LINE, then: "block" });
        assert.deepEqual((await store.getJob(job.id)).hold, { line: LINE, then: "block" });
        assert.deepEqual((await store.listJobs({})).jobs[0]?.hold, { line: LINE, then: "block" });
        const history = (await store.listHistory(job.id, {})).entries.filter(
            (entry) => entry.field === "blockedReason",
        );
        assert.deepEqual(
            history.map((entry) => [entry.author, entry.new]),
            [[lead, `Need an answer.\n\n${LINE}`]],
        );
        assert.deepEqual(changes, [
            {
                type: "status_changed",
                number: "C-1",
                old: "in_progress",
                new: "blocked",
                blockedReason: `Need an answer.\n\n${LINE}`,
            },
        ]);
    });

    it("holds a Blocked job in a transaction with the reason it had, the line and the daemon as author, ac_3", async () => {
        const { store, job, changes } = await open();
        await store.applyAction(job.id, "block", { blockedReason: "Need an answer." }, lead);
        changes.length = 0;

        await store.transaction((tx) => tx.holdBlocked(job.id, LINE));

        const held = await store.getJob(job.id);
        assert.equal(held.status, "blocked");
        assert.equal(held.blockedReason, `Need an answer.\n\n${LINE}`);
        assert.deepEqual(held.hold, { line: LINE, then: "block" });
        const history = (await store.listHistory(job.id, {})).entries.filter(
            (entry) => entry.field === "blockedReason",
        );
        const last = history[history.length - 1];
        assert.deepEqual(
            [last?.author, last?.old, last?.new],
            [daemon, "Need an answer.", `Need an answer.\n\n${LINE}`],
        );
    });

    it("refuses to hold a job that is not Blocked, ac_3", async () => {
        const { store, job } = await open();

        await assert.rejects(
            store.transaction((tx) => tx.holdBlocked(job.id, LINE)),
            JobRefusedError,
        );

        assert.equal("hold" in (await store.getJob(job.id)), false);
    });

    it("blocks with the daemon's hold that then resumes, the line as the reason, ac_4", async () => {
        const { store, job } = await open();

        const blocked = await store.applyAction(
            job.id,
            "block",
            { blockedReason: LINE, hold: { line: LINE, then: "resume" } },
            daemon,
        );

        assert.equal(blocked.blockedReason, LINE);
        assert.deepEqual(blocked.hold, { line: LINE, then: "resume" });
        const history = (await store.listHistory(job.id, {})).entries.filter(
            (entry) => entry.field === "blockedReason",
        );
        assert.deepEqual(history[history.length - 1]?.author, daemon);
    });

    it("publishes only the job changed delta with the new Blocked reason for a hold, ac_5", async () => {
        const { store, job, changes } = await open();
        await store.applyAction(job.id, "block", { blockedReason: "Need an answer." }, lead);
        changes.length = 0;

        await store.transaction((tx) => tx.holdBlocked(job.id, LINE));

        assert.deepEqual(changes, [
            { type: "job_changed", number: "C-1", fields: { blockedReason: `Need an answer.\n\n${LINE}` } },
        ]);
    });

    it("ends a held job on cancel with the status delta of today and no hold, ac_5", async () => {
        const { store, job, changes } = await open();
        await store.applyAction(job.id, "block", { blockedReason: "Need an answer." }, lead);
        await store.transaction((tx) => tx.holdBlocked(job.id, LINE));
        changes.length = 0;

        const done = await store.applyAction(job.id, "cancel", { justification: "no longer needed" }, lead);

        assert.equal(done.status, "done");
        assert.equal("hold" in done, false);
        assert.deepEqual(changes, [
            {
                type: "job_done",
                number: "C-1",
                resolution: { kind: "cancelled", justification: "no longer needed" },
            },
        ]);
        const raw = await store.transaction((tx) => tx.get<{ hold: string | null }>("SELECT hold FROM intern_jobs"));
        assert.equal(raw?.hold, null);
    });
});

/**
 * Job schema migration 10 recreates the front desk's partial index (S-004 AC-014.2, CR-012): a file at version 9 that
 * holds a scheduled run the front desk started is migrated, keeps the run's origin and lists it for `frontDesk`.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { openHostDatabase } from "../../src/host/harness_host.ts";
import { JOB_MIGRATIONS, JOB_SCHEMA_VERSION, readJobSchemaVersion } from "../../src/jobs/job_store.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const quietLogger = createLogger({ stream: { write: () => true } });
const webCaller: Caller = { actor: { kind: "team_member", wayIn: "web interface" } };
const VERSION_BEFORE = 9;
const RUN_ORIGIN = JSON.stringify({
    kind: "schedule",
    entry: "nightly",
    fireTime: "2026-10-31T02:00:00Z",
    onDemand: { wayIn: "command line", frontDesk: "conversation-front-desk" },
});

describe("job schema migration 10", () => {
    it("migrates a version 9 file, keeps the origin of a run the front desk started and lists it, ac_014_2", async () => {
        const env = await createHermeticEnv();
        const file = join(env.stateDir, "the-intern.sqlite");
        const older = await openHostDatabase(file);
        await older.transaction(async (tx) => {
            for (const migration of JOB_MIGRATIONS.slice(0, VERSION_BEFORE)) await tx.exec(migration);
            await tx.run("INSERT INTO intern_schema (id, version) VALUES (1, ?)", VERSION_BEFORE);
            await tx.run(
                `INSERT INTO intern_jobs (id, letter, n, title, description, definition_of_done, status,
                    resolution_kind, resolution_justification, request_text, origin, lead_start, created_at, updated_at,
                    done_at)
                 VALUES ('j1', 'S', 1, 'Nightly', '', 'dod', 'done', 'completed', 'ok', 'r', ?, 'null',
                    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z')`,
                RUN_ORIGIN,
            );
        });
        await older.close();
        assert.equal(VERSION_BEFORE + 1, JOB_SCHEMA_VERSION);

        const agents = await createAgentsComponent({ logger: quietLogger });
        const jobs = await createJobsComponent({ agents, logger: quietLogger, turnEndRule: false });
        const daemon = runTestDaemon({
            agents,
            jobs,
            flags: {
                configDir: env.configDir,
                stateDir: env.stateDir,
                dataDir: env.dataDir,
                runtimeDir: env.runtimeDir,
            },
            env: env.env,
            homeDir: env.root,
            logger: quietLogger,
            sections: agents.sections,
            components: [agents.component, jobs.component],
            operations: [...agents.operations, ...jobs.operations],
        });
        await until("the daemon to become ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });

        const page = (await daemon.catalogue.invoke("jobs.list", { frontDesk: true }, webCaller)) as {
            jobs: { number: string }[];
        };
        assert.deepEqual(
            page.jobs.map((job) => job.number),
            ["S-1"],
        );
        const migrated = await openHostDatabase(file);
        deferCleanup(() => migrated.close());
        assert.equal(await readJobSchemaVersion(migrated), JOB_SCHEMA_VERSION);
        assert.equal((await migrated.get<{ origin: string }>("SELECT origin FROM intern_jobs"))?.origin, RUN_ORIGIN);
    });
});

/**
 * The components' own schema versions (ADR-017 decision 3; S-002 REQ-002 step 4; S-004 REQ-001, REQ-017; S-010,
 * Unreadable database): a new file gets the core's tables and each component's, an older file's component tables are
 * adopted, a component version newer than the release's is refused at startup and by the import step with the file
 * unchanged, and the tables and version row of a component the release doesn't have are left alone.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Models } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import type { DaemonComponent } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { readStartupReport } from "../../src/daemon/startup_report.ts";
import { ImportRefusedError, importDatabase } from "../../src/host/database_import.ts";
import { type HostDatabase, openHostDatabase } from "../../src/host/harness_host.ts";
import {
    checkJobSchemaVersion,
    JOB_SCHEMA_VERSION,
    JobSchemaTooNewError,
    migrateJobStore,
    readComponentSchemaVersions,
    readJobSchemaVersion,
} from "../../src/jobs/job_store.ts";
import { MAIL_SCHEMA } from "../../src/mail/mail_schema.ts";
import { REMINDERS_SCHEMA } from "../../src/reminders/reminders_schema.ts";
import { SCHEDULES_SCHEMA } from "../../src/schedules/schedules_schema.ts";
import { buildBaselineJobStore } from "../support/baseline_job_schema.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createFakeModel } from "../support/fake_model.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const DATABASE_NAME = "the-intern.sqlite";
const MAIL_TABLES = ["intern_mail_intake", "intern_mail_messages", "intern_mail_outbox", "intern_mail_thread"];
// A component no release of this repository has, as a later release that adds one leaves it.
const UNKNOWN_TABLE_SQL = `
    CREATE TABLE intern_calendar_events (id TEXT PRIMARY KEY, title TEXT NOT NULL);
    INSERT INTO intern_calendar_events (id, title) VALUES ('e1', 'Standup');
    INSERT INTO intern_component_schema (component, version) VALUES ('calendar', 7);`;

async function openDb(env?: HermeticEnv): Promise<HostDatabase> {
    const where = env ?? (await createHermeticEnv());
    const db = await openHostDatabase(join(where.stateDir, DATABASE_NAME));
    deferCleanup(() => db.close().catch(() => undefined));
    return db;
}

/** Every object of the-intern's tables, as SQLite records it, by name. */
async function internSchema(db: HostDatabase): Promise<{ type: string; name: string; sql: string | null }[]> {
    return db.all("SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'intern_%' ORDER BY name");
}

async function rows(db: HostDatabase, sql: string): Promise<Record<string, unknown>[]> {
    return (await db.all<Record<string, unknown>>(sql)).map((row) => ({ ...row }));
}

async function componentRows(db: HostDatabase): Promise<Record<string, number>> {
    return Object.fromEntries(await readComponentSchemaVersions(db));
}

describe("the components' schemas in a database file", () => {
    it("creates the core's and every component's tables in a new file, records each version, and is then current", async () => {
        const db = await openDb();

        await migrateJobStore(db, COMPONENT_SCHEMAS);

        assert.equal(await readJobSchemaVersion(db), JOB_SCHEMA_VERSION);
        assert.deepEqual(await componentRows(db), {
            mail: MAIL_SCHEMA.version,
            schedules: SCHEDULES_SCHEMA.version,
            reminders: REMINDERS_SCHEMA.version,
        });
        const names = (await internSchema(db)).filter((row) => row.type === "table").map((row) => row.name);
        for (const table of [
            ...MAIL_TABLES,
            "intern_schedules_skips",
            "intern_reminders_entries",
            "intern_component_schema",
        ]) {
            assert.ok(names.includes(table), table);
        }
        assert.equal(names.includes("intern_schedule_skips"), false);
        const before = await internSchema(db);
        await migrateJobStore(db, COMPONENT_SCHEMAS);
        assert.deepEqual(await internSchema(db), before);
    });

    it("gives a file of the baseline release the same tables as a new file, adopting its component tables", async () => {
        const fresh = await openDb();
        await migrateJobStore(fresh, COMPONENT_SCHEMAS);
        const upgraded = await openDb();
        await buildBaselineJobStore(upgraded);

        await migrateJobStore(upgraded, COMPONENT_SCHEMAS);

        assert.deepEqual(await internSchema(upgraded), await internSchema(fresh));
        assert.deepEqual(await componentRows(upgraded), await componentRows(fresh));
    });

    it("leaves the core's tables alone when the release has no components with tables", async () => {
        const db = await openDb();

        await migrateJobStore(db, []);

        const names = (await internSchema(db)).map((row) => row.name);
        assert.equal(
            names.some((name) => name.startsWith("intern_mail_") || name.includes("skips")),
            false,
        );
        assert.deepEqual(await componentRows(db), {});
    });

    it("refuses a component version newer than the release's, naming the component, and writes nothing", async () => {
        const db = await openDb();
        await migrateJobStore(db, COMPONENT_SCHEMAS);
        await db.run(
            "UPDATE intern_component_schema SET version = ? WHERE component = 'mail'",
            MAIL_SCHEMA.version + 1,
        );
        const before = await internSchema(db);

        for (const attempt of [checkJobSchemaVersion(db, COMPONENT_SCHEMAS), migrateJobStore(db, COMPONENT_SCHEMAS)]) {
            await assert.rejects(attempt, (error: unknown) => {
                assert.ok(error instanceof JobSchemaTooNewError);
                assert.equal(error.component, "mail");
                assert.equal(error.fileVersion, MAIL_SCHEMA.version + 1);
                assert.match(error.message, /mail component/);
                assert.match(error.message, new RegExp(`version ${MAIL_SCHEMA.version} `));
                return true;
            });
        }
        assert.deepEqual(await internSchema(db), before);
    });

    it("refuses a newer component version before it runs any core migration of an older file", async () => {
        const db = await openDb();
        await buildBaselineJobStore(db);
        await db.exec(`
            CREATE TABLE intern_component_schema (component TEXT PRIMARY KEY, version INTEGER NOT NULL);
            INSERT INTO intern_component_schema (component, version) VALUES ('schedules', 99);`);
        const before = await internSchema(db);

        await assert.rejects(migrateJobStore(db, COMPONENT_SCHEMAS), JobSchemaTooNewError);

        assert.equal(await readJobSchemaVersion(db), 8);
        assert.deepEqual(await internSchema(db), before);
    });

    it("leaves the tables and version row of a component the release doesn't have untouched", async () => {
        const db = await openDb();
        await migrateJobStore(db, COMPONENT_SCHEMAS);
        await db.exec(UNKNOWN_TABLE_SQL);

        await checkJobSchemaVersion(db, COMPONENT_SCHEMAS);
        await migrateJobStore(db, COMPONENT_SCHEMAS);

        assert.equal((await componentRows(db)).calendar, 7);
        assert.deepEqual(await rows(db, "SELECT id, title FROM intern_calendar_events"), [
            { id: "e1", title: "Standup" },
        ]);
    });

    it("leaves the tables of a component a release dropped as they are, and still opens the file", async () => {
        const db = await openDb();
        await migrateJobStore(db, COMPONENT_SCHEMAS);
        await db.run("INSERT INTO intern_mail_intake VALUES ('work', 1, 5, 'id')");
        const withoutMail = COMPONENT_SCHEMAS.filter((owner) => owner.name !== "mail");
        await db.run("UPDATE intern_component_schema SET version = 99 WHERE component = 'mail'");

        await checkJobSchemaVersion(db, withoutMail);
        await migrateJobStore(db, withoutMail);

        assert.equal((await componentRows(db)).mail, 99);
        assert.deepEqual(await rows(db, "SELECT account, next_uid FROM intern_mail_intake"), [
            { account: "work", next_uid: 5 },
        ]);
    });
});

/** A fake model's `Models`, so the daemon reaches step 4 and beyond without a pi login. */
function fakeModels(): Models {
    const fake = createFakeModel(() => "ok");
    const implementation = getApiProvider(fake.api);
    assert.ok(implementation, "the fake model's api is registered");
    const models = createModels();
    models.setProvider(
        createProvider({
            id: fake.getModel().provider,
            auth: { apiKey: { name: "Fake", resolve: async () => ({ auth: {} }) } },
            models: fake.models,
            api: { stream: implementation.stream, streamSimple: implementation.streamSimple },
        }),
    );
    return models;
}

function startOn(env: HermeticEnv, lines: string[] = []) {
    const components: DaemonComponent[] = [...COMPONENT_SCHEMAS];
    return runTestDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: createLogger({ verbose: true, stream: { write: (chunk) => lines.push(String(chunk)) } }),
        prepareModels: () => fakeModels(),
        components,
    });
}

/** A file holding the release's tables, closed, with `sql` run on it. */
async function seedFile(env: HermeticEnv, sql: string): Promise<string> {
    const file = join(env.stateDir, DATABASE_NAME);
    const db = await openHostDatabase(file);
    try {
        await migrateJobStore(db, COMPONENT_SCHEMAS);
        await db.exec(sql);
    } finally {
        await db.close();
    }
    return file;
}

describe("startup step 4 and the components' schema versions", () => {
    it("refuses a newer component version at step 4 as an unreadable database, leaving the file unchanged", async () => {
        const env = await createHermeticEnv();
        const file = await seedFile(
            env,
            `UPDATE intern_component_schema SET version = ${SCHEDULES_SCHEMA.version + 1} WHERE component = 'schedules'`,
        );
        const before = await readFile(file);
        const lines: string[] = [];

        const daemon = startOn(env, lines);

        assert.equal(await daemon.exited, 1);
        const report = await readStartupReport(env.stateDir);
        assert.equal(report?.failedStep, 4);
        assert.equal(report?.unreadableDatabase, true);
        assert.match(report?.reason ?? "", /schedules component/);
        assert.ok(lines.some((line) => line.includes("step=4")));
        assert.ok((await readFile(file)).equals(before));
    });

    it("starts on a file holding a component the release doesn't have, leaving its table and row untouched", async () => {
        const env = await createHermeticEnv();
        await seedFile(env, UNKNOWN_TABLE_SQL);

        const daemon = startOn(env);
        await until("the daemon to be ready", () => daemon.phase() === "ready", { timeoutMs: scaled(10_000) });
        await daemon.stop();

        const db = await openDb(env);
        assert.equal((await componentRows(db)).calendar, 7);
        assert.deepEqual(await rows(db, "SELECT id, title FROM intern_calendar_events"), [
            { id: "e1", title: "Standup" },
        ]);
    });
});

describe("the import step and the components' schema versions", () => {
    async function exportedFile(sql: string): Promise<string> {
        const source = await createHermeticEnv();
        return seedFile(source, sql);
    }

    it("refuses a file with a newer component version, naming it, and places nothing", async () => {
        const file = await exportedFile(
            `UPDATE intern_component_schema SET version = ${MAIL_SCHEMA.version + 1} WHERE component = 'mail'`,
        );
        const target = await createHermeticEnv();

        await assert.rejects(
            importDatabase({ components: COMPONENT_SCHEMAS, stateDir: target.stateDir, file }),
            (error) => {
                assert.ok(error instanceof ImportRefusedError);
                assert.ok(
                    error.message.includes(
                        `schema version ${MAIL_SCHEMA.version + 1} of the mail component, newer than version ${MAIL_SCHEMA.version} `,
                    ),
                );
                return true;
            },
        );
        await assert.rejects(readFile(join(target.stateDir, DATABASE_NAME)), { code: "ENOENT" });
    });

    it("places a file holding a component the release doesn't have", async () => {
        const file = await exportedFile(UNKNOWN_TABLE_SQL);
        const target = await createHermeticEnv();

        await importDatabase({ components: COMPONENT_SCHEMAS, stateDir: target.stateDir, file });

        const db = await openDb(target);
        assert.equal((await componentRows(db)).calendar, 7);
    });
});

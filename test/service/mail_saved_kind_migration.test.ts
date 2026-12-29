/**
 * The kind of the account on each saved email (S-009 REQ-030; architecture.md, "Reminders (S-011)", "The account's kind
 * when the account is gone"): a daemon starts on a file of the version before, whose saved email has no kind, and reads
 * that email as an owned account's, which every email saved before it was.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import { openHostDatabase } from "../../src/host/harness_host.ts";
import { createJobStore, migrateJobStore } from "../../src/jobs/job_store.ts";
import { MAIL_SCHEMA } from "../../src/mail/mail_schema.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { INTERN, internToml, NOTICE_TOML, startReminderRig, startServerOf } from "../support/reminder_rig.ts";
import { scaled } from "../support/time_scale.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const VERSION_BEFORE = 5;
const SAVED_ID = "saved-1";

/** The components as they were before the migration that adds the account's kind to a saved email. */
const schemasBefore = () =>
    COMPONENT_SCHEMAS.map((owner) =>
        owner.name === "mail"
            ? {
                  ...owner,
                  schema: { version: VERSION_BEFORE, migrations: MAIL_SCHEMA.migrations.slice(0, VERSION_BEFORE) },
              }
            : owner,
    );

/** Writes a file of the version before, with one job of an email saved from `intern`, and returns the job's id. */
async function seedFileOfTheVersionBefore(path: string): Promise<string> {
    const db = await openHostDatabase(path);
    try {
        await migrateJobStore(db, schemasBefore());
        await db.run(
            `INSERT INTO intern_mail_messages (id, account, uidvalidity, uid, message_id, sender, subject, raw, size,
                 attachments, route, outcome)
             VALUES (?, 'intern', 1, 1, '<old@example.com>', 'ana@example.com', 'Old', ?, 0, '[]', 'new', 'job_created')`,
            SAVED_ID,
            Buffer.from("From: ana@example.com\r\nSubject: Old\r\nMessage-ID: <old@example.com>\r\n\r\nhi\r\n"),
        );
        const { job } = await createJobStore(db).insertJob({
            letter: "E",
            requestText: "a request",
            origin: { kind: "request", wayIn: "email" },
            leadStart: {},
            email: { account: "intern", savedId: SAVED_ID },
        });
        return job.id;
    } finally {
        await db.close();
    }
}

describe("the upgrade of a saved email of the version before", () => {
    it("reaches Email's schema version and reads the email as an owned account's", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await createHermeticEnv();
        const server = await startServerOf(INTERN);
        await writeFile(join(env.configDir, "config.toml"), `${NOTICE_TOML}${internToml(server)}`);
        const job = await seedFileOfTheVersionBefore(join(env.stateDir, "the-intern.sqlite"));

        const rig = await startReminderRig({ clockStart: new Date(2026, 10, 13, 8, 50), restartOf: { env, server } });

        const version = await rig.ctx.jobStore.read((tx) =>
            tx.get<{ version: number }>("SELECT version FROM intern_component_schema WHERE component = 'mail'"),
        );
        assert.equal(version?.version, 6);
        const read = await rig.reminderMail.readOriginal({ job });
        assert.equal(read.kind, "read");
        assert.deepEqual(read.kind === "read" && read.email.account, { name: "intern", kind: "owned" });
    });
});

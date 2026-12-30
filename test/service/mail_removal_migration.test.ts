/**
 * A file from the release before CR-011 (job schema version 10, Email schema version 1) that holds a Blocked job and
 * its mail already marked "not sent: account removed" (S-009 AC-003.9): the daemon migrates it, returns the job with no
 * hold and leaves the email unsent in the state `account_removed`, though its account is configured again.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { openHostDatabase } from "../../src/host/harness_host.ts";
import { JOB_SCHEMA_VERSION, readComponentSchemaVersions, readJobSchemaVersion } from "../../src/jobs/job_store.ts";
import { MAIL_SCHEMA } from "../../src/mail/mail_schema.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { startFakeMailServer, TEST_CA_FILE } from "../support/fake_mail_server.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(90_000);
const WAIT_MS = scaled(20_000);
const ADDRESS = "intern@example.test";
const SENDER = "ana@example.test";
const REASON = "block me";
const AT = "2026-11-01T10:00:00.000Z";
const JOB_VERSION_BEFORE = 10;
const MAIL_VERSION_BEFORE = 1;

describe("an earlier version's removed-account mail", () => {
    it("migrates to the new schema versions, returns the Blocked job with no hold and leaves the email unsent (AC-1, S-009 AC-003.9)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await createHermeticEnv();
        const server = await startFakeMailServer();
        server.addAccount({ address: ADDRESS, login: ADDRESS, password: "pw" });
        await writeFile(
            join(env.configDir, "config.toml"),
            `[[mail_account]]\nname = "intern"\nkind = "owned"\naddress = "${ADDRESS}"\n` +
                `imap_host = "127.0.0.1"\nimap_port = ${server.imapPort}\nimap_security = "none"\n` +
                `smtp_host = "127.0.0.1"\nsmtp_port = ${server.smtpPort}\nsmtp_security = "none"\n` +
                `auth = "password_command"\npassword_command = ["printf", "%s", "pw"]\n`,
        );
        await writeFile(
            join(env.piAgentDir, "settings.json"),
            JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }),
        );
        const path = join(env.stateDir, "the-intern.sqlite");
        const hermetic = { ...env, env: { ...env.env, NODE_EXTRA_CA_CERTS: TEST_CA_FILE } };
        const start = (): DaemonProcess => startDaemon({ hermetic, script: "block-with-reason", turnEndRule: false });
        const statusOf = async (child: DaemonProcess, conversationId: string) =>
            ((await child.invoke("conversations.get", { conversationId })) as { status: string }).status;

        // A Blocked job whose lead is parked, as the release before CR-011 leaves it; only a running daemon makes one.
        const seed = start();
        await seed.ready;
        const created = (await seed.invoke("jobs.create", { text: REASON })) as {
            id: string;
            leadConversation: string;
        };
        await until("the lead to park", async () => (await statusOf(seed, created.leadConversation)) === "parked", {
            timeoutMs: WAIT_MS,
        });
        const blockedReason = ((await seed.invoke("jobs.get", { job: created.id })) as { blockedReason: string })
            .blockedReason;
        seed.kill9();
        await seed.exited;

        // The file as that release wrote it: this release's later job and Email migrations undone, and the row it marked.
        const earlier = await openHostDatabase(path);
        await earlier.transaction(async (tx) => {
            await tx.exec(
                "DROP TABLE intern_model_errors; ALTER TABLE intern_jobs DROP COLUMN model_error; " +
                    "DROP INDEX intern_jobs_by_mail_category; ALTER TABLE intern_jobs DROP COLUMN mail_category; " +
                    "ALTER TABLE intern_jobs DROP COLUMN hold; DROP TABLE intern_mail_removed_jobs; " +
                    "DROP TABLE intern_mail_account_kind; DROP TABLE intern_mail_skips; " +
                    "ALTER TABLE intern_mail_messages DROP COLUMN account_kind;",
            );
            await tx.run("UPDATE intern_schema SET version = ?", JOB_VERSION_BEFORE);
            await tx.run(
                "UPDATE intern_component_schema SET version = ? WHERE component = 'mail'",
                MAIL_VERSION_BEFORE,
            );
            await tx.run(
                "UPDATE intern_jobs SET mail_account = 'intern', request_mark = 'mark' WHERE id = ?",
                created.id,
            );
            await tx.run(
                `INSERT INTO intern_mail_outbox (id, key, job, account, kind, recipients, subject, mail_text, state)
                 VALUES ('row-1', 'question:1', ?, 'intern', 'question', ?, 'Question', 'Which schema?', 'account_removed')`,
                created.id,
                JSON.stringify([SENDER]),
            );
            await tx.run(
                `INSERT INTO intern_history (job, sequence, at, author, field, old_value, new_value)
                 SELECT ?, COALESCE(MAX(sequence), 0) + 1, ?, ?, 'mail', 'null', ? FROM intern_history WHERE job = ?`,
                created.id,
                AT,
                JSON.stringify({ kind: "daemon" }),
                JSON.stringify({ mail: "account_removed", from: ADDRESS, to: [SENDER], subject: "Question" }),
                created.id,
            );
        });
        assert.equal(await readJobSchemaVersion(earlier), JOB_VERSION_BEFORE);
        assert.equal((await readComponentSchemaVersions(earlier)).get("mail"), MAIL_VERSION_BEFORE);
        await earlier.close();

        const child = start();
        await child.ready;
        const accountStatus = async () =>
            (
                (await child.invoke("daemon.status", {})) as { mailAccounts: { name: string; status: string }[] }
            ).mailAccounts.find((account) => account.name === "intern")?.status;
        // The account is up and has had its chance to send what is owed; nothing is.
        await until("the account to be ready", async () => (await accountStatus()) === "ready", {
            timeoutMs: WAIT_MS,
        });

        const job = (await child.invoke("jobs.get", { job: created.id })) as { status: string; hold?: unknown };
        assert.equal(job.status, "blocked");
        assert.equal("hold" in job, false);
        assert.equal(server.received().length, 0);
        child.kill9();
        await child.exited;

        const after = await openHostDatabase(path);
        deferCleanup(() => after.close());
        assert.equal(await readJobSchemaVersion(after), JOB_SCHEMA_VERSION);
        assert.equal((await readComponentSchemaVersions(after)).get("mail"), MAIL_SCHEMA.version);
        const rows = await after.all<{ state: string }>("SELECT state FROM intern_mail_outbox");
        assert.deepEqual(
            rows.map((row) => row.state),
            ["account_removed"],
        );
        const held = await after.all<{ hold: string | null; blocked_reason: string | null }>(
            "SELECT hold, blocked_reason FROM intern_jobs",
        );
        assert.deepEqual(
            held.map((row) => [row.hold, row.blocked_reason]),
            [[null, blockedReason]],
        );
    });
});

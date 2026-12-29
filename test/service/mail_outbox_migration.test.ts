/**
 * The rebuilt outbox (S-011; architecture.md, "Reminders (S-011)", Checks): a daemon starts on a file of the version
 * before, whose `intern_mail_outbox` holds rows in every state, and keeps every row, their order and their owed sending.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import { type HostDatabase, openHostDatabase } from "../../src/host/harness_host.ts";
import { createJobStore, migrateJobStore, readComponentSchemaVersions } from "../../src/jobs/job_store.ts";
import { MAIL_SCHEMA } from "../../src/mail/mail_schema.ts";
import { type OutboxState, writeMail } from "../../src/mail/mail_store.ts";
import { parseMessage } from "../../src/mail/mime.ts";
import { startFakeMailServer } from "../support/fake_mail_server.ts";
import { ANA, OWNED, PASSWORD, startDaemonWorld, TEST_TIMEOUT_MS, WAIT_MS } from "../support/held_mail_world.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { until } from "../support/wait.ts";

type Row = Record<string, unknown> & { key: string; state: string };

// Deleted from the seeded file: a copy that numbered the rows afresh would not keep the gap it leaves.
const GAP = "question:gap";

// In the order they are owed, which neither their keys nor their random ids follow.
const SEEDED: readonly { key: string; state: OutboxState }[] = [
    { key: "question:z", state: "owed" },
    { key: GAP, state: "sent" },
    { key: "question:s", state: "sent" },
    { key: "question:g", state: "sending" },
    { key: "question:a", state: "owed" },
    { key: "question:b", state: "held_back" },
    { key: "question:r", state: "refused" },
    { key: "question:h", state: "held" },
    { key: "question:x", state: "account_removed" },
    { key: "question:u", state: "may_not_have_gone_out" },
    { key: "question:m", state: "owed" },
];
const OWED_IN_ORDER = ["question:z", "question:a", "question:m"];

/** The components as they were before the migration that rebuilds the outbox. */
function schemasBeforeTheRebuild() {
    const rebuild = MAIL_SCHEMA.migrations.findIndex((sql) => sql.includes("DROP TABLE intern_mail_outbox"));
    assert.ok(rebuild > 0, "a migration rebuilds the outbox");
    const before = { version: rebuild, migrations: MAIL_SCHEMA.migrations.slice(0, rebuild) };
    return COMPONENT_SCHEMAS.map((owner) => (owner.name === "mail" ? { ...owner, schema: before } : owner));
}

const outboxRows = async (db: Pick<HostDatabase, "all">): Promise<Row[]> =>
    (await db.all<Row>("SELECT rowid AS position, * FROM intern_mail_outbox ORDER BY rowid")).map((row) => ({
        ...row,
    }));

/** Writes a file of the version before, with one job and a row in every state, and returns its rows. */
async function seedFileOfTheVersionBefore(path: string): Promise<Row[]> {
    const db = await openHostDatabase(path);
    try {
        await migrateJobStore(db, schemasBeforeTheRebuild());
        const store = createJobStore(db);
        const { job } = await store.insertJob({
            letter: "E",
            requestText: "a request",
            origin: { kind: "request", wayIn: "email" },
            leadStart: {},
        });
        await writeMail(store, async (tx) => {
            for (const { key, state } of SEEDED) {
                const row = await tx.insertOutbox({
                    key,
                    job: job.id,
                    account: "intern",
                    kind: "question",
                    recipients: [ANA],
                    subject: key,
                    mailText: `The text of ${key}`,
                    inReplyTo: "<first@example.com>",
                    references: "<first@example.com>",
                });
                if (state === "owed") continue;
                await tx.setOutboxState(row.id, state, {
                    messageId: `<${key.replace(":", "-")}@example.test>`,
                    raw: Buffer.from(`Subject: ${key}\r\n\r\nbytes`),
                    copied: true,
                    ...(state === "refused" && { serverAnswer: "550 No such user" }),
                });
            }
        });
        await db.run("DELETE FROM intern_mail_outbox WHERE key = ?", GAP);
        return await outboxRows(db);
    } finally {
        await db.close();
    }
}

const withoutWhatASendWrites = ({ state: _state, message_id: _id, raw: _raw, ...kept }: Row) => kept;

describe("the upgrade of an outbox of the version before", () => {
    it("keeps every row, its values and its order, and sends the owed ones once, oldest first (AC-1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const env = await createHermeticEnv();
        const server = await startFakeMailServer();
        server.addAccount({ address: OWNED, login: OWNED, password: PASSWORD });
        await writeFile(
            join(env.configDir, "config.toml"),
            `[[mail_account]]\nname = "intern"\nkind = "owned"\naddress = "${OWNED}"\n` +
                `imap_host = "127.0.0.1"\nimap_port = ${server.imapPort}\nimap_security = "none"\n` +
                `smtp_host = "127.0.0.1"\nsmtp_port = ${server.smtpPort}\nsmtp_security = "none"\n` +
                `auth = "password_command"\npassword_command = ["printf", "%s", "${PASSWORD}"]\n`,
        );
        const path = join(env.stateDir, "the-intern.sqlite");
        const before = await seedFileOfTheVersionBefore(path);

        const world = await startDaemonWorld({}, { restartOf: { env, server } });
        const rowsNow = () => world.ctx.jobStore.read((tx) => outboxRows(tx));
        const after = await until(
            "the owed rows to be sent",
            async () => {
                const rows = await rowsNow();
                return rows.some((row) => row.state === "owed" || row.state === "sending") ? undefined : rows;
            },
            { timeoutMs: WAIT_MS },
        );

        assert.deepEqual(after.map(withoutWhatASendWrites), before.map(withoutWhatASendWrites));
        const settled = (rows: Row[]) => rows.filter((row) => !OWED_IN_ORDER.includes(row.key));
        assert.deepEqual(
            settled(after),
            settled(before).map((row) =>
                // Startup says of a row a crash left `sending` that it may not have gone out.
                row.state === "sending" ? { ...row, state: "may_not_have_gone_out" } : row,
            ),
        );
        for (const key of OWED_IN_ORDER) assert.equal(after.find((row) => row.key === key)?.state, "sent");
        const sent = await Promise.all(server.received().map(async (mail) => (await parseMessage(mail.raw)).subject));
        assert.deepEqual(sent, OWED_IN_ORDER);

        await world.daemon.stop();
        const db = await openHostDatabase(path);
        try {
            assert.equal((await readComponentSchemaVersions(db)).get("mail"), MAIL_SCHEMA.version);
            const indexed = await db.all<{ name: string }>(
                `SELECT c.name FROM pragma_index_list('intern_mail_outbox') l JOIN pragma_index_info(l.name) c`,
            );
            assert.ok(indexed.some((column) => column.name === "message_id"));
        } finally {
            await db.close();
        }
    });
});

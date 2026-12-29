/**
 * An owed email at an account whose credential can't be used (S-009 REQ-005, REQ-022): through a daemon, the account
 * turns `needs_sign_in` and the result reply stays owed, not `sending`.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { emailJobFields, writeMail } from "../../src/mail/mail_store.ts";
import { OTHER, startDaemonWorld, startOtherServer, TEST_TIMEOUT_MS, WAIT_MS } from "../support/held_mail_world.ts";
import { until } from "../support/wait.ts";

const lead = { kind: "agent", conversationId: "c-1", role: "lead" } as const;
const teamMember = { kind: "team_member", wayIn: "web interface" } as const;

describe("an owed email whose account has no usable credential", () => {
    it("turns the account needs_sign_in and keeps the result reply owed (AC-005.1, REQ-022)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await startDaemonWorld({});
        await world.createAccount("late", await startOtherServer(), OTHER);
        await world.untilReady("late");
        const store = world.ctx.jobStore;
        const raw = "Subject: Hi\r\n\r\nx";
        const saved = await writeMail(store, (tx) =>
            tx.saveMessage({
                account: "late",
                accountKind: "owned",
                uidvalidity: 1,
                uid: 900,
                messageId: "<m@x.test>",
                inReplyTo: null,
                references: null,
                sender: "ann@example.org",
                subject: "Hi",
                date: "2026-11-19T10:00:00.000Z",
                raw: Buffer.from(raw),
                size: raw.length,
                attachments: [],
                route: "new",
                job: null,
            }),
        );
        const { job } = await store.insertJob({
            letter: "E",
            requestText: "mail",
            origin: { kind: "request", wayIn: "email" },
            ...emailJobFields({ account: "late", savedId: saved.id, messageId: "<m@x.test>" }),
            leadStart: {},
        });
        await writeMail(store, (tx) => tx.recordIntakeOutcome(saved.id, { outcome: "job_created", job: job.id }));
        await store.applyAction(job.id, "start", {}, { kind: "daemon" });
        await store.setRequestMark(job.id, true, teamMember);
        await store.updateFields(job.id, { definitionOfDone: "d" }, teamMember);
        await world.ctx.accounts.secrets.remove("mail/late");
        const statuses: string[] = [];
        world.ctx.accounts.status.onChange((view) => {
            if (view.name === "late") statuses.push(view.status);
        });

        await store.applyAction(
            job.id,
            "complete",
            { justification: "j", answer: { text: "Answer.", stagedFiles: [] } },
            lead,
        );

        await until("the account to change status", () => statuses.length > 0, { timeoutMs: WAIT_MS });
        assert.equal(statuses.at(-1), "needs_sign_in");
        const rows = await store.read((tx) => tx.all<{ state: string }>("SELECT state FROM intern_mail_outbox"));
        assert.deepEqual(
            rows.map((row) => row.state),
            ["owed"],
        );
    });
});

/**
 * The mail tools that sort and draft (S-009 REQ-011, REQ-010): `mail_move`, `mail_set_flags` and `mail_save_draft`,
 * called through their `execute` against the fake mail server. The service test `test/service/mail_tools_sort.test.ts`
 * keeps the criteria whose Verification line asks for a service test (AC-011.2, AC-010.2) and the repeated tool call
 * id as pi-durable passes it; a repeat of those two rules is also held here, with the same inputs.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parseMessage } from "../../src/mail/mime.ts";
import type { FakeMailServer } from "../support/fake_mail_server.ts";
import { deliverMessage, startToolRig, type ToolApi, temporaryWorkspace } from "../support/mail_tool_rig.ts";

const WORK = { name: "work", address: "bob@example.test" };
const CONVERSATION = "conversation-1";

type Found = { messages: { folder: string; uidValidity: number; uid: number; subject: string }[] };
type Call = { name: string; arguments: Record<string, unknown>; api?: ToolApi };

async function deliverAll(server: FakeMailServer, address: string, subjects: string[]): Promise<void> {
    for (const subject of subjects) await deliverMessage(server, address, { subject, text: `${subject} body` });
}

async function start(subjects: string[]) {
    const rig = await startToolRig([WORK]);
    const server = rig.server(WORK.name);
    await deliverAll(server, WORK.address, subjects);
    const workspace = await temporaryWorkspace();
    const api = (callId?: string): ToolApi => ({
        conversationId: CONVERSATION,
        ...(callId !== undefined && { callId }),
        env: { cwd: workspace },
    });
    /** The folder's messages as `mail_search` names them, newest first. */
    const inFolder = async (folder = "INBOX") => {
        const found = await rig.call("mail_search", { account: WORK.name, folder }, api());
        return (JSON.parse(found.text) as Found).messages;
    };
    return { ...rig, server, workspace, api, inFolder };
}

const subjectsIn = async (server: FakeMailServer, address: string, folder: string) =>
    (await Promise.all(server.mailbox(address, folder).map((message) => parseMessage(message.raw)))).map(
        (message) => message.subject,
    );

describe("the mail tools that sort and draft", () => {
    it("moves a message to Trash without expunging it and refuses a folder that doesn't exist (AC-1)", async () => {
        const started = await start(["keep", "bin"]);
        const [bin] = (await started.inFolder()).filter((m) => m.subject === "bin");
        const move = (target: string): Call => ({
            name: "mail_move",
            arguments: {
                account: WORK.name,
                folder: "INBOX",
                uidValidity: bin?.uidValidity,
                uids: [bin?.uid],
                target,
            },
        });

        const [moved, refused] = await started.calls([move("Trash"), move("Nowhere")]);

        assert.equal(moved?.isError, false, moved?.text);
        assert.deepEqual(await subjectsIn(started.server, WORK.address, "Trash"), ["bin"]);
        assert.deepEqual(await subjectsIn(started.server, WORK.address, "INBOX"), ["keep"]);
        assert.ok(!started.server.mailbox(WORK.address, "Trash").some((m) => m.flags.includes("\\Deleted")));
        assert.equal(refused?.isError, true);
        assert.match(refused?.text ?? "", /Nowhere/);
        assert.deepEqual(await subjectsIn(started.server, WORK.address, "INBOX"), ["keep"]);
    });

    it("leaves the same end state when a move is repeated (AC-5)", async () => {
        const started = await start(["one", "two"]);
        const [two] = (await started.inFolder()).filter((m) => m.subject === "two");
        const call = {
            name: "mail_move",
            arguments: {
                account: WORK.name,
                folder: "INBOX",
                uidValidity: two?.uidValidity,
                uids: [two?.uid],
                target: "Trash",
            },
        };

        await started.calls([call]);
        await started.calls([call]);

        assert.deepEqual(await subjectsIn(started.server, WORK.address, "Trash"), ["two"]);
        assert.deepEqual(await subjectsIn(started.server, WORK.address, "INBOX"), ["one"]);
    });

    describe("mail_set_flags", () => {
        async function flagged() {
            const started = await start(["one"]);
            const [target] = await started.inFolder();
            const set = (changes: Record<string, unknown>): Call => ({
                name: "mail_set_flags",
                arguments: {
                    account: WORK.name,
                    folder: "INBOX",
                    uidValidity: target?.uidValidity,
                    uids: [target?.uid],
                    ...changes,
                },
            });
            const flagsNow = () => started.server.mailbox(WORK.address, "INBOX")[0]?.flags.toSorted();
            return { started, set, flagsNow };
        }

        it("sets and clears seen, flagged and answered, and the same call again changes nothing more (AC-3, AC-5)", async () => {
            const { started, set, flagsNow } = await flagged();

            await started.calls([set({ seen: true, flagged: true, answered: true })]);
            assert.deepEqual(flagsNow(), ["\\Answered", "\\Flagged", "\\Seen"]);
            await started.calls([set({ flagged: false }), set({ flagged: false })]);

            assert.deepEqual(flagsNow(), ["\\Answered", "\\Seen"]);
        });

        it("refuses a call that names none of the three flags and sets no other flag (AC-3)", async () => {
            const { started, set, flagsNow } = await flagged();

            const [none, other] = await started.calls([set({}), set({ deleted: true })]);

            assert.equal(none?.isError, true);
            assert.equal(other?.isError, true);
            assert.deepEqual(flagsNow(), []);
        });
    });

    describe("mail_save_draft", () => {
        async function drafter() {
            const started = await start(["question"]);
            const [question] = await started.inFolder();
            const draft = (extra: Record<string, unknown> = {}, id?: string): Call => ({
                name: "mail_save_draft",
                api: started.api(id),
                arguments: {
                    account: WORK.name,
                    to: ["ann@example.test"],
                    subject: "Re: question",
                    text: "Here.",
                    ...extra,
                },
            });
            const drafts = async () =>
                Promise.all(started.server.mailbox(WORK.address, "Drafts").map((m) => parseMessage(m.raw)));
            return { started, question, draft, drafts };
        }

        it("saves one draft for a repeated tool call id and sends nothing (AC-4)", async () => {
            const { started, draft, drafts } = await drafter();

            const [first, repeated] = await started.calls([draft({}, "call-1"), draft({}, "call-1")]);
            await started.calls([draft({}, "call-2")]);

            assert.equal(first?.isError, false, first?.text);
            assert.equal(repeated?.isError, false, repeated?.text);
            const held = await drafts();
            assert.equal(held.length, 2);
            assert.notEqual(held[0]?.messageId, held[1]?.messageId);
            assert.deepEqual(started.server.received(), []);
        });

        it("composes the draft from the account with its reply headers and a named file (AC-4)", async () => {
            const { started, question, draft, drafts } = await drafter();
            await writeFile(join(started.workspace, "answer.txt"), "attached");
            const original = await parseMessage(started.server.mailbox(WORK.address, "INBOX")[0]?.raw ?? "");

            const [saved] = await started.calls([draft({ attachments: ["answer.txt"], replyTo: question }, "call-1")]);

            assert.equal(saved?.isError, false, saved?.text);
            const [held] = await drafts();
            assert.equal(held?.from, WORK.address);
            assert.deepEqual(held?.to, ["ann@example.test"]);
            assert.equal(held?.text.trim(), "Here.");
            assert.equal(held?.inReplyTo, original.messageId);
            assert.deepEqual(held?.references, [original.messageId]);
            assert.deepEqual(
                held?.attachments.map((a) => [a.filename, Buffer.from(a.content).toString()]),
                [["answer.txt", "attached"]],
            );
            assert.match(held?.messageId ?? "", /^<[0-9a-f]{32,}@example\.test>$/);
            assert.ok(!(held?.messageId ?? "").includes(CONVERSATION));
            assert.ok(started.server.mailbox(WORK.address, "Drafts")[0]?.flags.includes("\\Draft"));
        });

        it("refuses a file that doesn't exist and a message that can't be replied to, and saves nothing (AC-4)", async () => {
            const { started, question, draft, drafts } = await drafter();

            const [noFile, noMessage] = await started.calls([
                draft({ attachments: ["missing.txt"] }, "call-1"),
                draft({ replyTo: { ...question, uid: 999 } }, "call-2"),
            ]);

            assert.equal(noFile?.isError, true);
            assert.match(noFile?.text ?? "", /missing\.txt/);
            assert.equal(noMessage?.isError, true);
            assert.deepEqual(await drafts(), []);
        });
    });
});

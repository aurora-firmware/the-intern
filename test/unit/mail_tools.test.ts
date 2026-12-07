/**
 * The mail tools that read (S-009 REQ-011, REQ-010): `mail_list_folders`, `mail_search`, `mail_read` and
 * `mail_save_attachments`, called through their `execute` against the fake mail server, for an owned and a monitored
 * account. The service test `test/service/mail_tools_read.test.ts` keeps AC-011.1, the tools offered per seat through
 * pi-durable's tool dispatch, and the connections the daemon closes.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { componentToolsExtension } from "../../src/host/intern_tools.ts";
import { createMailTools } from "../../src/mail/mail_tools.ts";
import { deliverMessage, type Seen, startToolRig, temporaryWorkspace } from "../support/mail_tool_rig.ts";

const WORK = { name: "work", address: "bob@example.test" };
const WATCH = { name: "watch", address: "inbox@example.test" };
const BINARY = Buffer.from([0, 1, 2, 254, 255, 10, 13, 0, 128]);

type Found = { messages: { folder: string; uidValidity: number; uid: number; subject: string }[] };
type ReadBack = {
    headers: { from: string; to: string[]; subject: string };
    text: string;
    attachments: { filename: string; contentType: string; size: number }[];
};

const jsonOf = (result: Seen | undefined) => JSON.parse(result?.text ?? "null");

/** The tools called as one agent's: each with the workspace the seat gives it as its working folder. */
async function start() {
    const rig = await startToolRig([
        WORK,
        { name: "broken", address: WORK.address, status: "failing" },
        { ...WATCH, kind: "monitored" },
    ]);
    const workspace = await temporaryWorkspace();
    const call = (name: string, args: Record<string, unknown>) => rig.call(name, args, { env: { cwd: workspace } });
    return { ...rig, workspace, call };
}

describe("the mail tools that read", () => {
    describe("on an owned account", () => {
        async function readerWithMail() {
            const started = await start();
            const server = started.server(WORK.name);
            await deliverMessage(server, WORK.address, { subject: "first", text: "older body" });
            await deliverMessage(server, WORK.address, {
                subject: "second",
                text: "newer body",
                attachments: [
                    { filename: "data.bin", content: BINARY },
                    { filename: "note.txt", content: Buffer.from("hello") },
                ],
            });
            return started;
        }

        it("lists the folders, searches newest first and reads headers, text and attachments (AC-2)", async () => {
            const started = await readerWithMail();

            const folders = await started.call("mail_list_folders", { account: WORK.name });
            const found = await started.call("mail_search", { account: WORK.name, folder: "INBOX" });
            const read = await started.call("mail_read", {
                account: WORK.name,
                folder: "INBOX",
                uidValidity: (jsonOf(found) as Found).messages[0]?.uidValidity,
                uid: (jsonOf(found) as Found).messages[0]?.uid,
            });

            assert.equal(folders?.isError, false, folders?.text);
            assert.deepEqual(
                (jsonOf(folders) as { folders: { path: string }[] }).folders.map((folder) => folder.path).sort(),
                ["Drafts", "INBOX", "Sent", "Trash"],
            );
            assert.deepEqual(
                (jsonOf(found) as Found).messages.map((message) => message.subject),
                ["second", "first"],
            );
            const message = jsonOf(read) as ReadBack;
            assert.equal(message.headers.subject, "second");
            assert.equal(message.headers.from, "ann@example.test");
            assert.deepEqual(message.headers.to, [WORK.address]);
            assert.equal(message.text.trim(), "newer body");
            assert.deepEqual(
                message.attachments.map((attachment) => [attachment.filename, attachment.size]),
                [
                    ["data.bin", BINARY.length],
                    ["note.txt", 5],
                ],
            );
        });

        it("returns an error result for an unknown account, one that isn't ready and a missing folder (AC-3)", async () => {
            const started = await readerWithMail();

            const results = await started.calls([
                { name: "mail_list_folders", arguments: { account: "nobody" } },
                { name: "mail_list_folders", arguments: { account: "broken" } },
                { name: "mail_search", arguments: { account: WORK.name, folder: "Nowhere" } },
                { name: "mail_read", arguments: { account: WORK.name, folder: "Nowhere", uidValidity: 1, uid: 1 } },
            ]);

            assert.deepEqual(
                results.map((result) => result.isError),
                [true, true, true, true],
            );
            assert.match(results[0]?.text ?? "", /nobody/);
            assert.match(results[1]?.text ?? "", /broken.*failing/);
            assert.match(results[2]?.text ?? "", /Nowhere/);
            assert.match(results[3]?.text ?? "", /Nowhere/);
        });

        async function saveCall(started: Awaited<ReturnType<typeof readerWithMail>>, directory: string) {
            const found = await started.call("mail_search", { account: WORK.name, subject: "second" });
            const target = (jsonOf(found) as Found).messages[0];
            return {
                name: "mail_save_attachments",
                arguments: {
                    account: WORK.name,
                    folder: "INBOX",
                    uidValidity: target?.uidValidity,
                    uid: target?.uid,
                    directory,
                },
            };
        }

        it("writes each attachment byte for byte into a folder of the workspace (AC-4)", async () => {
            const started = await readerWithMail();
            await mkdir(join(started.workspace, "saved"), { recursive: true });
            const save = await saveCall(started, "saved");

            const saved = await started.call(save.name, save.arguments);

            assert.equal(saved?.isError, false, saved?.text);
            assert.deepEqual(await readFile(join(started.workspace, "saved", "data.bin")), BINARY);
            assert.equal(await readFile(join(started.workspace, "saved", "note.txt"), "utf8"), "hello");
        });

        it("refuses a file that exists, leaves it unchanged and writes nothing else of the message (AC-4)", async () => {
            const started = await readerWithMail();
            await mkdir(join(started.workspace, "saved"), { recursive: true });
            await writeFile(join(started.workspace, "saved", "data.bin"), "mine");
            const save = await saveCall(started, "saved");

            const refused = await started.call(save.name, save.arguments);

            assert.equal(refused?.isError, true);
            assert.match(refused?.text ?? "", /data\.bin/);
            assert.equal(await readFile(join(started.workspace, "saved", "data.bin"), "utf8"), "mine");
            assert.deepEqual(await readdir(join(started.workspace, "saved")), ["data.bin"]);
        });

        it("refuses a repeated call because its files exist (AC-4)", async () => {
            const started = await readerWithMail();
            await mkdir(join(started.workspace, "saved"), { recursive: true });
            const call = await saveCall(started, "saved");

            const first = await started.call(call.name, call.arguments);
            const repeated = await started.call(call.name, call.arguments);

            assert.equal(first?.isError, false, first?.text);
            assert.equal(repeated?.isError, true);
            assert.deepEqual(await readFile(join(started.workspace, "saved", "data.bin")), BINARY);
        });

        it("refuses two attachments of one name and writes none of the message (AC-4)", async () => {
            const started = await start();
            await deliverMessage(started.server(WORK.name), WORK.address, {
                subject: "twins",
                text: "two files, one name",
                attachments: [
                    { filename: "same.txt", content: Buffer.from("one") },
                    { filename: "same.txt", content: Buffer.from("two") },
                ],
            });
            await mkdir(join(started.workspace, "saved"), { recursive: true });
            const found = await started.call("mail_search", { account: WORK.name });
            const target = (jsonOf(found) as Found).messages[0];

            const refused = await started.call("mail_save_attachments", {
                account: WORK.name,
                folder: "INBOX",
                uidValidity: target?.uidValidity,
                uid: target?.uid,
                directory: "saved",
            });

            assert.equal(refused?.isError, true);
            assert.match(refused?.text ?? "", /same\.txt/);
            assert.deepEqual(await readdir(join(started.workspace, "saved")), []);
        });

        it("refuses a folder that doesn't exist and doesn't create it (AC-4)", async () => {
            const started = await readerWithMail();
            const save = await saveCall(started, "missing");

            const refused = await started.call(save.name, save.arguments);

            assert.equal(refused?.isError, true);
            assert.match(refused?.text ?? "", /missing/);
            assert.equal(existsSync(join(started.workspace, "missing")), false);
        });
    });

    it("answers the same tools on a monitored account as on an owned one (AC-5)", async () => {
        const started = await start();
        await deliverMessage(started.server(WATCH.name), WATCH.address, {
            subject: "watched",
            text: "seen from outside",
            attachments: [{ filename: "data.bin", content: BINARY }],
        });
        await mkdir(join(started.workspace, "saved"), { recursive: true });

        const folders = await started.call("mail_list_folders", { account: WATCH.name });
        const found = await started.call("mail_search", { account: WATCH.name });
        const target = (jsonOf(found) as Found).messages[0];
        const location = { account: WATCH.name, folder: "INBOX", uidValidity: target?.uidValidity, uid: target?.uid };
        const read = await started.call("mail_read", location);
        const saved = await started.call("mail_save_attachments", { ...location, directory: "saved" });

        assert.equal(folders?.isError, false, folders?.text);
        assert.equal((jsonOf(read) as ReadBack).text.trim(), "seen from outside");
        assert.equal(saved?.isError, false, saved?.text);
        assert.deepEqual(await readFile(join(started.workspace, "saved", "data.bin")), BINARY);
    });
});

describe("the mail tools as the daemon installs them", () => {
    it("installs the mail tools with the replay they had as a pi-durable extension: only reading is safe", () => {
        const extension = componentToolsExtension(
            "mail",
            createMailTools({
                connections: () => assert.fail("no connection is opened"),
                core: () => undefined,
                outbox: () => undefined,
            }),
        );

        assert.deepEqual(
            (extension.tools ?? []).map((tool) => [tool.name, tool.replay]),
            [
                ["mail_list_folders", "safe"],
                ["mail_search", "safe"],
                ["mail_read", "safe"],
                ["mail_save_attachments", undefined],
                ["mail_move", undefined],
                ["mail_set_flags", undefined],
                ["mail_save_draft", undefined],
                ["mail_send", undefined],
            ],
        );
    });
});

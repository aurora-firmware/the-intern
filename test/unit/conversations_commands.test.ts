/**
 * The `bob conversations` commands in the test process (S-005 REQ-011): `main(argv, io)` against a fake daemon socket
 * that answers with what a real daemon answered. Each input goes through the real operation's parser, and the tests
 * assert the operation and input each command sends. `test/service/bob_conversations.test.ts` keeps the tests that need
 * the daemon's own behaviour and a real `--json` round trip.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { conversationControlOperations } from "../../src/service/conversation_control_operations.ts";
import { conversationReadOperations } from "../../src/service/conversation_read_operations.ts";
import { seatOperations } from "../../src/service/seat_operations.ts";
import { runMain, startFakeDaemonSocket } from "../support/fake_daemon_socket.ts";

// The parsers only: the operations are never run, so they get no component.
const NO_COMPONENT = {} as Parameters<typeof seatOperations>[0];
const CONVERSATION_OPERATIONS = [
    ...conversationReadOperations,
    ...conversationControlOperations,
    ...seatOperations(NO_COMPONENT),
];

const STEER_TEXT = "check the logs first";

// Answers a test daemon gave on 2026-12-03, over the local socket, in the scenarios of
// test/service/bob_conversations.test.ts: the front desk "2" and the idle lead "14" of a started job.
const WORKSPACES = "/tmp/bob-hermetic-wGdGHe/data/workspaces";
const id = "14";
const DESK_LISTING = {
    id: "2",
    jobId: null,
    isLead: false,
    isFrontDesk: true,
    seat: { role: "desk", model: "faux/faux-1", workspace: `${WORKSPACES}/desk` },
    enabledSkills: ["about-the-intern"],
    origin: { kind: "front_desk" },
    status: "idle",
    lastActivity: null,
    depth: 0,
};
const LEAD_LISTING = {
    id,
    jobId: "b68a0138-9055-4d73-a1a4-e2bbff7d40d7",
    isLead: true,
    isFrontDesk: false,
    seat: { role: "bob", model: "faux/faux-1", workspace: `${WORKSPACES}/bob` },
    enabledSkills: ["about-the-intern", "bob-command-line"],
    origin: { kind: "request", wayIn: "command line" },
    status: "idle",
    lastActivity: "2026-12-03T17:52:50.811Z",
    depth: 0,
};
const SUBMITTED = { submissionId: "28" };
const SEATED_AS_HELPER = { role: "helper", model: "faux/faux-1", workspace: `${WORKSPACES}/helper` };

const fakeDaemon = () => startFakeDaemonSocket({ operations: CONVERSATION_OPERATIONS });

describe("bob conversations", () => {
    it("holds a follow-up and refuses nothing of its own when --follow-up is given", async () => {
        const fake = await fakeDaemon();
        fake.answer("conversations.submit", SUBMITTED);

        const result = await runMain(["conversations", "send", id, STEER_TEXT, "--follow-up"], fake);

        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, `submitted to ${id}\n`);
        const [input] = fake.inputsOf("conversations.submit") as { requestId: string }[];
        // A new request id for each line, so the service never takes it for a retry of an earlier one.
        assert.match(input?.requestId ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        assert.deepEqual(input, {
            conversationId: id,
            content: STEER_TEXT,
            requestId: input?.requestId,
            busyMode: "followUp",
        });
    });

    it("exits 2 when --follow-up and --reject are both given", async () => {
        const fake = await fakeDaemon();
        fake.answer("conversations.submit", SUBMITTED);

        const result = await runMain(["conversations", "send", id, STEER_TEXT, "--follow-up", "--reject"], fake);

        assert.equal(result.status, 2);
        assert.equal(result.stdout, "");
        assert.deepEqual(fake.calls(), []);
    });

    it("exits 1 with the service's invalid_input when seat gets no --role", async () => {
        const fake = await fakeDaemon();
        fake.answer("conversations.seat", SEATED_AS_HELPER);

        const result = await runMain(["conversations", "seat", id], fake);

        assert.equal(result.status, 1);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /^invalid_input: .+\n$/);
        assert.deepEqual(fake.calls(), [{ name: "conversations.seat", input: { conversationId: id } }]);
    });

    it("writes a seat record that resets the conversation with --reset and --note", async () => {
        const fake = await fakeDaemon();
        fake.answer("conversations.seat", SEATED_AS_HELPER);

        const result = await runMain(
            ["conversations", "seat", id, "--role", "helper", "--reset", "--note", "start over"],
            fake,
        );

        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(fake.calls(), [
            {
                name: "conversations.seat",
                input: { conversationId: id, role: "helper", reset: { note: "start over" } },
            },
        ]);
    });

    it("exits 2 and leaves the conversation as it was when seat gets --note without --reset", async () => {
        const fake = await fakeDaemon();
        fake.answer("conversations.seat", SEATED_AS_HELPER);

        const result = await runMain(["conversations", "seat", id, "--role", "helper", "--note", "start over"], fake);

        assert.equal(result.status, 2);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /--note needs --reset/);
        assert.deepEqual(fake.calls(), []);
    });

    it("marks the front desk's line as the front desk, with no job", async () => {
        const fake = await fakeDaemon();
        fake.answer("conversations.list", [DESK_LISTING, LEAD_LISTING]);
        const desk = DESK_LISTING;

        const result = await runMain(["conversations", "list"], fake);

        assert.equal(result.status, 0, result.stderr);
        const line = result.stdout.split("\n").find((candidate) => candidate.startsWith(`${desk.id}  `));
        assert.match(line ?? "", /^\S+ {2}front desk {2}/);
        assert.deepEqual(fake.calls(), [{ name: "conversations.list", input: {} }]);
    });
});

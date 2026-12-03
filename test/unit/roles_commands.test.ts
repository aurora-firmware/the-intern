/**
 * The `bob roles` commands in the test process (S-005 REQ-012, S-008 REQ-007): `main(argv, io)` against a fake daemon
 * socket that answers with what a real daemon answered. Each input goes through the real operation's parser, and the
 * tests assert the operation and input each command sends. `test/service/bob_roles.test.ts` keeps the tests that need
 * the daemon's own behaviour, the process boundary, a forced interleaving and a real `--json` round trip.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { roleOperations } from "../../src/service/role_operations.ts";
import { runMain, startFakeDaemonSocket } from "../support/fake_daemon_socket.ts";

// The parsers only: the operations are never run, so they get no component.
const NO_COMPONENT = {} as Parameters<typeof roleOperations>[0];
const ROLE_OPERATIONS = roleOperations(NO_COMPONENT);

// Answers a test daemon gave on 2026-12-03, over the local socket, in the scenarios of test/service/bob_roles.test.ts.
// A roles.list answer here holds the team's roles of the scenario; the daemon's also held the shipped roles.
const SCOUT_VERSION = "1c871ab40e7cbd2c50de78aa6145a561bfc5f8354308d58b968f2be0976b9aa5";
const SCOUT = {
    name: "scout",
    tools: [],
    skills: [],
    shipped: false,
    changed: false,
    instructions: "Look things up.",
    instructionsVersion: SCOUT_VERSION,
};
const SCOUT_WITHOUT_FILE = {
    name: "scout",
    tools: [],
    skills: [],
    shipped: false,
    changed: false,
    instructionsMissing: true,
};
const TOOLED = {
    tools: ["read", "bash"],
    name: "tooled",
    skills: [],
    shipped: false,
    changed: false,
    instructions: "Work.",
    instructionsVersion: "bc92a1db5e32de1f2d019ac13ccf77af7b3eda6b7508988dc489dec7f8a37a39",
};
const SCOUT_CHANGED = {
    role: {
        name: "scout",
        tools: [],
        skills: [],
        shipped: false,
        changed: false,
        instructions: "Look harder.",
        instructionsVersion: "6dc7d4ecdbd074f600d4cd4064b44e666828164c46a44cbf0ce3baeef3f674e6",
    },
};

const fakeDaemon = () => startFakeDaemonSocket({ operations: ROLE_OPERATIONS });

describe("bob roles, workspaces and models", () => {
    it("passes the repeatable tool option to roles.create", async () => {
        const fake = await fakeDaemon();
        fake.answer("roles.create", { role: TOOLED });

        const created = await runMain(
            ["roles", "create", "tooled", "--instructions", "Work.", "--tool", "read", "--tool", "bash"],
            fake,
        );

        assert.equal(created.status, 0, created.stderr);
        assert.deepEqual(fake.calls(), [
            { name: "roles.create", input: { name: "tooled", instructions: "Work.", tools: ["read", "bash"] } },
        ]);
    });

    it("exits 1 naming the role when roles show names a role the list does not hold", async () => {
        const fake = await fakeDaemon();
        fake.answer("roles.list", { roles: [TOOLED, SCOUT] });

        const shown = await runMain(["roles", "show", "nobody"], fake);

        assert.equal(shown.status, 1);
        assert.equal(shown.stdout, "");
        assert.match(shown.stderr, /no role named "nobody"/);
    });

    it("changes the instructions file and exits 0 when roles change gives instructions", async () => {
        const fake = await fakeDaemon();
        fake.answer("roles.list", { roles: [SCOUT] });
        fake.answer("roles.change", SCOUT_CHANGED);

        const changed = await runMain(["roles", "change", "scout", "--instructions", "Look harder."], fake);

        assert.equal(changed.status, 0, changed.stderr);
        // roles.change writes the file only with the version of the file as roles.list read it (S-008 REQ-007).
        assert.deepEqual(fake.calls(), [
            { name: "roles.list", input: {} },
            {
                name: "roles.change",
                input: { name: "scout", instructions: "Look harder.", instructionsVersion: SCOUT_VERSION },
            },
        ]);
    });

    it("exits 1 naming the role when roles change with instructions names an unknown role", async () => {
        const fake = await fakeDaemon();
        fake.answer("roles.list", { roles: [TOOLED, SCOUT] });
        fake.answer("roles.change", SCOUT_CHANGED);

        const changed = await runMain(["roles", "change", "nobody", "--instructions", "Work."], fake);

        assert.equal(changed.status, 1);
        assert.equal(changed.stdout, "");
        assert.match(changed.stderr, /nobody/);
        assert.deepEqual(fake.inputsOf("roles.change"), []);
    });

    it("prints that the instructions are missing when roles show names a role whose file is gone", async () => {
        const fake = await fakeDaemon();
        fake.answer("roles.list", { roles: [SCOUT_WITHOUT_FILE] });

        const shown = await runMain(["roles", "show", "scout"], fake);

        assert.equal(shown.status, 0, shown.stderr);
        assert.match(shown.stdout, /Instructions: missing/);
    });
});

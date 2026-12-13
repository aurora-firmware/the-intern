/**
 * The thinking option of the `bob schedules` commands in the test process (S-005 REQ-001, AC-001.4; S-007 REQ-011):
 * the usage over `COMMANDS`, and `main(argv, io)` against a fake daemon socket with the real schedule operations'
 * parsers.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { commandUsage } from "../../src/cli/command_line.ts";
import { COMMANDS } from "../../src/cli/commands.ts";
import { scheduleOperations } from "../../src/schedules/schedule_operations.ts";
import { runMain, startFakeDaemonSocket } from "../support/fake_daemon_socket.ts";

// The parsers only: the operations are never run, so they get no component.
const NO_COMPONENT = {} as Parameters<typeof scheduleOperations>[0];
const SCHEDULE_OPERATIONS = scheduleOperations(NO_COMPONENT);

const WITH_THINKING = [
    ["jobs", "create"],
    ["conversations", "seat"],
    ["roles", "create"],
    ["roles", "change"],
    ["schedules", "create"],
    ["schedules", "change"],
] as const;

const ANSWER = { schedule: { name: "nightly" } };
const fakeDaemon = () => startFakeDaemonSocket({ operations: SCHEDULE_OPERATIONS });

describe("the thinking option of the bob commands", () => {
    for (const [group, verb] of WITH_THINKING) {
        it(`lists --thinking <value> in the usage of bob ${group} ${verb}, ac_001_4`, () => {
            const command = COMMANDS.find((candidate) => candidate.group === group && candidate.verb === verb);
            assert.ok(command, `no command ${group} ${verb}`);

            const usage = commandUsage(command);

            assert.match(usage, /--thinking <value>/);
            assert.ok(!usage.includes("thinking-level"), usage);
        });
    }

    it("declares no thinking-level option in any command, ac_001_4", () => {
        const declaring = COMMANDS.filter((command) => "thinking-level" in command.options).map(
            (command) => `${command.group ?? ""} ${command.verb}`,
        );

        assert.deepEqual(declaring, []);
    });
});

describe("bob schedules --thinking", () => {
    it("calls schedules.create with thinkingLevel low for bob schedules create --thinking low, ac_001_4", async () => {
        const fake = await fakeDaemon();
        fake.answer("schedules.create", ANSWER);

        const result = await runMain(
            [
                "schedules",
                "create",
                "nightly",
                "--cron",
                "0 3 * * *",
                "--request",
                "Check the build",
                "--thinking",
                "low",
            ],
            fake,
        );

        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(fake.inputsOf("schedules.create"), [
            { name: "nightly", cron: "0 3 * * *", request: "Check the build", thinkingLevel: "low" },
        ]);
    });

    it("calls schedules.change with thinkingLevel low for bob schedules change --thinking low, ac_001_4", async () => {
        const fake = await fakeDaemon();
        fake.answer("schedules.change", ANSWER);

        const result = await runMain(["schedules", "change", "nightly", "--thinking", "low"], fake);

        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(fake.inputsOf("schedules.change"), [{ name: "nightly", thinkingLevel: "low" }]);
    });

    const REFUSED = [
        ["create", ["--cron", "0 3 * * *", "--request", "Check the build"]],
        ["change", []],
    ] as const;
    for (const [verb, needed] of REFUSED) {
        it(`prints the schedules usage and exits 2 for bob schedules ${verb} --thinking-level, ac_001_4`, async () => {
            const fake = await fakeDaemon();

            const result = await runMain(["schedules", verb, "nightly", ...needed, "--thinking-level", "low"], fake);

            assert.equal(result.status, 2);
            assert.equal(result.stdout, "");
            assert.match(result.stderr, /Usage: bob schedules <command>/);
            assert.deepEqual(fake.calls(), []);
        });
    }
});

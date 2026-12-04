/**
 * `bob follow` failing at its start (S-005 REQ-002, REQ-003): a relative runtime directory is a usage error, a feed
 * the service refuses is exit 1 with its code and message. Both go through the shared exit-code mapping.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type CommandInput, type CommandIo, EXIT_CODES } from "../../src/cli/command_line.ts";
import { followCommand } from "../../src/cli/follow_commands.ts";
import { memoryIo, startFakeDaemonSocket } from "../support/fake_daemon_socket.ts";
import { scaled } from "../support/time_scale.ts";
import { within } from "../support/wait.ts";

const DEADLINE_MS = scaled(20_000);

function inputOf(io: CommandIo, runtimeDir: string): CommandInput {
    return { positionals: [], options: {}, json: false, io, runtimeDir };
}

/** Runs the command, failing the test instead of hanging when it keeps following. */
async function runWithin(input: CommandInput): Promise<number> {
    return within(followCommand.run(input), DEADLINE_MS, "bob follow to end");
}

describe("bob follow at its start", () => {
    it("returns_2_with_one_line_when_the_runtime_directory_is_relative", async () => {
        const memory = memoryIo();

        const status = await runWithin(inputOf(memory.io, "relative/run"));

        assert.equal(status, EXIT_CODES.usage);
        assert.match(memory.stderr(), /^[^\n]*relative\/run[^\n]*absolute path[^\n]*\n$/);
        assert.equal(memory.stdout(), "");
    });

    it("returns_1_with_the_code_and_message_when_the_service_refuses_the_feed", async () => {
        const fake = await startFakeDaemonSocket();
        fake.refuseFeed("conflict", "The feed is closed.");
        const memory = memoryIo();

        const status = await runWithin(inputOf(memory.io, fake.runtimeDir));

        assert.equal(status, EXIT_CODES.refused);
        assert.equal(memory.stderr(), "conflict: The feed is closed.\n");
        assert.equal(memory.stdout(), "");
    });
});

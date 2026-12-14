/**
 * The `bob models default` usage rule (S-005 REQ-018): `--thinking` is required, and without it the command exits 2
 * and calls no operation. `test/service/models_commands.test.ts` runs the three commands against a daemon.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runMain, startFakeDaemonSocket } from "../support/fake_daemon_socket.ts";

describe("bob models default", () => {
    it("exits 2 with a usage error and calls no operation when --thinking is missing, ac_018_4_thinking", async () => {
        const fake = await startFakeDaemonSocket();

        const result = await runMain(["models", "default", "fake-api-key/thinking-model"], fake);

        assert.equal(result.status, 2, result.stderr);
        assert.ok(result.stderr.includes("--thinking"), result.stderr);
        assert.deepEqual(fake.calls(), []);
    });
});

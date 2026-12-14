/**
 * The `bob models` usage rules and the choice of sign-in method (S-005 REQ-018): `--thinking` of `default` is
 * required, `signin` takes only the methods pi offers, and a provider with several methods asks a terminal and, with
 * none attached, exits 1 naming them before any sign-in starts. `test/service/models_commands.test.ts` runs the
 * commands against a daemon.
 */
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { main } from "../../src/cli/bob.ts";
import { modelSignInOperations } from "../../src/service/model_signin_operations.ts";
import { memoryIo, runMain, startFakeDaemonSocket } from "../support/fake_daemon_socket.ts";

const TWO_METHODS = {
    folder: { path: "/state/pi-agent", own: true },
    defaultModel: null,
    providers: [
        {
            id: "two-ways",
            name: "Two ways",
            methods: [{ method: "oauth", name: "Two ways account" }, { method: "api_key" }],
            signedIn: false,
        },
    ],
};
const SIGNED_IN = {
    session: "s-1",
    provider: "two-ways",
    method: "api_key",
    state: "signed_in",
    error: null,
    steps: [],
};

async function fakeWithTwoMethods() {
    const fake = await startFakeDaemonSocket({ operations: modelSignInOperations });
    fake.answer("models.providers.list", TWO_METHODS);
    fake.answer("models.signin.start", SIGNED_IN);
    return fake;
}

describe("bob models default", () => {
    it("exits 2 with a usage error and calls no operation when --thinking is missing, ac_018_4_thinking", async () => {
        const fake = await startFakeDaemonSocket();

        const result = await runMain(["models", "default", "fake-api-key/thinking-model"], fake);

        assert.equal(result.status, 2, result.stderr);
        assert.ok(result.stderr.includes("--thinking"), result.stderr);
        assert.deepEqual(fake.calls(), []);
    });
});

describe("bob models signin", () => {
    it("exits 1 naming the methods and starts no sign-in when several are offered and no terminal is attached, ac_018_5", async () => {
        const fake = await fakeWithTwoMethods();

        const result = await runMain(["models", "signin", "two-ways"], fake);

        assert.equal(result.status, 1, result.stderr);
        assert.ok(result.stderr.includes("oauth") && result.stderr.includes("api_key"), result.stderr);
        assert.deepEqual(
            fake.calls().map(({ name }) => name),
            ["models.providers.list"],
        );
    });

    it("asks a terminal for a numbered choice of method and starts the one chosen, req_018_method_choice", async () => {
        const fake = await fakeWithTwoMethods();
        const stdin = new PassThrough();
        const memory = memoryIo({ isStdinTerminal: true, stdin });
        stdin.write("2\n");

        const status = await main(["models", "signin", "two-ways", "--runtime-dir", fake.runtimeDir], memory.io);

        assert.equal(status, 0, memory.stderr());
        assert.deepEqual(fake.inputsOf("models.signin.start"), [{ provider: "two-ways", method: "api_key" }]);
    });

    it("exits 2 and calls no operation for a method pi does not name, req_018_method_usage", async () => {
        const fake = await fakeWithTwoMethods();

        const result = await runMain(["models", "signin", "two-ways", "--method", "magic"], fake);

        assert.equal(result.status, 2, result.stderr);
        assert.ok(result.stderr.includes("--method"), result.stderr);
        assert.deepEqual(fake.calls(), []);
    });
});

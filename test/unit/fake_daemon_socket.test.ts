/**
 * The fake daemon socket of `test/support/fake_daemon_socket.ts`, seen through the client library as `bob` sees it: a
 * scripted answer or refusal per operation, the inputs it got, the product's parser in front of the script, and a
 * refused feed.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClientError, createClient } from "../../src/client/client.ts";
import { nodeTransport } from "../../src/client/node_transport.ts";
import { localSocketPath } from "../../src/daemon/state_layout.ts";
import { defineOperation } from "../../src/service/operations.ts";
import { type FakeDaemonSocket, startFakeDaemonSocket, UNSCRIPTED_CODE } from "../support/fake_daemon_socket.ts";

const clientOf = (fake: FakeDaemonSocket) =>
    createClient(nodeTransport({ socketPath: localSocketPath(fake.runtimeDir) }));

async function refusalOf(call: Promise<unknown>): Promise<ClientError> {
    const error = await call.then(
        () => undefined,
        (failure: unknown) => failure,
    );
    assert.ok(error instanceof ClientError, `expected a refusal, got ${String(error)}`);
    return error;
}

// A parser of the product's shape: it throws on an input the operation does not take.
const echoOperation = defineOperation({
    name: "test.echo",
    kind: "read",
    parse(raw) {
        const text = (raw as { text?: unknown } | undefined)?.text;
        if (typeof text !== "string") throw new Error("text must be a string");
        return { text };
    },
    run: async () => ({}),
});

describe("the fake daemon socket", () => {
    it("answers a scripted operation and records each input in order", async () => {
        const fake = await startFakeDaemonSocket();
        fake.answer("jobs.get", { id: "j-1" });
        fake.answerWith("jobs.list", (input) => ({ echoed: input }));
        const client = clientOf(fake);

        assert.deepEqual(await client.invoke("jobs.get", { job: "c-1" }), { id: "j-1" });
        assert.deepEqual(await client.invoke("jobs.list", { status: "blocked" }), { echoed: { status: "blocked" } });

        assert.deepEqual(fake.calls(), [
            { name: "jobs.get", input: { job: "c-1" } },
            { name: "jobs.list", input: { status: "blocked" } },
        ]);
        assert.deepEqual(fake.inputsOf("jobs.list"), [{ status: "blocked" }]);
    });

    it("refuses a call with the scripted code and message", async () => {
        const fake = await startFakeDaemonSocket();
        fake.refuse("roles.remove", "conflict", "The bob role cannot be removed.");

        const error = await refusalOf(clientOf(fake).invoke("roles.remove", { name: "bob" }));

        assert.equal(error.code, "conflict");
        assert.equal(error.message, "The bob role cannot be removed.");
    });

    it("refuses an operation nobody scripted with its own code, naming the operation", async () => {
        const fake = await startFakeDaemonSocket();

        const error = await refusalOf(clientOf(fake).invoke("jobs.show", { job: "c-1" }));

        assert.equal(error.code, UNSCRIPTED_CODE);
        assert.match(error.message, /jobs\.show/);
        assert.deepEqual(fake.inputsOf("jobs.show"), [{ job: "c-1" }]);
    });

    it("refuses an input the product's parser rejects with the daemon's invalid_input, before the script", async () => {
        const fake = await startFakeDaemonSocket({ operations: [echoOperation] });
        let isScriptRun = false;
        fake.answerWith("test.echo", () => {
            isScriptRun = true;
            return {};
        });

        const error = await refusalOf(clientOf(fake).invoke("test.echo", { text: 7 }));

        assert.equal(error.code, "invalid_input");
        assert.equal(error.message, "Invalid input for test.echo: text must be a string");
        assert.equal(isScriptRun, false);
        assert.deepEqual(fake.inputsOf("test.echo"), [{ text: 7 }]);
    });

    it("answers an input the product's parser takes with the scripted answer", async () => {
        const fake = await startFakeDaemonSocket({ operations: [echoOperation] });
        fake.answer("test.echo", { said: "hello" });

        assert.deepEqual(await clientOf(fake).invoke("test.echo", { text: "hello" }), { said: "hello" });
    });

    it("refuses to script an operation it has no parser for when given the product's operations", async () => {
        const fake = await startFakeDaemonSocket({ operations: [echoOperation] });

        assert.throws(() => fake.answer("jobs.get", {}), /No parser for jobs\.get/);
    });

    it("refuses the feed with the scripted code and message", async () => {
        const fake = await startFakeDaemonSocket();
        fake.refuseFeed("conflict", "The feed is closed.");

        const error = await refusalOf(clientOf(fake).subscribe({ scope: "instance" }).next());

        assert.equal(error.code, "conflict");
        assert.equal(error.message, "The feed is closed.");
    });
});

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
import { ServiceError } from "../../src/service/operations.ts";
import { memoryIo, runMain, startFakeDaemonSocket } from "../support/fake_daemon_socket.ts";
import { until } from "../support/wait.ts";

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
const RUNNING = { session: "s-1", provider: "two-ways", method: "api_key", state: "running", error: null };
const CANCELLED = { ...RUNNING, state: "cancelled", steps: [] };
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

    it("calls models.signin.cancel with the session and exits 1 on Ctrl-C while a step is awaited, ac_018_3_cancel", async () => {
        const fake = await startFakeDaemonSocket({ operations: modelSignInOperations });
        fake.answer("models.signin.start", { ...RUNNING, steps: [] });
        fake.answer("models.signin.cancel", CANCELLED);
        let release: () => void = () => {};
        fake.answerWith("models.signin.wait", () => new Promise((resolve) => (release = () => resolve(CANCELLED))));
        const memory = memoryIo();

        const running = main(
            ["models", "signin", "two-ways", "--method", "api_key", "--runtime-dir", fake.runtimeDir],
            memory.io,
        );
        await until(
            () => "the wait call",
            () => fake.inputsOf("models.signin.wait").length > 0,
        );
        process.emit("SIGINT");
        const status = await running;
        release();

        assert.equal(status, 1, memory.stderr());
        assert.deepEqual(fake.inputsOf("models.signin.cancel"), [{ session: "s-1" }]);
    });

    describe("when the service closes the prompt the command is reading a line for, ac_018_3_closed_prompt", () => {
        const MANUAL_CODE = { step: 1, kind: "manual_code", message: "Paste the redirect", open: true } as const;
        const MODEL_PROMPT = {
            step: 2,
            kind: "select",
            message: "Choose the default model",
            options: [{ id: "a/b", label: "B" }],
            open: true,
        } as const;
        const THINKING_PROMPT = {
            step: 2,
            kind: "select",
            message: "Choose the thinking level",
            options: [{ id: "low", label: "Low" }],
            open: true,
        } as const;
        type PromptStep =
            | typeof MANUAL_CODE
            | {
                  step: 1 | 2;
                  kind: "select";
                  message: string;
                  options: readonly { id: string; label: string }[];
                  open: true;
              };
        const ENDED = { ...SIGNED_IN, steps: [] };

        // The first wait answers once the test releases it, the way the daemon does when the browser's redirect wins;
        // later waits answer when the sign-in is answered.
        async function closingFake(first: PromptStep, next: PromptStep) {
            const fake = await startFakeDaemonSocket({ operations: modelSignInOperations });
            fake.answer("models.signin.start", { ...RUNNING, steps: [first] });
            let closePrompt: () => void = () => {};
            const closed = new Promise<void>((resolve) => (closePrompt = resolve));
            let signIn: () => void = () => {};
            const signedIn = new Promise<void>((resolve) => (signIn = resolve));
            let waits = 0;
            fake.answerWith("models.signin.wait", async () => {
                waits += 1;
                if (waits > 1) {
                    await signedIn;
                    return ENDED;
                }
                await closed;
                return { ...RUNNING, steps: [{ ...first, open: false }, next] };
            });
            fake.answerWith("models.signin.answer", (input) => {
                const { prompt } = input as { prompt: number };
                if (prompt === first.step) throw new ServiceError("conflict", "Step 1 is not an open prompt.");
                signIn();
                return ENDED;
            });
            return { fake, closePrompt };
        }

        it("shows the next prompt, answers only it and exits 0 for a manual code", async () => {
            const { fake, closePrompt } = await closingFake(MANUAL_CODE, MODEL_PROMPT);
            const memory = memoryIo({ isStdinTerminal: true, stdin: new PassThrough() });

            const running = main(
                [
                    "models",
                    "signin",
                    "two-ways",
                    "--method",
                    "oauth",
                    "--model",
                    "a/b",
                    "--runtime-dir",
                    fake.runtimeDir,
                ],
                memory.io,
            );
            await until(
                () => "the manual code prompt",
                () => memory.stderr().includes("Paste the redirect: "),
            );
            closePrompt();
            const status = await running;

            assert.equal(status, 0, memory.stderr());
            assert.deepEqual(fake.inputsOf("models.signin.answer"), [{ session: "s-1", prompt: 2, value: "a/b" }]);
            assert.deepEqual(fake.inputsOf("models.signin.cancel"), []);
        });

        it("asks the default model on the terminal after the manual code prompt closes", async () => {
            const { fake, closePrompt } = await closingFake(MANUAL_CODE, MODEL_PROMPT);
            const stdin = new PassThrough();
            const memory = memoryIo({ isStdinTerminal: true, stdin });

            const running = main(
                ["models", "signin", "two-ways", "--method", "oauth", "--runtime-dir", fake.runtimeDir],
                memory.io,
            );
            await until(
                () => "the manual code prompt",
                () => memory.stderr().includes("Paste the redirect: "),
            );
            closePrompt();
            await until(
                () => "the default model prompt",
                () => memory.stderr().includes("Choose the default model"),
            );
            stdin.write("1\n");
            const status = await running;

            assert.equal(status, 0, memory.stderr());
            assert.deepEqual(fake.inputsOf("models.signin.answer"), [{ session: "s-1", prompt: 2, value: "a/b" }]);
        });

        it("shows the next prompt and answers only it when a choice is pending", async () => {
            const { fake, closePrompt } = await closingFake({ ...MODEL_PROMPT, step: 1 }, THINKING_PROMPT);
            const stdin = new PassThrough();
            const memory = memoryIo({ isStdinTerminal: true, stdin });

            const running = main(
                ["models", "signin", "two-ways", "--method", "oauth", "--runtime-dir", fake.runtimeDir],
                memory.io,
            );
            await until(
                () => "the default model choice",
                () => memory.stderr().includes("Choose a number or an id: "),
            );
            closePrompt();
            await until(
                () => "the thinking level prompt",
                () => memory.stderr().includes("Choose the thinking level"),
            );
            stdin.write("1\n");
            const status = await running;

            assert.equal(status, 0, memory.stderr());
            assert.deepEqual(fake.inputsOf("models.signin.answer"), [{ session: "s-1", prompt: 2, value: "low" }]);
        });
    });

    for (const [name, step, text] of [
        ["a secret", { step: 1, kind: "secret", message: "API key", open: true }, "API key"],
        [
            "the default model",
            {
                step: 1,
                kind: "select",
                message: "Choose the default model",
                options: [{ id: "a/b", label: "B" }],
                open: true,
            },
            "Choose the default model",
        ],
    ] as const) {
        it(`calls models.signin.cancel and exits 1 naming the prompt when ${name} is asked and no terminal is attached, ac_018_3_${step.kind}`, async () => {
            const fake = await startFakeDaemonSocket({ operations: modelSignInOperations });
            fake.answer("models.signin.start", { ...RUNNING, steps: [step] });
            fake.answer("models.signin.cancel", CANCELLED);

            const result = await runMain(["models", "signin", "two-ways", "--method", "api_key"], fake);

            assert.equal(result.status, 1, result.stderr);
            assert.ok(result.stderr.includes(text), result.stderr);
            assert.deepEqual(fake.inputsOf("models.signin.cancel"), [{ session: "s-1" }]);
            assert.deepEqual(fake.inputsOf("models.signin.answer"), []);
        });
    }
});

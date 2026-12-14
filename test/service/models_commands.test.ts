/**
 * `bob models providers`, `signin`, `signout` and `default` (S-005 REQ-018, AC-018.1 to AC-018.4): `bob` as a child
 * process, on a pseudo-terminal and without one, against a daemon child process on the fake sign-in providers, once
 * with The Intern's own pi agent folder and once with an external folder.
 */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runBob, spawnBob } from "../support/bob_process.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import {
    createFakeSignInProviders,
    FAKE_AUTH_URL,
    FAKE_DEVICE_CODE,
    FAKE_VERIFICATION_URI,
} from "../support/fake_sign_in_provider.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { hasScript, runInPty } from "../support/pty.ts";
import { scaled } from "../support/time_scale.ts";

const TEST_TIMEOUT_MS = scaled(90_000);
const fake = createFakeSignInProviders();
const KEPT = fake.ids.apiKey;
const OTHER = fake.ids.deviceCode;
const SETTINGS = JSON.stringify({ defaultProvider: KEPT, defaultModel: "plain-model", defaultThinkingLevel: "off" });
const AUTH = JSON.stringify({
    [KEPT]: { type: "api_key", key: "seeded-key" },
    [OTHER]: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 3_600_000 },
});

type Providers = {
    folder: { path: string; own: boolean };
    defaultModel: { model: string; thinkingLevel: string } | null;
    providers: { id: string; signedIn: boolean }[];
};

async function start(kind: "own" | "external", { isSeeded = true } = {}) {
    const env = await createHermeticEnv();
    const folder = kind === "own" ? join(env.stateDir, "pi-agent") : env.piAgentDir;
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (isSeeded) {
        await writeFile(join(folder, "settings.json"), SETTINGS);
        await writeFile(join(folder, "auth.json"), AUTH, { mode: 0o600 });
    }
    const daemon = startDaemon({
        hermetic: env,
        turnEndRule: false,
        signInProviders: true,
        ...(kind === "own" && { ownPiAgentFolder: true }),
    });
    await daemon.ready;
    const bob = (...args: string[]) => runBob(["models", ...args], { runtimeDir: env.runtimeDir, env: env.env });
    const bytes = async () => ({
        auth: await readFile(join(folder, "auth.json"), "utf8"),
        settings: await readFile(join(folder, "settings.json"), "utf8"),
    });
    return { daemon, bob, bytes, folder, runtimeDir: env.runtimeDir, env: env.env };
}

const providersOf = async (daemon: DaemonProcess) => (await daemon.invoke("models.providers.list", {})) as Providers;

const KEY = "typed-api-key-9f3";
const THINKING_MODEL = "thinking-model";
const signedIn = async (daemon: DaemonProcess, provider: string) =>
    (await providersOf(daemon)).providers.find(({ id }) => id === provider)?.signedIn;
const flags = (provider: string) => ["--model", `${provider}/${THINKING_MODEL}`, "--thinking", "low"];

describe("bob models signin on a terminal", { skip: !hasScript(), timeout: TEST_TIMEOUT_MS }, () => {
    it("reads the API key without echo, asks the default model and thinking level and exits 0 (AC-018.1)", async () => {
        const { bob, runtimeDir, daemon } = await start("own", { isSeeded: false });
        const session = runInPty(["models", "signin", KEPT, "--method", "api_key"], { runtimeDir });

        await session.waitFor("stderr", "API key: ");
        session.write(`${KEY}\r`);
        await session.waitFor("stderr", "Choose the default model");
        session.write(`${KEPT}/${THINKING_MODEL}\r`);
        await session.waitFor("stderr", "Choose the thinking level");
        session.write("1\r");
        const status = await session.exited;

        assert.equal(status, 0, session.stderr());
        assert.ok(!session.output().includes(KEY), "the key was echoed");
        assert.ok(!session.stderr().includes(KEY));
        const providers = await bob("providers");
        const line = providers.stdout.split("\n").find((candidate) => candidate.startsWith(`  ${KEPT}  `));
        assert.ok(line?.includes("signed in") && !line.includes("not signed in"), providers.stdout);
        assert.equal((await providersOf(daemon)).defaultModel?.model, `${KEPT}/${THINKING_MODEL}`);
    });

    it("asks a line for a manual code and shows the address to open (REQ-018)", async () => {
        const { daemon, runtimeDir } = await start("own", { isSeeded: false });
        const provider = fake.ids.manualCode;
        const session = runInPty(["models", "signin", provider, "--method", "oauth", ...flags(provider)], {
            runtimeDir,
        });

        await session.waitFor("stderr", "Paste the redirect address: ");
        assert.ok(session.stderr().includes(FAKE_AUTH_URL), session.stderr());
        session.write("https://localhost/callback?code=abc\r");
        const status = await session.exited;

        assert.equal(status, 0, session.stderr());
        assert.equal(await signedIn(daemon, provider), true);
    });

    it("shows the default model prompt and exits 0 when the browser's redirect closes the manual code prompt (REQ-018)", async () => {
        const { daemon, runtimeDir } = await start("own", { isSeeded: false });
        const provider = fake.ids.browserRedirect;
        const session = runInPty(["models", "signin", provider, "--method", "oauth"], { runtimeDir });

        await session.waitFor("stderr", "Paste the redirect address: ");
        daemon.reportBrowserRedirect();
        await session.waitFor("stderr", "Choose the default model");
        session.write(`${provider}/${THINKING_MODEL}\r`);
        await session.waitFor("stderr", "Choose the thinking level");
        session.write("1\r");
        const status = await session.exited;

        assert.equal(status, 0, session.stderr());
        assert.equal(await signedIn(daemon, provider), true);
        assert.equal((await providersOf(daemon)).defaultModel?.model, `${provider}/${THINKING_MODEL}`);
    });

    it("cancels the sign-in and exits 1 on Ctrl-C while the device code is awaited (AC-018.3)", async () => {
        const { daemon, runtimeDir } = await start("own", { isSeeded: false });
        const provider = fake.ids.deviceCode;
        const session = runInPty(["models", "signin", provider, "--method", "oauth", ...flags(provider)], {
            runtimeDir,
        });

        await session.waitFor("stderr", FAKE_DEVICE_CODE);
        session.write("\x03");
        const status = await session.exited;

        assert.equal(status, 1, session.stderr());
        assert.ok(session.stderr().includes("cancelled"), session.stderr());
        assert.equal(await signedIn(daemon, provider), false);
    });

    it("cancels the sign-in and exits 1 on Ctrl-C at the secret prompt (AC-018.3)", async () => {
        const { daemon, runtimeDir } = await start("own", { isSeeded: false });
        const session = runInPty(["models", "signin", KEPT, "--method", "api_key"], { runtimeDir });

        await session.waitFor("stderr", "API key: ");
        session.write("\x03");
        const status = await session.exited;

        assert.equal(status, 1, session.stderr());
        assert.equal(await signedIn(daemon, KEPT), false);
    });
});

describe("bob models signin without a terminal", { timeout: TEST_TIMEOUT_MS }, () => {
    it("prints the device code and its address and exits 0 once the code is entered (AC-018.2)", async () => {
        const { daemon, runtimeDir, env } = await start("own", { isSeeded: false });
        const provider = fake.ids.deviceCode;
        const bob = spawnBob(["models", "signin", provider, "--method", "oauth", ...flags(provider)], {
            runtimeDir,
            env,
        });

        await bob.waitFor("stderr", FAKE_DEVICE_CODE);
        assert.ok(bob.stderr().includes(FAKE_VERIFICATION_URI), bob.stderr());
        daemon.reportDeviceCodeEntered();
        const status = await bob.exited;

        assert.equal(status, 0, bob.stderr());
        assert.equal(await signedIn(daemon, provider), true);
    });

    it("signs in from standard input, --model and --thinking and exits 0 (AC-018.3)", async () => {
        const { daemon, runtimeDir, env } = await start("own", { isSeeded: false });

        const result = await runBob(
            ["models", "signin", KEPT, "--method", "api_key", "--secret-stdin", ...flags(KEPT)],
            { runtimeDir, env, stdin: `${KEY}\n` },
        );

        assert.equal(result.status, 0, result.stderr);
        assert.ok(!(result.stdout + result.stderr).includes(KEY));
        assert.equal(await signedIn(daemon, KEPT), true);
    });

    it("exits 1 naming the secret prompt without --secret-stdin and signs nothing in (AC-018.3)", async () => {
        const { daemon, runtimeDir, env } = await start("own", { isSeeded: false });

        const result = await runBob(["models", "signin", KEPT, "--method", "api_key", ...flags(KEPT)], {
            runtimeDir,
            env,
            stdin: `${KEY}\n`,
        });

        assert.equal(result.status, 1, result.stderr);
        assert.ok(result.stderr.includes("API key"), result.stderr);
        assert.equal(await signedIn(daemon, KEPT), false);
    });

    it("exits 1 naming the default-model prompt without --model and keeps the credential (AC-018.3)", async () => {
        const { daemon, runtimeDir, env } = await start("own", { isSeeded: false });

        const result = await runBob(
            ["models", "signin", KEPT, "--method", "api_key", "--secret-stdin", "--thinking", "low"],
            { runtimeDir, env, stdin: `${KEY}\n` },
        );

        assert.equal(result.status, 1, result.stderr);
        assert.ok(result.stderr.includes("Choose the default model"), result.stderr);
        assert.equal(await signedIn(daemon, KEPT), true);
        assert.equal((await providersOf(daemon)).defaultModel, null);
    });
});

describe("bob models signin on an external folder", { timeout: TEST_TIMEOUT_MS }, () => {
    it("exits 1 with the reason that the folder is managed with pi and changes nothing (AC-018.4)", async () => {
        const { bob, bytes } = await start("external");
        const before = await bytes();

        const result = await bob("signin", KEPT, "--method", "api_key", "--secret-stdin");

        assert.equal(result.status, 1, result.stderr);
        assert.ok(result.stderr.includes("managed with pi"), result.stderr);
        assert.deepEqual(await bytes(), before);
    });
});

describe("bob models signout and default on the own folder", { timeout: TEST_TIMEOUT_MS }, () => {
    it("signs out a provider and exits 0, changing the own folder (AC-018.4)", async () => {
        const { daemon, bob, bytes } = await start("own");
        const before = await bytes();

        const result = await bob("signout", OTHER);

        assert.equal(result.status, 0, result.stderr);
        assert.ok(result.stdout.includes(OTHER), result.stdout);
        const after = await bytes();
        assert.notEqual(after.auth, before.auth);
        assert.ok(!after.auth.includes(OTHER), after.auth);
        assert.equal(after.settings, before.settings);
        const providers = await providersOf(daemon);
        assert.equal(providers.providers.find(({ id }) => id === OTHER)?.signedIn, false);
    });

    it("sets the default model and exits 0, changing the own folder (AC-018.4)", async () => {
        const { daemon, bob, bytes } = await start("own");
        const before = await bytes();

        const result = await bob("default", `${KEPT}/thinking-model`, "--thinking", "low");

        assert.equal(result.status, 0, result.stderr);
        const after = await bytes();
        assert.notEqual(after.settings, before.settings);
        const saved = JSON.parse(after.settings) as Record<string, string>;
        assert.equal(saved.defaultModel, "thinking-model");
        assert.equal(saved.defaultThinkingLevel, "low");
        assert.deepEqual((await providersOf(daemon)).defaultModel, {
            model: `${KEPT}/thinking-model`,
            thinkingLevel: "low",
        });
    });
});

describe("bob models signout and default on an external folder", { timeout: TEST_TIMEOUT_MS }, () => {
    for (const [name, args] of [
        ["signout", ["signout", KEPT]],
        ["default", ["default", `${KEPT}/thinking-model`, "--thinking", "low"]],
    ] as const) {
        it(`exits 1 with the reason that the folder is managed with pi for ${name} (AC-018.4)`, async () => {
            const { bob, bytes } = await start("external");
            const before = await bytes();

            const result = await bob(...args);

            assert.equal(result.status, 1, result.stderr);
            assert.ok(result.stderr.includes("managed with pi"), result.stderr);
            assert.deepEqual(await bytes(), before);
        });
    }
});

describe("bob models providers", { timeout: TEST_TIMEOUT_MS }, () => {
    it("prints the models.providers.list answer unchanged with --json (REQ-018)", async () => {
        const { daemon, bob } = await start("own");

        const result = await bob("providers", "--json");

        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), await providersOf(daemon));
    });

    it("shows the folder, the default model and the fake provider signed in without --json (REQ-018)", async () => {
        const { bob, folder } = await start("own");

        const result = await bob("providers");

        assert.equal(result.status, 0, result.stderr);
        const lines = result.stdout.split("\n");
        assert.ok(
            lines.some((line) => line.includes(folder) && line.includes("own")),
            result.stdout,
        );
        assert.ok(
            lines.some((line) => line.includes(`${KEPT}/plain-model`)),
            result.stdout,
        );
        const signedIn = lines.find((line) => line.startsWith(`  ${KEPT}  `));
        assert.ok(signedIn?.includes("signed in") && !signedIn.includes("not signed in"), result.stdout);
        const unsigned = lines.find((line) => line.startsWith(`  ${fake.ids.manualCode}  `));
        assert.ok(unsigned?.includes("not signed in"), result.stdout);
    });
});

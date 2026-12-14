/**
 * The model sign-in operations (S-002 REQ-023, AC-023.1 to AC-023.4, AC-023.8; ADR-018): an in-process daemon on its
 * own pi agent folder, with the fake sign-in providers registered on its model runtime. Each test drives the
 * operations through the daemon's catalogue and waits for the steps the session reports.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createLogger, type LogFields, type Logger } from "../../src/daemon/logger.ts";
import { createModelRuntime, type ModelChoice } from "../../src/models/model_runtime.ts";
import type { SignInState } from "../../src/models/signin.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import {
    createFakeSignInProviders,
    FAKE_DEVICE_CODE,
    type FakeSignInProviders,
} from "../support/fake_sign_in_provider.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon, stopTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const REDIRECT = "https://localhost/callback?code=abc";
const SECRET = "typed-secret-key-0451";
/** The step number no session has reached: a `wait` with it and no time reads the state as it is. */
const NO_STEP = Number.MAX_SAFE_INTEGER;
const caller: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
const quiet = createLogger({ stream: { write: () => true } });

type Providers = {
    folder: { path: string; own: boolean };
    defaultModel: ModelChoice | null;
    providers: { id: string; name: string; methods: { method: string; name?: string }[]; signedIn: boolean }[];
};
type Status = { defaultModel: ModelChoice | null };

async function start(options: { settings?: object; folder?: "own" | "external"; logger?: Logger } = {}) {
    const env: HermeticEnv = await createHermeticEnv();
    const fake: FakeSignInProviders = createFakeSignInProviders();
    const ownFolder = options.folder !== "external";
    if (ownFolder) delete env.env.PI_CODING_AGENT_DIR;
    const folder = ownFolder ? join(env.stateDir, "pi-agent") : env.piAgentDir;
    if (options.settings) {
        if (ownFolder)
            await import("node:fs/promises").then(({ mkdir }) => mkdir(folder, { recursive: true, mode: 0o700 }));
        await writeFile(join(folder, "settings.json"), JSON.stringify(options.settings));
    }
    const daemon = runTestDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: options.logger ?? quiet,
        testProviders: fake.providers,
    });
    await until("the daemon to become ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });
    const invoke = <T>(name: string, input: object): Promise<T> =>
        daemon.catalogue.invoke(name, input, caller) as Promise<T>;
    /** Every state an operation returned, so a test can look for what none may hold. */
    const returned: unknown[] = [];
    const call = async (name: string, input: object): Promise<SignInState> => {
        const state = await invoke<SignInState>(name, input);
        returned.push(state);
        return state;
    };
    return {
        env,
        fake,
        daemon,
        folder,
        returned,
        invoke,
        start: (provider: string, method: string) => call("models.signin.start", { provider, method }),
        wait: (state: SignInState, after: number) =>
            call("models.signin.wait", { session: state.session, after, timeoutMs: WAIT_MS }),
        read: (state: SignInState) =>
            call("models.signin.wait", { session: state.session, after: NO_STEP, timeoutMs: 0 }),
        answer: (state: SignInState, prompt: number, value: string) =>
            call("models.signin.answer", { session: state.session, prompt, value }),
        cancel: (state: SignInState) => call("models.signin.cancel", { session: state.session }),
        providers: () => invoke<Providers>("models.providers.list", {}),
        status: () => invoke<Status>("daemon.status", {}),
    };
}

type Rig = Awaited<ReturnType<typeof start>>;
type Step = SignInState["steps"][number];

const selectOf = (step: Step | undefined) => {
    assert.equal(step?.kind, "select");
    return step as Extract<Step, { kind: "select" }>;
};

/** Answers the default-model prompt that follows `after` with `model` (or the first option), then the thinking level. */
async function chooseDefaults(rig: Rig, state: SignInState, after: number, model?: string): Promise<SignInState> {
    const asked = await rig.wait(state, after);
    const modelPrompt = selectOf(asked.steps.at(-1));
    const chosen = model ?? modelPrompt.options[0]?.id ?? "";
    await rig.answer(asked, modelPrompt.step, chosen);
    if (chosen === "keep") return rig.wait(asked, modelPrompt.step);
    const levels = await rig.wait(asked, modelPrompt.step);
    const levelPrompt = selectOf(levels.steps.at(-1));
    await rig.answer(levels, levelPrompt.step, levelPrompt.options.at(-1)?.id ?? "");
    return rig.wait(levels, levelPrompt.step);
}

async function signInWithManualCode(rig: Rig, model?: string): Promise<SignInState> {
    const started = await rig.start(rig.fake.ids.manualCode, "oauth");
    const prompted = await rig.wait(started, 1);
    assert.equal(prompted.steps[1]?.kind, "manual_code");
    await rig.answer(prompted, 2, REDIRECT);
    return chooseDefaults(rig, prompted, 2, model);
}

describe("the model sign-in operations", () => {
    it("ends an OAuth device-code sign-in signed_in with the credential stored owner-only and the default chosen (AC-023.1)", async () => {
        const rig = await start();
        const started = await rig.start(rig.fake.ids.deviceCode, "oauth");
        const shown = await rig.wait(started, 0);
        assert.equal(shown.steps[0]?.kind, "device_code");
        assert.equal((shown.steps[0] as { code: string }).code, FAKE_DEVICE_CODE);
        rig.fake.reportDeviceCodeEntered();

        const ended = await chooseDefaults(rig, shown, 1, `${rig.fake.ids.deviceCode}/thinking-model`);

        assert.equal(ended.state, "signed_in");
        const mode = (await stat(join(rig.folder, "auth.json"))).mode & 0o777;
        assert.equal(mode, 0o600, "auth.json is owner-only");
        const { providers } = await rig.providers();
        assert.equal(providers.find((provider) => provider.id === rig.fake.ids.deviceCode)?.signedIn, true);
        const { defaultModel } = await rig.status();
        assert.equal(defaultModel?.model, `${rig.fake.ids.deviceCode}/thinking-model`);
        assert.ok(defaultModel?.thinkingLevel, "a thinking level was chosen");
    });

    it("ends an OAuth sign-in signed_in when its manual_code prompt gets the redirect address (AC-023.2)", async () => {
        const rig = await start();

        const ended = await signInWithManualCode(rig);

        assert.equal(ended.state, "signed_in");
        assert.equal(ended.error, null);
    });

    it("ends an API-key sign-in signed_in and no step or operation result holds the key (AC-023.3)", async () => {
        const rig = await start();
        const started = await rig.start(rig.fake.ids.apiKey, "api_key");
        const prompted = await rig.wait(started, 0);
        assert.equal(prompted.steps[0]?.kind, "secret");
        await rig.answer(prompted, 1, SECRET);

        const ended = await chooseDefaults(rig, prompted, 1);
        await rig.read(ended);
        await rig.providers().then((list) => rig.returned.push(list));
        await rig.status().then((status) => rig.returned.push(status));

        assert.equal(ended.state, "signed_in");
        for (const result of rig.returned) {
            assert.ok(!JSON.stringify(result).includes(SECRET), "no result holds the key");
        }
    });

    describe("while a default model is set", () => {
        const settings = {
            defaultProvider: "fake-api-key",
            defaultModel: "plain-model",
            defaultThinkingLevel: "off",
        };
        const current: ModelChoice = { model: "fake-api-key/plain-model", thinkingLevel: "off" };

        it("offers keep the current default first, and keeping it leaves the default as it was (AC-023.4)", async () => {
            const rig = await start({ settings });
            const started = await rig.start(rig.fake.ids.manualCode, "oauth");
            const prompted = await rig.wait(started, 1);
            await rig.answer(prompted, 2, REDIRECT);
            const asked = await rig.wait(prompted, 2);
            assert.equal(selectOf(asked.steps.at(-1)).options[0]?.id, "keep");

            const ended = await chooseDefaults(rig, prompted, 2);

            assert.equal(ended.state, "signed_in");
            assert.equal(ended.steps.length, 3, "keeping asks no thinking level");
            assert.deepEqual((await rig.status()).defaultModel, current);
        });

        it("replaces the default model and thinking level when another choice is made (AC-023.4)", async () => {
            const rig = await start({ settings });

            const ended = await signInWithManualCode(rig, `${rig.fake.ids.manualCode}/thinking-model`);

            assert.equal(ended.state, "signed_in");
            const { defaultModel } = await rig.status();
            assert.equal(defaultModel?.model, `${rig.fake.ids.manualCode}/thinking-model`);
            assert.notDeepEqual(defaultModel, current);
        });
    });

    describe("the providers", () => {
        it("names the providers and methods of a pi ModelRuntime on an empty folder with the same test providers (AC-023.8)", async () => {
            const rig = await start();
            const empty = await mkdtemp(join(tmpdir(), "bob-empty-"));
            deferCleanup(() => rm(empty, { recursive: true }));
            const reference = await createModelRuntime({
                folder: { path: empty, isOwn: false },
                providers: rig.fake.providers,
                schedule: () => () => {},
            });
            deferCleanup(() => reference.close());

            const listed = await rig.providers();

            const expected = reference
                .current()
                .getProviders()
                .map(({ id, name, auth }) => ({
                    id,
                    name,
                    methods: [
                        ...(auth.oauth ? [{ method: "oauth", name: auth.oauth.name }] : []),
                        ...(auth.apiKey?.login ? [{ method: "api_key" }] : []),
                    ],
                }))
                .sort((a, b) => a.id.localeCompare(b.id));
            const byId = new Map(listed.providers.map((provider) => [provider.id, provider]));
            assert.deepEqual(
                listed.providers
                    .map(({ id, name, methods }) => ({ id, name, methods }))
                    .sort((a, b) => a.id.localeCompare(b.id)),
                expected,
                "every provider, with its methods, as the reference runtime has them",
            );
            assert.deepEqual(byId.get(rig.fake.ids.deviceCode)?.methods, [
                { method: "oauth", name: "Fake device code" },
            ]);
            assert.deepEqual(byId.get(rig.fake.ids.apiKey)?.methods, [{ method: "api_key" }]);
            assert.ok(listed.providers.every((provider) => !provider.signedIn));
            assert.deepEqual(listed.folder, { path: rig.folder, own: true });
            assert.equal(listed.defaultModel, null);
        });

        it("refuses a start naming an unknown provider or a method the provider does not offer invalid_input, and keeps a running sign-in (AC-023.8)", async () => {
            const rig = await start();
            const running = await rig.start(rig.fake.ids.deviceCode, "oauth");
            await rig.wait(running, 0);

            await assert.rejects(rig.start("no-such-provider", "oauth"), { code: "invalid_input" });
            await assert.rejects(rig.start(rig.fake.ids.apiKey, "oauth"), { code: "invalid_input" });
            await assert.rejects(rig.start(rig.fake.ids.deviceCode, "api_key"), { code: "invalid_input" });

            assert.equal((await rig.read(running)).state, "running");
        });

        it("refuses a start on an external folder invalid_input, saying it is external and managed with pi (REQ-023)", async () => {
            const rig = await start({ folder: "external" });

            await assert.rejects(rig.start(rig.fake.ids.apiKey, "api_key"), (error: Error & { code?: string }) => {
                assert.equal(error.code, "invalid_input");
                assert.match(error.message, /external/);
                assert.match(error.message, /managed with pi/);
                return true;
            });
            assert.equal((await rig.providers()).folder.own, false);
        });
    });

    describe("the other operations", () => {
        it("refuses a session that is gone not_found, a prompt that is not open conflict, and a value that is no option invalid_input without echoing it (REQ-023)", async () => {
            const rig = await start();
            const started = await rig.start(rig.fake.ids.manualCode, "oauth");
            const prompted = await rig.wait(started, 1);
            const gone = { ...prompted, session: "no-such-session" };

            await assert.rejects(rig.read(gone), { code: "not_found" });
            await assert.rejects(rig.answer(gone, 2, "x"), { code: "not_found" });
            await assert.rejects(rig.cancel(gone), { code: "not_found" });
            await assert.rejects(rig.answer(prompted, 1, "x"), { code: "conflict" });
            await rig.answer(prompted, 2, REDIRECT);
            const asked = await rig.wait(prompted, 2);
            await assert.rejects(rig.answer(asked, 3, SECRET), (error: Error & { code?: string }) => {
                assert.equal(error.code, "invalid_input");
                assert.ok(!error.message.includes(SECRET), "the error does not echo the value");
                return true;
            });
        });

        it("ends a session cancelled on cancel and answers its state (REQ-023)", async () => {
            const rig = await start();
            const started = await rig.start(rig.fake.ids.deviceCode, "oauth");
            await rig.wait(started, 0);

            const cancelled = await rig.cancel(started);

            assert.equal(cancelled.state, "cancelled");
        });

        it("refuses a wait longer than 5 minutes invalid_input (REQ-023)", async () => {
            const rig = await start();
            const started = await rig.start(rig.fake.ids.deviceCode, "oauth");

            await assert.rejects(
                rig.invoke("models.signin.wait", { session: started.session, after: 0, timeoutMs: 300_001 }),
                { code: "invalid_input" },
            );
        });
    });

    describe("the daemon's stop", () => {
        it("ends a running session cancelled (REQ-023)", async () => {
            const lines: { message: string; fields?: LogFields }[] = [];
            const logger: Logger = {
                error: () => {},
                info: (message, fields) => lines.push({ message, fields }),
                debug: () => {},
            };
            const rig = await start({ logger });
            const started = await rig.start(rig.fake.ids.deviceCode, "oauth");
            await rig.wait(started, 0);

            await stopTestDaemon(rig.daemon);

            const ending = lines.find(({ message }) => message === "model sign-in");
            assert.equal(ending?.fields?.outcome, "cancelled");
        });
    });
});

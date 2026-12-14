import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { type AuthEvent, type AuthInteraction, createProvider } from "@earendil-works/pi-ai";
import type { LogFields } from "../../src/daemon/logger.ts";
import { createModelRuntime, type InternModels } from "../../src/models/model_runtime.ts";
import { createSignIn, type SignIn, type SignInState } from "../../src/models/signin.ts";
import {
    createFakeSignInProviders,
    FAKE_AUTH_URL,
    FAKE_DEVICE_CODE,
    FAKE_REFUSAL_MESSAGE,
    FAKE_VERIFICATION_URI,
    type FakeSignInProviders,
} from "../support/fake_sign_in_provider.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";

const IDLE_MS = 1000;
const WAIT_MS = scaled(10_000);
const REDIRECT = "https://localhost/callback?code=abc";
const SECRET = "typed-secret-key-0451";
/** The step number no session has reached: a `wait` with it and no time reads the state as it is. */
const NO_STEP = Number.MAX_SAFE_INTEGER;

type LogLine = { message: string; fields: LogFields | undefined };

describe("the sign-in session", () => {
    let hermetic: HermeticEnv;
    let fake: FakeSignInProviders;
    let models: InternModels;
    let signIn: SignIn | undefined;
    let logged: LogLine[];

    beforeEach(async () => {
        hermetic = await createHermeticEnv();
        fake = createFakeSignInProviders();
        logged = [];
        await writeFile(join(hermetic.piAgentDir, "settings.json"), JSON.stringify({ steeringMode: "all" }));
    });

    afterEach(async () => {
        await signIn?.stop();
        signIn = undefined;
        mock.timers.reset();
        await models?.close();
    });

    async function openModels(): Promise<InternModels> {
        models = await createModelRuntime({
            folder: { path: hermetic.piAgentDir, isOwn: true },
            schedule: () => () => {},
            providers: fake.providers,
        });
        return models;
    }

    function open(runtime: InternModels, idleMs = scaled(600_000)): SignIn {
        signIn = createSignIn({
            models: runtime,
            idleMs,
            logger: {
                error: (message, fields) => logged.push({ message, fields }),
                info: (message, fields) => logged.push({ message, fields }),
                debug: () => {},
            },
        });
        return signIn;
    }

    /** A pi runtime whose `login` is the test's script: it sees what pi would give the flow. */
    function scripted(login: (interaction: AuthInteraction) => Promise<unknown>): InternModels {
        return {
            current: () => ({
                login: (_provider: string, _type: string, interaction: AuthInteraction) => login(interaction),
            }),
            readNow: async () => {},
            defaultChoice: () => undefined,
            folder: { path: hermetic.piAgentDir, isOwn: true },
        } as unknown as InternModels;
    }

    const read = (session: SignIn, state: SignInState) => session.wait(state.session, NO_STEP, 0);
    const untilStep = (session: SignIn, state: SignInState, after: number) =>
        session.wait(state.session, after, WAIT_MS);
    const readJson = async (name: string) => JSON.parse(await readFile(join(hermetic.piAgentDir, name), "utf8"));

    /** A promise the test settles by hand, for a point of the flow it holds. */
    function gate() {
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        return { held, release };
    }

    describe("steps", () => {
        it("numbers_the_device_code_event_from_1_with_its_code_and_address_ac_1", async () => {
            const session = open(await openModels());
            const started = session.start(fake.ids.deviceCode, "oauth");
            const state = await untilStep(session, started, 0);
            assert.equal(state.state, "running");
            assert.deepEqual(state.steps, [
                { step: 1, kind: "device_code", code: FAKE_DEVICE_CODE, url: FAKE_VERIFICATION_URI },
            ]);
        });

        it("numbers_an_address_event_and_an_open_prompt_after_each_other_ac_1", async () => {
            const session = open(await openModels());
            const started = session.start(fake.ids.manualCode, "oauth");
            const state = await untilStep(session, started, 1);
            assert.deepEqual(state.steps, [
                {
                    step: 1,
                    kind: "auth_url",
                    url: FAKE_AUTH_URL,
                    message: "Open the address, then paste the redirect.",
                },
                {
                    step: 2,
                    kind: "manual_code",
                    message: "Paste the redirect address",
                    placeholder: "https://localhost/callback?code=...",
                    open: true,
                },
            ]);
        });

        it("maps_info_links_and_progress_and_reads_a_prompt_its_signal_aborted_as_closed_ac_1", async () => {
            const session = open(
                scripted(async (interaction) => {
                    interaction.notify({
                        type: "info",
                        message: "Read this",
                        links: [{ url: "https://docs.example/a", label: "Docs" }],
                    } satisfies AuthEvent);
                    interaction.notify({ type: "progress", message: "Waiting" });
                    const loopback = new AbortController();
                    const answer = interaction.prompt({
                        type: "select",
                        message: "Pick",
                        options: [{ id: "a", label: "A" }],
                        signal: loopback.signal,
                    });
                    loopback.abort();
                    await answer.catch(() => {});
                    throw new Error("scripted end");
                }),
            );
            const started = session.start("scripted", "oauth");
            await untilStep(session, started, 3);
            const state = await untilStep(session, started, 4);
            assert.equal(state.state, "failed");
            assert.deepEqual(state.steps, [
                {
                    step: 1,
                    kind: "info",
                    message: "Read this",
                    links: [{ url: "https://docs.example/a", label: "Docs" }],
                },
                { step: 2, kind: "progress", message: "Waiting" },
                { step: 3, kind: "select", message: "Pick", options: [{ id: "a", label: "A" }], open: false },
            ]);
        });
    });

    describe("answers", () => {
        it("resolves_pis_promise_with_the_value_and_no_step_or_read_holds_it_ac_2", async () => {
            const session = open(await openModels());
            const started = session.start(fake.ids.apiKey, "api_key");
            const prompted = await untilStep(session, started, 0);
            const answered = await session.answer(started.session, 1, SECRET);
            const next = await untilStep(session, started, 1);
            const stored = await readJson("auth.json");
            assert.equal(stored[fake.ids.apiKey].key, SECRET, "pi's login got the value");
            for (const state of [started, prompted, answered, next, await read(session, started)]) {
                assert.ok(!JSON.stringify(state).includes(SECRET), "no state holds the answer");
            }
            assert.equal(next.steps[0]?.kind, "secret");
            assert.equal((next.steps[0] as { open: boolean }).open, false);
        });
    });

    describe("the idle limit", () => {
        beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));

        it("ends_a_session_cancelled_once_the_idle_limit_passes_with_no_step_or_answer_ac_3", async () => {
            const session = open(await openModels(), IDLE_MS);
            const started = session.start(fake.ids.deviceCode, "oauth");
            await untilStep(session, started, 0);
            mock.timers.tick(IDLE_MS - 1);
            assert.equal((await read(session, started)).state, "running");
            mock.timers.tick(1);
            assert.equal((await read(session, started)).state, "cancelled");
        });

        it("restarts_the_idle_timer_at_each_step_ac_3", async () => {
            const between = gate();
            const session = open(
                scripted(async (interaction) => {
                    interaction.notify({ type: "progress", message: "first" });
                    await between.held;
                    interaction.notify({ type: "progress", message: "second" });
                    await new Promise(() => {});
                }),
                IDLE_MS,
            );
            const started = session.start("scripted", "oauth");
            await untilStep(session, started, 0);
            mock.timers.tick(IDLE_MS - 1);
            between.release();
            await untilStep(session, started, 1);
            mock.timers.tick(IDLE_MS - 1);
            assert.equal((await read(session, started)).state, "running", "the second step restarted the timer");
            mock.timers.tick(1);
            assert.equal((await read(session, started)).state, "cancelled");
        });

        it("restarts_the_idle_timer_at_each_answer_ac_3", async () => {
            const reading = gate();
            const isReading = gate();
            const runtime = await openModels();
            const session = open(
                {
                    ...runtime,
                    readNow: async () => {
                        isReading.release();
                        await reading.held;
                    },
                },
                IDLE_MS,
            );
            const started = session.start(fake.ids.manualCode, "oauth");
            await untilStep(session, started, 1);
            mock.timers.tick(IDLE_MS - 1);
            await session.answer(started.session, 2, REDIRECT);
            await isReading.held;
            mock.timers.tick(IDLE_MS - 1);
            assert.equal((await read(session, started)).state, "running", "the answer restarted the timer");
            mock.timers.tick(1);
            assert.equal((await read(session, started)).state, "cancelled");
            reading.release();
        });

        it("keeps_an_ended_session_readable_until_the_idle_limit_passes_ac_4", async () => {
            const session = open(await openModels(), IDLE_MS);
            const started = session.start(fake.ids.deviceCode, "oauth");
            await untilStep(session, started, 0);
            await session.cancel(started.session);
            mock.timers.tick(IDLE_MS - 1);
            assert.equal((await read(session, started)).state, "cancelled");
            mock.timers.tick(1);
            await assert.rejects(read(session, started), { code: "not_found" });
        });
    });

    describe("an end by a cancel, a replacing start or stop", () => {
        function capturingSession() {
            const signals: AbortSignal[] = [];
            const session = open(
                scripted(async (interaction) => {
                    signals.push(interaction.signal as AbortSignal);
                    interaction.notify({ type: "progress", message: "waiting" });
                    await new Promise(() => {});
                }),
            );
            return { session, signals };
        }

        it("aborts_pis_signal_and_keeps_a_cancelled_session_readable_ac_4", async () => {
            const { session, signals } = capturingSession();
            const started = session.start("scripted", "oauth");
            await untilStep(session, started, 0);
            const cancelled = await session.cancel(started.session);
            assert.equal(cancelled.state, "cancelled");
            assert.equal(signals[0]?.aborted, true);
            assert.equal((await read(session, started)).state, "cancelled");
        });

        it("aborts_pis_signal_when_the_idle_limit_passes_ac_4", async () => {
            mock.timers.enable({ apis: ["setTimeout"] });
            const signals: AbortSignal[] = [];
            const session = open(
                scripted(async (interaction) => {
                    signals.push(interaction.signal as AbortSignal);
                    await new Promise(() => {});
                }),
                IDLE_MS,
            );
            const started = session.start("scripted", "oauth");
            await untilStep(session, started, -1);
            assert.equal(signals[0]?.aborted, false);
            mock.timers.tick(IDLE_MS);
            assert.equal(signals[0]?.aborted, true);
            assert.equal((await read(session, started)).state, "cancelled");
        });

        it("aborts_the_first_signal_when_a_start_replaces_the_session_and_ends_a_waiting_read_ac_4", async () => {
            const { session, signals } = capturingSession();
            const first = session.start("scripted", "oauth");
            await untilStep(session, first, 0);
            const waiting = session.wait(first.session, 1, WAIT_MS);
            const second = session.start("scripted", "oauth");
            assert.notEqual(second.session, first.session);
            assert.equal((await waiting).state, "cancelled");
            assert.equal(signals[0]?.aborted, true);
            assert.equal(signals[1]?.aborted ?? false, false, "the new session's signal is not aborted");
            await assert.rejects(read(session, first), { code: "not_found" });
        });

        it("aborts_pis_signal_and_ends_the_session_cancelled_when_stop_is_called_ac_4", async () => {
            const { session, signals } = capturingSession();
            const started = session.start("scripted", "oauth");
            await untilStep(session, started, 0);
            await session.stop();
            assert.equal(signals[0]?.aborted, true);
            assert.equal((await read(session, started)).state, "cancelled");
        });
    });

    describe("the default model", () => {
        async function signInWithKey(session: SignIn): Promise<SignInState> {
            const started = session.start(fake.ids.apiKey, "api_key");
            await untilStep(session, started, 0);
            await session.answer(started.session, 1, SECRET);
            return started;
        }

        it("writes_the_chosen_model_and_thinking_level_and_reads_the_folder_ac_5", async () => {
            const runtime = await openModels();
            const session = open(runtime);
            const started = await signInWithKey(session);
            const chosen = await untilStep(session, started, 1);
            const modelStep = chosen.steps[1];
            assert.equal(modelStep?.kind, "select");
            assert.deepEqual(
                (modelStep as { options: { id: string }[] }).options.map((option) => option.id),
                [`${fake.ids.apiKey}/plain-model`, `${fake.ids.apiKey}/thinking-model`],
                "no keep option without a default",
            );
            await session.answer(started.session, 2, `${fake.ids.apiKey}/thinking-model`);
            const levels = await untilStep(session, started, 2);
            const levelOptions = (levels.steps[2] as { options: { id: string }[] }).options.map((option) => option.id);
            assert.ok(levelOptions.includes("high"));
            await session.answer(started.session, 3, "high");
            const ended = await untilStep(session, started, 3);
            assert.equal(ended.state, "signed_in");
            assert.deepEqual(await readJson("settings.json"), {
                steeringMode: "all",
                defaultProvider: fake.ids.apiKey,
                defaultModel: "thinking-model",
                defaultThinkingLevel: "high",
            });
            assert.deepEqual(runtime.defaultChoice(), {
                model: `${fake.ids.apiKey}/thinking-model`,
                thinkingLevel: "high",
            });
        });

        it("writes_nothing_and_asks_no_thinking_level_when_keep_is_chosen_ac_5", async () => {
            const settings = { steeringMode: "all", defaultProvider: "fixture", defaultModel: "kept" };
            const settingsPath = join(hermetic.piAgentDir, "settings.json");
            await writeFile(settingsPath, JSON.stringify(settings));
            const before = await readFile(settingsPath, "utf8");
            const session = open(await openModels());
            const started = await signInWithKey(session);
            const chosen = await untilStep(session, started, 1);
            const options = (chosen.steps[1] as { options: { id: string }[] }).options;
            assert.equal(options[0]?.id, "keep", "keep comes first when a default is set");
            await session.answer(started.session, 2, "keep");
            const ended = await untilStep(session, started, 2);
            assert.equal(ended.state, "signed_in");
            assert.equal(ended.steps.length, 2, "no thinking-level prompt");
            assert.equal(await readFile(settingsPath, "utf8"), before);
        });

        it("ends_cancelled_at_the_default_model_prompt_with_the_credential_kept_and_settings_as_they_were", async () => {
            const settingsPath = join(hermetic.piAgentDir, "settings.json");
            const before = await readFile(settingsPath, "utf8");
            const session = open(await openModels());
            const started = await signInWithKey(session);
            await untilStep(session, started, 1);
            const cancelled = await session.cancel(started.session);
            assert.equal(cancelled.state, "cancelled");
            assert.equal((await readJson("auth.json"))[fake.ids.apiKey].key, SECRET);
            assert.equal(await readFile(settingsPath, "utf8"), before);
        });

        it("ends_signed_in_with_no_prompt_and_settings_as_they_were_when_the_provider_has_no_model_ac_5", async () => {
            const noModelId = "fake-no-model";
            const noModel = createProvider({
                id: noModelId,
                name: "Fake no model",
                auth: {
                    apiKey: {
                        name: "Fake no model",
                        login: async (interaction) => ({
                            type: "api_key",
                            key: await interaction.prompt({ type: "secret", message: "API key" }),
                        }),
                        resolve: async ({ credential }) =>
                            credential?.key === undefined ? undefined : { auth: { apiKey: credential.key } },
                    },
                },
                models: [],
                api: {
                    stream: () => {
                        throw new Error("The provider answers no model request.");
                    },
                    streamSimple: () => {
                        throw new Error("The provider answers no model request.");
                    },
                },
            });
            models = await createModelRuntime({
                folder: { path: hermetic.piAgentDir, isOwn: true },
                schedule: () => () => {},
                providers: [noModel],
            });
            const settingsPath = join(hermetic.piAgentDir, "settings.json");
            const before = await readFile(settingsPath, "utf8");
            const session = open(models);
            const started = session.start(noModelId, "api_key");
            await untilStep(session, started, 0);
            await session.answer(started.session, 1, SECRET);
            const ended = await untilStep(session, started, 1);
            assert.equal(ended.state, "signed_in");
            assert.equal(ended.steps.length, 1, "no default-model and no thinking-level prompt");
            assert.equal(await readFile(settingsPath, "utf8"), before);
            assert.equal((await readJson("auth.json"))[noModelId].key, SECRET);
        });
    });

    describe("the end of a session", () => {
        it("ends_failed_with_pis_message_and_writes_one_log_line_naming_provider_method_and_outcome", async () => {
            const session = open(await openModels());
            const started = session.start(fake.ids.refused, "oauth");
            const ended = await untilStep(session, started, NO_STEP - 1);
            assert.equal(ended.state, "failed");
            assert.equal(ended.error, FAKE_REFUSAL_MESSAGE);
            assert.deepEqual(logged, [
                {
                    message: "model sign-in",
                    fields: { provider: fake.ids.refused, method: "oauth", outcome: "failed" },
                },
            ]);
        });
    });
});

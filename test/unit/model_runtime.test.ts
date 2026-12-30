import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { promisify } from "node:util";
import { InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createModelRuntime, type InternModels, resolvePiAgentFolder } from "../../src/models/model_runtime.ts";
import { createFakeSignInProviders } from "../support/fake_sign_in_provider.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const MODELS_JSON = {
    providers: {
        fixture: {
            baseUrl: "http://127.0.0.1:9/v1",
            api: "openai-completions",
            apiKey: "fixture-key",
            models: [
                { id: "plain-model", reasoning: false },
                { id: "thinking-model", reasoning: true },
            ],
        },
    },
};

const SETTINGS_JSON = {
    defaultProvider: "fixture",
    defaultModel: "thinking-model",
    defaultThinkingLevel: "high",
    steeringMode: "all",
    retry: { maxRetries: 7 },
};

const AUTH_JSON = { fixture: { type: "api_key", key: "stored-key" } };

/** A timer the test fires by hand: it records the period and whether it was stopped. */
function createManualTimer() {
    let tick: (() => Promise<void>) | undefined;
    const timer = {
        periodMs: undefined as number | undefined,
        stopped: false,
        schedule: (callback: () => Promise<void>, periodMs: number) => {
            tick = callback;
            timer.periodMs = periodMs;
            return () => {
                timer.stopped = true;
            };
        },
        fire: async () => {
            if (!tick) throw new Error("No timer was scheduled");
            await tick();
        },
    };
    return timer;
}

/**
 * A timer the test moves (S-001 AC-027.8): `advance` moves its time and runs the tick, to its end, once for each
 * period the move completes. It runs nothing once stopped.
 */
function createMovingTimer() {
    let tick: (() => Promise<void>) | undefined;
    let periodMs = 0;
    let elapsedMs = 0;
    let isStopped = false;
    return {
        schedule: (callback: () => Promise<void>, period: number) => {
            tick = callback;
            periodMs = period;
            return () => {
                isStopped = true;
            };
        },
        advance: async (ms: number) => {
            if (!tick) throw new Error("No timer was scheduled");
            const targetMs = elapsedMs + ms;
            while (!isStopped && Math.floor(targetMs / periodMs) > Math.floor(elapsedMs / periodMs)) {
                elapsedMs = (Math.floor(elapsedMs / periodMs) + 1) * periodMs;
                await tick();
            }
            elapsedMs = targetMs;
        },
    };
}

async function snapshotFolder(dir: string): Promise<Record<string, string>> {
    const snapshot: Record<string, string> = {};
    for (const name of (await readdir(dir)).sort()) {
        snapshot[name] = (await readFile(join(dir, name))).toString("base64");
    }
    return snapshot;
}

describe("model runtime", () => {
    let hermetic: HermeticEnv;
    let runtime: InternModels | undefined;

    beforeEach(async () => {
        hermetic = await createHermeticEnv();
        await writeFile(join(hermetic.piAgentDir, "models.json"), JSON.stringify(MODELS_JSON));
        await writeFile(join(hermetic.piAgentDir, "settings.json"), JSON.stringify(SETTINGS_JSON));
        await writeFile(join(hermetic.piAgentDir, "auth.json"), JSON.stringify(AUTH_JSON), { mode: 0o600 });
    });

    afterEach(async () => {
        await runtime?.close();
        runtime = undefined;
        await hermetic.dispose();
    });

    it("lists_registry_models_with_thinking_levels", async () => {
        runtime = await createModelRuntime({ folder: { path: hermetic.piAgentDir, isOwn: false } });
        const listed = runtime.listModels();
        const plain = listed.find((entry) => entry.model === "fixture/plain-model");
        const thinking = listed.find((entry) => entry.model === "fixture/thinking-model");
        assert.deepEqual(plain?.thinkingLevels, ["off"]);
        assert.ok(thinking?.thinkingLevels.includes("off"));
        assert.ok(thinking?.thinkingLevels.includes("high"));
    });

    it("returns_harness_settings_mapped_from_settings_json", async () => {
        runtime = await createModelRuntime({ folder: { path: hermetic.piAgentDir, isOwn: false } });
        assert.deepEqual(runtime.harnessSettings, { steeringMode: "all", retry: { maxRetries: 7 } });
    });

    it("returns_empty_harness_settings_when_settings_json_is_missing", async () => {
        await rm(join(hermetic.piAgentDir, "settings.json"));
        runtime = await createModelRuntime({ folder: { path: hermetic.piAgentDir, isOwn: false } });
        assert.deepEqual(runtime.harnessSettings, {});
        assert.equal(runtime.defaultChoice(), undefined);
    });

    it("reads_default_model_and_thinking_level_from_settings", async () => {
        runtime = await createModelRuntime({ folder: { path: hermetic.piAgentDir, isOwn: false } });
        assert.deepEqual(runtime.defaultChoice(), { model: "fixture/thinking-model", thinkingLevel: "high" });
    });

    it("accepts_a_known_model_with_a_supported_thinking_level", async () => {
        runtime = await createModelRuntime({ folder: { path: hermetic.piAgentDir, isOwn: false } });
        assert.deepEqual(runtime.checkModelChoice({ model: "fixture/thinking-model", thinkingLevel: "high" }), {
            ok: true,
        });
        assert.deepEqual(runtime.checkModelChoice({ model: "fixture/plain-model" }), { ok: true });
    });

    it("rejects_a_model_the_registry_does_not_have_naming_the_model", async () => {
        runtime = await createModelRuntime({ folder: { path: hermetic.piAgentDir, isOwn: false } });
        const result = runtime.checkModelChoice({ model: "fixture/missing-model" });
        assert.equal(result.ok, false);
        assert.ok(!result.ok && result.reason.includes("fixture/missing-model"));
    });

    it("rejects_a_model_without_a_provider_prefix_naming_the_model", async () => {
        runtime = await createModelRuntime({ folder: { path: hermetic.piAgentDir, isOwn: false } });
        const result = runtime.checkModelChoice({ model: "plain-model" });
        assert.equal(result.ok, false);
        assert.ok(!result.ok && result.reason.includes("plain-model"));
    });

    it("rejects_a_thinking_level_the_model_does_not_support_naming_the_level", async () => {
        runtime = await createModelRuntime({ folder: { path: hermetic.piAgentDir, isOwn: false } });
        const result = runtime.checkModelChoice({ model: "fixture/plain-model", thinkingLevel: "high" });
        assert.equal(result.ok, false);
        assert.ok(!result.ok && result.reason.includes("high"));
    });

    it("creates_the_runtime_when_auth_json_is_missing", async () => {
        await rm(join(hermetic.piAgentDir, "auth.json"));
        runtime = await createModelRuntime({ folder: { path: hermetic.piAgentDir, isOwn: false } });
        assert.ok(runtime.listModels().some((entry) => entry.model === "fixture/plain-model"));
    });

    it("writes_no_auth_json_into_a_pi_agent_folder_that_has_none", async () => {
        await rm(join(hermetic.piAgentDir, "auth.json"));
        const before = await snapshotFolder(hermetic.piAgentDir);
        runtime = await createModelRuntime({ folder: { path: hermetic.piAgentDir, isOwn: false } });
        runtime.checkModelChoice({ model: "fixture/plain-model" });
        await runtime.models.getAvailable();
        await runtime.models.checkAuth("fixture");
        await runtime.close();
        runtime = undefined;
        assert.deepEqual(await snapshotFolder(hermetic.piAgentDir), before);
    });

    it("leaves_every_file_in_the_pi_agent_folder_byte_identical", async () => {
        const before = await snapshotFolder(hermetic.piAgentDir);
        runtime = await createModelRuntime({ folder: { path: hermetic.piAgentDir, isOwn: false } });
        runtime.listModels();
        runtime.checkModelChoice({ model: "fixture/thinking-model", thinkingLevel: "high" });
        runtime.defaultChoice();
        await runtime.close();
        runtime = undefined;
        assert.deepEqual(await snapshotFolder(hermetic.piAgentDir), before);
    });
});

describe("model runtime re-read", () => {
    let hermetic: HermeticEnv;
    let runtime: InternModels | undefined;
    let timer: ReturnType<typeof createManualTimer>;
    let errors: Error[];

    async function open(): Promise<InternModels> {
        runtime = await createModelRuntime({
            folder: { path: hermetic.piAgentDir, isOwn: false },
            schedule: timer.schedule,
            onReadError: (error) => errors.push(error),
        });
        return runtime;
    }

    const writeSettings = (settings: object) =>
        writeFile(join(hermetic.piAgentDir, "settings.json"), JSON.stringify(settings));

    beforeEach(async () => {
        hermetic = await createHermeticEnv();
        timer = createManualTimer();
        errors = [];
        await writeFile(join(hermetic.piAgentDir, "models.json"), JSON.stringify(MODELS_JSON));
        await writeFile(join(hermetic.piAgentDir, "settings.json"), JSON.stringify({}));
    });

    afterEach(async () => {
        await runtime?.close();
        runtime = undefined;
        await hermetic.dispose();
    });

    it("reads_the_folder_every_10_seconds", async () => {
        await open();
        assert.equal(timer.periodMs, 10_000);
    });

    it("reads_the_folder_with_the_period_it_is_started_with", async () => {
        runtime = await createModelRuntime({
            folder: { path: hermetic.piAgentDir, isOwn: false },
            readPeriodMs: 250,
            schedule: timer.schedule,
        });
        assert.equal(timer.periodMs, 250);
    });

    it("reports_no_default_model_while_the_settings_name_none", async () => {
        const models = await open();
        assert.equal(models.noDefaultModel(), true);
        assert.equal(models.defaultChoice(), undefined);
    });

    it("notices_a_default_that_appears_and_tells_each_listener_which_reading_changed_something_req_027", async () => {
        const models = await open();
        const first: boolean[] = [];
        const second: boolean[] = [];
        models.onReading(({ hasChanged }) => first.push(hasChanged));
        models.onReading(({ hasChanged }) => second.push(hasChanged));
        await writeSettings(SETTINGS_JSON);
        assert.equal(models.noDefaultModel(), true, "nothing is read before the timer fires");
        await timer.fire();
        assert.equal(models.noDefaultModel(), false);
        assert.deepEqual(models.defaultChoice(), { model: "fixture/thinking-model", thinkingLevel: "high" });
        await timer.fire();
        assert.deepEqual(
            [first, second],
            [
                [true, false],
                [true, false],
            ],
        );
    });

    it("tells_a_listener_of_a_reading_after_its_state_is_in_place_req_027", async () => {
        const models = await open();
        const seen: unknown[] = [];
        models.onReading(() => seen.push(models.defaultChoice()?.model));
        await writeSettings(SETTINGS_JSON);
        await timer.fire();
        assert.deepEqual(seen, ["fixture/thinking-model"]);
    });

    it("goes_on_to_the_next_listener_and_reports_when_one_throws_req_027", async () => {
        const models = await open();
        let calls = 0;
        models.onReading(() => {
            throw new Error("a listener failed");
        });
        models.onReading(() => calls++);
        await timer.fire();
        assert.equal(calls, 1);
        assert.deepEqual(
            errors.map(({ message }) => message),
            ["a listener failed"],
        );
    });

    it("counts_a_named_default_the_registry_does_not_resolve", async () => {
        const models = await open();
        await writeSettings({ defaultProvider: "fixture", defaultModel: "unknown-model" });
        await timer.fire();
        assert.equal(models.noDefaultModel(), false);
    });

    it("stops_calling_a_listener_that_was_removed", async () => {
        const models = await open();
        let calls = 0;
        const remove = models.onReading(() => calls++);
        remove();
        await writeSettings(SETTINGS_JSON);
        await timer.fire();
        assert.equal(calls, 0);
    });

    it("notices_a_default_that_disappears", async () => {
        await writeSettings(SETTINGS_JSON);
        const models = await open();
        assert.equal(models.noDefaultModel(), false);
        await writeSettings({});
        await timer.fire();
        assert.equal(models.noDefaultModel(), true);
        assert.equal(models.defaultChoice(), undefined);
    });

    it("keeps_the_runtime_while_no_file_changed", async () => {
        const models = await open();
        const before = models.current();
        await timer.fire();
        assert.equal(models.current(), before);
    });

    it("opens_a_new_runtime_with_the_logins_when_auth_json_is_created", async () => {
        const models = await open();
        const before = models.current();
        await writeFile(join(hermetic.piAgentDir, "auth.json"), JSON.stringify(AUTH_JSON), { mode: 0o600 });
        await timer.fire();
        assert.notEqual(models.current(), before);
        assert.equal(models.models, models.current());
    });

    it("opens_a_new_runtime_when_models_json_changes_size", async () => {
        const models = await open();
        const before = models.current();
        const changed = {
            providers: { fixture: { ...MODELS_JSON.providers.fixture, models: [{ id: "only-model" }] } },
        };
        await writeFile(join(hermetic.piAgentDir, "models.json"), JSON.stringify(changed));
        await timer.fire();
        assert.notEqual(models.current(), before);
        const listed = models.listModels().map((entry) => entry.model);
        assert.ok(listed.includes("fixture/only-model"));
        assert.ok(!listed.includes("fixture/plain-model"));
    });

    it("keeps_the_state_and_reports_when_the_settings_cannot_be_read", async () => {
        await writeSettings(SETTINGS_JSON);
        const models = await open();
        let calls = 0;
        models.onReading(() => calls++);
        await writeFile(join(hermetic.piAgentDir, "settings.json"), "{not json");
        await timer.fire();
        assert.equal(calls, 0, "a reading that failed tells no listener");
        assert.equal(models.noDefaultModel(), false);
        assert.equal(errors.length, 1);
        assert.ok(errors[0]?.message.includes("not valid JSON"));
    });

    it("writes_nothing_into_the_pi_agent_folder_when_it_reads", async () => {
        await writeSettings(SETTINGS_JSON);
        const models = await open();
        const before = await snapshotFolder(hermetic.piAgentDir);
        await timer.fire();
        await timer.fire();
        assert.equal(models.noDefaultModel(), false);
        assert.deepEqual(await snapshotFolder(hermetic.piAgentDir), before);
    });

    it("stops_the_timer_on_close_and_reads_nothing_afterwards", async () => {
        const models = await open();
        let calls = 0;
        models.onReading(() => calls++);
        await models.close();
        assert.equal(timer.stopped, true);
        await writeSettings(SETTINGS_JSON);
        await timer.fire();
        assert.equal(models.noDefaultModel(), true);
        assert.equal(calls, 0);
    });
});

describe("model runtime reading period (S-001 AC-027.8)", () => {
    const PERIOD_MS = 10_000;
    let hermetic: HermeticEnv;
    let runtime: InternModels | undefined;
    let timer: ReturnType<typeof createMovingTimer>;
    let errors: Error[];

    async function open(): Promise<InternModels> {
        runtime = await createModelRuntime({
            folder: { path: hermetic.piAgentDir, isOwn: false },
            schedule: timer.schedule,
            onReadError: (error) => errors.push(error),
        });
        return runtime;
    }

    const writeSettings = (settings: object | string) =>
        writeFile(
            join(hermetic.piAgentDir, "settings.json"),
            typeof settings === "string" ? settings : JSON.stringify(settings),
        );

    beforeEach(async () => {
        hermetic = await createHermeticEnv();
        timer = createMovingTimer();
        errors = [];
        await writeFile(join(hermetic.piAgentDir, "models.json"), JSON.stringify(MODELS_JSON));
        await writeSettings({});
    });

    afterEach(async () => {
        await runtime?.close();
        runtime = undefined;
        await hermetic.dispose();
    });

    it("notices_nothing_while_the_timer_has_moved_by_less_than_10_seconds_and_the_default_model_at_10", async () => {
        const models = await open();
        let changes = 0;
        models.onReading(({ hasChanged }) => hasChanged && changes++);
        await writeSettings(SETTINGS_JSON);

        await timer.advance(PERIOD_MS - 1);
        assert.equal(models.noDefaultModel(), true, "nothing is noticed before the 10 seconds");
        assert.equal(changes, 0);

        await timer.advance(1);
        assert.equal(models.noDefaultModel(), false, "the default model is noticed at 10 seconds");
        assert.deepEqual(models.defaultChoice(), { model: "fixture/thinking-model", thinkingLevel: "high" });
        assert.equal(changes, 1);
    });

    it("reads_a_folder_that_has_not_changed_each_period_and_changes_nothing", async () => {
        const models = await open();
        const before = models.current();
        let changes = 0;
        models.onReading(({ hasChanged }) => hasChanged && changes++);

        await timer.advance(3 * PERIOD_MS);
        assert.equal(models.current(), before, "an unchanged folder opens no new registry");
        assert.equal(models.noDefaultModel(), true);
        assert.equal(changes, 0);

        // The change made after the third reading is noticed at the fourth, not before.
        await writeSettings(SETTINGS_JSON);
        await timer.advance(PERIOD_MS - 1);
        assert.equal(models.noDefaultModel(), true);
        await timer.advance(1);
        assert.equal(models.noDefaultModel(), false);
        assert.equal(changes, 1);
    });

    it("reads_the_folder_once_each_period", async () => {
        await open();
        // Settings that can't be read report one error at each reading and change nothing.
        await writeSettings("{not json");

        await timer.advance(PERIOD_MS - 1);
        assert.equal(errors.length, 0);
        await timer.advance(1);
        assert.equal(errors.length, 1);
        await timer.advance(2 * PERIOD_MS);
        assert.equal(errors.length, 3);
    });
});

describe("model runtime writing and reading at once", () => {
    let hermetic: HermeticEnv;
    let runtime: InternModels | undefined;
    let timer: ReturnType<typeof createManualTimer>;
    let errors: Error[];
    const settingsPath = () => join(hermetic.piAgentDir, "settings.json");

    async function open(isOwn = true): Promise<InternModels> {
        runtime = await createModelRuntime({
            folder: { path: hermetic.piAgentDir, isOwn },
            schedule: timer.schedule,
            onReadError: (error) => errors.push(error),
        });
        return runtime;
    }

    beforeEach(async () => {
        hermetic = await createHermeticEnv();
        timer = createManualTimer();
        errors = [];
        await writeFile(join(hermetic.piAgentDir, "models.json"), JSON.stringify(MODELS_JSON));
        await writeFile(settingsPath(), JSON.stringify({ steeringMode: "all" }));
    });

    afterEach(async () => {
        await runtime?.close();
        runtime = undefined;
        await hermetic.dispose();
    });

    it("exposes_the_folder_it_was_opened_on", async () => {
        const models = await open();
        assert.deepEqual(models.folder, { path: hermetic.piAgentDir, isOwn: true });
    });

    it("reports_the_written_default_after_read_now_resolves_without_the_period_passing_ac_4", async () => {
        const models = await open();
        assert.equal(models.noDefaultModel(), true);
        await models.writeDefault({ model: "fixture/thinking-model", thinkingLevel: "high" });
        await models.readNow();
        assert.deepEqual(models.defaultChoice(), { model: "fixture/thinking-model", thinkingLevel: "high" });
        assert.equal(models.noDefaultModel(), false);
    });

    it("reports_no_default_after_read_now_follows_a_null_write_ac_4", async () => {
        const models = await open();
        await models.writeDefault({ model: "fixture/plain-model" });
        await models.readNow();
        await models.writeDefault(null);
        await models.readNow();
        assert.equal(models.defaultChoice(), undefined);
        assert.equal(models.noDefaultModel(), true);
    });

    it("refuses_to_write_a_default_into_an_external_folder_and_changes_nothing_ac_3", async () => {
        const models = await open(false);
        const before = await snapshotFolder(hermetic.piAgentDir);
        await assert.rejects(models.writeDefault({ model: "fixture/plain-model" }), /external/);
        assert.deepEqual(await snapshotFolder(hermetic.piAgentDir), before);
    });

    it("gives_the_own_folder_a_file_credential_store_so_a_login_creates_auth_json", async () => {
        await rm(join(hermetic.piAgentDir, "auth.json"), { force: true });
        const models = await open();
        await models.models.login(
            "openai",
            "api_key",
            { prompt: async () => "typed-key", notify: () => {} },
            undefined,
        );
        const stored = JSON.parse(await readFile(join(hermetic.piAgentDir, "auth.json"), "utf8"));
        assert.equal(stored.openai.key, "typed-key");
    });

    it("starts_the_reading_of_read_now_only_after_a_running_timer_reading_ends_ac_5", async () => {
        const models = await open();
        // settings.json becomes a named pipe: a reading blocks on it until a writer gives it a whole file. A reading
        // that overlapped another would find the pipe already drained and fail with a parse error.
        await rm(settingsPath());
        await promisify(execFile)("mkfifo", [settingsPath()]);
        const provide = (settings: object) => writeFile(settingsPath(), JSON.stringify(settings));

        const timerReading = timer.fire();
        const nowReading = models.readNow();
        await provide({ defaultProvider: "fixture", defaultModel: "plain-model" });
        await timerReading;
        assert.deepEqual(models.defaultChoice(), { model: "fixture/plain-model" });
        await provide({ defaultProvider: "fixture", defaultModel: "thinking-model" });
        await until("the readNow reading ends", () => nowReading.then(() => true), { timeoutMs: scaled(10_000) });
        assert.deepEqual(models.defaultChoice(), { model: "fixture/thinking-model" });
        assert.deepEqual(errors, []);
    });
});

describe("resolvePiAgentFolder", () => {
    const STATE_DIR = "/srv/bob/state";
    const OWN_PATH = "/srv/bob/state/pi-agent";

    for (const [name, env] of [
        ["is_unset", {}],
        ["is_empty", { PI_CODING_AGENT_DIR: "" }],
        ["names_the_own_folder", { PI_CODING_AGENT_DIR: OWN_PATH }],
        ["names_the_own_folder_with_a_trailing_slash", { PI_CODING_AGENT_DIR: `${OWN_PATH}/` }],
        ["names_the_own_folder_with_a_dot_segment", { PI_CODING_AGENT_DIR: "/srv/bob/state/./pi-agent" }],
    ] as const) {
        it(`resolves_the_own_folder_when_the_variable_${name}_ac_021_2`, () => {
            assert.deepEqual(resolvePiAgentFolder(env, STATE_DIR), { path: OWN_PATH, isOwn: true });
        });
    }

    it("resolves_an_external_folder_when_the_variable_names_another_folder_ac_021_2", () => {
        assert.deepEqual(resolvePiAgentFolder({ PI_CODING_AGENT_DIR: "/somewhere/pi-agent" }, STATE_DIR), {
            path: "/somewhere/pi-agent",
            isOwn: false,
        });
    });
});

describe("model runtime test providers", () => {
    let hermetic: HermeticEnv;
    let runtime: InternModels | undefined;
    let timer: ReturnType<typeof createManualTimer>;

    beforeEach(async () => {
        hermetic = await createHermeticEnv();
        timer = createManualTimer();
        await writeFile(join(hermetic.piAgentDir, "settings.json"), JSON.stringify({}));
    });

    afterEach(async () => {
        await runtime?.close();
        runtime = undefined;
        await hermetic.dispose();
    });

    const providerIds = (models: InternModels) =>
        models
            .current()
            .getProviders()
            .map((provider) => provider.id);

    it("lists_the_test_providers_and_their_models_in_the_current_runtime_ac_1", async () => {
        const fake = createFakeSignInProviders();
        runtime = await createModelRuntime({
            folder: { path: hermetic.piAgentDir, isOwn: true },
            schedule: timer.schedule,
            providers: fake.providers,
        });
        for (const id of Object.values(fake.ids)) assert.ok(providerIds(runtime).includes(id), `${id} is listed`);
        const listed = runtime.listModels();
        assert.deepEqual(listed.find((entry) => entry.model === `${fake.ids.apiKey}/plain-model`)?.thinkingLevels, [
            "off",
        ]);
        assert.ok(
            listed
                .find((entry) => entry.model === `${fake.ids.apiKey}/thinking-model`)
                ?.thinkingLevels.includes("high"),
        );
    });

    it("registers_the_same_test_providers_on_the_runtime_a_reading_opens_after_a_change_ac_2", async () => {
        const fake = createFakeSignInProviders();
        runtime = await createModelRuntime({
            folder: { path: hermetic.piAgentDir, isOwn: true },
            schedule: timer.schedule,
            providers: fake.providers,
        });
        const first = runtime.current();
        await writeFile(join(hermetic.piAgentDir, "settings.json"), JSON.stringify({ steeringMode: "all" }));
        await timer.fire();
        assert.notEqual(runtime.current(), first, "the reading opened a new runtime");
        for (const id of Object.values(fake.ids)) assert.ok(providerIds(runtime).includes(id), `${id} is listed`);
        assert.ok(runtime.listModels().some((entry) => entry.model === `${fake.ids.deviceCode}/thinking-model`));
    });

    it("registers_no_provider_beyond_the_pinned_pi_ai_ones_without_test_providers_ac_3", async () => {
        const bare = await ModelRuntime.create({
            authPath: join(hermetic.piAgentDir, "auth.json"),
            modelsPath: join(hermetic.piAgentDir, "models.json"),
            allowModelNetwork: false,
            modelsStore: new InMemoryModelsStore(),
        });
        const expected = bare.getProviders().map((provider) => provider.id);
        runtime = await createModelRuntime({
            folder: { path: hermetic.piAgentDir, isOwn: true },
            schedule: timer.schedule,
        });
        assert.ok(expected.length > 0, "pi-ai's own providers are there");
        assert.deepEqual(providerIds(runtime), expected);
        await writeFile(join(hermetic.piAgentDir, "settings.json"), JSON.stringify({ steeringMode: "all" }));
        await timer.fire();
        assert.deepEqual(providerIds(runtime), expected, "a new runtime after a reading adds none either");
    });
});

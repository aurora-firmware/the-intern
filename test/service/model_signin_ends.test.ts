/**
 * How a model sign-in ends without signing in, and what a sign-in starts (S-002 REQ-023, AC-023.5; S-001 REQ-027,
 * AC-027.9; ADR-018): an in-process daemon on its own pi agent folder, with the fake sign-in providers registered on its
 * model runtime. Each case reads `auth.json` and `settings.json` against their bytes before the sign-in. A session is
 * gone once a replacing start or the daemon's stop ended it, so those outcomes are read from the session's one log line.
 */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { Timings } from "../../src/daemon/constants.ts";
import { createLogger, type LogFields, type Logger } from "../../src/daemon/logger.ts";
import { NOTICE_KIND } from "../../src/host/model_wait.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import type { SignInState } from "../../src/models/signin.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createFakeSignInProviders, FAKE_REFUSAL_MESSAGE } from "../support/fake_sign_in_provider.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon, stopTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const REDIRECT = "https://localhost/callback?code=abc";
const SECRET = "typed-secret-key-0451";
const SHORT_IDLE_MS = 200;
const HOUR_MS = 3_600_000;
const JOB_TEXT = "the work that waits for a model";
const quiet = createLogger({ stream: { write: () => true } });
const caller: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
const SETTINGS = { defaultProvider: "fake-api-key", defaultModel: "plain-model", defaultThinkingLevel: "off" };

type Step = SignInState["steps"][number];
type Providers = { providers: { id: string; signedIn: boolean }[] };
type EndingLine = { provider: unknown; method: unknown; outcome: unknown };

const selectOf = (step: Step | undefined) => {
    assert.equal(step?.kind, "select");
    return step as Extract<Step, { kind: "select" }>;
};

/** The file's bytes, or null when it does not exist: a sign-in that ends early must leave a missing file missing. */
async function bytesOf(file: string): Promise<string | null> {
    try {
        return await readFile(file, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    }
}

function recordingLogger() {
    const endings: EndingLine[] = [];
    const logger: Logger = {
        error: () => {},
        info: (message: string, fields?: LogFields) => {
            if (message === "model sign-in") endings.push(fields as EndingLine);
        },
        debug: () => {},
    };
    return { logger, endings };
}

type StartOptions = {
    settings?: object;
    logger?: Logger;
    timings?: Partial<Timings>;
    /** Extra daemon options, such as the components of a daemon that holds conversations. */
    extra?: object;
};

async function start(options: StartOptions = {}, providers = createFakeSignInProviders().providers) {
    const env = await createHermeticEnv();
    delete env.env.PI_CODING_AGENT_DIR;
    const folder = join(env.stateDir, "pi-agent");
    if (options.settings) {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        await writeFile(join(folder, "settings.json"), JSON.stringify(options.settings));
    }
    const daemon = runTestDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: options.logger ?? quiet,
        testProviders: providers,
        ...(options.timings && { timings: options.timings }),
        ...options.extra,
    });
    await until("the daemon to become ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });
    const invoke = <T>(name: string, input: object): Promise<T> =>
        daemon.catalogue.invoke(name, input, caller) as Promise<T>;
    const files = { auth: join(folder, "auth.json"), settings: join(folder, "settings.json") };
    return {
        daemon,
        invoke,
        files,
        /** The bytes of both files, to compare with those read before the sign-in. */
        bytes: async () => ({ auth: await bytesOf(files.auth), settings: await bytesOf(files.settings) }),
        start: (provider: string, method: string) => invoke<SignInState>("models.signin.start", { provider, method }),
        wait: (state: SignInState, after: number) =>
            invoke<SignInState>("models.signin.wait", { session: state.session, after, timeoutMs: WAIT_MS }),
        answer: (state: SignInState, prompt: number, value: string) =>
            invoke<SignInState>("models.signin.answer", { session: state.session, prompt, value }),
        cancel: (state: SignInState) => invoke<SignInState>("models.signin.cancel", { session: state.session }),
        providers: () => invoke<Providers>("models.providers.list", {}),
    };
}

type Rig = Awaited<ReturnType<typeof start>>;

/** Starts the manual-code flow and answers its redirect prompt: the session then asks for the default model. */
async function signInToDefaultModelPrompt(rig: Rig, provider: string): Promise<SignInState> {
    const started = await rig.start(provider, "oauth");
    const prompted = await rig.wait(started, 1);
    assert.equal(prompted.steps[1]?.kind, "manual_code");
    await rig.answer(prompted, 2, REDIRECT);
    const asked = await rig.wait(prompted, 2);
    selectOf(asked.steps.at(-1));
    return asked;
}

describe("a model sign-in that ends before the credential is saved (AC-023.5)", () => {
    it("is cancelled by a cancel, and auth.json and settings.json are byte-identical", async () => {
        const fake = createFakeSignInProviders();
        const rig = await start({ settings: SETTINGS }, fake.providers);
        const before = await rig.bytes();
        const started = await rig.start(fake.ids.manualCode, "oauth");
        const prompted = await rig.wait(started, 1);

        const cancelled = await rig.cancel(prompted);

        assert.equal(cancelled.state, "cancelled");
        assert.deepEqual(await rig.bytes(), before);
        assert.equal((await rig.providers()).providers.find(({ id }) => id === fake.ids.manualCode)?.signedIn, false);
    });

    it("fails with pi's message when pi refuses it, and the files are byte-identical", async () => {
        const fake = createFakeSignInProviders();
        const rig = await start({ settings: SETTINGS }, fake.providers);
        const before = await rig.bytes();
        const started = await rig.start(fake.ids.refused, "oauth");

        const ended = await rig.wait(started, Number.MAX_SAFE_INTEGER);

        assert.equal(ended.state, "failed");
        assert.equal(ended.error, FAKE_REFUSAL_MESSAGE);
        assert.deepEqual(await rig.bytes(), before);
    });

    it("is cancelled by a second start, and the files are byte-identical once the second is cancelled", async () => {
        const fake = createFakeSignInProviders();
        const { logger, endings } = recordingLogger();
        const rig = await start({ settings: SETTINGS, logger }, fake.providers);
        const before = await rig.bytes();
        const first = await rig.start(fake.ids.manualCode, "oauth");
        await rig.wait(first, 1);

        const second = await rig.start(fake.ids.apiKey, "api_key");

        assert.deepEqual(endings, [{ provider: fake.ids.manualCode, method: "oauth", outcome: "cancelled" }]);
        await rig.cancel(second);
        assert.deepEqual(await rig.bytes(), before);
    });

    it("is cancelled past the idle limit, and the files are byte-identical", async () => {
        const fake = createFakeSignInProviders();
        const { logger, endings } = recordingLogger();
        const rig = await start(
            { settings: SETTINGS, logger, timings: { signInIdleMs: SHORT_IDLE_MS } },
            fake.providers,
        );
        const before = await rig.bytes();
        const started = await rig.start(fake.ids.manualCode, "oauth");
        await rig.wait(started, 1);

        await until("the sign-in to end", () => endings.length > 0, { timeoutMs: WAIT_MS });

        assert.deepEqual(endings, [{ provider: fake.ids.manualCode, method: "oauth", outcome: "cancelled" }]);
        assert.deepEqual(await rig.bytes(), before);
    });

    it("is cancelled by the daemon's stop, and the files are byte-identical", async () => {
        const fake = createFakeSignInProviders();
        const { logger, endings } = recordingLogger();
        const rig = await start({ settings: SETTINGS, logger }, fake.providers);
        const before = await rig.bytes();
        const started = await rig.start(fake.ids.manualCode, "oauth");
        await rig.wait(started, 1);

        await stopTestDaemon(rig.daemon);

        assert.deepEqual(endings, [{ provider: fake.ids.manualCode, method: "oauth", outcome: "cancelled" }]);
        assert.deepEqual(await rig.bytes(), before);
    });
});

describe("a model sign-in cancelled at the default-model prompt (AC-023.5)", () => {
    it("keeps the credential, leaves settings.json byte-identical, and shows the provider signed in", async () => {
        const fake = createFakeSignInProviders();
        const rig = await start({ settings: SETTINGS }, fake.providers);
        const before = await rig.bytes();
        const asked = await signInToDefaultModelPrompt(rig, fake.ids.manualCode);

        const cancelled = await rig.cancel(asked);

        assert.equal(cancelled.state, "cancelled");
        const after = await rig.bytes();
        assert.equal(after.settings, before.settings);
        assert.ok(after.auth?.includes(fake.ids.manualCode), "auth.json holds the credential pi saved");
        assert.equal((await rig.providers()).providers.find(({ id }) => id === fake.ids.manualCode)?.signedIn, true);
    });
});

describe("a model sign-in refused after its session is gone or its prompt answered (S-002 Interfaces)", () => {
    it("refuses a session that a second start replaced not_found, and an answered prompt conflict, without echoing the answer", async () => {
        const fake = createFakeSignInProviders();
        const rig = await start({}, fake.providers);
        const first = await rig.start(fake.ids.manualCode, "oauth");
        const prompted = await rig.wait(first, 1);
        await rig.answer(prompted, 2, REDIRECT);
        await assert.rejects(rig.answer(prompted, 2, SECRET), (error: Error & { code?: string }) => {
            assert.equal(error.code, "conflict");
            assert.ok(!error.message.includes(SECRET), "the error does not echo the value");
            return true;
        });

        await rig.start(fake.ids.deviceCode, "oauth");

        await assert.rejects(rig.wait(first, 0), { code: "not_found" });
        await assert.rejects(rig.answer(first, 2, REDIRECT), { code: "not_found" });
        await assert.rejects(rig.cancel(first), { code: "not_found" });
    });
});

describe("a sign-in that chooses a default model starts the work that waits for one (AC-027.9)", () => {
    it("runs the waiting conversation at once on a daemon whose reading period is an hour, with nothing sent again", async () => {
        const MODEL_PROVIDER = "fake-answering";
        const faux = registerFauxProvider({ provider: MODEL_PROVIDER, models: [{ id: "model-one" }] });
        deferCleanup(() => faux.unregister());
        const requests: number[] = [];
        const answer = async () => {
            faux.appendResponses([answer]);
            requests.push(requests.length + 1);
            return fauxAssistantMessage("done");
        };
        faux.setResponses([answer]);
        const implementation = getApiProvider(faux.api);
        if (!implementation) throw new Error("the fake model's api is not registered");
        const answering = createProvider({
            id: MODEL_PROVIDER,
            name: "Fake answering",
            auth: {
                apiKey: {
                    name: "Fake answering",
                    login: async (interaction) => ({
                        type: "api_key",
                        key: await interaction.prompt({ type: "secret", message: "API key" }),
                    }),
                    resolve: async ({ credential }) =>
                        credential?.key === undefined ? undefined : { auth: { apiKey: credential.key } },
                },
            },
            models: faux.models,
            api: { stream: implementation.stream, streamSimple: implementation.streamSimple },
        });
        const agents = await createAgentsComponent({ logger: quiet });
        const jobs = await createJobsComponent({ agents, logger: quiet, turnEndRule: false });
        const rig = await start(
            {
                timings: { piAgentReadPeriodMs: HOUR_MS },
                extra: {
                    sections: agents.sections,
                    components: [agents.component, jobs.component],
                    operations: [...agents.operations, ...jobs.operations],
                },
            },
            [answering],
        );
        const job = await rig.invoke<{ leadConversation: string }>("jobs.create", { text: JOB_TEXT });
        const kinds = async (): Promise<string[]> =>
            (
                await rig.invoke<{ entries: { kind: string }[] }>("conversations.entries", {
                    conversationId: job.leadConversation,
                    limit: 100,
                })
            ).entries.map(({ kind }) => kind);
        await until("the lead to wait for a model", async () => (await kinds()).includes(NOTICE_KIND), {
            timeoutMs: WAIT_MS,
        });
        const started = await rig.start(MODEL_PROVIDER, "api_key");
        const secretPrompt = await rig.wait(started, 0);
        await rig.answer(secretPrompt, 1, SECRET);
        const asked = await rig.wait(secretPrompt, 1);
        const modelPrompt = selectOf(asked.steps.at(-1));
        await rig.answer(asked, modelPrompt.step, modelPrompt.options[0]?.id ?? "");
        const levels = await rig.wait(asked, modelPrompt.step);
        const levelPrompt = selectOf(levels.steps.at(-1));
        await rig.answer(levels, levelPrompt.step, levelPrompt.options.at(-1)?.id ?? "");

        const ended = await rig.wait(levels, levelPrompt.step);

        assert.equal(ended.state, "signed_in");
        await until("the waiting conversation's answer", async () => (await kinds()).includes("pi.assistant"), {
            timeoutMs: WAIT_MS,
        });
        const after = await kinds();
        assert.equal(requests.length, 1, "the input was sent to the model once");
        assert.equal(after.filter((kind) => kind === NOTICE_KIND).length, 1);
        assert.equal(after.filter((kind) => kind === "pi.assistant").length, 1);
    });
});

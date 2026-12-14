import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import type { SignInState } from "../../src/models/signin.ts";
import type { Caller } from "../../src/service/operations.ts";
import { startDaemon } from "../support/daemon_process.ts";
import { createFakeSignInProviders } from "../support/fake_sign_in_provider.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(90_000);
const SETTLE_TIMEOUT_MS = scaled(30_000);
const FILE_MODE = 0o600;
const FAR_FUTURE_EXPIRY_MS = 4_102_444_800_000;

const API_KEY_SECRET = "secret-api-key-7f3a91c2d8";
const OAUTH_ACCESS_SECRET = "secret-oauth-access-b41e07aa56";
const OAUTH_REFRESH_SECRET = "secret-oauth-refresh-92cd3e10f4";
const TYPED_API_KEY = "typed-api-key-5d2b80e7c1";
const WAIT_MS = scaled(20_000);
const caller: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
const SECRETS = [API_KEY_SECRET, OAUTH_ACCESS_SECRET, OAUTH_REFRESH_SECRET];

const AUTH_JSON = {
    "fixture-key": { type: "api_key", key: API_KEY_SECRET },
    "fixture-login": {
        type: "oauth",
        access: OAUTH_ACCESS_SECRET,
        refresh: OAUTH_REFRESH_SECRET,
        expires: FAR_FUTURE_EXPIRY_MS,
    },
};
const SETTINGS_JSON = { defaultProvider: "fixture-key", defaultModel: "plain-model" };
const MODELS_JSON = {
    providers: {
        "fixture-key": {
            baseUrl: "http://127.0.0.1:9/v1",
            api: "openai-completions",
            apiKey: API_KEY_SECRET,
            models: [{ id: "plain-model", reasoning: false }],
        },
    },
};

let env: HermeticEnv;

beforeEach(async () => {
    env = await createHermeticEnv();
    const fixtures = { "auth.json": AUTH_JSON, "settings.json": SETTINGS_JSON, "models.json": MODELS_JSON };
    for (const [name, content] of Object.entries(fixtures)) {
        await writeFile(join(env.piAgentDir, name), JSON.stringify(content), { mode: FILE_MODE });
    }
});

async function filesUnder(dir: string): Promise<string[]> {
    const found: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) found.push(...(await filesUnder(path)));
        else if (entry.isFile()) found.push(path);
    }
    return found.sort();
}

async function hashesUnder(dir: string): Promise<Record<string, string>> {
    const hashes: Record<string, string> = {};
    for (const path of await filesUnder(dir)) {
        hashes[path] = createHash("sha256")
            .update(await readFile(path))
            .digest("hex");
    }
    return hashes;
}

async function runAndStop(): Promise<void> {
    const daemon = startDaemon({ hermetic: env, script: "echo" });
    await daemon.ready;
    const { conversationId } = (await daemon.invoke("test.createConversation", { key: "credentials", cwd: "." })) as {
        conversationId: string;
    };
    const { submissionId } = (await daemon.invoke("conversations.submit", {
        conversationId,
        content: "hello",
        requestId: "request-hello",
    })) as { submissionId: string };
    const outcome = await daemon.invoke("submissions.wait", { submissionId, timeoutMs: SETTLE_TIMEOUT_MS });
    assert.deepEqual(outcome, { state: "done" });
    daemon.signal("SIGTERM");
    const { code } = await daemon.exited;
    assert.equal(code, 0, `the daemon did not stop cleanly: ${daemon.stderr()}`);
}

async function stopAfterStart(): Promise<void> {
    const daemon = startDaemon({ hermetic: env, script: "echo" });
    await daemon.ready;
    daemon.signal("SIGTERM");
    await daemon.exited;
}

describe("a daemon over a pi agent folder with credentials", () => {
    it("leaves_every_pi_agent_file_byte_identical", { timeout: TEST_TIMEOUT_MS }, async () => {
        const before = await hashesUnder(env.piAgentDir);
        assert.equal(Object.keys(before).length, 3);

        await runAndStop();
        await stopAfterStart();

        assert.deepEqual(await hashesUnder(env.piAgentDir), before);
    });

    it("stores_no_credential_string_in_the_instance_directories", { timeout: TEST_TIMEOUT_MS }, async () => {
        await runAndStop();
        await stopAfterStart();

        const files = (
            await Promise.all([env.configDir, env.stateDir, env.dataDir, env.runtimeDir].map(filesUnder))
        ).flat();
        assert.ok(
            files.some((path) => path.endsWith("-wal") || path.endsWith(".sqlite") || path.endsWith(".db")),
            `no database file found among: ${files.join(", ")}`,
        );
        for (const path of files) {
            const bytes = await readFile(path);
            for (const secret of SECRETS) {
                assert.ok(!bytes.includes(secret), `${path} contains a credential string`);
            }
        }
    });
});

describe("the model sign-in operations on an external pi agent folder (S-002 AC-018.1)", () => {
    it("refuses a sign-in, a sign-out and a default model as external and managed with pi, and writes no file", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const before = await hashesUnder(env.piAgentDir);
        const daemon = startDaemon({ hermetic: env, script: "echo" });
        await daemon.ready;
        const refusals = [
            ["models.signin.start", { provider: "fixture-key", method: "api_key" }],
            ["models.signout", { provider: "fixture-key" }],
            ["models.default.set", { model: "fixture-key/plain-model", thinkingLevel: "off" }],
        ] as const;

        for (const [operation, input] of refusals) {
            await assert.rejects(daemon.invoke(operation, input), (error: Error & { code?: string }) => {
                assert.equal(error.code, "invalid_input", operation);
                assert.match(error.message, /external and is managed with pi/, operation);
                return true;
            });
        }

        assert.deepEqual(await hashesUnder(env.piAgentDir), before);
    });
});

type FeedSubscription = {
    snapshot: unknown;
    next(): Promise<{ delta?: unknown; closed?: string }>;
    close(): void;
};

function isUnder(path: string, folder: string): boolean {
    return path.startsWith(`${folder}/`);
}

async function signInWithApiKey(invoke: <T>(name: string, input: object) => Promise<T>, provider: string) {
    const wait = (state: SignInState, after: number) =>
        invoke<SignInState>("models.signin.wait", { session: state.session, after, timeoutMs: WAIT_MS });
    const answer = (state: SignInState, prompt: number, value: string) =>
        invoke<SignInState>("models.signin.answer", { session: state.session, prompt, value });
    const started = await invoke<SignInState>("models.signin.start", { provider, method: "api_key" });
    const prompted = await wait(started, 0);
    await answer(prompted, 1, TYPED_API_KEY);
    const asked = await wait(prompted, 1);
    const modelPrompt = asked.steps.at(-1) as Extract<SignInState["steps"][number], { kind: "select" }>;
    await answer(asked, modelPrompt.step, modelPrompt.options[0]?.id ?? "");
    const levels = await wait(asked, modelPrompt.step);
    const levelPrompt = levels.steps.at(-1) as Extract<SignInState["steps"][number], { kind: "select" }>;
    await answer(levels, levelPrompt.step, levelPrompt.options.at(-1)?.id ?? "");
    return wait(levels, levelPrompt.step);
}

describe("an API-key sign-in on the own pi agent folder (S-002 AC-018.2)", () => {
    it("holds the key only in auth.json, mode 0600, and in no database, log, feed, export or other file", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        delete env.env.PI_CODING_AGENT_DIR;
        const ownFolder = join(env.stateDir, "pi-agent");
        const secretsFolder = join(env.stateDir, "secrets");
        const logLines: string[] = [];
        const logger = createLogger({ verbose: true, stream: { write: (line: string) => logLines.push(line) } });
        const fake = createFakeSignInProviders();
        const agents = await createAgentsComponent({ logger });
        const jobs = await createJobsComponent({ agents, logger, turnEndRule: false });
        const daemon = runTestDaemon({
            flags: {
                configDir: env.configDir,
                stateDir: env.stateDir,
                dataDir: env.dataDir,
                runtimeDir: env.runtimeDir,
            },
            env: env.env,
            homeDir: env.root,
            logger,
            testProviders: fake.providers,
            sections: agents.sections,
            components: [agents.component, jobs.component],
            operations: [...agents.operations, ...jobs.operations],
        });
        await until("the daemon to become ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });
        const invoke = <T>(name: string, input: object): Promise<T> =>
            daemon.catalogue.invoke(name, input, caller) as Promise<T>;
        const subscription = await invoke<FeedSubscription>("feed.subscribe", { scope: "instance" });
        const feed: string[] = [JSON.stringify(subscription.snapshot)];
        void (async () => {
            for (let read = await subscription.next(); "delta" in read; read = await subscription.next())
                feed.push(JSON.stringify(read.delta));
        })();

        const ended = await signInWithApiKey(invoke, fake.ids.apiKey);
        // The feed's job delta comes after the sign-in, so a key on the feed would already have been there.
        await invoke("jobs.create", { text: "work after the sign-in" });
        await until("the job on the feed", () => feed.some((delta) => delta.includes('"job_created"')), {
            timeoutMs: WAIT_MS,
        });
        const exportPath = join(env.root, "export.sqlite");
        await invoke("jobs.export", { path: exportPath });
        subscription.close();

        assert.equal(ended.state, "signed_in");
        const auth = join(ownFolder, "auth.json");
        assert.ok((await readFile(auth, "utf8")).includes(TYPED_API_KEY), "the key is in the own folder's auth.json");
        assert.equal((await stat(auth)).mode & 0o777, FILE_MODE);
        const files = (await Promise.all([env.configDir, env.stateDir, env.dataDir, env.runtimeDir].map(filesUnder)))
            .flat()
            .filter((path) => !isUnder(path, ownFolder) && !isUnder(path, secretsFolder));
        assert.ok(
            files.includes(join(env.stateDir, "the-intern.sqlite")),
            `the database is not among: ${files.join(", ")}`,
        );
        for (const path of [...files, exportPath]) {
            assert.ok(!(await readFile(path)).includes(TYPED_API_KEY), `${path} holds the key`);
        }
        assert.ok(logLines.length > 0, "the daemon logged");
        assert.ok(!logLines.join("").includes(TYPED_API_KEY), "the log holds the key");
        assert.ok(feed.length > 1, "the feed carried deltas");
        assert.ok(!feed.join("").includes(TYPED_API_KEY), "the feed holds the key");
    });
});

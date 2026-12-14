/**
 * The sign-out and default-model operations (S-002 REQ-023, AC-023.6, AC-023.7; S-001 REQ-027; ADR-018): an in-process
 * daemon on its own pi agent folder, with the fake sign-in providers registered on its model runtime and credentials
 * for two of them seeded in `auth.json`. A refusal is shown to change nothing by comparing both files' bytes.
 */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { NOTICE_KIND } from "../../src/host/model_wait.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import type { Caller } from "../../src/service/operations.ts";
import type { DaemonStatus } from "../../src/service/status_operation.ts";
import { createFakeSignInProviders } from "../support/fake_sign_in_provider.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const quiet = createLogger({ stream: { write: () => true } });
const caller: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
const fake = createFakeSignInProviders();
const KEPT = fake.ids.apiKey;
const OTHER = fake.ids.deviceCode;
const UNSIGNED = fake.ids.manualCode;
const SETTINGS = { defaultProvider: KEPT, defaultModel: "plain-model", defaultThinkingLevel: "off" };
const AUTH = {
    [KEPT]: { type: "api_key", key: "seeded-key" },
    [OTHER]: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 3_600_000 },
};

type Providers = { providers: { id: string; signedIn: boolean }[] };

async function start(options: { isExternal?: boolean } = {}) {
    const env = await createHermeticEnv();
    const folder = options.isExternal ? (env.env.PI_CODING_AGENT_DIR ?? "") : join(env.stateDir, "pi-agent");
    if (!options.isExternal) delete env.env.PI_CODING_AGENT_DIR;
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, "settings.json"), JSON.stringify(SETTINGS));
    await writeFile(join(folder, "auth.json"), JSON.stringify(AUTH), { mode: 0o600 });
    const agents = await createAgentsComponent({ logger: quiet });
    const jobs = await createJobsComponent({ agents, logger: quiet, turnEndRule: false });
    const daemon = runTestDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: quiet,
        testProviders: fake.providers,
        sections: agents.sections,
        components: [agents.component, jobs.component],
        operations: [...agents.operations, ...jobs.operations],
    });
    await until("the daemon to become ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });
    const invoke = <T>(name: string, input: object): Promise<T> =>
        daemon.catalogue.invoke(name, input, caller) as Promise<T>;
    const files = { auth: join(folder, "auth.json"), settings: join(folder, "settings.json") };
    return {
        invoke,
        bytes: async () => ({
            auth: await readFile(files.auth, "utf8"),
            settings: await readFile(files.settings, "utf8"),
        }),
        status: () => invoke<DaemonStatus>("daemon.status", {}),
        signedIn: async (provider: string) =>
            (await invoke<Providers>("models.providers.list", {})).providers.find(({ id }) => id === provider)
                ?.signedIn,
        signOut: (provider: string) =>
            invoke<{ provider: string; defaultModelRemoved: boolean }>("models.signout", { provider }),
        setDefault: (model: string, thinkingLevel: string) =>
            invoke<unknown>("models.default.set", { model, thinkingLevel }),
    };
}

describe("models.signout (AC-023.6)", () => {
    it("removes the credential of a provider that is not the default's and keeps the default, ac_1", async () => {
        const rig = await start();
        const before = await rig.bytes();

        const answer = await rig.signOut(OTHER);

        assert.deepEqual(answer, { provider: OTHER, defaultModelRemoved: false });
        assert.equal(await rig.signedIn(OTHER), false);
        assert.equal(await rig.signedIn(KEPT), true);
        assert.deepEqual((await rig.status()).defaultModel, { model: `${KEPT}/plain-model`, thinkingLevel: "off" });
        assert.equal((await rig.bytes()).settings, before.settings);
    });

    it("removes the credential and the default model of the default's provider, and new work waits, ac_2", async () => {
        const rig = await start();

        const answer = await rig.signOut(KEPT);

        assert.deepEqual(answer, { provider: KEPT, defaultModelRemoved: true });
        assert.equal(await rig.signedIn(KEPT), false);
        const status = await rig.status();
        assert.equal(status.defaultModel, null);
        assert.notEqual(status.noDefaultModel, null);
        const job = await rig.invoke<{ leadConversation: string }>("jobs.create", { text: "work for no model" });
        await until(
            "the new lead to hold the no-model notice",
            async () =>
                (
                    await rig.invoke<{ entries: { kind: string }[] }>("conversations.entries", {
                        conversationId: job.leadConversation,
                        limit: 100,
                    })
                ).entries.some(({ kind }) => kind === NOTICE_KIND),
            { timeoutMs: WAIT_MS },
        );
    });

    it("refuses a provider the own folder holds no credential for not_found and changes nothing, ac_5", async () => {
        const rig = await start();
        const before = await rig.bytes();

        await assert.rejects(rig.signOut(UNSIGNED), { code: "not_found" });

        assert.deepEqual(await rig.bytes(), before);
    });

    it("refuses an external folder invalid_input and changes nothing", async () => {
        const rig = await start({ isExternal: true });
        const before = await rig.bytes();

        await assert.rejects(rig.signOut(KEPT), { code: "invalid_input" });

        assert.deepEqual(await rig.bytes(), before);
    });
});

describe("models.default.set (AC-023.7)", () => {
    it("sets the model and thinking level and gives them in daemon.status before it answers, ac_3", async () => {
        const rig = await start();

        const answer = await rig.setDefault(`${KEPT}/thinking-model`, "low");

        const expected = { model: `${KEPT}/thinking-model`, thinkingLevel: "low" };
        assert.deepEqual(answer, expected);
        assert.deepEqual((await rig.status()).defaultModel, expected);
    });

    it("refuses a model of a provider that is not signed in invalid_input and changes nothing, ac_4", async () => {
        const rig = await start();
        const before = await rig.bytes();

        await assert.rejects(rig.setDefault(`${UNSIGNED}/plain-model`, "off"), { code: "invalid_input" });

        assert.deepEqual(await rig.bytes(), before);
    });

    it("refuses a thinking level the model does not support invalid_input and changes nothing, ac_4", async () => {
        const rig = await start();
        const before = await rig.bytes();

        await assert.rejects(rig.setDefault(`${KEPT}/plain-model`, "high"), { code: "invalid_input" });

        assert.deepEqual(await rig.bytes(), before);
        assert.deepEqual((await rig.status()).defaultModel, { model: `${KEPT}/plain-model`, thinkingLevel: "off" });
    });

    it("refuses an external folder invalid_input and changes nothing", async () => {
        const rig = await start({ isExternal: true });
        const before = await rig.bytes();

        await assert.rejects(rig.setDefault(`${KEPT}/thinking-model`, "low"), { code: "invalid_input" });

        assert.deepEqual(await rig.bytes(), before);
    });
});

/**
 * `bob status` and the default model (S-005 REQ-008, AC-008.2), for The Intern's own pi agent folder and for an
 * external one: while `daemon.status` has `noDefaultModel`, `bob status` prints its message, which names the own
 * folder's sign-in or says the external folder is managed with pi; once the field is null it prints none of it;
 * `--json` prints the answer unchanged. The last test shows the process-level daemon's two switches work together.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type DaemonStatus, PI_DOCUMENTATION_URL } from "../../src/service/status_operation.ts";
import { runBob } from "../support/bob_process.ts";
import { type DaemonProcess, SHORT_READ_PERIOD_MS, startDaemon } from "../support/daemon_process.ts";
import { FAKE_DEVICE_CODE } from "../support/fake_sign_in_provider.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 50;
const TEST_TIMEOUT_MS = scaled(90_000);
const FAKE_DEFAULT = JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" });

type Kind = "own" | "external";

async function startWith(kind: Kind, settings: string, extra: { signInProviders?: boolean } = {}) {
    const env = await createHermeticEnv();
    const folder = kind === "own" ? join(env.stateDir, "pi-agent") : env.piAgentDir;
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, "settings.json"), settings);
    const daemon = startDaemon({
        hermetic: env,
        turnEndRule: false,
        timings: { piAgentReadPeriodMs: SHORT_READ_PERIOD_MS },
        ...(kind === "own" && { ownPiAgentFolder: true }),
        ...extra,
    });
    await daemon.ready;
    return { env, daemon, folder };
}

const statusOf = async (daemon: DaemonProcess): Promise<DaemonStatus> =>
    (await daemon.invoke("daemon.status", {})) as DaemonStatus;

async function untilNoDefaultModelIsNull(daemon: DaemonProcess): Promise<void> {
    await until(
        "the daemon to notice the default model",
        async () => (await statusOf(daemon)).noDefaultModel === null,
        { timeoutMs: WAIT_MS, pollMs: POLL_MS },
    );
}

for (const kind of ["own", "external"] as const) {
    describe(`bob status with no default model in the ${kind} folder`, { timeout: TEST_TIMEOUT_MS }, () => {
        it(`prints the notice for the ${kind} folder and exits 0 (AC-008.2)`, async () => {
            const { env, daemon, folder } = await startWith(kind, "{}");
            const { noDefaultModel } = await statusOf(daemon);
            assert.ok(noDefaultModel);
            assert.equal(noDefaultModel.own, kind === "own");
            assert.equal(noDefaultModel.piAgentDir, folder);

            const result = await runBob(["status"], { runtimeDir: env.runtimeDir, env: env.env });

            assert.equal(result.status, 0, result.stderr);
            assert.ok(result.stdout.includes(noDefaultModel.message), result.stdout);
            if (kind === "own") {
                assert.ok(result.stdout.includes("bob models signin"), result.stdout);
                assert.ok(result.stdout.includes("Models page"), result.stdout);
            } else {
                assert.ok(result.stdout.includes("managed with pi"), result.stdout);
                assert.ok(result.stdout.includes(PI_DOCUMENTATION_URL), result.stdout);
                assert.ok(!result.stdout.includes("bob models signin"), result.stdout);
            }
        });

        it("prints the daemon.status answer unchanged with --json (AC-008.2)", async () => {
            const { env, daemon } = await startWith(kind, "{}");

            const result = await runBob(["status", "--json"], { runtimeDir: env.runtimeDir, env: env.env });

            assert.equal(result.status, 0, result.stderr);
            const printed = JSON.parse(result.stdout) as DaemonStatus;
            assert.deepEqual(printed.noDefaultModel, (await statusOf(daemon)).noDefaultModel);
            assert.notEqual(printed.noDefaultModel, null);
        });

        it("prints no notice once the folder names the fake model, with no restart (AC-008.2)", async () => {
            const { env, daemon, folder } = await startWith(kind, "{}");
            const { noDefaultModel } = await statusOf(daemon);
            assert.ok(noDefaultModel);

            await writeFile(join(folder, "settings.json"), FAKE_DEFAULT);
            await untilNoDefaultModelIsNull(daemon);
            const result = await runBob(["status"], { runtimeDir: env.runtimeDir, env: env.env });

            assert.equal(result.status, 0, result.stderr);
            assert.ok(!result.stdout.includes(noDefaultModel.message), result.stdout);
            assert.ok(!result.stdout.toLowerCase().includes("no default model"), result.stdout);
        });
    });
}

describe("the process-level daemon's sign-in switches", { timeout: TEST_TIMEOUT_MS }, () => {
    it("signs in to the fake device-code provider in the own folder once the code is reported entered", async () => {
        const { daemon, folder } = await startWith("own", "{}", { signInProviders: true });
        const providers = (await daemon.invoke("models.providers.list", {})) as {
            folder: { path: string; own: boolean };
            providers: { id: string }[];
        };
        assert.equal(providers.folder.path, folder);
        assert.equal(providers.folder.own, true);
        const deviceCode = providers.providers.find(({ id }) => id === "fake-device-code");
        assert.ok(deviceCode, "the fake device-code provider is registered");
        type State = { session: string; steps: { kind: string; code?: string }[] };
        const started = (await daemon.invoke("models.signin.start", {
            provider: deviceCode.id,
            method: "oauth",
        })) as State;
        const shown = (await daemon.invoke("models.signin.wait", {
            session: started.session,
            after: 0,
            timeoutMs: WAIT_MS,
        })) as State;
        assert.equal(shown.steps[0]?.code, FAKE_DEVICE_CODE);

        daemon.reportDeviceCodeEntered();

        const next = (await daemon.invoke("models.signin.wait", {
            session: started.session,
            after: 1,
            timeoutMs: WAIT_MS,
        })) as State;
        assert.equal(next.steps[1]?.kind, "select", "the sign-in went on to the default-model prompt");
    });
});

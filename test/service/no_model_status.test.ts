/**
 * `daemon.status` and the default model (S-002 REQ-003, AC-003.3, AC-003.4; ADR-014): the daemon reports
 * `noDefaultModel` while pi agent's settings name no default, and follows `settings.json` in its isolated pi agent
 * folder both ways without a restart. The daemon starts with a short reading period of the folder, and each test waits
 * for the state it expects.
 */
import assert from "node:assert/strict";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { DaemonStatus } from "../../src/service/status_operation.ts";
import { type DaemonProcess, SHORT_READ_PERIOD_MS, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(30_000);
const POLL_MS = 50;
const FAKE_DEFAULT = JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" });

async function startWith(settings: string) {
    const env = await createHermeticEnv();
    await writeFile(join(env.piAgentDir, "settings.json"), settings);
    const daemon = startDaemon({
        hermetic: env,
        turnEndRule: false,
        timings: { piAgentReadPeriodMs: SHORT_READ_PERIOD_MS },
    });
    await daemon.ready;
    return { env, daemon };
}

const statusOf = async (daemon: DaemonProcess): Promise<DaemonStatus> =>
    (await daemon.invoke("daemon.status", {})) as DaemonStatus;

async function untilStatus(daemon: DaemonProcess, what: string, isReached: (status: DaemonStatus) => boolean) {
    await until(`${what}`, async () => isReached(await statusOf(daemon)), { timeoutMs: WAIT_MS, pollMs: POLL_MS });
}

describe("daemon.status noDefaultModel", () => {
    it("names the pi agent folder and how to sign in while the settings name no default model", async () => {
        const { env, daemon } = await startWith("{}");

        const { noDefaultModel } = await statusOf(daemon);

        assert.equal(noDefaultModel?.piAgentDir, env.piAgentDir);
        for (const part of ["no default model", "`pi`", "/login", "/model"]) {
            assert.ok(noDefaultModel?.message.includes(part), `the message includes ${part}`);
        }
    });

    it("is null while the settings name a default model", async () => {
        const { daemon } = await startWith(FAKE_DEFAULT);

        assert.equal((await statusOf(daemon)).noDefaultModel, null);
    });

    it("turns null without a restart when the folder comes to name the fake model, and the folder holds only the test's file", async () => {
        const { env, daemon } = await startWith("{}");
        assert.notEqual((await statusOf(daemon)).noDefaultModel, null);

        await writeFile(join(env.piAgentDir, "settings.json"), FAKE_DEFAULT);
        await untilStatus(daemon, "no default model to clear", (status) => status.noDefaultModel === null);

        assert.deepEqual(await readdir(env.piAgentDir), ["settings.json"]);
    });

    it("reports no default model again when the folder stops naming one", async () => {
        const { env, daemon } = await startWith(FAKE_DEFAULT);
        assert.equal((await statusOf(daemon)).noDefaultModel, null);

        await writeFile(join(env.piAgentDir, "settings.json"), "{}");
        await untilStatus(daemon, "no default model to return", (status) => status.noDefaultModel !== null);

        assert.equal((await statusOf(daemon)).noDefaultModel?.piAgentDir, env.piAgentDir);
    });
});

describe("daemon.status defaultModel", () => {
    it("names the model the settings name, and its thinking level when they name one (AC-003.4)", async () => {
        const { daemon } = await startWith(JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }));
        assert.deepEqual((await statusOf(daemon)).defaultModel, { model: "faux/faux-1" });

        const withLevel = await startWith(
            JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1", defaultThinkingLevel: "high" }),
        );
        assert.deepEqual((await statusOf(withLevel.daemon)).defaultModel, {
            model: "faux/faux-1",
            thinkingLevel: "high",
        });
    });

    it("is null while the settings name none (AC-003.4)", async () => {
        const { daemon } = await startWith("{}");

        assert.equal((await statusOf(daemon)).defaultModel, null);
    });
});

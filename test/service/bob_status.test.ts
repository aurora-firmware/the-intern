import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { whatToDo } from "../../src/models/model_error_text.ts";
import type { DaemonStatus } from "../../src/service/status_operation.ts";
import { runBob } from "../support/bob_process.ts";
import { type DaemonProcess, MODEL_ERROR_MESSAGE, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { waitForJobStatus } from "../support/job_status.ts";
import { createJob, type JobView, jobOf } from "../support/jobs_crash_support.ts";
import { scaled } from "../support/time_scale.ts";

const SETTLE_TIMEOUT_MS = scaled(20_000);

async function readyDaemon(): Promise<{ env: HermeticEnv; daemon: DaemonProcess }> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({ hermetic: env });
    await daemon.ready;
    return { env, daemon };
}

async function finishOneRun(daemon: DaemonProcess): Promise<string> {
    const { conversationId } = (await daemon.invoke("test.createConversation", { key: "one", cwd: "." })) as {
        conversationId: string;
    };
    const { submissionId } = (await daemon.invoke("conversations.submit", {
        conversationId,
        content: "hello",
        requestId: "request-hello",
    })) as { submissionId: string };
    const settled = await daemon.invoke("submissions.wait", { submissionId, timeoutMs: SETTLE_TIMEOUT_MS });
    assert.deepEqual(settled, { state: "done" });
    return conversationId;
}

describe("bob status", () => {
    it("reaches the daemon named by --runtime-dir and exits 0", async () => {
        const { env } = await readyDaemon();

        const result = await runBob(["status"], { runtimeDir: env.runtimeDir, env: env.env });

        assert.equal(result.status, 0, result.stderr);
    });

    it("reaches the daemon named by BOB_RUNTIME_DIR alone", async () => {
        const { env } = await readyDaemon();

        const result = await runBob(["status"], { env: { ...env.env, BOB_RUNTIME_DIR: env.runtimeDir } });

        assert.equal(result.status, 0, result.stderr);
    });

    it("uses the folder --runtime-dir names when BOB_RUNTIME_DIR names another", async () => {
        const { env } = await readyDaemon();

        const result = await runBob(["status"], {
            runtimeDir: env.runtimeDir,
            env: { ...env.env, BOB_RUNTIME_DIR: `${env.root}/elsewhere` },
        });

        assert.equal(result.status, 0, result.stderr);
    });

    it("says it isn't running and exits 3 when no daemon runs in the runtime directory", async () => {
        const env = await createHermeticEnv();

        const result = await runBob(["status"], { runtimeDir: env.runtimeDir, env: env.env });

        assert.equal(result.status, 3);
        assert.equal(result.stdout, "");
        assert.equal(
            result.stderr.trim(),
            `The Intern isn't running here (${env.runtimeDir}/bob.sock); start it with \`bob serve\``,
        );
    });

    it("prints the phase ready and the worker threads in use and waiting", async () => {
        const { env } = await readyDaemon();

        const result = await runBob(["status"], { runtimeDir: env.runtimeDir, env: env.env });

        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /Phase:\s+ready/);
        assert.match(result.stdout, /Worker threads in use:\s+0/);
        assert.match(result.stdout, /Worker threads waiting:\s+0/);
    });

    it("prints exactly the answer of daemon.status with --json", async () => {
        const { env, daemon } = await readyDaemon();

        const result = await runBob(["status", "--json"], { runtimeDir: env.runtimeDir, env: env.env });

        assert.equal(result.status, 0, result.stderr);
        const answer = (await daemon.invoke("daemon.status", {})) as DaemonStatus;
        assert.deepEqual(JSON.parse(result.stdout), answer);
    });
});

describe("bob status with a pi agent error", () => {
    it("prints the error with its jobs and conversations and exits 0, and --json prints the answer, ac_008_3", async () => {
        const env = await createHermeticEnv();
        const daemon = startDaemon({ hermetic: env, script: "model-error" });
        await daemon.ready;
        const job = await createJob(daemon, "look into it");
        await waitForJobStatus(async () => (await jobOf(daemon, job.id)).status, "blocked");
        const { number } = (await jobOf(daemon, job.id)) as { number?: string };
        const desk = (await daemon.invoke("desk.get", {})) as { conversationId: string };
        const status = (await daemon.invoke("daemon.status", {})) as DaemonStatus;

        const text = await runBob(["status"], { runtimeDir: env.runtimeDir, env: env.env });
        const json = await runBob(["status", "--json"], { runtimeDir: env.runtimeDir, env: env.env });

        assert.equal(text.status, 0, text.stderr);
        const lines = text.stdout.trimEnd().split("\n");
        assert.deepEqual(lines.slice(lines.findIndex((line) => line.startsWith("Pi agent error"))), [
            "Pi agent error: faux/faux-1",
            `  Message: ${MODEL_ERROR_MESSAGE}`,
            `  Since: ${status.modelErrors[0]?.since}`,
            `  Affected jobs: ${number}`,
            `  Affected conversations: ${desk.conversationId} (front desk), ${job.leadConversation} (${number}, bob)`,
            `  What to do: ${whatToDo("failed")}`,
        ]);
        assert.equal(json.status, 0, json.stderr);
        assert.equal(status.modelErrors.length, 1);
        assert.deepEqual(JSON.parse(json.stdout), status);
    });
});

describe("bob status with what to do about a pi agent error", () => {
    it("prints the check on the Status page for a failed request, and a known model for an unknown one, req_024", async () => {
        const env = await createHermeticEnv();
        const unknown = { defaultProvider: "faux", defaultModel: "not-there" };
        await writeFile(join(env.piAgentDir, "settings.json"), JSON.stringify(unknown));
        const daemon = startDaemon({ hermetic: env, script: "model-error" });
        await daemon.ready;
        const job = (await daemon.invoke("jobs.create", { text: "look into it", model: "faux/faux-1" })) as JobView;
        await waitForJobStatus(async () => (await jobOf(daemon, job.id)).status, "blocked");

        const result = await runBob(["status"], { runtimeDir: env.runtimeDir, env: env.env });

        assert.equal(result.status, 0, result.stderr);
        const todo = (model: string): string => {
            const lines = result.stdout.split("\n");
            const from = lines.indexOf(`Pi agent error: ${model}`);
            return lines.slice(from).find((line) => line.startsWith("  What to do: ")) ?? "";
        };
        assert.match(todo("faux/faux-1"), /Then check the connection on the Status page\.$/);
        assert.match(todo("faux/not-there"), /: Choose a model The Intern knows .*The error then clears by itself\.$/);
    });
});

describe("bob usage", () => {
    it("prints the finished run's usage per conversation and in total", async () => {
        const { env, daemon } = await readyDaemon();
        const conversationId = await finishOneRun(daemon);
        const total = (await daemon.invoke("usage.get", {})) as { models: Record<string, unknown> };
        const [modelName] = Object.keys(total.models);
        assert.ok(modelName, "the finished run recorded no model usage");

        const result = await runBob(["usage"], { runtimeDir: env.runtimeDir, env: env.env });

        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, new RegExp(`Conversation ${conversationId}\\b`));
        assert.match(result.stdout, /Total/);
        assert.ok(result.stdout.includes(modelName), result.stdout);
    });

    it("prints the total and each conversation's usage.get answer unchanged with --json", async () => {
        const { env, daemon } = await readyDaemon();
        const conversationId = await finishOneRun(daemon);

        const result = await runBob(["usage", "--json"], { runtimeDir: env.runtimeDir, env: env.env });

        assert.equal(result.status, 0, result.stderr);
        const listed = (await daemon.invoke("conversations.list", {})) as { id: string }[];
        assert.ok(
            listed.some((conversation) => conversation.id === conversationId),
            "the finished run's conversation is listed",
        );
        const conversations = Object.fromEntries(
            await Promise.all(
                listed.map(async ({ id }) => [id, await daemon.invoke("usage.get", { conversationId: id })] as const),
            ),
        );
        assert.deepEqual(JSON.parse(result.stdout), { total: await daemon.invoke("usage.get", {}), conversations });
    });
});

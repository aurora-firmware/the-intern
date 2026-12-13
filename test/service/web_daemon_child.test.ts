/**
 * The test daemon child with a network listener (T-209): the start options and the fake model scripts the browser
 * tests drive.
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
    type DaemonProcess,
    freeLoopbackPort,
    type StartDaemonOptions,
    startDaemon,
} from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_BOUND_MS = scaled(30_000);
const TEST_TIMEOUT_MS = scaled(90_000);
const ENTRIES_LIMIT = 200;
const INVOKED_COUNT = 8;
const MARKER_TEXTS = ["which size", "which shape", "which weight", "which place"];
const ONE_MIB = 1024 * 1024;
const FAKE_PROVIDER = "faux";
const FAKE_MODEL = "faux-1";
const LOOPBACK = "127.0.0.1";

type Job = {
    id: string;
    status: string;
    blockedReason?: string;
    leadConversation?: string;
    request: { origin: { kind: string; frontDesk?: string } };
};
type Listing = { id: string; status: string; isLead: boolean; isFrontDesk: boolean };
type Entry = { kind: string; data: unknown };
type NetworkState = { hasStarted: boolean };

async function newEnv(): Promise<HermeticEnv> {
    const env = await createHermeticEnv({ helperRole: true });
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: FAKE_PROVIDER, defaultModel: FAKE_MODEL }),
    );
    return env;
}

async function start(options: Omit<StartDaemonOptions, "hermetic">, env?: HermeticEnv): Promise<DaemonProcess> {
    const daemon = startDaemon({ hermetic: env ?? (await newEnv()), ...options });
    await daemon.ready;
    return daemon;
}

const jobOf = async (daemon: DaemonProcess, job: string) => (await daemon.invoke("jobs.get", { job })) as Job;
const conversationsOf = async (daemon: DaemonProcess, jobId: string) =>
    (await daemon.invoke("conversations.list", { jobId })) as Listing[];

function statusOfUi(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
        get({ host: LOOPBACK, port, path: "/ui/" }, (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
        }).on("error", reject);
    });
}

describe("the network listener options", () => {
    it("answers GET /ui/ on the port networkPort gives", { timeout: TEST_TIMEOUT_MS }, async () => {
        const daemon = await start({ networkListener: true });

        const port = await daemon.networkPort();

        assert.equal(await statusOfUi(port), 200);
    });

    it("listens on fixedPort across a restart", { timeout: TEST_TIMEOUT_MS }, async () => {
        const env = await newEnv();
        const fixedPort = await freeLoopbackPort();
        const first = await start({ networkListener: true, fixedPort }, env);
        assert.equal(await first.networkPort(), fixedPort);
        first.kill9();
        await first.exited;

        const second = await start({ networkListener: true, fixedPort }, env);

        assert.equal(await second.networkPort(), fixedPort);
        assert.equal(await statusOfUi(fixedPort), 200);
        const config = await readFile(join(env.configDir, "config.toml"), "utf8");
        assert.equal(config.match(/\[network\]/g)?.length, 1, "the restart did not repeat the section");
    });

    it("opens no network port without networkListener", { timeout: TEST_TIMEOUT_MS }, async () => {
        const daemon = await start({});

        await assert.rejects(daemon.networkPort(), /no network/i);
    });

    it("opens no port with omitNetworkSection, and the component still runs its start hook", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const daemon = await start({ networkListener: true, omitNetworkSection: true });

        await assert.rejects(daemon.networkPort(), /no network/i);
        const state = (await daemon.invoke("test.networkListener", {})) as NetworkState;
        assert.equal(state.hasStarted, true);
    });
});

describe("the block-with-reason script", () => {
    it("blocks the job with the reason its text names, then holds the lead after an answer until releaseRuns", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const daemon = await start({ script: "block-with-reason" });
        const created = (await daemon.invoke("jobs.create", { text: "which colour" })) as Job;

        await until("the job to be Blocked", async () => (await jobOf(daemon, created.id)).status === "blocked", {
            timeoutMs: WAIT_BOUND_MS,
        });
        assert.ok((await jobOf(daemon, created.id)).blockedReason?.includes("which colour"));
        await daemon.invoke("jobs.resume", { job: created.id, text: "blue" });
        // A lead that is not held goes on through its update and completion, three model calls in a row. The leads of
        // the markers, started one after the other once this one was resumed, block after more calls than that.
        for (const text of MARKER_TEXTS) {
            const marker = (await daemon.invoke("jobs.create", { text })) as Job;
            await until(
                "a marker job to be Blocked",
                async () => (await jobOf(daemon, marker.id)).status === "blocked",
                {
                    timeoutMs: WAIT_BOUND_MS,
                },
            );
        }
        assert.notEqual((await jobOf(daemon, created.id)).status, "done", "the lead is held");
        assert.notEqual((await jobOf(daemon, created.id)).status, "blocked", "the lead did not block again");
        daemon.releaseRuns();

        await until("the job to be Done", async () => (await jobOf(daemon, created.id)).status === "done", {
            timeoutMs: WAIT_BOUND_MS,
        });
    });
});

describe("the invoke-many script", () => {
    it("answers the lead's first turn and holds eight invoked conversations running until releaseRuns", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const daemon = await start({ script: "invoke-many", workerThreads: INVOKED_COUNT + 2 });
        const created = (await daemon.invoke("jobs.create", { text: "fan out" })) as Job;

        const isInvokedRunning = async () =>
            (await conversationsOf(daemon, created.id)).filter(({ isLead, status }) => !isLead && status === "running");
        await until("eight running invoked agents", async () => (await isInvokedRunning()).length === INVOKED_COUNT, {
            timeoutMs: WAIT_BOUND_MS,
        });
        // Agents that were not held would have finished before a second job's lead, started after them, invokes its own.
        const marker = (await daemon.invoke("jobs.create", { text: "fan out again" })) as Job;
        await until(
            "the second job's lead to invoke an agent",
            async () => (await conversationsOf(daemon, marker.id)).some(({ isLead }) => !isLead),
            { timeoutMs: WAIT_BOUND_MS },
        );
        assert.equal((await isInvokedRunning()).length, INVOKED_COUNT, "they stay running");
        daemon.releaseRuns();

        await until("the invoked agents to finish", async () => (await isInvokedRunning()).length === 0, {
            timeoutMs: WAIT_BOUND_MS,
        });
    });
});

describe("the long-output and desk-create-job scripts", () => {
    it("returns a 1 MiB tool result untruncated", { timeout: TEST_TIMEOUT_MS }, async () => {
        const daemon = await start({ script: "long-output" });
        const created = (await daemon.invoke("jobs.create", { text: "make output" })) as Job;
        const leadId = created.leadConversation as string;

        const toolResultLength = async () => {
            const { entries } = (await daemon.invoke("conversations.entries", {
                conversationId: leadId,
                limit: ENTRIES_LIMIT,
            })) as { entries: Entry[] };
            const result = entries.find((entry) => entry.kind === "pi.tool-result");
            const [message] = (result?.data ?? []) as { content: { text: string }[] }[];
            return message?.content.map(({ text }) => text).join("").length ?? 0;
        };
        await until("the tool result in the lead's transcript", async () => (await toolResultLength()) > 0, {
            timeoutMs: WAIT_BOUND_MS,
        });
        assert.equal(await toolResultLength(), ONE_MIB);
    });

    it("makes the front desk create a job with origin front_desk", { timeout: TEST_TIMEOUT_MS }, async () => {
        const daemon = await start({ script: "desk-create-job" });
        const desk = (await daemon.invoke("desk.get", {})) as { conversationId: string };

        await daemon.invoke("conversations.submit", {
            conversationId: desk.conversationId,
            content: "create job paint the fence",
            requestId: "web-daemon-child-1",
        });

        const listed = async () => (await daemon.invoke("jobs.list", {})) as { jobs: Job[] };
        await until("the front desk's job", async () => (await listed()).jobs.length === 1, {
            timeoutMs: WAIT_BOUND_MS,
        });
        const [job] = (await listed()).jobs;
        assert.equal(job?.request.origin.frontDesk, desk.conversationId, "the front desk is in the origin details");
    });
});

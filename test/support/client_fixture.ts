/**
 * What the client service tests share: a real daemon with both listeners over a fake model, a client over each
 * listener, and the waiting helpers. What a fixture starts is undone when the test that started it ends.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { type Client, createClient } from "../../src/client/client.ts";
import { nodeTransport } from "../../src/client/node_transport.ts";
import type { RunningDaemon } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createLocalSocketComponent } from "../../src/listeners/local_socket.ts";
import { createNetworkListenerComponent } from "../../src/listeners/network_listener.ts";
import { networkSection } from "../../src/listeners/network_section.ts";
import { localSocketPath } from "../../src/listeners/socket_path.ts";
import type { Caller } from "../../src/service/operations.ts";
import { createFakeModel, type FakeTranscript } from "./fake_model.ts";
import { createHermeticEnv } from "./hermetic_env.ts";
import { runTestDaemon } from "./in_process_daemon.ts";
import { scaled } from "./time_scale.ts";

const WAIT_TIMEOUT_MS = scaled(20_000);
const POLL_INTERVAL_MS = 10;
export const TEST_TIMEOUT_MS = scaled(90_000);
const LOOPBACK = "127.0.0.1";
const IN_PROCESS: Caller = { actor: { kind: "team_member" } };
const quietLogger = createLogger({ stream: { write: () => true } });
export const LISTENERS = ["local socket", "network listener"] as const;

export type Listener = (typeof LISTENERS)[number];

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
    const deadline = Date.now() + WAIT_TIMEOUT_MS;
    while (!(await condition())) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await sleep(POLL_INTERVAL_MS);
    }
}

export type Fixture = {
    daemon: RunningDaemon;
    invoke(name: string, input: unknown): Promise<unknown>;
    /** The socket path or base URL the client over the listener calls. */
    targetOf(listener: Listener): string;
    clientOver(listener: Listener): Client;
};

export async function startFixture(delayMs: (transcript: FakeTranscript) => number = () => 0): Promise<Fixture> {
    const env = await createHermeticEnv();
    const fake = createFakeModel(() => "ok", { delayMs });
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: fake.getModel().id }),
    );
    await writeFile(join(env.configDir, "config.toml"), `[network]\naddress = "${LOOPBACK}"\nport = 8080\n`);
    const agents = await createAgentsComponent({ logger: quietLogger });
    const jobs = await createJobsComponent({ agents, logger: quietLogger, turnEndRule: false });
    const network = createNetworkListenerComponent({ freePort: true });
    const daemon = runTestDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: quietLogger,
        sections: [...agents.sections, networkSection],
        components: [agents.component, jobs.component, createLocalSocketComponent(), network],
        operations: [...agents.operations, ...jobs.operations],
        prepareModels: (runtime) => {
            const implementation = getApiProvider(fake.api);
            assert.ok(implementation, "the fake model's api is registered");
            runtime.models.registerNativeProvider(
                createProvider({
                    id: provider,
                    auth: { apiKey: { name: "Fake", resolve: async () => ({ auth: {} }) } },
                    models: fake.models,
                    api: { stream: implementation.stream, streamSimple: implementation.streamSimple },
                }),
            );
            return runtime.models;
        },
    });
    await until(() => daemon.phase() === "ready", "the daemon to be ready");

    function targetOf(listener: Listener): string {
        if (listener === "local socket") return localSocketPath(env.runtimeDir);
        const address = network.address();
        assert.ok(address, "the network listener is running");
        return `http://${address.host}:${address.port}`;
    }

    function clientOver(listener: Listener): Client {
        const target = targetOf(listener);
        return createClient(nodeTransport(listener === "local socket" ? { socketPath: target } : { baseUrl: target }));
    }

    return {
        daemon,
        invoke: (name, input) => daemon.catalogue.invoke(name, input, IN_PROCESS),
        targetOf,
        clientOver,
    };
}

/** Reads the subscription to its end, after the daemon has been told to stop. */
export async function readUntilEnd(feed: AsyncGenerator<unknown, { end: string }>) {
    const items: unknown[] = [];
    for (;;) {
        const read = await feed.next();
        if (read.done) return { items, end: read.value };
        items.push(read.value);
    }
}

/** A job's lead conversation, once it is idle. */
export async function idleConversation(fixture: Fixture, listener: Listener, text: string): Promise<string> {
    const created = (await fixture.clientOver(listener).invoke("jobs.create", { text })) as {
        leadConversation: string;
    };
    const conversationId = created.leadConversation;
    const isIdle = async () =>
        ((await fixture.invoke("conversations.get", { conversationId })) as { status: string }).status === "idle";
    await until(isIdle, `conversation ${conversationId} to be idle`);
    return conversationId;
}

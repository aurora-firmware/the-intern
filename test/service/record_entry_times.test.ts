/**
 * The time on the entries the host writes for a seat change and for the no-default-model notice (S-006 REQ-005,
 * AC-005.5; ADR-015 decision 2): each entry's data carries `at`, from the clock the Harness runs on, between readings
 * taken just before and just after the action that caused it.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { type FauxProviderRegistration, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { type DaemonComponent, type RunningDaemon, runDaemon, type ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { submitInput, waitForSubmission } from "../../src/host/conversation_control.ts";
import type { HarnessHost, HostEntry } from "../../src/host/harness_host.ts";
import { NOTICE_KIND } from "../../src/host/model_wait.ts";
import { startReportDelivery } from "../../src/host/reports.ts";
import { createSeatedConversation, SEAT_RECORD_KIND } from "../../src/host/seating.ts";
import type { Caller } from "../../src/service/operations.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(20_000);
const POLL_MS = 10;
const quietLogger = createLogger({ stream: { write: () => true } });
const caller: Caller = { actor: { kind: "team_member", wayIn: "cli" } };

const envs: HermeticEnv[] = [];
const daemons: RunningDaemon[] = [];
const fakes: FauxProviderRegistration[] = [];
const deliveries: { stop(): void }[] = [];

afterEach(async () => {
    for (const delivery of deliveries.splice(0)) delivery.stop();
    for (const daemon of daemons.splice(0)) await daemon.stop();
    for (const fake of fakes.splice(0)) fake.unregister();
    for (const env of envs.splice(0)) await env.dispose();
});

type Started = {
    ctx: ServiceContext;
    invoke(name: string, input: unknown): Promise<unknown>;
    /** Seats a conversation on `role`; `withoutModel` leaves the seat with no model. */
    seatConversation(role: string, withoutModel?: boolean): Promise<string>;
};

async function start(): Promise<Started> {
    const env = await createHermeticEnv();
    envs.push(env);
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    fakes.push(fake);
    const answer = async () => {
        fake.appendResponses([answer]);
        return fauxAssistantMessage("done");
    };
    fake.setResponses([answer]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    const agents = await createAgentsComponent({ logger: quietLogger });
    let captured: ServiceContext | undefined;
    const probe: DaemonComponent = {
        name: "probe",
        start: async (ctx) => {
            captured = ctx;
        },
    };
    const daemon = runDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: quietLogger,
        sections: agents.sections,
        components: [agents.component, probe],
        operations: agents.operations,
        prepareModels: (runtime) => {
            const implementation = getApiProvider(fake.api);
            if (!implementation) throw new Error("the fake model's api is not registered");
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
    daemons.push(daemon);
    const deadline = Date.now() + WAIT_MS;
    while (daemon.phase() !== "ready") {
        if (Date.now() > deadline) throw new Error("the daemon did not become ready");
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    const ctx = captured as ServiceContext;
    deliveries.push(await startReportDelivery(ctx.host, { logger: quietLogger }));
    return {
        ctx,
        invoke: (name, input) => daemon.catalogue.invoke(name, input, caller),
        async seatConversation(role, withoutModel = false) {
            const catalogSeat = agents.runtime().catalog.seatFor(role);
            const seat = withoutModel ? { ...catalogSeat, model: null } : catalogSeat;
            const { conversationId } = await createSeatedConversation(ctx.host, {
                scope: "test",
                key: `conversation-${role}-${withoutModel}`,
                job: { jobId: "job-1", isLead: true, origin: { kind: "request", wayIn: "cli" }, depth: 0 },
                seat,
                actor: { kind: "team_member", wayIn: "cli" },
            });
            return conversationId;
        },
    };
}

async function entriesOfKind(host: HarnessHost, conversationId: string, kind: string): Promise<HostEntry[]> {
    return (await host.readEntries(conversationId, { limit: 100 })).entries.filter((entry) => entry.kind === kind);
}

function assertBetween(data: unknown, before: number, after: number): void {
    const { at } = data as { at?: unknown };
    assert.equal(typeof at, "number", "the entry's data carries the time it was written");
    assert.ok((at as number) >= before && (at as number) <= after, `at ${String(at)} is within ${before}..${after}`);
}

describe("the time on a seat change and on the no-model notice", () => {
    it("writes the seat entry of a seat change with the time of the change", async () => {
        const started = await start();
        const conversationId = await started.seatConversation("gp");
        const before = Date.now();
        await started.invoke("conversations.seat", { conversationId, role: "bob" });
        const after = Date.now();

        const records = await entriesOfKind(started.ctx.host, conversationId, SEAT_RECORD_KIND);
        assert.equal(records.length, 2);
        assertBetween(records[1]?.data, before, after);
    });

    it("writes the notice entry with the time of the input that caused it", async () => {
        const started = await start();
        const conversationId = await started.seatConversation("gp", true);
        const before = Date.now();
        const { submissionId } = await submitInput(started.ctx.host, conversationId, {
            content: "hello",
            requestId: "request-1",
            busyMode: "reject",
        });
        await waitForSubmission(started.ctx.host, submissionId, WAIT_MS);
        const deadline = Date.now() + WAIT_MS;
        while ((await entriesOfKind(started.ctx.host, conversationId, NOTICE_KIND)).length === 0) {
            if (Date.now() > deadline) assert.fail("timed out waiting for the notice");
            await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
        const after = Date.now();

        const [notice] = await entriesOfKind(started.ctx.host, conversationId, NOTICE_KIND);
        assertBetween(notice?.data, before, after);
    });
});

/**
 * A turn-end hook that holds an In progress job (S-004 REQ-008, CR-011): a line from a hook blocks the job held at its
 * lead's turn end and at the startup check, with no reminder; hooks that answer nothing leave the rule as it was. The
 * hook comes from a test component, on the fake model.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { DaemonComponent, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { STEER_RECORD_KIND } from "../../src/host/steering.ts";
import type { Job } from "../../src/jobs/job_store.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { REMINDER_TEXT } from "../../src/jobs/turn_end_rule.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon, stopTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { DAEMON, webCaller } from "../support/turn_end_fixture.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const LINE = "the mail the job owes is held";
// biome-ignore lint/suspicious/noThenProperty: `then` is the field name the specification gives the hold
const HELD = { line: LINE, then: "resume" };
const BLOCKED_BY_RULE = "the lead stopped without completing or blocking";

type Answer = (job: Job) => { line: string } | undefined;

/** A fake model that answers each lead run by setting a definition of done, then with plain text. */
function fakeModel(env: HermeticEnv) {
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    const counter = { requests: 0 };
    const respond: FauxResponseFactory = async (context) => {
        fake.appendResponses([respond]);
        counter.requests += 1;
        const isFirstReply = context.messages.filter((message) => message.role === "assistant").length === 0;
        if (!isFirstReply) return fauxAssistantMessage("finished");
        return fauxAssistantMessage(
            [fauxToolCall("update_job", { definitionOfDone: "the report is filed" } as never)],
            { stopReason: "toolUse" },
        );
    };
    fake.setResponses([respond]);
    const provider = fake.getModel().provider;
    return {
        counter,
        fake,
        provider,
        write: () =>
            writeFile(
                join(env.piAgentDir, "settings.json"),
                JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
            ),
    };
}

/** A daemon on the environment's directories, with a test component that registers the hook at step 5. */
async function launch(
    env: HermeticEnv,
    model: ReturnType<typeof fakeModel>,
    options: { turnEndRule: boolean; hook?: Answer },
) {
    const lines: string[] = [];
    const logger = createLogger({
        stream: {
            write: (chunk) => {
                lines.push(String(chunk));
                return true;
            },
        },
    });
    const agents = await createAgentsComponent({ logger });
    const jobs = await createJobsComponent({ agents, logger, turnEndRule: options.turnEndRule });
    const asked: string[] = [];
    let captured: ServiceContext | undefined;
    const holdingComponent: DaemonComponent = {
        name: "holding",
        checkModels: async (ctx) => {
            captured = ctx;
            const { hook } = options;
            if (hook === undefined) return;
            ctx.jobs.onTurnEnd(async (job) => {
                asked.push(job.id);
                return hook(job);
            });
        },
    };
    const daemon = runTestDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger,
        sections: agents.sections,
        components: [agents.component, jobs.component, holdingComponent],
        operations: [...agents.operations, ...jobs.operations],
        prepareModels: (runtime) => {
            const implementation = getApiProvider(model.fake.api);
            if (!implementation) throw new Error("the fake model's api is not registered");
            runtime.models.registerNativeProvider(
                createProvider({
                    id: model.provider,
                    auth: { apiKey: { name: "Fake", resolve: async () => ({ auth: {} }) } },
                    models: model.fake.models,
                    api: { stream: implementation.stream, streamSimple: implementation.streamSimple },
                }),
            );
            return runtime.models;
        },
    });
    await until("the daemon to become ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });
    const ctx = captured as ServiceContext;
    return {
        daemon,
        ctx,
        asked,
        lines,
        createJob: async (text: string) =>
            (await daemon.catalogue.invoke("jobs.create", { text }, webCaller)) as {
                id: string;
                leadConversation: string;
            },
        isIdle: async (id: string) => (await ctx.host.conversationInfo(id))?.busy === false,
        waitForBlock: (jobId: string) =>
            until("the job to block", async () => (await ctx.jobStore.getJob(jobId)).status === "blocked", {
                timeoutMs: WAIT_MS,
            }),
        steersOf: async (leadId: string) =>
            (await ctx.host.readEntries(leadId, { limit: 200 })).entries.filter(
                (entry) => entry.kind === STEER_RECORD_KIND,
            ),
        blockAuthors: async (jobId: string) =>
            (await ctx.jobStore.listHistory(jobId, { limit: 100 })).entries
                .filter((entry) => entry.field === "status" && entry.new === "blocked")
                .map((entry) => entry.author),
    };
}

describe("the turn-end hook that holds a job", () => {
    it("blocks the job held with the hook's line and sends no reminder (AC-1)", async () => {
        const env = await createHermeticEnv();
        const model = fakeModel(env);
        await model.write();
        const started = await launch(env, model, { turnEndRule: true, hook: () => ({ line: LINE }) });

        const job = await started.createJob("held job");
        await started.waitForBlock(job.id);
        // The rule checks one turn end at a time: once a later job has blocked, the first job's check has ended.
        await started.waitForBlock((await started.createJob("marker job")).id);

        const stored = await started.ctx.jobStore.getJob(job.id);
        assert.equal(stored.blockedReason, LINE);
        assert.deepEqual(stored.hold, HELD);
        assert.deepEqual(await started.blockAuthors(job.id), [DAEMON]);
        assert.deepEqual(
            started.asked.filter((id) => id === job.id),
            [job.id],
        );
        assert.deepEqual(await started.steersOf(job.leadConversation), []);
        // Submitting a reminder to the lead of a held job is refused, which the rule logs as a failed check.
        assert.deepEqual(
            started.lines.filter((line) => line.includes("turn-end check failed")),
            [],
        );
    });

    it("blocks an In progress job held at startup, before any reminder (AC-2)", async () => {
        const env = await createHermeticEnv();
        const model = fakeModel(env);
        await model.write();
        const first = await launch(env, model, { turnEndRule: false });
        const job = await first.createJob("job at restart");
        await until(
            "the lead's turn to end",
            async () => model.counter.requests >= 2 && (await first.isIdle(job.leadConversation)),
            { timeoutMs: WAIT_MS },
        );
        assert.equal((await first.ctx.jobStore.getJob(job.id)).status, "in_progress");
        await stopTestDaemon(first.daemon);

        const second = await launch(env, model, { turnEndRule: true, hook: () => ({ line: LINE }) });

        const stored = await second.ctx.jobStore.getJob(job.id);
        assert.equal(stored.status, "blocked");
        assert.equal(stored.blockedReason, LINE);
        assert.deepEqual(stored.hold, HELD);
        assert.deepEqual(await second.blockAuthors(job.id), [DAEMON]);
        assert.deepEqual(await second.steersOf(job.leadConversation), []);
    });

    it("applies the reminder rule as before when every hook answers nothing (AC-3)", async () => {
        const env = await createHermeticEnv();
        const model = fakeModel(env);
        await model.write();
        const started = await launch(env, model, { turnEndRule: true, hook: () => undefined });

        const job = await started.createJob("unheld job");
        await started.waitForBlock(job.id);

        const stored = await started.ctx.jobStore.getJob(job.id);
        assert.equal(stored.blockedReason, BLOCKED_BY_RULE);
        assert.equal(stored.hold, undefined);
        const reminders = (await started.steersOf(job.leadConversation)).filter(
            (entry) => (entry.data as { content: string }).content === REMINDER_TEXT,
        );
        assert.equal(reminders.length, 1);
        assert.equal(started.asked.length, 2, "the hook is asked at each turn end, the reminded one too");
    });
});

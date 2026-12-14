// biome-ignore-all lint/suspicious/noThenProperty: `then` is the field name S-004 gives the job's hold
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
import { readConversationMeta } from "../../src/host/seating.ts";
import type { JobAuthor } from "../../src/jobs/job_model.ts";
import { createJobsComponent, type WritePoint } from "../../src/jobs/jobs_component.ts";
import type { Caller } from "../../src/service/operations.ts";
import { ServiceError } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const LINE = "The mail account was removed: name another one.";
const webCaller: Caller = { actor: { kind: "team_member", wayIn: "web interface" } };
const teamMember: JobAuthor = { kind: "team_member", wayIn: "web interface" };
const DONE_WHEN = "the work is done";

type Call = { name: string; arguments: Record<string, unknown> };
/** One model reply of a scripted lead: tool calls of one round, or a hold that ends in a plain reply. */
type Step = { calls: Call[] } | { hold: Promise<unknown>; onEntered?: () => void };
type CreatedJob = { id: string; number: string; leadConversation: string };

const call = (name: string, args: Record<string, unknown>): Step => ({ calls: [{ name, arguments: args }] });
const complete = (answer = "The work is done."): Step => call("complete_job", { answer, justification: "all done" });
const defineDone = call("update_job", { definitionOfDone: DONE_WHEN });

function deferred() {
    let release = (): void => {};
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { promise, release };
}

const textOf = (content: unknown): string =>
    typeof content === "string"
        ? content
        : (content as { type: string; text?: string }[]).map((block) => block.text ?? "").join("");

/**
 * A daemon whose conversations follow scripts, one step per model reply, keyed by their first user message. A test
 * component registers a status-change hook that holds every complete with the line, as the mail component does for a
 * removed account.
 */
async function start(scripts: Record<string, Step[]>) {
    const quietLogger = createLogger({ stream: { write: () => true } });
    const env = await createHermeticEnv({ helperRole: true });
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    const results: Record<string, { text: string; isError: boolean }[]> = {};
    const replies: Record<string, number> = {};
    const respond: FauxResponseFactory = async (context, streamOptions) => {
        fake.appendResponses([respond]);
        const first = context.messages.find((message) => message.role === "user");
        const text = first === undefined ? "" : textOf(first.content);
        const key = Object.keys(scripts).find((candidate) => text.includes(candidate));
        if (key === undefined) return fauxAssistantMessage("done");
        results[key] = context.messages.flatMap((message) =>
            message.role === "toolResult" ? [{ text: textOf(message.content), isError: message.isError }] : [],
        );
        replies[key] = (replies[key] ?? 0) + 1;
        const step = (scripts[key] as Step[])[context.messages.filter((m) => m.role === "assistant").length];
        if (step === undefined) return fauxAssistantMessage("finished");
        if ("hold" in step) {
            step.onEntered?.();
            // An abort ends the held request, as it ends a real one.
            const signal = streamOptions?.signal;
            const isAborted = new Promise<void>((resolve) => {
                if (signal?.aborted) resolve();
                signal?.addEventListener("abort", () => resolve());
            });
            await Promise.race([step.hold, isAborted]);
            return fauxAssistantMessage("done");
        }
        return fauxAssistantMessage(
            step.calls.map((c) => fauxToolCall(c.name, c.arguments as never)),
            { stopReason: "toolUse" },
        );
    };
    fake.setResponses([respond]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    const agents = await createAgentsComponent({ logger: quietLogger });
    const points: WritePoint[] = [];
    const seenAtBlocked: { status: string; parked: unknown }[] = [];
    let captured: ServiceContext | undefined;
    const jobs = await createJobsComponent({
        agents,
        logger: quietLogger,
        turnEndRule: false,
        afterWrite: async (point, jobId) => {
            points.push(point);
            if (point !== "job-blocked" || captured === undefined) return;
            const job = await captured.jobStore.getJob(jobId);
            const lead = await captured.host.listConversations();
            const metas = await Promise.all(lead.map(({ id }) => readConversationMeta(captured?.host as never, id)));
            seenAtBlocked.push({
                status: job.status,
                parked: metas.find((meta) => meta?.jobId === jobId && meta.isLead)?.parked,
            });
        },
    });
    const holdingComponent: DaemonComponent = {
        name: "holding",
        start: async (ctx) => {
            captured = ctx;
            ctx.jobStore.onStatusChange(async (change) =>
                change.action === "complete" ? { hold: { line: LINE } } : undefined,
            );
        },
    };
    const daemon = runTestDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: quietLogger,
        sections: agents.sections,
        components: [agents.component, jobs.component, holdingComponent],
        operations: [...agents.operations, ...jobs.operations],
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
    await until("the daemon to become ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });
    const ctx = captured as ServiceContext;
    return {
        ctx,
        results,
        replies,
        points,
        seenAtBlocked,
        invoke: (name: string, input: unknown) => daemon.catalogue.invoke(name, input, webCaller),
        createJob: async (text: string): Promise<CreatedJob> =>
            (await daemon.catalogue.invoke("jobs.create", { text }, webCaller)) as CreatedJob,
        isIdle: async (id: string) => (await ctx.host.conversationInfo(id))?.busy === false,
        leadMeta: (job: CreatedJob) => readConversationMeta(ctx.host, job.leadConversation),
        statusOf: async (jobId: string) => (await ctx.jobStore.getJob(jobId)).status,
    };
}

const invokeSteerable = (jobPrompt: string): Step =>
    call("invoke", { agents: [{ role: "helper", contextMode: "clean", jobPrompt }], then: "steerable" });

const refusedWith = async (action: Promise<unknown>): Promise<ServiceError> => {
    try {
        await action;
    } catch (error) {
        assert.ok(error instanceof ServiceError, `expected ServiceError, got ${String(error)}`);
        return error;
    }
    throw new Error("expected the call to be refused");
};

describe("a held completion", () => {
    it("blocks the job in place of Done when the lead completes, and parks the lead, ac_1", async () => {
        const started = await start({ "complete held": [defineDone, complete()] });
        const job = await started.createJob("complete held");
        await until("the job to be Blocked", async () => (await started.statusOf(job.id)) === "blocked", {
            timeoutMs: WAIT_MS,
        });

        const stored = await started.ctx.jobStore.getJob(job.id);
        assert.equal(stored.blockedReason, LINE);
        assert.deepEqual(stored.hold, { line: LINE, then: "complete" });
        assert.equal("answer" in stored, false);
        assert.equal(stored.resolution, undefined);
        const history = (await started.ctx.jobStore.listHistory(job.id, { limit: 100 })).entries;
        const blockedEntries = history.filter(
            (entry) => entry.field === "blockedReason" || (entry.field === "status" && entry.new === "blocked"),
        );
        assert.equal(blockedEntries.length, 2);
        for (const entry of blockedEntries) assert.deepEqual(entry.author, { kind: "daemon" });
        await until("the lead's run to end", () => started.isIdle(job.leadConversation), { timeoutMs: WAIT_MS });
        assert.equal(started.replies["complete held"], 2);
        assert.deepEqual((await started.leadMeta(job))?.parked, { waitingFor: "answer", continueOn: "each" });
        assert.deepEqual(started.seenAtBlocked, [{ status: "blocked", parked: null }]);
        assert.equal(started.points.includes("job-completed"), false);
    });

    it("keeps the completion in the hold and the answer text and file positions in the store, ac_1", async () => {
        const started = await start({});
        const job = await started.createJob("quiet");
        await until("the job to be In progress", async () => (await started.statusOf(job.id)) === "in_progress", {
            timeoutMs: WAIT_MS,
        });
        await started.ctx.jobStore.updateFields(job.id, { definitionOfDone: DONE_WHEN }, teamMember);
        const fileId = await started.ctx.jobStore.stageAnswerFile(job.id, "report.txt");
        await started.ctx.jobStore.appendAnswerChunk(fileId, new TextEncoder().encode("kept"));

        const held = await started.ctx.jobStore.applyAction(
            job.id,
            "complete",
            { justification: "all done", answer: { text: "The work is done.", stagedFiles: [fileId] } },
            teamMember,
        );

        assert.equal(held.status, "blocked");
        assert.deepEqual(held.hold, { line: LINE, then: "complete" });
        const row = await started.ctx.jobStore.transaction(async (tx) => ({
            file: await tx.get<{ position: number | null }>(
                "SELECT position FROM intern_answer_files WHERE id = ?",
                fileId,
            ),
            hold: await tx.get<{ hold: string; answer_text: string }>(
                "SELECT hold, answer_text FROM intern_jobs WHERE id = ?",
                job.id,
            ),
        }));
        assert.equal(row.file?.position, 1);
        assert.equal(row.hold?.answer_text, "The work is done.");
        assert.deepEqual(JSON.parse(row.hold?.hold ?? "null").completion, {
            justification: "all done",
            author: teamMember,
        });
    });

    it("blocks the job when a team member completes, parks the lead and aborts its run with no stop mark, ac_2", async () => {
        const gate = deferred();
        let isRunning = false;
        const started = await start({
            "lead running": [defineDone, { hold: gate.promise, onEntered: () => (isRunning = true) }],
        });
        const job = await started.createJob("lead running");
        await until("the lead to run", () => isRunning, { timeoutMs: WAIT_MS });

        const held = (await started.invoke("jobs.complete", {
            job: job.id,
            justification: "all done",
            answer: "The work is done.",
        })) as { status: string; blockedReason: string };

        assert.equal(held.status, "blocked");
        assert.equal(held.blockedReason, LINE);
        await until("the lead's run to end", () => started.isIdle(job.leadConversation), { timeoutMs: WAIT_MS });
        const meta = await started.leadMeta(job);
        assert.deepEqual(meta?.parked, { waitingFor: "answer", continueOn: "each" });
        assert.equal(meta?.stopped, undefined);
        assert.equal((await started.ctx.jobStore.getJob(job.id)).blockedReason, LINE);
        assert.equal(await started.statusOf(job.id), "blocked");
        gate.release();
    });

    it("gives the lead's complete tool an error result naming the running invocation and leaves the job In progress, ac_3", async () => {
        const gate = deferred();
        let isRunning = false;
        const started = await start({
            "lead with worker": [defineDone, invokeSteerable("worker task"), complete()],
            "worker task": [{ hold: gate.promise, onEntered: () => (isRunning = true) }],
        });
        const job = await started.createJob("lead with worker");
        await until("the invoked agent to run", () => isRunning, { timeoutMs: WAIT_MS });
        await until("the lead to see the result of its complete", () => started.replies["lead with worker"] === 4, {
            timeoutMs: WAIT_MS,
        });

        const results = started.results["lead with worker"] ?? [];
        const invoked = /Invoked conversations: ([^.\s]+)\./.exec(results[1]?.text ?? "")?.[1];
        assert.ok(invoked);
        assert.equal(results[2]?.isError, true);
        assert.ok(results[2]?.text.includes(invoked), results[2]?.text);
        assert.equal(await started.statusOf(job.id), "in_progress");
        gate.release();
    });

    it("refuses a team member's jobs.complete invalid_input while an invoked agent runs, ac_3", async () => {
        const gate = deferred();
        let isRunning = false;
        const started = await start({
            "lead with worker": [defineDone, invokeSteerable("worker task")],
            "worker task": [{ hold: gate.promise, onEntered: () => (isRunning = true) }],
        });
        const job = await started.createJob("lead with worker");
        await until("the invoked agent to run", () => isRunning, { timeoutMs: WAIT_MS });

        const refused = await refusedWith(
            started.invoke("jobs.complete", { job: job.id, justification: "all done", answer: "The work is done." }),
        );

        assert.equal(refused.code, "invalid_input");
        assert.equal(await started.statusOf(job.id), "in_progress");
        gate.release();
    });

    it("returns no answer from jobs.get and refuses jobs.answer.read not_found while it waits, ac_4", async () => {
        const started = await start({});
        const job = await started.createJob("quiet");
        await until("the job to be In progress", async () => (await started.statusOf(job.id)) === "in_progress", {
            timeoutMs: WAIT_MS,
        });
        await started.ctx.jobStore.updateFields(job.id, { definitionOfDone: DONE_WHEN }, teamMember);
        const fileId = await started.ctx.jobStore.stageAnswerFile(job.id, "report.txt");
        await started.ctx.jobStore.appendAnswerChunk(fileId, new TextEncoder().encode("kept"));
        await started.ctx.jobStore.applyAction(
            job.id,
            "complete",
            { justification: "all done", answer: { text: "The work is done.", stagedFiles: [fileId] } },
            teamMember,
        );

        const detail = (await started.invoke("jobs.get", { job: job.id })) as Record<string, unknown>;
        const refused = await refusedWith(started.invoke("jobs.answer.read", { job: job.id, file: 1 }));

        assert.equal(detail.status, "blocked");
        assert.equal("answer" in detail, false);
        assert.equal(refused.code, "not_found");
    });
});

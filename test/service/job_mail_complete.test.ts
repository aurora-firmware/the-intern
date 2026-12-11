/**
 * The `mailText` of `jobs.complete` (S-004 Interfaces, S-009 REQ-015): a team member's completion of a marked email
 * job, with a stub mail policy that owes the reply the text gives, or answers `not_sent` for none.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import type { DaemonComponent, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { startJob } from "../../src/jobs/job_actions.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { type MailDecision, type MailPolicy, registerMailPolicy } from "../../src/mail/mail_policy.ts";
import { emailJobFields, readMail } from "../../src/mail/mail_store.ts";
import { createJob, type JobView } from "../../src/service/job_operations.ts";
import type { Caller } from "../../src/service/operations.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const quietLogger = createLogger({ stream: { write: () => true } });
const cliCaller: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
const OBSERVED = { account: "work", messageId: "<m1@example.test>", sender: "ann@example.test" };
const emailCaller: Caller = { actor: { kind: "team_member", wayIn: "email", observed: OBSERVED } };

type Asked = { action: "complete"; mailText: string | undefined };

// Owes a result reply holding the text the completion gave, and answers `not_sent` for a completion without one.
function stubPolicy(asked: Asked[], jobKey: () => string): MailPolicy {
    return {
        forBlock: async (): Promise<MailDecision> => ({ kind: "none" }),
        forComplete: async ({ mailText }): Promise<MailDecision> => {
            asked.push({ action: "complete", mailText });
            if (mailText === undefined) return { kind: "not_sent" };
            return {
                kind: "owe",
                row: {
                    key: jobKey(),
                    account: "work",
                    kind: "result",
                    recipients: [OBSERVED.sender],
                    subject: "Re: Please look at this",
                    mailText,
                    inReplyTo: OBSERVED.messageId,
                    references: OBSERVED.messageId,
                },
            };
        },
        emailDetails: async () => undefined,
        committed: () => {},
    };
}

async function start() {
    const env = await createHermeticEnv();
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    fake.setResponses([async () => fauxAssistantMessage("done")]);
    deferCleanup(() => fake.unregister());
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    const agents = await createAgentsComponent({ logger: quietLogger });
    const jobs = await createJobsComponent({ agents, logger: quietLogger, turnEndRule: false });
    let captured: ServiceContext | undefined;
    const probe: DaemonComponent = {
        name: "probe",
        start: async (ctx) => {
            captured = ctx;
        },
    };
    const daemon = runTestDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: quietLogger,
        sections: agents.sections,
        components: [agents.component, jobs.component, ...COMPONENT_SCHEMAS, probe],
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
    const asked: Asked[] = [];
    let key = "";
    registerMailPolicy(
        ctx.jobStore,
        stubPolicy(asked, () => key),
    );
    return {
        ctx,
        asked,
        invoke: (name: string, input: unknown) => daemon.catalogue.invoke(name, input, cliCaller),
        // A started email job with the request mark and a definition of done.
        async markedEmailJob(id: string): Promise<JobView> {
            const request = {
                text: "Please look at this",
                idempotencyKey: `mail:${id}`,
                ...emailJobFields({ account: "work", savedId: id, messageId: OBSERVED.messageId }),
            };
            const job = await createJob(ctx, jobs.options, request, emailCaller);
            await ctx.jobStore.updateFields(job.id, { definitionOfDone: "answered" }, { kind: "daemon" });
            await ctx.jobStore.setRequestMark(job.id, true, { kind: "team_member", wayIn: "command line" });
            await startJob({ ctx, options: jobs.options }, job.id);
            key = `result:${job.id}`;
            return job;
        },
    };
}

const mailEntries = async (ctx: ServiceContext, jobId: string) =>
    (await ctx.jobStore.listHistory(jobId, {})).entries.filter((entry) => entry.field === "mail");

describe("jobs.complete with an answer", () => {
    it("passes the mail text to the completion, and the owed reply holds it", async () => {
        const started = await start();
        const job = await started.markedEmailJob("saved-1");

        await started.invoke("jobs.complete", { job: job.id, justification: "done", answer: "It is done." });

        assert.deepEqual(started.asked, [{ action: "complete", mailText: "It is done." }]);
        assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "done");
        const row = await readMail(started.ctx.jobStore, (tx) => tx.outboxByKey(`result:${job.id}`));
        assert.equal(row?.mailText, "It is done.");
        assert.equal(row?.state, "owed");
    });

    it("refuses a mail text that is not a string as invalid_input and leaves the job unchanged", async () => {
        const started = await start();
        const job = await started.markedEmailJob("saved-2");
        const before = (await started.ctx.jobStore.listHistory(job.id, {})).entries.length;

        await assert.rejects(
            started.invoke("jobs.complete", { job: job.id, justification: "done", answer: 7 }),
            (error: { code: string }) => error.code === "invalid_input",
        );

        assert.deepEqual(started.asked, []);
        assert.notEqual((await started.ctx.jobStore.getJob(job.id)).status, "done");
        assert.equal((await started.ctx.jobStore.listHistory(job.id, {})).entries.length, before);
    });

    it("passes an empty mail text to the policy and does not refuse the call", async () => {
        const started = await start();
        const job = await started.markedEmailJob("saved-5");

        await started.invoke("jobs.complete", { job: job.id, justification: "done", answer: "" });

        assert.deepEqual(started.asked, [{ action: "complete", mailText: "" }]);
        assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "done");
    });

    it("completes without a mail text and writes the not_sent history entry", async () => {
        const started = await start();
        const job = await started.markedEmailJob("saved-3");

        await started.invoke("jobs.complete", { job: job.id, justification: "done" });

        assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "done");
        const entries = await mailEntries(started.ctx, job.id);
        assert.equal(entries.length, 1);
        const detail = entries[0]?.new as { mail: string; text: string };
        assert.equal(detail.mail, "not_sent");
        assert.equal(detail.text, "result reply not sent: no answer");
    });
});

describe("jobs.cancel on a marked email job", () => {
    it("owes no mail and asks the policy nothing", async () => {
        const started = await start();
        const job = await started.markedEmailJob("saved-4");

        await started.invoke("jobs.cancel", { job: job.id, justification: "no longer needed" });

        assert.equal((await started.ctx.jobStore.getJob(job.id)).status, "done");
        assert.deepEqual(started.asked, []);
        assert.equal(await readMail(started.ctx.jobStore, (tx) => tx.outboxByKey(`result:${job.id}`)), undefined);
        assert.deepEqual(await mailEntries(started.ctx, job.id), []);
    });
});

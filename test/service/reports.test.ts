import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type FauxProviderRegistration, fauxAssistantMessage, type Message, type Models } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createLogger } from "../../src/daemon/logger.ts";
import { hasQueuedInput, submitInput, waitForSubmission } from "../../src/host/conversation_control.ts";
import { type HarnessHost, internalHarness, openHarnessHost } from "../../src/host/harness_host.ts";
import { watchInstance } from "../../src/host/host_observation.ts";
import { createInvokedConversations, parkConversation } from "../../src/host/invocation.ts";
import { inJobSection, setJobStatusCheck, setQueueHook } from "../../src/host/job_section.ts";
import { REPORT_KIND, type ReportRecord, startReportDelivery } from "../../src/host/reports.ts";
import {
    changeSeat,
    conversationMetaDoc,
    createSeatedConversation,
    type ParkedState,
    readConversationMeta,
    type SeatActor,
} from "../../src/host/seating.ts";
import type { JobStatus } from "../../src/jobs/job_model.ts";
import type { Seat } from "../../src/roles/role_model.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const EARLIER_INPUT = "the earlier input";
const REFUSED = "the model is not supported";
const UNKNOWN_MODEL = "faux/model-gone";
const WAIT_MS = scaled(10_000);
const logger = createLogger({ stream: { write: () => true } });
const deliveries: { stop(): void }[] = [];
const releaseHeldAnswers: (() => void)[] = [];

afterEach(async () => {
    for (const release of releaseHeldAnswers.splice(0)) release();
    for (const delivery of deliveries.splice(0)) delivery.stop();
});

function modelsFor(fake: FauxProviderRegistration): Models {
    const implementation = getApiProvider(fake.api);
    assert.ok(implementation, "the fake model's api is registered");
    const models = createModels();
    models.setProvider(
        createProvider({
            id: fake.getModel().provider,
            auth: { apiKey: { name: "Fake", resolve: async () => ({ auth: {} }) } },
            models: fake.models,
            api: { stream: implementation.stream, streamSimple: implementation.streamSimple },
        }),
    );
    return models;
}

const textOf = (message: Message): string =>
    typeof message.content === "string"
        ? message.content
        : message.content.map((block) => ("text" in block ? block.text : "")).join("");

const reportOf = (prompt: string): string => `report of ${prompt}`;

type Fixture = {
    host: HarnessHost;
    seat: Seat;
    actor: SeatActor;
    startInvoker(): Promise<string>;
    invoke(invokingId: string, prompts: string[], parked?: ParkedState): Promise<string[]>;
    invokerRequests(): Message[][];
    holdAnswerTo(prompt: string): () => void;
    /** Every request whose newest user text is `prompt` fails with this provider message. */
    failAnswerTo(prompt: string, message?: string): void;
    reopenHost(): Promise<HarnessHost>;
    startDelivery(host?: HarnessHost): Promise<void>;
    deliveredUpToMarker(): Promise<void>;
};

async function createFixture(): Promise<Fixture> {
    const env = await createHermeticEnv();
    const fake = registerFauxProvider({ models: [{ id: "model-one" }] });
    deferCleanup(() => fake.unregister());
    const requests: Message[][] = [];
    const holds = new Map<string, Promise<void>>();
    const failures = new Map<string, string>();
    const answer = async (context: { messages: Message[] }) => {
        fake.appendResponses([answer]);
        requests.push([...context.messages]);
        const lastUser = context.messages.filter((message) => message.role === "user").at(-1);
        const prompt = lastUser === undefined ? "" : textOf(lastUser);
        await holds.get(prompt);
        const errorMessage = failures.get(prompt);
        if (errorMessage !== undefined) return fauxAssistantMessage("", { stopReason: "error", errorMessage });
        return fauxAssistantMessage(prompt.startsWith("job") ? reportOf(prompt) : "invoker answer");
    };
    fake.setResponses([answer]);
    const databaseFile = join(env.root, "state.sqlite");
    const open = async (): Promise<HarnessHost> => {
        const host = await openHarnessHost({
            databaseFile,
            models: modelsFor(fake),
            harnessSettings: {},
            extensions: [],
            defaultCwd: process.cwd(),
            logger,
        });
        deferCleanup(() => host.close());
        return host;
    };
    let host = await open();
    const seat: Seat = {
        role: "developer",
        model: `${fake.getModel().provider}/model-one`,
        workspace: env.root,
        instructions: "Write code.",
        tools: ["read"],
        skills: [],
    };
    const actor: SeatActor = { kind: "agent", conversationId: "1", role: "lead" };
    let invokeCount = 0;
    return {
        get host() {
            return host;
        },
        seat,
        actor,
        async startInvoker() {
            const { conversationId } = await createSeatedConversation(host, {
                scope: "start-job",
                key: "invoker",
                job: { jobId: "job-1", isLead: true, origin: { kind: "request", wayIn: "cli" }, depth: 0 },
                seat,
                actor,
            });
            const { submissionId } = await submitInput(host, conversationId, {
                content: EARLIER_INPUT,
                requestId: "earlier",
                busyMode: "followUp",
            });
            await waitForSubmission(host, submissionId, WAIT_MS);
            return conversationId;
        },
        async invoke(invokingId, prompts, parked) {
            invokeCount += 1;
            const ids = await createInvokedConversations(host, {
                invokingId,
                callId: `call-${invokeCount}`,
                agents: prompts.map((jobPrompt) => ({ seat, contextMode: "clean", jobPrompt })),
                actor,
                ...(parked !== undefined && { parked }),
            });
            return ids;
        },
        invokerRequests: () =>
            requests.filter((request) =>
                request.some((message) => message.role === "user" && textOf(message) === EARLIER_INPUT),
            ),
        holdAnswerTo(prompt) {
            let release: () => void = () => {};
            holds.set(prompt, new Promise<void>((resolve) => (release = resolve)));
            releaseHeldAnswers.push(() => release());
            return release;
        },
        failAnswerTo(prompt, message = REFUSED) {
            failures.set(prompt, message);
        },
        async reopenHost() {
            await host.close();
            host = await open();
            return host;
        },
        async startDelivery(target = host) {
            deliveries.push(await startReportDelivery(target, { logger }));
        },
        /**
         * Waits until the delivery has handed over the report of an agent of another job, invoked now. Delivery takes
         * the conversations one at a time, in the order their runs ended, so every delivery set off by a run that ended
         * before this call has ended too.
         */
        async deliveredUpToMarker() {
            invokeCount += 1;
            const { conversationId } = await createSeatedConversation(host, {
                scope: "start-job",
                key: `marker-${invokeCount}`,
                job: { jobId: "marker-job", isLead: true, origin: { kind: "request", wayIn: "cli" }, depth: 0 },
                seat,
                actor,
            });
            await createInvokedConversations(host, {
                invokingId: conversationId,
                callId: "marker",
                agents: [{ seat, contextMode: "clean", jobPrompt: "job marker" }],
                actor,
            });
            await until(
                "the marker's report to be delivered",
                async () => (await awaitingOf(host, conversationId))?.length === 0,
                { timeoutMs: WAIT_MS },
            );
        },
    };
}

/** Waits until the conversation is idle with nothing queued: it has run on every input it got. */
const untilIdleAndEmpty = (host: HarnessHost, id: string) =>
    until(
        `${id} to be idle with nothing queued`,
        async () => (await host.conversationInfo(id))?.busy === false && !(await hasQueuedInput(host, id)),
        { timeoutMs: WAIT_MS },
    );

const untilRunEnded = (host: HarnessHost, id: string) =>
    until(`the run of ${id} to end`, async () => (await host.conversationInfo(id))?.busy === false, {
        timeoutMs: WAIT_MS,
    });

const awaitingOf = async (host: HarnessHost, id: string) => (await readConversationMeta(host, id))?.awaiting;

const reportsSeenBy = (requests: Message[][], prompt: string): number =>
    requests.filter((request) =>
        request.some((message) => message.role === "user" && textOf(message).includes(reportOf(prompt))),
    ).length;

describe("startReportDelivery", () => {
    it("delivers the final answer to an idle invoker, which runs on it, and removes it from awaiting", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await fixture.startDelivery();

        await fixture.invoke(invokerId, ["job A"]);

        await until("the invoker to run on the report", () => reportsSeenBy(fixture.invokerRequests(), "job A") === 1, {
            timeoutMs: WAIT_MS,
        });
        await until("awaiting to empty", async () => (await awaitingOf(fixture.host, invokerId))?.length === 0, {
            timeoutMs: WAIT_MS,
        });
    });

    it("delivers the final answer as a follow-up to an invoker that is running", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await fixture.startDelivery();
        const release = fixture.holdAnswerTo("busy work");
        await submitInput(fixture.host, invokerId, { content: "busy work", requestId: "busy", busyMode: "followUp" });
        await until("the invoker to start the busy run", () => fixture.invokerRequests().length === 2, {
            timeoutMs: WAIT_MS,
        });

        await fixture.invoke(invokerId, ["job A"]);
        await until("the report to be sent", async () => (await awaitingOf(fixture.host, invokerId))?.length === 0, {
            timeoutMs: WAIT_MS,
        });
        assert.equal(reportsSeenBy(fixture.invokerRequests(), "job A"), 0, "the running turn did not see it yet");
        release();

        await until("the invoker to take the report", () => reportsSeenBy(fixture.invokerRequests(), "job A") === 1, {
            timeoutMs: WAIT_MS,
        });
    });

    it("starts a run for each report as it arrives when the parked invoker continues on each", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await fixture.startDelivery();
        const releaseB = fixture.holdAnswerTo("job B");
        const parked: ParkedState = { waitingFor: "reports", continueOn: "each" };
        await fixture.invoke(invokerId, ["job A", "job B"], parked);
        await parkConversation(fixture.host, invokerId, parked);

        await until("the run on the first report", () => reportsSeenBy(fixture.invokerRequests(), "job A") === 1, {
            timeoutMs: WAIT_MS,
        });
        assert.equal(reportsSeenBy(fixture.invokerRequests(), "job B"), 0);
        assert.equal((await readConversationMeta(fixture.host, invokerId))?.parked, null);
        releaseB();

        await until("the run on the second report", () => reportsSeenBy(fixture.invokerRequests(), "job B") >= 1, {
            timeoutMs: WAIT_MS,
        });
    });

    it("starts no run until the last report when the parked invoker continues after every report", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await fixture.startDelivery();
        const releaseB = fixture.holdAnswerTo("job B");
        const parked: ParkedState = { waitingFor: "reports", continueOn: "all" };
        const [idA, idB] = await fixture.invoke(invokerId, ["job A", "job B"], parked);
        await parkConversation(fixture.host, invokerId, parked);
        const requestsBefore = fixture.invokerRequests().length;

        await until("the first report", async () => (await awaitingOf(fixture.host, invokerId))?.length === 1, {
            timeoutMs: WAIT_MS,
        });
        await fixture.deliveredUpToMarker();
        await untilIdleAndEmpty(fixture.host, invokerId);
        const meta = await readConversationMeta(fixture.host, invokerId);
        assert.deepEqual(meta?.awaiting, [idB]);
        assert.deepEqual(
            meta?.held.map((message) => message.content),
            [reportOf("job A")],
        );
        assert.equal(fixture.invokerRequests().length, requestsBefore, "no run started");
        assert.deepEqual(meta?.parked, parked);
        releaseB();

        await until("the run on the last report", () => reportsSeenBy(fixture.invokerRequests(), "job B") === 1, {
            timeoutMs: WAIT_MS,
        });
        const [request] = fixture.invokerRequests().slice(requestsBefore);
        assert.ok(request && reportsSeenBy([request], "job A") === 1, "the run has the first report in context");
        const after = await readConversationMeta(fixture.host, invokerId);
        assert.deepEqual(after?.held, []);
        assert.deepEqual(after?.awaiting, []);
        assert.notEqual(idA, idB);
    });

    it("reports a nested agent that parked on two agents only after its run on the last report ends", async () => {
        const fixture = await createFixture();
        const idA = await fixture.startInvoker();
        const [idB] = (await fixture.invoke(idA, ["job B"])) as [string];
        await until("B's first run", async () => (await fixture.host.conversationInfo(idB))?.busy === false, {
            timeoutMs: WAIT_MS,
        });
        const releaseD = fixture.holdAnswerTo("job D");
        const parked: ParkedState = { waitingFor: "reports", continueOn: "each" };
        const [idC, idD] = (await fixture.invoke(idB, ["job C", "job D"], parked)) as [string, string];
        await parkConversation(fixture.host, idB, parked);
        const requestsBefore = fixture.invokerRequests().length;

        await fixture.startDelivery();
        await until("C's report to reach B", async () => (await awaitingOf(fixture.host, idB))?.[0] === idD, {
            timeoutMs: WAIT_MS,
        });
        await until("B's run on C's report", async () => (await fixture.host.conversationInfo(idB))?.busy === false, {
            timeoutMs: WAIT_MS,
        });
        await fixture.deliveredUpToMarker();
        await untilIdleAndEmpty(fixture.host, idA);
        assert.equal(fixture.invokerRequests().length, requestsBefore, "A got no report while B awaits D");
        assert.deepEqual((await readConversationMeta(fixture.host, idA))?.awaiting, [idB]);
        releaseD();

        await until("B's report to reach A", () => fixture.invokerRequests().length === requestsBefore + 1, {
            timeoutMs: WAIT_MS,
        });
        await until("A's awaiting to empty", async () => (await awaitingOf(fixture.host, idA))?.length === 0, {
            timeoutMs: WAIT_MS,
        });
        await fixture.deliveredUpToMarker();
        await untilIdleAndEmpty(fixture.host, idA);
        assert.equal(fixture.invokerRequests().length, requestsBefore + 1, "B's report reached A exactly once");
        assert.notEqual(idC, idD);
    });

    it("reports a steerable nested agent only after its run on the awaited report ends", async () => {
        const fixture = await createFixture();
        const idA = await fixture.startInvoker();
        const [idB] = (await fixture.invoke(idA, ["job B"])) as [string];
        await until("B's first run", async () => (await fixture.host.conversationInfo(idB))?.busy === false, {
            timeoutMs: WAIT_MS,
        });
        const releaseC = fixture.holdAnswerTo("job C");
        await fixture.invoke(idB, ["job C"]);
        const requestsBefore = fixture.invokerRequests().length;

        await fixture.startDelivery();
        await fixture.deliveredUpToMarker();
        await untilIdleAndEmpty(fixture.host, idA);
        assert.equal(fixture.invokerRequests().length, requestsBefore, "A got no report while B awaits C");
        assert.deepEqual((await readConversationMeta(fixture.host, idA))?.awaiting, [idB]);
        releaseC();

        await until("B's report to reach A", () => fixture.invokerRequests().length === requestsBefore + 1, {
            timeoutMs: WAIT_MS,
        });
        await untilRunEnded(fixture.host, idB);
        await fixture.deliveredUpToMarker();
        await untilIdleAndEmpty(fixture.host, idA);
        assert.equal(fixture.invokerRequests().length, requestsBefore + 1, "B's report reached A exactly once");
        assert.deepEqual(await awaitingOf(fixture.host, idA), []);
    });

    it("delivers a report exactly once when the host closed before it was delivered", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        const [invokedId] = await fixture.invoke(invokerId, ["job A"]);
        const submitted = await fixture.host.readEntries(invokedId as string, { limit: 100 });
        assert.ok(submitted.entries.length > 0);
        await until("its run", async () => (await fixture.host.conversationInfo(invokedId as string))?.busy === false, {
            timeoutMs: WAIT_MS,
        });
        await fixture.reopenHost();

        await fixture.startDelivery();
        await until("the report", () => reportsSeenBy(fixture.invokerRequests(), "job A") === 1, {
            timeoutMs: WAIT_MS,
        });
        await until("awaiting to empty", async () => (await awaitingOf(fixture.host, invokerId))?.length === 0, {
            timeoutMs: WAIT_MS,
        });
        await fixture.reopenHost();
        await fixture.startDelivery();
        await fixture.deliveredUpToMarker();
        await untilIdleAndEmpty(fixture.host, invokerId);

        assert.equal(reportsSeenBy(fixture.invokerRequests(), "job A"), 1);
    });
});

/** Records each delivery that joins a job's section queue, so a test can wait for the join to a held section. */
function recordQueueJoins(host: HarnessHost): { jobId: string; conversationId: string }[] {
    const joins: { jobId: string; conversationId: string }[] = [];
    setQueueHook(host, (jobId, conversationId) => joins.push({ jobId, conversationId }));
    return joins;
}

const untilJoined = (joins: { jobId: string; conversationId: string }[], jobId: string, conversationId: string) =>
    until(
        `a delivery to ${conversationId} to join the section queue of ${jobId}`,
        () => joins.some((join) => join.jobId === jobId && join.conversationId === conversationId),
        { timeoutMs: WAIT_MS },
    );

describe("report delivery to the invoker of a Done job whose close failed", () => {
    // A failed close (S-004 AC-005.8) leaves the job Done and the conversation without its closed mark.
    async function parkedInvokerOfDoneJob(continueOn: ParkedState["continueOn"]) {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        const releaseA = fixture.holdAnswerTo("job A");
        const parked: ParkedState = { waitingFor: "reports", continueOn };
        const prompts = continueOn === "all" ? ["job A", "job B"] : ["job A"];
        const [idA] = (await fixture.invoke(invokerId, prompts, parked)) as [string];
        await parkConversation(fixture.host, invokerId, parked);
        const before = await readConversationMeta(fixture.host, invokerId);
        setJobStatusCheck(fixture.host, async (jobId) => (jobId === "job-1" ? "done" : "in_progress"));
        const errors: string[] = [];
        const recording = createLogger({ stream: { write: (line: string) => errors.push(line) !== 0 } });
        deliveries.push(await startReportDelivery(fixture.host, { logger: recording }));
        return { fixture, invokerId, idA, before, releaseA, errors };
    }

    for (const continueOn of ["each", "all"] as const) {
        it(`leaves the parked invoker as it was and logs no failure when it continues on ${continueOn}`, async () => {
            const { fixture, invokerId, idA, before, releaseA, errors } = await parkedInvokerOfDoneJob(continueOn);
            const requestsBefore = fixture.invokerRequests().length;
            releaseA();
            await untilRunEnded(fixture.host, idA);
            await fixture.deliveredUpToMarker();
            await untilIdleAndEmpty(fixture.host, invokerId);

            const after = await readConversationMeta(fixture.host, invokerId);
            assert.deepEqual(after?.parked, before?.parked);
            assert.deepEqual(after?.awaiting, before?.awaiting);
            assert.deepEqual(after?.held, []);
            assert.equal(errors.filter((line) => line.includes("report delivery failed")).length, 0);
            assert.equal(fixture.invokerRequests().length, requestsBefore, "no model call");
        });
    }

    it("leaves the parked invoker as it was while the job's section is held", async () => {
        const { fixture, invokerId, idA, before, releaseA } = await parkedInvokerOfDoneJob("each");
        let openSection: () => void = () => {};
        const section = new Promise<void>((resolve) => (openSection = resolve));
        const held = inJobSection(fixture.host, "job-1", () => section);
        // The job is Done, so the delivery stops at its closed check, before the section: that check is its end.
        const statusReads: string[] = [];
        setJobStatusCheck(fixture.host, async (jobId) => {
            statusReads.push(jobId);
            return jobId === "job-1" ? "done" : "in_progress";
        });
        releaseA();
        await untilRunEnded(fixture.host, idA);
        await until("the delivery to read the job's status for its closed check", () => statusReads.includes("job-1"), {
            timeoutMs: WAIT_MS,
        });

        const during = await readConversationMeta(fixture.host, invokerId);
        openSection();
        await held;
        assert.deepEqual(during?.parked, before?.parked);
        assert.deepEqual(during?.awaiting, before?.awaiting);
    });
});

describe("report delivery while a close of the invoker's job is in progress", () => {
    it("leaves the parked invoker as it was when the job turns Done while the close holds the section", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        const releaseA = fixture.holdAnswerTo("job A");
        const parked: ParkedState = { waitingFor: "reports", continueOn: "each" };
        const [idA] = (await fixture.invoke(invokerId, ["job A"], parked)) as [string];
        await parkConversation(fixture.host, invokerId, parked);
        const before = await readConversationMeta(fixture.host, invokerId);
        const requestsBefore = fixture.invokerRequests().length;
        let status: JobStatus = "in_progress";
        setJobStatusCheck(fixture.host, async (jobId) => (jobId === "job-1" ? status : "in_progress"));
        const errors: string[] = [];
        const recording = createLogger({ stream: { write: (line: string) => errors.push(line) !== 0 } });
        deliveries.push(await startReportDelivery(fixture.host, { logger: recording }));

        // The close holds the job's section before the job is Done and, failing, never marks the conversation.
        let finishClose: () => void = () => {};
        const closeMayFinish = new Promise<void>((resolve) => (finishClose = resolve));
        const closing = inJobSection(fixture.host, "job-1", async () => {
            await closeMayFinish;
            status = "done";
        });
        const reached = recordQueueJoins(fixture.host);
        releaseA();
        await untilRunEnded(fixture.host, idA);
        await untilJoined(reached, "job-1", invokerId);
        const whileClosing = await readConversationMeta(fixture.host, invokerId);
        finishClose();
        await closing;
        await fixture.deliveredUpToMarker();
        await untilIdleAndEmpty(fixture.host, invokerId);

        const after = await readConversationMeta(fixture.host, invokerId);
        assert.deepEqual(whileClosing?.parked, before?.parked, "not cleared outside the section while it is held");
        assert.deepEqual(after?.parked, before?.parked);
        assert.deepEqual(after?.awaiting, before?.awaiting);
        assert.equal(errors.filter((line) => line.includes("report delivery failed")).length, 0);
        assert.equal(fixture.invokerRequests().length, requestsBefore, "no model call");
    });
});

async function rawEntriesOf(host: HarnessHost, conversationId: string) {
    const conversation = await internalHarness(host).conversation(
        Number(conversationId) as ConversationId,
        BACKGROUND_CONTEXT,
    );
    const page = await conversation?.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT);
    return page?.items ?? [];
}

// A report is placed once, as an intern.report entry that names the invoked agent, and no pi.user entry repeats it.
// Takes the time out of each report's data, checks it is a number, and returns the rest to compare exactly.
function withoutTime(reports: ReportRecord[]): Omit<ReportRecord, "at">[] {
    return reports.map(({ at, ...rest }) => {
        assert.equal(typeof at, "number", "the report carries the time it was written");
        return rest;
    });
}

async function assertPlacedAsReportEntry(host: HarnessHost, invokerId: string, invokedId: string, prompt: string) {
    const entries = await rawEntriesOf(host, invokerId);
    const reports = entries.filter((entry) => entry.kind === REPORT_KIND).map((entry) => entry.data as ReportRecord);
    assert.deepEqual(withoutTime(reports.filter((report) => report.content === reportOf(prompt))), [
        { actor: { kind: "agent", conversationId: invokedId, role: "developer" }, content: reportOf(prompt) },
    ]);
    const carriers = entries.filter((entry) => JSON.stringify(entry.model ?? []).includes(reportOf(prompt)));
    assert.deepEqual(
        carriers.map((entry) => entry.kind),
        [REPORT_KIND],
        "the report text is carried once, by the report entry",
    );
}

describe("report entries", () => {
    it("places the report to an idle invoker as an intern.report entry naming the invoked agent", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await fixture.startDelivery();

        const [invokedId] = (await fixture.invoke(invokerId, ["job A"])) as [string];

        await until("the invoker to run on the report", () => reportsSeenBy(fixture.invokerRequests(), "job A") === 1, {
            timeoutMs: WAIT_MS,
        });
        await assertPlacedAsReportEntry(fixture.host, invokerId, invokedId, "job A");
    });

    it("places the report to a running invoker as an intern.report entry naming the invoked agent", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await fixture.startDelivery();
        const release = fixture.holdAnswerTo("busy work");
        await submitInput(fixture.host, invokerId, { content: "busy work", requestId: "busy", busyMode: "followUp" });
        await until("the invoker to start the busy run", () => fixture.invokerRequests().length === 2, {
            timeoutMs: WAIT_MS,
        });

        const [invokedId] = (await fixture.invoke(invokerId, ["job A"])) as [string];
        await until("the report to be sent", async () => (await awaitingOf(fixture.host, invokerId))?.length === 0, {
            timeoutMs: WAIT_MS,
        });
        release();

        await until("the invoker to take the report", () => reportsSeenBy(fixture.invokerRequests(), "job A") === 1, {
            timeoutMs: WAIT_MS,
        });
        await assertPlacedAsReportEntry(fixture.host, invokerId, invokedId, "job A");
    });

    it("places the report that continues a parked invoker as an intern.report entry naming the invoked agent", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await fixture.startDelivery();
        const parked: ParkedState = { waitingFor: "reports", continueOn: "each" };
        const [invokedId] = (await fixture.invoke(invokerId, ["job A"], parked)) as [string];
        await parkConversation(fixture.host, invokerId, parked);

        await until("the run on the report", () => reportsSeenBy(fixture.invokerRequests(), "job A") === 1, {
            timeoutMs: WAIT_MS,
        });
        await assertPlacedAsReportEntry(fixture.host, invokerId, invokedId, "job A");
    });

    it("holds the first report as an intern.report naming the invoked agent when the invoker continues after all", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await fixture.startDelivery();
        fixture.holdAnswerTo("job B");
        const parked: ParkedState = { waitingFor: "reports", continueOn: "all" };
        const [idA] = (await fixture.invoke(invokerId, ["job A", "job B"], parked)) as [string, string];
        await parkConversation(fixture.host, invokerId, parked);

        await until("the first report", async () => (await awaitingOf(fixture.host, invokerId))?.length === 1, {
            timeoutMs: WAIT_MS,
        });
        const meta = await readConversationMeta(fixture.host, invokerId);
        assert.deepEqual(
            meta?.held.map(({ kind, actor, content }) => ({ kind, actor, content })),
            [
                {
                    kind: REPORT_KIND,
                    actor: { kind: "agent", conversationId: idA, role: "developer" },
                    content: reportOf("job A"),
                },
            ],
        );
    });

    it("places every report as an intern.report naming its own agent, in arrival order, after the last report", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await fixture.startDelivery();
        const releaseB = fixture.holdAnswerTo("job B");
        const parked: ParkedState = { waitingFor: "reports", continueOn: "all" };
        const [idA, idB] = (await fixture.invoke(invokerId, ["job A", "job B"], parked)) as [string, string];
        await parkConversation(fixture.host, invokerId, parked);
        await until("the first report", async () => (await awaitingOf(fixture.host, invokerId))?.length === 1, {
            timeoutMs: WAIT_MS,
        });
        releaseB();

        await until("the run on the last report", () => reportsSeenBy(fixture.invokerRequests(), "job B") === 1, {
            timeoutMs: WAIT_MS,
        });
        const entries = await rawEntriesOf(fixture.host, invokerId);
        const reports = entries
            .filter((entry) => entry.kind === REPORT_KIND)
            .map((entry) => entry.data as ReportRecord);
        assert.deepEqual(withoutTime(reports), [
            { actor: { kind: "agent", conversationId: idA, role: "developer" }, content: reportOf("job A") },
            { actor: { kind: "agent", conversationId: idB, role: "developer" }, content: reportOf("job B") },
        ]);
    });

    it("places one intern.report entry when the report is delivered again after a restart", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        const [invokedId] = (await fixture.invoke(invokerId, ["job A"])) as [string];
        await until("its run", async () => (await fixture.host.conversationInfo(invokedId))?.busy === false, {
            timeoutMs: WAIT_MS,
        });
        await fixture.reopenHost();
        await fixture.startDelivery();
        await until("the report", () => reportsSeenBy(fixture.invokerRequests(), "job A") === 1, {
            timeoutMs: WAIT_MS,
        });
        await fixture.reopenHost();
        await fixture.startDelivery();
        await fixture.deliveredUpToMarker();
        await untilIdleAndEmpty(fixture.host, invokerId);

        await assertPlacedAsReportEntry(fixture.host, invokerId, invokedId, "job A");
    });
});

const modelErrorReport = (invokedId: string, model: string, message: string): string =>
    `Conversation ${invokedId} (developer) failed on a model error.\nModel: ${model}\nError: ${message}`;

/** The texts of the reports the conversation's transcript holds, in order. */
const reportTextsOf = async (host: HarnessHost, id: string): Promise<string[]> =>
    (await rawEntriesOf(host, id))
        .filter((entry) => entry.kind === REPORT_KIND)
        .map((entry) => (entry.data as ReportRecord).content);

/** Invokes one agent from `invokingId`, on a seat that names `model`. */
async function invokeOn(fixture: Fixture, invokingId: string, model: string | null): Promise<string> {
    const [invokedId] = await createInvokedConversations(fixture.host, {
        invokingId,
        callId: `call-on-${model}`,
        agents: [{ seat: { ...fixture.seat, model }, contextMode: "clean", jobPrompt: "job A" }],
        actor: fixture.actor,
    });
    return invokedId as string;
}

async function sendAndWait(host: HarnessHost, id: string, content: string): Promise<void> {
    const { submissionId } = await submitInput(host, id, { content, requestId: content, busyMode: "followUp" });
    await waitForSubmission(host, submissionId, WAIT_MS);
    await untilRunEnded(host, id);
}

const untilNothingAwaited = (host: HarnessHost, id: string) =>
    until(`${id} to await no report`, async () => (await awaitingOf(host, id))?.length === 0, { timeoutMs: WAIT_MS });

describe("the report of an invoked agent whose run failed (AC-019.6)", () => {
    it("gives an idle invoker one report with the agent, the model and the cleaned message, and runs it", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await fixture.startDelivery();
        fixture.failAnswerTo("job A", "refused\u001b[31m for\nkey sk-abcdef123456");
        const requestsBefore = fixture.invokerRequests().length;

        const [invokedId] = (await fixture.invoke(invokerId, ["job A"])) as [string];
        await untilNothingAwaited(fixture.host, invokerId);
        await fixture.deliveredUpToMarker();
        await untilIdleAndEmpty(fixture.host, invokerId);

        const model = fixture.seat.model as string;
        assert.deepEqual(await reportTextsOf(fixture.host, invokerId), [
            modelErrorReport(invokedId, model, "refused for key [redacted]"),
        ]);
        assert.equal(fixture.invokerRequests().length, requestsBefore + 1, "the invoker ran once on the report");
    });

    it("reports the error and not the answer of an earlier run", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        const [invokedId] = (await fixture.invoke(invokerId, ["job A"])) as [string];
        await untilRunEnded(fixture.host, invokedId);
        fixture.failAnswerTo("and now");
        await sendAndWait(fixture.host, invokedId, "and now");

        await fixture.startDelivery();
        await untilNothingAwaited(fixture.host, invokerId);

        assert.deepEqual(await reportTextsOf(fixture.host, invokerId), [
            modelErrorReport(invokedId, fixture.seat.model as string, REFUSED),
        ]);
    });

    for (const [when, isStartedFirst] of [
        ["as its run ends", true],
        ["at the next start", false],
    ] as const) {
        it(`reports a seat that names a model the service's pi doesn't know ${when}`, async () => {
            const fixture = await createFixture();
            const invokerId = await fixture.startInvoker();
            if (isStartedFirst) await fixture.startDelivery();
            const invokedId = await invokeOn(fixture, invokerId, UNKNOWN_MODEL);
            if (!isStartedFirst) {
                await untilRunEnded(fixture.host, invokedId);
                await fixture.startDelivery();
            }
            await untilNothingAwaited(fixture.host, invokerId);

            assert.deepEqual(await reportTextsOf(fixture.host, invokerId), [
                modelErrorReport(invokedId, UNKNOWN_MODEL, `Model ${UNKNOWN_MODEL} is not available`),
            ]);
        });
    }

    it("continues an invoker that waits for every report once, with the failure and the answer in order", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await fixture.startDelivery();
        fixture.failAnswerTo("job A");
        const releaseB = fixture.holdAnswerTo("job B");
        const parked: ParkedState = { waitingFor: "reports", continueOn: "all" };
        const [idA] = (await fixture.invoke(invokerId, ["job A", "job B"], parked)) as [string, string];
        await parkConversation(fixture.host, invokerId, parked);
        const requestsBefore = fixture.invokerRequests().length;
        let runs = 0;
        const watch = await watchInstance(fixture.host, (event) => {
            if (event.type === "run_finished" && event.conversationId === invokerId) runs += 1;
        });
        deferCleanup(() => watch.stop());
        await until("the first report", async () => (await awaitingOf(fixture.host, invokerId))?.length === 1, {
            timeoutMs: WAIT_MS,
        });
        await fixture.deliveredUpToMarker();
        await untilIdleAndEmpty(fixture.host, invokerId);
        assert.equal(fixture.invokerRequests().length, requestsBefore, "no run before the last report");
        releaseB();
        await untilNothingAwaited(fixture.host, invokerId);
        await fixture.deliveredUpToMarker();
        await untilIdleAndEmpty(fixture.host, invokerId);
        await until("the invoker's run to be heard", () => runs > 0, { timeoutMs: WAIT_MS });

        assert.deepEqual(await reportTextsOf(fixture.host, invokerId), [
            modelErrorReport(idA, fixture.seat.model as string, REFUSED),
            reportOf("job B"),
        ]);
        assert.equal(runs, 1, "the invoker continued once");
    });

    // A crash between the report's admission and the removal from `awaiting`, then an abort.
    it("sends no second report when the agent is aborted after its failure was reported (AC-019.5)", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        fixture.failAnswerTo("job A");
        const [invokedId] = (await fixture.invoke(invokerId, ["job A"])) as [string];
        await fixture.startDelivery();
        await untilNothingAwaited(fixture.host, invokerId);
        for (const delivery of deliveries.splice(0)) delivery.stop();
        await internalHarness(fixture.host).commit(async (tx) => {
            const invoker = await tx.doc(conversationMetaDoc, Number(invokerId) as ConversationId);
            invoker?.awaiting.push(invokedId);
            const invoked = await tx.doc(conversationMetaDoc, Number(invokedId) as ConversationId);
            if (invoked) invoked.aborted = true;
        }, BACKGROUND_CONTEXT);

        await fixture.startDelivery();
        await untilNothingAwaited(fixture.host, invokerId);
        await untilIdleAndEmpty(fixture.host, invokerId);

        assert.equal((await reportTextsOf(fixture.host, invokerId)).length, 1);
    });
});

describe("an invoked agent whose seat has no model (REQ-027)", () => {
    it("sends no report while it waits for a model", async () => {
        const fixture = await createFixture();
        const invokerId = await fixture.startInvoker();
        await fixture.startDelivery();

        const invokedId = await invokeOn(fixture, invokerId, null);
        await until(
            "the agent to wait for a model",
            async () => (await readConversationMeta(fixture.host, invokedId))?.waitingForModel !== undefined,
            { timeoutMs: WAIT_MS },
        );
        await fixture.deliveredUpToMarker();

        assert.deepEqual(await awaitingOf(fixture.host, invokerId), [invokedId]);
        assert.deepEqual(await reportTextsOf(fixture.host, invokerId), []);
    });

    for (const [name, model] of [
        ["no model", null],
        ["an unknown model", UNKNOWN_MODEL],
    ] as const) {
        it(`sends none at the next start either, after a run on ${name} and an earlier answer`, async () => {
            const fixture = await createFixture();
            const invokerId = await fixture.startInvoker();
            const [invokedId] = (await fixture.invoke(invokerId, ["job A"])) as [string];
            await untilRunEnded(fixture.host, invokedId);
            const reseat = (seatModel: string | null) =>
                changeSeat(fixture.host, invokedId, {
                    seat: { ...fixture.seat, model: seatModel },
                    actor: fixture.actor,
                });
            await reseat(model);
            await sendAndWait(fixture.host, invokedId, "and now");
            await reseat(null);

            await fixture.startDelivery();
            await fixture.deliveredUpToMarker();

            assert.deepEqual(await awaitingOf(fixture.host, invokerId), [invokedId]);
            assert.deepEqual(await reportTextsOf(fixture.host, invokerId), []);
        });
    }
});

/**
 * Input to the lead of a held job (S-001 REQ-020, S-004 REQ-006, S-009 REQ-003): a steer, the held message of a lead
 * parked for reports, the continue of a lead parked for an answer and a `submitInput` with `checkHold` are refused with
 * `JobHeldError` while the registered hold check reports the job held. An abort and a compaction go on.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { createLogger } from "../../src/daemon/logger.ts";
import {
    abortConversation,
    compactConversation,
    hasQueuedInput,
    submissionState,
    submitInput,
} from "../../src/host/conversation_control.ts";
import { type HarnessHost, internalHarness, openHarnessHost } from "../../src/host/harness_host.ts";
import { JobHeldError, setJobHoldCheck } from "../../src/host/job_section.ts";
import {
    conversationMetaDoc,
    createSeatedConversation,
    type ParkedState,
    readConversationMeta,
    type SeatActor,
} from "../../src/host/seating.ts";
import { STEER_RECORD_KIND, steerConversation } from "../../src/host/steering.ts";
import type { Seat } from "../../src/roles/role_model.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createFakeModel } from "../support/fake_model.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const HOLD_LINE = "Mail account of ada@example.org was removed: 2 messages owed.";
const quietLogger = createLogger({ stream: { write: () => true } });
const steerActor: SeatActor = { kind: "team_member", wayIn: "web interface" };

function modelsFor(fake: ReturnType<typeof createFakeModel>): Models {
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

async function openFixture() {
    const env = await createHermeticEnv();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
        open = resolve;
    });
    let isGateOn = false;
    const fake = createFakeModel(() => "ok", { gate, isGated: () => isGateOn });
    const host = await openHarnessHost({
        databaseFile: join(env.root, "state.sqlite"),
        models: modelsFor(fake),
        harnessSettings: { compaction: { keepRecentTokens: 1 } },
        extensions: [],
        defaultCwd: process.cwd(),
        logger: quietLogger,
    });
    deferCleanup(() => host.close());
    const seat: Seat = {
        role: "developer",
        model: `${fake.getModel().provider}/${fake.getModel().id}`,
        workspace: env.root,
        instructions: "Work.",
        tools: [],
        skills: [],
    };
    const lead = async (jobId: string) =>
        (
            await createSeatedConversation(host, {
                scope: "held-input",
                key: `${jobId}-lead`,
                job: { jobId, isLead: true, origin: { kind: "request", wayIn: "cli" }, depth: 0 },
                seat,
                actor: { kind: "agent", conversationId: "1", role: "lead" },
            })
        ).conversationId;
    return {
        host,
        lead,
        holdGate: () => {
            isGateOn = true;
        },
        releaseGate: open,
    };
}

const steerInput = (requestId: string) => ({
    content: "hello",
    mode: "followUp" as const,
    actor: steerActor,
    requestId,
});

async function setParked(host: HarnessHost, conversationId: string, parked: ParkedState | null): Promise<void> {
    await internalHarness(host).commit(async (tx) => {
        (await tx.doc(conversationMetaDoc, Number(conversationId) as never)).parked = parked as never;
    }, BACKGROUND_CONTEXT);
}

async function transcriptKinds(host: HarnessHost, conversationId: string): Promise<string[]> {
    const conversation = await internalHarness(host).conversation(Number(conversationId) as never, BACKGROUND_CONTEXT);
    const page = await conversation?.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT);
    return (page?.items ?? []).map((entry) => entry.kind);
}

const holdJob1 = (host: HarnessHost) =>
    setJobHoldCheck(host, async (jobId) => (jobId === "job-1" ? { line: HOLD_LINE } : undefined));

async function assertRefused(promise: Promise<unknown>, conversationId: string): Promise<void> {
    await assert.rejects(promise, (error: unknown) => {
        assert.ok(error instanceof JobHeldError);
        assert.equal(error.conversationId, conversationId);
        assert.equal(error.line, HOLD_LINE);
        assert.ok(error.message.includes(HOLD_LINE));
        return true;
    });
}

describe("a steer to the lead of a held job (AC-1)", () => {
    it("is refused for an idle lead and adds nothing to its transcript", async () => {
        const { host, lead } = await openFixture();
        const id = await lead("job-1");
        holdJob1(host);
        const before = await transcriptKinds(host, id);

        await assertRefused(steerConversation(host, id, steerInput("s1")), id);

        assert.deepEqual(await transcriptKinds(host, id), before);
        assert.equal(await hasQueuedInput(host, id), false);
    });

    it("is refused for a running lead and adds nothing to its inbox or transcript", async () => {
        const { host, lead, holdGate, releaseGate } = await openFixture();
        const id = await lead("job-1");
        holdGate();
        const { submissionId } = await submitInput(host, id, { content: "go", requestId: "r0", busyMode: "followUp" });
        await until("the lead to run", async () => (await host.conversationInfo(id))?.busy === true, {
            timeoutMs: WAIT_MS,
        });
        holdJob1(host);
        const before = await transcriptKinds(host, id);

        await assertRefused(steerConversation(host, id, { ...steerInput("s1"), mode: "steer" }), id);

        assert.equal(await hasQueuedInput(host, id), false);
        assert.deepEqual(await transcriptKinds(host, id), before);
        releaseGate();
        await until("the run to end", async () => (await submissionState(host, submissionId)).state === "done", {
            timeoutMs: WAIT_MS,
        });
        assert.equal((await transcriptKinds(host, id)).includes(STEER_RECORD_KIND), false);
    });

    it("is refused for a lead parked for reports, which keeps its parked state and holds nothing", async () => {
        const { host, lead } = await openFixture();
        const id = await lead("job-1");
        const parked: ParkedState = { waitingFor: "reports", continueOn: "each" };
        await setParked(host, id, parked);
        holdJob1(host);

        await assertRefused(steerConversation(host, id, steerInput("s1")), id);

        const meta = await readConversationMeta(host, id);
        assert.deepEqual(meta?.parked, parked);
        assert.deepEqual(meta?.held, []);
        assert.equal((await transcriptKinds(host, id)).includes(STEER_RECORD_KIND), false);
    });

    it("is refused for a lead parked for an answer, which stays parked and takes no input", async () => {
        const { host, lead } = await openFixture();
        const id = await lead("job-1");
        const parked: ParkedState = { waitingFor: "answer", continueOn: "each" };
        await setParked(host, id, parked);
        holdJob1(host);
        const before = await transcriptKinds(host, id);

        await assertRefused(steerConversation(host, id, steerInput("s1")), id);

        assert.deepEqual((await readConversationMeta(host, id))?.parked, parked);
        assert.deepEqual(await transcriptKinds(host, id), before);
        assert.equal(await hasQueuedInput(host, id), false);
    });

    it("is refused for a lead parked for reports on a held message of its own: a held message stays", async () => {
        const { host, lead } = await openFixture();
        const id = await lead("job-1");
        await setParked(host, id, { waitingFor: "reports", continueOn: "each" });
        await steerConversation(host, id, steerInput("s0"));
        holdJob1(host);

        await assertRefused(steerConversation(host, id, steerInput("s1")), id);

        assert.deepEqual(
            (await readConversationMeta(host, id))?.held.map((message) => message.requestId),
            ["s0"],
        );
    });
});

describe("submitInput with checkHold to the lead of a held job (AC-2)", () => {
    for (const busyMode of ["followUp", "steer", "reject"] as const) {
        it(`is refused with busy mode ${busyMode} and adds nothing to the transcript`, async () => {
            const { host, lead } = await openFixture();
            const id = await lead("job-1");
            holdJob1(host);
            const before = await transcriptKinds(host, id);

            await assertRefused(
                submitInput(host, id, { content: "hi", requestId: "r1", busyMode, checkHold: true }),
                id,
            );

            assert.deepEqual(await transcriptKinds(host, id), before);
            assert.equal(await hasQueuedInput(host, id), false);
        });
    }

    it("admits input without checkHold, as a lead's start, a job prompt and a report do", async () => {
        const { host, lead } = await openFixture();
        const id = await lead("job-1");
        holdJob1(host);

        const { submissionId } = await submitInput(host, id, { content: "hi", requestId: "r1", busyMode: "followUp" });

        await until("the run", async () => (await submissionState(host, submissionId)).state === "done", {
            timeoutMs: WAIT_MS,
        });
    });
});

describe("an abort and a compaction of a held lead (AC-3)", () => {
    it("carries out the abort of a running lead", async () => {
        const { host, lead, holdGate, releaseGate } = await openFixture();
        const id = await lead("job-1");
        holdGate();
        await submitInput(host, id, { content: "go", requestId: "r0", busyMode: "followUp" });
        await until("the lead to run", async () => (await host.conversationInfo(id))?.busy === true, {
            timeoutMs: WAIT_MS,
        });
        holdJob1(host);

        await abortConversation(host, id);

        await until("the lead to stop", async () => (await host.conversationInfo(id))?.busy === false, {
            timeoutMs: WAIT_MS,
        });
        releaseGate();
    });

    it("carries out the compaction of an idle lead", async () => {
        const { host, lead } = await openFixture();
        const id = await lead("job-1");
        for (const requestId of ["r0", "r1"]) {
            const { submissionId } = await submitInput(host, id, { content: "hi", requestId, busyMode: "followUp" });
            await until("the run", async () => (await submissionState(host, submissionId)).state === "done", {
                timeoutMs: WAIT_MS,
            });
        }
        holdJob1(host);

        await compactConversation(host, id);

        assert.ok((await transcriptKinds(host, id)).includes("pi.compaction"));
    });
});

describe("a steer to the lead of a job that is not held (AC-4)", () => {
    it("delivers it when the check reports no hold for the job", async () => {
        const { host, lead } = await openFixture();
        const id = await lead("job-2");
        holdJob1(host);

        const { submissionId } = await steerConversation(host, id, steerInput("s1"));

        await until("the run", async () => (await submissionState(host, submissionId as string)).state === "done", {
            timeoutMs: WAIT_MS,
        });
        assert.ok((await transcriptKinds(host, id)).includes(STEER_RECORD_KIND));
    });

    it("delivers it when no check is registered", async () => {
        const { host, lead } = await openFixture();
        const id = await lead("job-1");

        const { submissionId } = await steerConversation(host, id, steerInput("s1"));

        await until("the run", async () => (await submissionState(host, submissionId as string)).state === "done", {
            timeoutMs: WAIT_MS,
        });
    });

    it("delivers it once the check stops reporting the hold", async () => {
        const { host, lead } = await openFixture();
        const id = await lead("job-1");
        const unregister = holdJob1(host);
        await assertRefused(steerConversation(host, id, steerInput("s1")), id);
        unregister();

        const { submissionId } = await steerConversation(host, id, steerInput("s1"));

        await until("the run", async () => (await submissionState(host, submissionId as string)).state === "done", {
            timeoutMs: WAIT_MS,
        });
    });
});

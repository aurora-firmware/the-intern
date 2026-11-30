import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { defineDoc, type JsonObject } from "@earendil-works/pi-durable";
import { type Admission, createAdmission } from "../../src/admission/admission.ts";
import { createAdmissionGate } from "../../src/admission/admission_extension.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import {
    compactConversation,
    resetConversation,
    submitInput,
    waitForSubmission,
} from "../../src/host/conversation_control.ts";
import { toConversationId } from "../../src/host/conversation_id.ts";
import { type HarnessHost, internalHarness, openHarnessHost } from "../../src/host/harness_host.ts";
import { abortJobConversations, createInvokedConversations, parkConversation } from "../../src/host/invocation.ts";
import { REPORT_KIND, type ReportRecord } from "../../src/host/reports.ts";
import {
    changeSeat,
    conversationMetaDoc,
    createSeatedConversation,
    type JobLinks,
    resetWithSeat,
    type SeatActor,
} from "../../src/host/seating.ts";
import { SKILLS_RECORD_KIND, type SkillsRecord, setEnabledSkill } from "../../src/host/skill_set.ts";
import { steerConversation } from "../../src/host/steering.ts";
import type { Seat } from "../../src/roles/role_model.ts";
import {
    type ConversationStatus,
    conversationReadOperations,
    conversationStatus,
} from "../../src/service/conversation_read_operations.ts";
import { type Caller, createCatalogue, ServiceError } from "../../src/service/operations.ts";
import { createFakeModel } from "../support/fake_model.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { withoutTime } from "../support/without_time.ts";

const SETTLE_TIMEOUT_MS = scaled(20_000);
const BUSY_DELAY_MS = 400;
const POLL_ATTEMPTS = 200;
const POLL_PAUSE_MS = 25;
const caller: Caller = { actor: { kind: "team_member" } };
const actor: SeatActor = { kind: "team_member", wayIn: "cli" };

// The daemon documents (S-002 Definitions, "Database"), declared again here to read what the product stored.
const daemonDocuments = ["intern.admission", "intern.versions", "intern.idempotency"].map((kind) =>
    defineDoc<JsonObject>({
        kind,
        version: 1,
        scope: "session",
        initial: () => ({}),
        checkpointWhen: () => false,
    }),
);

type FakeModel = ReturnType<typeof createFakeModel>;
type Fixture = {
    host: HarnessHost;
    admission: Admission;
    call(name: string, input?: unknown): Promise<unknown>;
    newConversation(): Promise<string>;
    seatOf(role: string, overrides?: Partial<Seat>): Seat;
    seated(job?: Partial<JobLinks>, seat?: Seat): Promise<string>;
    send(conversationId: string, content: string): Promise<string>;
    settle(submissionId: string): Promise<void>;
};

const envs: HermeticEnv[] = [];
const hosts: HarnessHost[] = [];
const fakes: FakeModel[] = [];
const admissions: Admission[] = [];

afterEach(async () => {
    for (const admission of admissions.splice(0)) admission.stop();
    for (const host of hosts.splice(0)) await host.close();
    for (const fake of fakes.splice(0)) fake.unregister();
    for (const env of envs.splice(0)) await env.dispose();
});

function modelsFor(fake: FakeModel): Models {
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

type FixtureOptions = { capacity?: number; delayMs?: number };

async function openFixture(options: FixtureOptions = {}): Promise<Fixture> {
    const env = await createHermeticEnv();
    envs.push(env);
    const fake = createFakeModel(() => "ok", { delayMs: () => options.delayMs ?? 0 });
    fakes.push(fake);
    const logger = createLogger({ stream: { write: () => true } });
    const gate = createAdmissionGate();
    const host = await openHarnessHost({
        databaseFile: join(env.root, "state.sqlite"),
        models: modelsFor(fake),
        harnessSettings: { compaction: { keepRecentTokens: 1 } },
        extensions: [gate.extension],
        defaultCwd: process.cwd(),
        logger,
    });
    hosts.push(host);
    const admission = createAdmission({ host, capacity: options.capacity ?? 1, logger, gate });
    admissions.push(admission);
    await admission.restore();
    host.resume();
    const catalogue = createCatalogue(conversationReadOperations, {
        context: { host, admission },
        phase: () => "ready",
        logger,
    });
    const modelId = `${fake.getModel().provider}/${fake.getModel().id}`;
    let requestCount = 0;
    let seatedCount = 0;
    const seatOf = (role: string, overrides: Partial<Seat> = {}): Seat => ({
        role,
        model: modelId,
        workspace: env.root,
        instructions: "Work.",
        tools: [],
        skills: [],
        ...overrides,
    });
    return {
        seatOf,
        async seated(job = {}, seat = seatOf("developer")) {
            const { conversationId } = await createSeatedConversation(host, {
                scope: "test",
                key: `seated-${++seatedCount}`,
                job: { jobId: "job-1", isLead: true, origin: { kind: "request", wayIn: "cli" }, depth: 0, ...job },
                seat,
                actor,
            });
            return conversationId;
        },
        host,
        admission,
        call: (name, input) => catalogue.invoke(name, input ?? {}, caller),
        newConversation: () => host.createConversation({ agent: { model: modelId } }),
        async send(conversationId, content) {
            const { submissionId } = await submitInput(host, conversationId, {
                content,
                requestId: `request-${++requestCount}`,
                busyMode: "followUp",
            });
            return submissionId;
        },
        async settle(submissionId) {
            assert.equal((await waitForSubmission(host, submissionId, SETTLE_TIMEOUT_MS)).state, "done");
        },
    };
}

async function pollUntil(isDone: () => Promise<boolean>): Promise<void> {
    for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
        if (await isDone()) return;
        await new Promise((resolve) => setTimeout(resolve, POLL_PAUSE_MS));
    }
    assert.fail("the expected condition never held");
}

type EntriesResult = { entries: { id: string; kind: string }[]; next?: string };

async function exchange(fixture: Fixture, conversationId: string, content: string): Promise<void> {
    await fixture.settle(await fixture.send(conversationId, content));
}

async function rejectionCode(promise: Promise<unknown>): Promise<string> {
    try {
        await promise;
    } catch (error) {
        assert.ok(error instanceof ServiceError, `expected a ServiceError, got ${String(error)}`);
        return error.code;
    }
    return assert.fail("expected the call to reject");
}

describe("conversationStatus", () => {
    const admission = {
        capacity: 1,
        active: ["a"],
        waiting: [{ conversationId: "w", position: 1 }],
    };

    it("is waiting for a worker thread when admission lists the conversation as waiting", () => {
        assert.equal(conversationStatus({ id: "w", busy: true }, admission), "waiting for a worker thread");
    });

    it("is running when the conversation is busy and not waiting", () => {
        assert.equal(conversationStatus({ id: "a", busy: true }, admission), "running");
    });

    it("is parked when the conversation is parked and not busy", () => {
        assert.equal(conversationStatus({ id: "p", busy: false, isParked: true }, admission), "parked");
    });

    it("is waiting or running before parked when the conversation is also parked", () => {
        assert.equal(
            conversationStatus({ id: "w", busy: true, isParked: true }, admission),
            "waiting for a worker thread",
        );
        assert.equal(conversationStatus({ id: "a", busy: true, isParked: true }, admission), "running");
    });

    it("is closed before any other status when the conversation is closed", () => {
        assert.equal(conversationStatus({ id: "w", busy: true, isClosed: true }, admission), "closed");
        assert.equal(conversationStatus({ id: "a", busy: true, isClosed: true }, admission), "closed");
        assert.equal(conversationStatus({ id: "p", busy: false, isParked: true, isClosed: true }, admission), "closed");
        assert.equal(conversationStatus({ id: "i", busy: false, isClosed: true }, admission), "closed");
    });

    it("is idle when the conversation is neither busy nor waiting", () => {
        const status: ConversationStatus = conversationStatus({ id: "i", busy: false }, admission);
        assert.equal(status, "idle");
    });
});

describe("conversations.list and conversations.get", () => {
    it("lists every conversation as waiting, running or idle", async () => {
        const fixture = await openFixture({ capacity: 1, delayMs: BUSY_DELAY_MS });
        const [running, waiting, idle] = [
            await fixture.newConversation(),
            await fixture.newConversation(),
            await fixture.newConversation(),
        ];
        const first = await fixture.send(running, "one");
        await pollUntil(async () => fixture.admission.state().active.includes(running));
        const second = await fixture.send(waiting, "two");
        await pollUntil(async () => fixture.admission.state().waiting.some((w) => w.conversationId === waiting));

        const listed = (await fixture.call("conversations.list")) as { id: string; status: string }[];
        const statusOf = (id: string) => listed.find((conversation) => conversation.id === id)?.status;

        assert.equal(listed.length, 3);
        assert.equal(statusOf(running), "running");
        assert.equal(statusOf(waiting), "waiting for a worker thread");
        assert.equal(statusOf(idle), "idle");
        const got = (await fixture.call("conversations.get", { conversationId: waiting })) as Listing;
        assert.equal(got.id, waiting);
        assert.equal(got.status, "waiting for a worker thread");
        assert.equal(got.jobId, null);
        assert.equal(got.depth, 0);
        await fixture.settle(first);
        await fixture.settle(second);
    });

    it("rejects get with not_found for an unknown id", async () => {
        const fixture = await openFixture();
        assert.equal(await rejectionCode(fixture.call("conversations.get", { conversationId: "999" })), "not_found");
    });
});

type Listing = {
    id: string;
    jobId: string | null;
    isLead: boolean;
    seat: { role: string; model: string; workspace: string } | null;
    enabledSkills: string[];
    origin: unknown;
    status: string;
    lastActivity: string | null;
    invokedBy?: string;
    depth: number;
};
type Tree = { id: string; role: string | null; status: string; invoked: Tree[] };

describe("conversations.list job fields", () => {
    it("returns each conversation with its job, lead flag, seat, origin, status, last activity and depth", async () => {
        const fixture = await openFixture();
        const lead = await fixture.seated({ jobId: "job-1" }, fixture.seatOf("lead"));
        await exchange(fixture, lead, "hello");
        const [invoked] = await createInvokedConversations(fixture.host, {
            invokingId: lead,
            callId: "call-1",
            agents: [{ seat: fixture.seatOf("developer"), contextMode: "clean", jobPrompt: "do it" }],
            actor: { kind: "agent", conversationId: lead, role: "lead" },
        });

        const listed = (await fixture.call("conversations.list")) as Listing[];

        const leadListing = listed.find((listing) => listing.id === lead);
        assert.equal(leadListing?.jobId, "job-1");
        assert.equal(leadListing?.isLead, true);
        assert.equal(leadListing?.seat?.role, "lead");
        assert.equal(leadListing?.seat?.workspace, fixture.seatOf("lead").workspace);
        assert.deepEqual(leadListing?.origin, { kind: "request", wayIn: "cli" });
        assert.equal(leadListing?.depth, 0);
        assert.equal(leadListing?.invokedBy, undefined);
        assert.ok(Number.isFinite(Date.parse(leadListing?.lastActivity ?? "")), "last activity is a timestamp");
        const invokedListing = listed.find((listing) => listing.id === invoked);
        assert.equal(invokedListing?.isLead, false);
        assert.equal(invokedListing?.invokedBy, lead);
        assert.equal(invokedListing?.depth, 1);
        assert.deepEqual(invokedListing?.origin, { kind: "invocation", conversationId: lead });
    });

    it("lists a conversation without the intern document with a null job", async () => {
        const fixture = await openFixture();
        const id = await fixture.newConversation();

        const [listing] = (await fixture.call("conversations.list")) as Listing[];

        assert.equal(listing?.id, id);
        assert.equal(listing?.jobId, null);
        assert.equal(listing?.isLead, false);
        assert.equal(listing?.seat, null);
        assert.equal(listing?.origin, null);
    });

    it("returns only the conversations of the named job", async () => {
        const fixture = await openFixture();
        const first = await fixture.seated({ jobId: "job-1" });
        const second = await fixture.seated({ jobId: "job-2" });
        await fixture.newConversation();

        const ofFirst = (await fixture.call("conversations.list", { jobId: "job-1" })) as Listing[];
        const ofUnknown = (await fixture.call("conversations.list", { jobId: "job-9" })) as Listing[];

        assert.deepEqual(
            ofFirst.map((listing) => listing.id),
            [first],
        );
        assert.deepEqual(ofUnknown, []);
        assert.notEqual(first, second);
    });

    it("returns conversations of several jobs in each status, closed included, and filters them by job", async () => {
        const fixture = await openFixture({ capacity: 1, delayMs: BUSY_DELAY_MS });
        const running = await fixture.seated({ jobId: "job-1" }, fixture.seatOf("lead"));
        const waiting = await fixture.seated({ jobId: "job-1", isLead: false, depth: 1 });
        const parked = await fixture.seated({ jobId: "job-2" }, fixture.seatOf("reviewer"));
        const idle = await fixture.seated({ jobId: "job-2", isLead: false, depth: 1 });
        const closed = await fixture.seated({ jobId: "job-3" }, fixture.seatOf("tester"));
        for (const id of [parked, idle, closed]) await exchange(fixture, id, "hello");
        await abortJobConversations(fixture.host, "job-3");
        await parkConversation(fixture.host, parked, { waitingFor: "reports", continueOn: "all" });
        const first = await fixture.send(running, "one");
        await pollUntil(async () => fixture.admission.state().active.includes(running));
        const second = await fixture.send(waiting, "two");
        await pollUntil(async () => fixture.admission.state().waiting.some((w) => w.conversationId === waiting));

        const listed = (await fixture.call("conversations.list")) as Listing[];
        const ofJob2 = (await fixture.call("conversations.list", { jobId: "job-2" })) as Listing[];

        const expected = [
            { id: running, jobId: "job-1", isLead: true, role: "lead", status: "running", depth: 0 },
            {
                id: waiting,
                jobId: "job-1",
                isLead: false,
                role: "developer",
                status: "waiting for a worker thread",
                depth: 1,
            },
            { id: parked, jobId: "job-2", isLead: true, role: "reviewer", status: "parked", depth: 0 },
            { id: idle, jobId: "job-2", isLead: false, role: "developer", status: "idle", depth: 1 },
            { id: closed, jobId: "job-3", isLead: true, role: "tester", status: "closed", depth: 0 },
        ];
        assert.deepEqual(
            listed.map(({ id, jobId, isLead, seat, status, depth }) => ({
                id,
                jobId,
                isLead,
                role: seat?.role,
                status,
                depth,
            })),
            expected,
        );
        for (const listing of listed) {
            assert.equal(listing.seat?.workspace, fixture.seatOf("lead").workspace);
            assert.deepEqual(listing.origin, { kind: "request", wayIn: "cli" });
            assert.ok(Number.isFinite(Date.parse(listing.lastActivity ?? "")), `${listing.id} has a last activity`);
        }
        assert.deepEqual(
            ofJob2.map((listing) => listing.id),
            [parked, idle],
        );
        await fixture.settle(first);
        await fixture.settle(second);
    });

    it("rejects a job id that is not a string with invalid_input", async () => {
        const fixture = await openFixture();
        assert.equal(await rejectionCode(fixture.call("conversations.list", { jobId: 5 })), "invalid_input");
    });

    it("reports a parked conversation as parked and an unparked one as idle", async () => {
        const fixture = await openFixture();
        const parked = await fixture.seated();
        const idle = await fixture.seated();
        await parkConversation(fixture.host, parked, { waitingFor: "reports", continueOn: "all" });

        const listed = (await fixture.call("conversations.list")) as Listing[];

        assert.equal(listed.find((listing) => listing.id === parked)?.status, "parked");
        assert.equal(listed.find((listing) => listing.id === idle)?.status, "idle");
        const got = (await fixture.call("conversations.get", { conversationId: parked })) as Listing;
        assert.equal(got.status, "parked");
    });
});

// Leaves the document as one written before S-008: no enabled set, and a stored seat that still lists skills.
async function leaveWithoutEnabledSet(host: HarnessHost, conversationId: string): Promise<void> {
    await internalHarness(host).commit(async (tx) => {
        const meta = await tx.doc(conversationMetaDoc, toConversationId(conversationId));
        delete meta.enabledSkills;
        meta.seat.skills = ["older-seat-skill"];
    }, BACKGROUND_CONTEXT);
}

describe("conversations.list and conversations.get return the enabled set", () => {
    it("returns each conversation's enabled set from list and get", async () => {
        const fixture = await openFixture();
        const plain = await fixture.seated({}, fixture.seatOf("developer", { skills: ["audit"] }));
        const changed = await fixture.seated({}, fixture.seatOf("developer", { skills: ["audit"] }));
        await setEnabledSkill(fixture.host, changed, { name: "review", enable: true, actor }, () => []);

        const listed = (await fixture.call("conversations.list")) as Listing[];
        const got = (await fixture.call("conversations.get", { conversationId: changed })) as Listing;

        assert.deepEqual(listed.find((listing) => listing.id === plain)?.enabledSkills, ["audit"]);
        assert.deepEqual(listed.find((listing) => listing.id === changed)?.enabledSkills, ["audit", "review"]);
        assert.deepEqual(got.enabledSkills, ["audit", "review"]);
    });

    it("returns an empty set from list and get for a seated document without an enabled set", async () => {
        const fixture = await openFixture();
        const id = await fixture.seated({}, fixture.seatOf("developer", { skills: ["audit"] }));
        await leaveWithoutEnabledSet(fixture.host, id);

        const listed = (await fixture.call("conversations.list")) as Listing[];
        const got = (await fixture.call("conversations.get", { conversationId: id })) as Listing;

        assert.deepEqual(listed.find((listing) => listing.id === id)?.enabledSkills, []);
        assert.deepEqual(got.enabledSkills, []);
    });

    it("returns an empty set for a conversation without the intern document", async () => {
        const fixture = await openFixture();
        await fixture.newConversation();

        const [listing] = (await fixture.call("conversations.list")) as Listing[];

        assert.deepEqual(listing?.enabledSkills, []);
    });
});

describe("conversations.invocations", () => {
    it("returns the conversations a conversation invoked, recursively", async () => {
        const fixture = await openFixture();
        const lead = await fixture.seated({}, fixture.seatOf("lead"));
        const request = (role: string) => ({
            seat: fixture.seatOf(role),
            contextMode: "clean" as const,
            jobPrompt: "go",
        });
        const [first, second] = await createInvokedConversations(fixture.host, {
            invokingId: lead,
            callId: "c1",
            agents: [request("developer"), request("reviewer")],
            actor: { kind: "agent", conversationId: lead, role: "lead" },
        });
        const [grandchild] = await createInvokedConversations(fixture.host, {
            invokingId: first as string,
            callId: "c2",
            agents: [request("tester")],
            actor: { kind: "agent", conversationId: first as string, role: "developer" },
        });

        const tree = (await fixture.call("conversations.invocations", { conversationId: lead })) as Tree;

        assert.equal(tree.id, lead);
        assert.equal(tree.role, "lead");
        assert.deepEqual(
            tree.invoked.map((node) => [node.id, node.role]),
            [
                [first, "developer"],
                [second, "reviewer"],
            ],
        );
        assert.deepEqual(
            tree.invoked[0]?.invoked.map((node) => [node.id, node.role, node.invoked]),
            [[grandchild, "tester", []]],
        );
        assert.equal(typeof tree.invoked[0]?.status, "string");
    });

    it("returns a conversation that invoked nothing with an empty list", async () => {
        const fixture = await openFixture();
        const lead = await fixture.seated();

        const tree = (await fixture.call("conversations.invocations", { conversationId: lead })) as Tree;

        assert.deepEqual(tree.invoked, []);
    });

    it("rejects an unknown id with not_found and a missing id with invalid_input", async () => {
        const fixture = await openFixture();
        assert.equal(
            await rejectionCode(fixture.call("conversations.invocations", { conversationId: "999" })),
            "not_found",
        );
        assert.equal(await rejectionCode(fixture.call("conversations.invocations", {})), "invalid_input");
    });
});

describe("conversations.entries", () => {
    it("pages the stored entries oldest first with a cursor, including entries before a reset", async () => {
        const fixture = await openFixture();
        const id = await fixture.newConversation();
        await exchange(fixture, id, "before");
        await resetConversation(fixture.host, id);
        await exchange(fixture, id, "after");
        const everything: EntriesResult["entries"] = [];
        let after: string | undefined;
        let pages = 0;

        do {
            const page = (await fixture.call("conversations.entries", {
                conversationId: id,
                limit: 2,
                ...(after !== undefined && { after }),
            })) as EntriesResult;
            assert.ok(page.entries.length <= 2);
            everything.push(...page.entries);
            after = page.next;
            pages++;
        } while (after !== undefined);

        const unpaged = (await fixture.call("conversations.entries", { conversationId: id })) as EntriesResult;
        assert.ok(pages > 1);
        assert.deepEqual(everything, unpaged.entries);
        assert.equal(unpaged.next, undefined);
        const kinds = unpaged.entries.map((entry) => entry.kind);
        assert.ok(kinds.indexOf("pi.reset") > kinds.indexOf("pi.user"));
        assert.ok(kinds.lastIndexOf("pi.user") > kinds.indexOf("pi.reset"));
    });

    it("returns the seat records, the entries before a reset and each assistant entry with the seat that produced it", async () => {
        const fixture = await openFixture();
        const id = await fixture.seated({}, fixture.seatOf("developer"));
        await exchange(fixture, id, "one");
        await changeSeat(fixture.host, id, { seat: fixture.seatOf("reviewer"), actor });
        await exchange(fixture, id, "two");
        await resetWithSeat(fixture.host, id, { change: { seat: fixture.seatOf("tester"), actor } });
        await exchange(fixture, id, "three");

        const result = (await fixture.call("conversations.entries", { conversationId: id })) as {
            entries: { kind: string; seat?: { role: string } }[];
        };

        const kinds = result.entries.map((entry) => entry.kind);
        assert.equal(kinds.filter((kind) => kind === "intern.seat").length, 3);
        assert.ok(kinds.includes("pi.reset"));
        assert.equal(kinds.filter((kind) => kind === "pi.user").length, 3);
        assert.deepEqual(
            result.entries.filter((entry) => entry.kind === "pi.assistant").map((entry) => entry.seat?.role),
            ["developer", "reviewer", "tester"],
        );
    });

    it("attributes an assistant entry on a later page to the seat recorded on an earlier page", async () => {
        const fixture = await openFixture();
        const id = await fixture.seated({}, fixture.seatOf("developer"));
        await exchange(fixture, id, "one");
        const first = (await fixture.call("conversations.entries", { conversationId: id, limit: 1 })) as EntriesResult;
        assert.equal(first.entries[0]?.kind, "intern.seat");

        const rest = (await fixture.call("conversations.entries", {
            conversationId: id,
            after: first.next,
        })) as { entries: { kind: string; seat?: { role: string } }[] };

        const assistantEntries = rest.entries.filter((entry) => entry.kind === "pi.assistant");
        assert.ok(assistantEntries.length > 0);
        assert.ok(assistantEntries.every((entry) => entry.seat?.role === "developer"));
    });

    it("pages newest first with order descending, each next leading to older entries and repeating none", async () => {
        const fixture = await openFixture();
        const id = await fixture.newConversation();
        await exchange(fixture, id, "one");
        await exchange(fixture, id, "two");
        const ascending = (await fixture.call("conversations.entries", { conversationId: id })) as EntriesResult;
        const collected: EntriesResult["entries"] = [];
        let after: string | undefined;
        let pages = 0;

        do {
            const page = (await fixture.call("conversations.entries", {
                conversationId: id,
                order: "descending",
                limit: 2,
                ...(after !== undefined && { after }),
            })) as EntriesResult;
            collected.push(...page.entries);
            after = page.next;
            pages++;
        } while (after !== undefined);

        assert.ok(pages > 1);
        assert.deepEqual(
            collected.map((entry) => entry.id),
            ascending.entries.map((entry) => entry.id).reverse(),
        );
    });

    it("pages oldest first when order is ascending", async () => {
        const fixture = await openFixture();
        const id = await fixture.newConversation();
        await exchange(fixture, id, "one");
        const byDefault = (await fixture.call("conversations.entries", { conversationId: id })) as EntriesResult;

        const explicit = (await fixture.call("conversations.entries", {
            conversationId: id,
            order: "ascending",
        })) as EntriesResult;

        assert.deepEqual(explicit, byDefault);
    });

    it("rejects an order other than ascending or descending with invalid_input", async () => {
        const fixture = await openFixture();
        const id = await fixture.newConversation();
        for (const order of ["newest", "", "DESCENDING", 1, null]) {
            assert.equal(
                await rejectionCode(fixture.call("conversations.entries", { conversationId: id, order })),
                "invalid_input",
                `order ${String(order)}`,
            );
        }
    });

    it("attributes each assistant entry to its seat on descending pages, the first page and later ones", async () => {
        const fixture = await openFixture();
        const id = await fixture.seated({}, fixture.seatOf("developer"));
        await exchange(fixture, id, "one");
        await changeSeat(fixture.host, id, { seat: fixture.seatOf("reviewer"), actor });
        await exchange(fixture, id, "two");
        await changeSeat(fixture.host, id, { seat: fixture.seatOf("tester"), actor });
        await exchange(fixture, id, "three");
        type SeatedEntries = { entries: { kind: string; seat?: { role: string } }[]; next?: string };
        const roles: (string | undefined)[] = [];
        let after: string | undefined;

        do {
            const page = (await fixture.call("conversations.entries", {
                conversationId: id,
                order: "descending",
                limit: 1,
                ...(after !== undefined && { after }),
            })) as SeatedEntries;
            for (const entry of page.entries) if (entry.kind === "pi.assistant") roles.push(entry.seat?.role);
            after = page.next;
        } while (after !== undefined);

        assert.deepEqual(roles, ["tester", "reviewer", "developer"]);
    });

    it("answers 200 entries for a descending limit of 200 on a conversation with more", async () => {
        const fixture = await openFixture();
        const id = await fixture.newConversation();
        for (let exchanges = 0; exchanges < 105; exchanges++) await exchange(fixture, id, `message ${exchanges}`);

        const page = (await fixture.call("conversations.entries", {
            conversationId: id,
            order: "descending",
            limit: 200,
        })) as EntriesResult;

        assert.equal(page.entries.length, 200);
        assert.equal(page.entries[0]?.id, await fixture.host.readNewestEntryId(id));
        assert.notEqual(page.next, undefined);
    });

    it("keeps entries from before a compaction", async () => {
        const fixture = await openFixture();
        const id = await fixture.newConversation();
        await exchange(fixture, id, "one");
        await exchange(fixture, id, "two");
        await compactConversation(fixture.host, id);

        const result = (await fixture.call("conversations.entries", { conversationId: id })) as EntriesResult;

        const kinds = result.entries.map((entry) => entry.kind);
        assert.equal(kinds.filter((kind) => kind === "pi.user").length, 2);
        assert.ok(kinds.includes("pi.compaction"));
    });

    it("rejects limits outside 1 to 500 with invalid_input and an unknown id with not_found", async () => {
        const fixture = await openFixture();
        const id = await fixture.newConversation();
        for (const limit of [0, 501, -1, 1.5, "10"]) {
            assert.equal(
                await rejectionCode(fixture.call("conversations.entries", { conversationId: id, limit })),
                "invalid_input",
                `limit ${String(limit)}`,
            );
        }
        assert.equal(
            await rejectionCode(fixture.call("conversations.entries", { conversationId: "999" })),
            "not_found",
        );
    });

    it("rejects a cursor the host never returned with invalid_input", async () => {
        const fixture = await openFixture();
        const id = await fixture.newConversation();
        for (const after of ["not json", '"text"', "42", '{"bogus":true}']) {
            assert.equal(
                await rejectionCode(fixture.call("conversations.entries", { conversationId: id, after })),
                "invalid_input",
                `after ${after}`,
            );
        }
    });
});

type TranscriptEntry = { id: string; kind: string; data: unknown };
type Message = { role: string; content: unknown; timestamp: number };

const reportActor: SeatActor = { kind: "agent", conversationId: "7", role: "reviewer" };

async function placeReport(fixture: Fixture, conversationId: string, record: ReportRecord): Promise<void> {
    const { submissionId } = await submitInput(fixture.host, conversationId, {
        content: record.content,
        requestId: "report-request",
        busyMode: "followUp",
        entry: { kind: REPORT_KIND, data: record },
    });
    await fixture.settle(submissionId);
}

async function steer(fixture: Fixture, conversationId: string, content: string): Promise<string> {
    const placed = await steerConversation(fixture.host, conversationId, {
        content,
        mode: "followUp",
        actor,
        requestId: "steer-request",
    });
    assert.equal(placed.held, false);
    return placed.submissionId as string;
}

async function transcriptOf(fixture: Fixture, conversationId: string): Promise<TranscriptEntry[]> {
    const result = (await fixture.call("conversations.entries", { conversationId })) as { entries: TranscriptEntry[] };
    return result.entries;
}

describe("conversations.entries shows report and steer entries by their own data", () => {
    it("returns an intern.report entry with its stored actor and content", async () => {
        const fixture = await openFixture();
        const id = await fixture.newConversation();
        const record: ReportRecord = { actor: reportActor, content: "the review is done" };
        await placeReport(fixture, id, record);

        const report = (await transcriptOf(fixture, id)).find((entry) => entry.kind === REPORT_KIND);

        assert.deepEqual(report?.data, record);
    });

    it("returns an intern.steer entry with its stored actor, mode and content", async () => {
        const fixture = await openFixture();
        const id = await fixture.newConversation();
        await fixture.settle(await steer(fixture, id, "use the other approach"));

        const steered = (await transcriptOf(fixture, id)).find((entry) => entry.kind === "intern.steer");

        assert.deepEqual(withoutTime(steered?.data as object), {
            actor,
            mode: "followUp",
            content: "use the other approach",
        });
    });

    it("returns pi.user and pi.assistant entries as their model messages", async () => {
        const fixture = await openFixture();
        const id = await fixture.newConversation();
        await exchange(fixture, id, "hello");

        const entries = await transcriptOf(fixture, id);
        const user = entries.find((entry) => entry.kind === "pi.user")?.data as Message[];
        const assistant = entries.find((entry) => entry.kind === "pi.assistant")?.data as Message[];

        assert.equal(user[0]?.role, "user");
        assert.equal(assistant[0]?.role, "assistant");
    });

    it("keeps the stored model message of a report or steer entry as the input's user message", async () => {
        const fixture = await openFixture();
        const id = await fixture.newConversation();
        await placeReport(fixture, id, { actor: reportActor, content: "report text" });
        await fixture.settle(await steer(fixture, id, "steer text"));

        const conversation = await internalHarness(fixture.host).conversation(Number(id) as never, BACKGROUND_CONTEXT);
        const page = await conversation?.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT);
        const modelOf = (kind: string) =>
            ((page?.items.find((entry) => entry.kind === kind)?.model ?? []) as unknown as Message[])[0];

        assert.equal(modelOf(REPORT_KIND)?.role, "user");
        assert.deepEqual(modelOf(REPORT_KIND)?.content, "report text");
        assert.equal(modelOf("intern.steer")?.role, "user");
        assert.deepEqual(modelOf("intern.steer")?.content, "steer text");
    });

    it("keeps conversations.context showing a report entry by its model message", async () => {
        const fixture = await openFixture();
        const id = await fixture.newConversation();
        await placeReport(fixture, id, { actor: reportActor, content: "report text" });

        const context = (await fixture.call("conversations.context", { conversationId: id })) as TranscriptEntry[];
        const report = context.find((entry) => entry.kind === REPORT_KIND)?.data as Message[];

        assert.equal(report[0]?.role, "user");
        assert.ok(JSON.stringify(report[0]?.content).includes("report text"));
    });

    it("reports the timestamp of a steer message as lastActivity while the model is still answering it", async () => {
        const fixture = await openFixture({ delayMs: BUSY_DELAY_MS * 5 });
        const id = await fixture.newConversation();
        const submissionId = await steer(fixture, id, "steer text");
        await pollUntil(async () => (await transcriptOf(fixture, id)).some((entry) => entry.kind === "intern.steer"));

        const context = (await fixture.call("conversations.context", { conversationId: id })) as TranscriptEntry[];
        const steerMessage = context.find((entry) => entry.kind === "intern.steer")?.data as Message[];
        const listing = (await fixture.call("conversations.get", { conversationId: id })) as { lastActivity: string };

        assert.equal(listing.lastActivity, new Date(steerMessage[0]?.timestamp as number).toISOString());
        await fixture.settle(submissionId);
    });
});

describe("conversations.entries shows an intern.skills entry by its own data", () => {
    it("returns the entry with its actor, skill, change and set", async () => {
        const fixture = await openFixture();
        const id = await fixture.seated();
        await setEnabledSkill(fixture.host, id, { name: "review", enable: true, actor }, () => []);

        const recorded = (await transcriptOf(fixture, id)).find((entry) => entry.kind === SKILLS_RECORD_KIND);

        const expected: SkillsRecord = { actor, skill: "review", change: "enabled", enabledSkills: ["review"] };
        assert.deepEqual(withoutTime(recorded?.data as object | undefined), expected);
    });
});

describe("conversations.context", () => {
    it("returns only the entries the model sees now after a reset", async () => {
        const fixture = await openFixture();
        const id = await fixture.newConversation();
        await exchange(fixture, id, "before");
        await resetConversation(fixture.host, id);
        await exchange(fixture, id, "after");

        const context = (await fixture.call("conversations.context", {
            conversationId: id,
        })) as EntriesResult["entries"];
        const stored = (await fixture.call("conversations.entries", { conversationId: id })) as EntriesResult;

        const texts = JSON.stringify(context);
        assert.ok(texts.includes("after"));
        assert.ok(!texts.includes("before"));
        assert.ok(context.length < stored.entries.length);
    });

    it("rejects an unknown id with not_found", async () => {
        const fixture = await openFixture();
        assert.equal(
            await rejectionCode(fixture.call("conversations.context", { conversationId: "999" })),
            "not_found",
        );
    });
});

describe("read operations leave state unchanged", () => {
    it("is read kind for all five operations", () => {
        assert.deepEqual(
            conversationReadOperations.map((operation) => operation.kind),
            ["read", "read", "read", "read", "read"],
        );
    });

    it("changes no conversation's entries and no daemon document when every operation runs", async () => {
        const fixture = await openFixture();
        const ids = [await fixture.newConversation(), await fixture.newConversation()];
        for (const id of ids) await exchange(fixture, id, "hello");
        const harness = internalHarness(fixture.host);
        const snapshot = async () => ({
            entries: await Promise.all(ids.map((id) => fixture.call("conversations.entries", { conversationId: id }))),
            documents: await Promise.all(daemonDocuments.map((doc) => harness.snapshot(doc, BACKGROUND_CONTEXT))),
        });
        const before = await snapshot();

        await fixture.call("conversations.list");
        for (const id of ids) {
            await fixture.call("conversations.get", { conversationId: id });
            await fixture.call("conversations.entries", { conversationId: id, limit: 1 });
            await fixture.call("conversations.context", { conversationId: id });
            await fixture.call("conversations.invocations", { conversationId: id });
        }

        assert.deepEqual(await snapshot(), before);
        assert.ok(before.documents.some((document) => document !== undefined));
    });
});

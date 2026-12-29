/**
 * `offerPlaceTools` (S-001 REQ-003, AC-003.8, AC-003.9; S-011 REQ-003, REQ-004; ADR-001 decision 4): at every start each open
 * conversation gets the tool names its place offers and its stored seat lacks, in the seat and in the agent's tool
 * selection, in one commit, and nothing else of it changes.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type FauxProviderRegistration, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { AgentDoc, type ConversationId, configure } from "@earendil-works/pi-durable";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { DaemonComponent, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { toConversationId } from "../../src/host/conversation_id.ts";
import { type HarnessHost, internalDatabase, internalHarness } from "../../src/host/harness_host.ts";
import {
    conversationMetaDoc,
    createSeatedConversation,
    type JobLinks,
    offerPlaceTools,
    readConversationMeta,
} from "../../src/host/seating.ts";
import { EMAIL_REMINDER_TOOL_NAMES, MAIL_TOOL_NAMES, type Seat } from "../../src/roles/role_model.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const context = BACKGROUND_CONTEXT;
const quietLogger = createLogger({ stream: { write: () => true } });

async function newEnv(): Promise<{ env: HermeticEnv; fake: FauxProviderRegistration }> {
    const env = await createHermeticEnv();
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    deferCleanup(() => fake.unregister());
    fake.setResponses([() => fauxAssistantMessage("ok")]);
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: fake.getModel().provider, defaultModel: "model-one" }),
    );
    return { env, fake };
}

async function boot(env: HermeticEnv, fake: FauxProviderRegistration) {
    const agents = await createAgentsComponent({ logger: quietLogger });
    let captured: ServiceContext | undefined;
    const probe: DaemonComponent = {
        name: "probe",
        start: async (ctx) => {
            captured = ctx;
        },
    };
    const provider = fake.getModel().provider;
    const daemon = runTestDaemon({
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
    await until("the daemon to become ready", () => daemon.phase() === "ready", { timeoutMs: WAIT_MS });
    return { agents, daemon, host: (captured as ServiceContext).host };
}

type Booted = Awaited<ReturnType<typeof boot>>;

const FRONT_DESK_NEW = ["set_reminder", "change_reminder", "cancel_reminder", "list_reminders", "read_clock"];
const EMAIL_LEAD_NEW = [...EMAIL_REMINDER_TOOL_NAMES];
// The tools of email triage (CR-013): the mail settings tools of the front desk, and set_category of an email job's lead.
const FRONT_DESK_MAIL_SETTINGS = [
    "list_mail_accounts",
    "read_mail_account",
    "create_mail_account",
    "change_mail_account",
    "test_mail_account",
    "remove_mail_account",
    "read_mail_notices",
    "set_mail_notices",
];
const EMAIL_LEAD_CATEGORY = ["set_category"];
const ACTOR = { kind: "team_member", wayIn: "cli" } as const;
const WAYS = {
    frontDesk: { jobId: null, isLead: false, origin: { kind: "front_desk" }, depth: 0 },
    emailLead: { jobId: "job-email", isLead: true, origin: { kind: "request", wayIn: "email" }, depth: 0 },
    cliLead: { jobId: "job-cli", isLead: true, origin: { kind: "request", wayIn: "cli" }, depth: 0 },
    invoked: { jobId: "job-email", isLead: false, origin: { kind: "invocation", conversationId: "1" }, depth: 1 },
} satisfies Record<string, JobLinks>;

const agentDocOf = async (host: HarnessHost, id: string) =>
    await internalHarness(host).snapshot(AgentDoc, Number(id) as ConversationId, context);
const agentToolsOf = async (host: HarnessHost, id: string) => (await agentDocOf(host, id))?.tools as string[];
const metaOf = async (host: HarnessHost, id: string) => await readConversationMeta(host, id);
const entryIdsOf = async (host: HarnessHost, id: string) =>
    (await host.readEntries(id, { limit: 100 })).entries.map((entry) => entry.id);
const sorted = (names: readonly string[] | undefined) => [...(names ?? [])].sort();

/** Removes `names` from the stored seat and the agent's selection, as a seat written before this version lacks them. */
async function makeOlder(host: HarnessHost, conversationId: string, names: readonly string[]): Promise<void> {
    const id = toConversationId(conversationId);
    await internalHarness(host).commit(async (tx) => {
        const meta = await tx.doc(conversationMetaDoc, id);
        meta.seat.tools = meta.seat.tools.filter((name) => !names.includes(name));
        await configure(tx, id, { tools: meta.seat.tools.map((name) => ({ name }) as never) });
    }, context);
}

async function seat(
    booted: Booted,
    input: { ways: JobLinks; withMailTool?: boolean; frontDesk?: boolean; lacks: readonly string[] },
): Promise<string> {
    const { agents, host } = booted;
    const base = agents.runtime().catalog.seatFor("bob", {}, input.frontDesk === true ? "front_desk" : "job");
    const tools =
        input.withMailTool === true ? [...base.tools, ...MAIL_TOOL_NAMES, ...EMAIL_REMINDER_TOOL_NAMES] : base.tools;
    const { conversationId } = await createSeatedConversation(host, {
        scope: "place-tools",
        key: `seat-${Math.random()}`,
        job: input.ways,
        seat: { ...base, tools, workspace: base.workspace } as Seat,
        actor: ACTOR,
    });
    await makeOlder(host, conversationId, input.lacks);
    return conversationId;
}

async function close(host: HarnessHost, conversationId: string): Promise<void> {
    await internalHarness(host).commit(async (tx) => {
        (await tx.doc(conversationMetaDoc, toConversationId(conversationId))).closed = true;
    }, context);
}

type State = { meta: unknown; agent: unknown; entries: string[] };
const stateOf = async (host: HarnessHost, id: string): Promise<State> => ({
    meta: await metaOf(host, id),
    agent: await agentDocOf(host, id),
    entries: await entryIdsOf(host, id),
});
const withoutTools = (state: State) => {
    const { seat: stored, ...meta } = state.meta as { seat: { tools: string[] } };
    const { tools: _tools, ...agent } = state.agent as { tools: unknown };
    return { meta: { ...meta, seat: { ...stored, tools: undefined } }, agent, entries: state.entries };
};

// One start of the daemon over seats written before this version, read by the tests of the describe that follows.
type World = { ids: Record<string, string>; before: Record<string, State>; after: Booted };
let world: World;

before(async () => {
    const { env, fake } = await newEnv();
    const first = await boot(env, fake);
    const ids = {
        frontDesk: await seat(first, { ways: WAYS.frontDesk, frontDesk: true, lacks: FRONT_DESK_NEW }),
        emailLead: await seat(first, { ways: WAYS.emailLead, lacks: EMAIL_LEAD_NEW }),
        cliLeadWithMail: await seat(first, { ways: WAYS.cliLead, withMailTool: true, lacks: EMAIL_LEAD_NEW }),
        invokedWithMail: await seat(first, { ways: WAYS.invoked, withMailTool: true, lacks: EMAIL_LEAD_NEW }),
        cliLeadNoMail: await seat(first, { ways: WAYS.cliLead, lacks: EMAIL_LEAD_NEW }),
        invokedNoMail: await seat(first, { ways: WAYS.invoked, lacks: EMAIL_LEAD_NEW }),
        closedEmailLead: await seat(first, { ways: WAYS.emailLead, lacks: EMAIL_LEAD_NEW }),
        closedFrontDesk: await seat(first, { ways: WAYS.frontDesk, frontDesk: true, lacks: FRONT_DESK_NEW }),
        frontDeskNoMailSettings: await seat(first, {
            ways: WAYS.frontDesk,
            frontDesk: true,
            lacks: FRONT_DESK_MAIL_SETTINGS,
        }),
        emailLeadNoCategory: await seat(first, { ways: WAYS.emailLead, lacks: EMAIL_LEAD_CATEGORY }),
        cliLeadNoCategory: await seat(first, { ways: WAYS.cliLead, lacks: EMAIL_LEAD_CATEGORY }),
    };
    await close(first.host, ids.closedEmailLead);
    await close(first.host, ids.closedFrontDesk);
    const beforeStates: Record<string, State> = {};
    for (const [name, id] of Object.entries(ids)) beforeStates[name] = await stateOf(first.host, id);
    await first.daemon.stop();
    world = { ids, before: beforeStates, after: await boot(env, fake) };
});

const toolsAfter = async (name: string) => await metaOf(world.after.host, world.ids[name] as string);

describe("a daemon start over seats written before this version (AC-003.8)", () => {
    it("AC-1 offers the front desk the four reminder tools and read_clock in its seat and its agent", async () => {
        const id = world.ids.frontDesk as string;
        const base = world.after.agents.runtime().catalog.seatFor("bob", {}, "front_desk").tools;
        assert.deepEqual(sorted((await toolsAfter("frontDesk"))?.seat.tools), sorted(base));
        assert.deepEqual(sorted(await agentToolsOf(world.after.host, id)), sorted(base));
        assert.ok(FRONT_DESK_NEW.every((name) => base.includes(name)));
    });

    it("AC-1 offers the lead of an email job set_email_reminder and read_clock, in its seat and its agent", async () => {
        const id = world.ids.emailLead as string;
        for (const tools of [(await toolsAfter("emailLead"))?.seat.tools, await agentToolsOf(world.after.host, id)]) {
            assert.ok(EMAIL_LEAD_NEW.every((name) => tools?.includes(name)));
        }
    });

    it("AC-1 offers the lead of a command-line job with the mail tools set_email_reminder and read_clock", async () => {
        const id = world.ids.cliLeadWithMail as string;
        for (const tools of [
            (await toolsAfter("cliLeadWithMail"))?.seat.tools,
            await agentToolsOf(world.after.host, id),
        ]) {
            assert.ok(EMAIL_LEAD_NEW.every((name) => tools?.includes(name)));
        }
    });

    it("AC-1 offers an agent invoked in a job, holding the mail tools, set_email_reminder and read_clock", async () => {
        const tools = (await toolsAfter("invokedWithMail"))?.seat.tools;
        assert.ok(EMAIL_LEAD_NEW.every((name) => tools?.includes(name)));
    });

    for (const name of ["frontDesk", "emailLead", "cliLeadWithMail"]) {
        it(`AC-2 leaves everything of the ${name} seat but its tools, and its transcript, as it was`, async () => {
            const id = world.ids[name] as string;
            const before = withoutTools(world.before[name] as State);
            assert.deepEqual(withoutTools(await stateOf(world.after.host, id)), before);
        });

        it(`AC-2 keeps the other tools of the ${name} seat and its agent, in order, ahead of the new names`, async () => {
            const id = world.ids[name] as string;
            const older = (world.before[name] as State).meta as { seat: { tools: string[] } };
            const olderAgent = (world.before[name] as State).agent as { tools: string[] };
            assert.deepEqual((await toolsAfter(name))?.seat.tools.slice(0, older.seat.tools.length), older.seat.tools);
            assert.deepEqual(
                (await agentToolsOf(world.after.host, id)).slice(0, olderAgent.tools.length),
                olderAgent.tools,
            );
        });
    }

    for (const name of ["cliLeadNoMail", "invokedNoMail", "closedEmailLead", "closedFrontDesk"]) {
        it(`AC-4 leaves the ${name} seat, its agent and its transcript as they were`, async () => {
            assert.deepEqual(await stateOf(world.after.host, world.ids[name] as string), world.before[name]);
        });
    }
});

describe("a daemon start over seats written before email triage's tools (AC-003.9)", () => {
    for (const [name, names] of [
        ["frontDeskNoMailSettings", FRONT_DESK_MAIL_SETTINGS],
        ["emailLeadNoCategory", EMAIL_LEAD_CATEGORY],
    ] as const) {
        it(`offers the ${name} seat ${names.join(", ")}, in its seat and its agent`, async () => {
            const id = world.ids[name] as string;
            for (const tools of [(await toolsAfter(name))?.seat.tools, await agentToolsOf(world.after.host, id)]) {
                assert.ok(
                    names.every((tool) => tools?.includes(tool)),
                    String(tools),
                );
            }
        });

        it(`leaves everything of the ${name} seat but its tools, and its other tools, as they were`, async () => {
            const id = world.ids[name] as string;
            const before = world.before[name] as State;
            assert.deepEqual(withoutTools(await stateOf(world.after.host, id)), withoutTools(before));
            const older = (before.meta as { seat: { tools: string[] } }).seat.tools;
            assert.deepEqual((await toolsAfter(name))?.seat.tools.slice(0, older.length), older);
        });
    }

    it("leaves a command-line job's lead without set_category", async () => {
        const id = world.ids.cliLeadNoCategory as string;
        assert.deepEqual(await stateOf(world.after.host, id), world.before.cliLeadNoCategory);
    });
});

describe("offerPlaceTools (AC-003.8)", () => {
    // The database's own count of the rows its writes changed; a commit that writes nothing leaves it as it was.
    async function changesBy(host: HarnessHost, run: () => Promise<void>): Promise<number> {
        const totalChanges = () => Number(internalDatabase(host).prepare("SELECT total_changes() AS n").get()?.n);
        const before = totalChanges();
        await run();
        return totalChanges() - before;
    }

    it("AC-3 writes nothing when no open conversation lacks a name", async () => {
        const { env, fake } = await newEnv();
        const booted = await boot(env, fake);
        await seat(booted, { ways: WAYS.frontDesk, frontDesk: true, lacks: [] });
        await seat(booted, { ways: WAYS.emailLead, lacks: [] });
        await seat(booted, { ways: WAYS.cliLead, withMailTool: true, lacks: [] });
        await seat(booted, { ways: WAYS.cliLead, lacks: EMAIL_LEAD_NEW });

        const changes = await changesBy(booted.host, () => offerPlaceTools(booted.host));

        assert.equal(changes, 0);
    });

    it("AC-3 writes the names of two conversations once and nothing on the next call", async () => {
        const { env, fake } = await newEnv();
        const booted = await boot(env, fake);
        await seat(booted, { ways: WAYS.emailLead, lacks: EMAIL_LEAD_NEW });
        await seat(booted, { ways: WAYS.frontDesk, frontDesk: true, lacks: FRONT_DESK_NEW });

        const first = await changesBy(booted.host, () => offerPlaceTools(booted.host));
        const second = await changesBy(booted.host, () => offerPlaceTools(booted.host));

        assert.ok(first > 0);
        assert.equal(second, 0);
    });

    it("AC-1 leaves an agent selection that is unset unset, and offers the names in the seat", async () => {
        const { env, fake } = await newEnv();
        const booted = await boot(env, fake);
        const id = await seat(booted, { ways: WAYS.emailLead, lacks: EMAIL_LEAD_NEW });
        await internalHarness(booted.host).commit(async (tx) => {
            await configure(tx, toConversationId(id), { tools: null as never });
        }, context);
        const unset = (await agentDocOf(booted.host, id))?.tools;

        await offerPlaceTools(booted.host);

        const stored = (await metaOf(booted.host, id))?.seat.tools;
        assert.ok(EMAIL_LEAD_NEW.every((name) => stored?.includes(name)));
        assert.deepEqual((await agentDocOf(booted.host, id))?.tools, unset);
    });

    it("AC-1 does not repeat a name the agent's selection already holds", async () => {
        const { env, fake } = await newEnv();
        const booted = await boot(env, fake);
        const id = await seat(booted, { ways: WAYS.emailLead, lacks: [] });
        await internalHarness(booted.host).commit(async (tx) => {
            const meta = await tx.doc(conversationMetaDoc, toConversationId(id));
            meta.seat.tools = meta.seat.tools.filter((name) => name !== "read_clock");
        }, context);

        await offerPlaceTools(booted.host);

        const tools = await agentToolsOf(booted.host, id);
        assert.equal(tools.filter((name) => name === "read_clock").length, 1);
        assert.ok((await metaOf(booted.host, id))?.seat.tools.includes("read_clock"));
    });
});

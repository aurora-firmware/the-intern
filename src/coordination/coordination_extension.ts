/**
 * The coordination extension (S-001 REQ-006, Agent coordination): the tools an agent uses to work with other agents. It
 * is built before the host opens, like the admission extension, so it takes the host and the agents runtime as
 * functions that are bound once startup has reached them.
 */

import {
    type CompactionInput,
    CompactionTask,
    defineExtension,
    defineTool,
    type Extension,
    InboxDoc,
    LiveDoc,
    ResetEntry,
    type ToolExecutionApi,
    type ToolExecutionResult,
    type Tx,
} from "@earendil-works/pi-durable";
import { type Static, Type } from "typebox";
import type { AgentsRuntime } from "../agents/agents_component.ts";
import { readFrontDeskId } from "../desk/front_desk.ts";
import { HostNotFoundError } from "../host/conversation_control.ts";
import { toConversationId } from "../host/conversation_id.ts";
import type { HarnessHost } from "../host/harness_host.ts";
import { createInvokedConversations, InvocationDepthError, type InvocationRequest } from "../host/invocation.ts";
import {
    ConversationClosedError,
    inOpenConversation,
    isConversationClosed,
    JobHeldError,
} from "../host/job_section.ts";
import { firstWaitingEntryId, markWaiting } from "../host/model_wait.ts";
import {
    type ContextMode,
    type ParkedState,
    readConversationMeta,
    type SeatChange,
    seatWrites,
} from "../host/seating.ts";
import { steerConversation } from "../host/steering.ts";
import { RoleRefusedError } from "../roles/role_catalog.ts";
import type { Seat } from "../roles/role_model.ts";
import { WorkspaceRefusedError } from "../workspaces/workspace_registry.ts";

export const COORDINATION_EXTENSION_NAME = "intern.coordination";

export type CoordinationOptions = {
    host(): HarnessHost;
    runtime(): AgentsRuntime;
    /** The text of the job-lifecycle instructions' `part.md`, read afresh at each call. */
    partInstructions(): Promise<string | undefined>;
};

type HandoffArguments = {
    role: string;
    model?: string;
    thinkingLevel?: string;
    workspace?: string;
    contextMode: ContextMode;
    note?: string;
};

const handoffParameters = Type.Object({
    role: Type.String({ description: "The role of the new agent." }),
    model: Type.Optional(Type.String({ description: "A model for the new agent, instead of the role's." })),
    thinkingLevel: Type.Optional(Type.String({ description: "A thinking level, instead of the role's." })),
    workspace: Type.Optional(Type.String({ description: "A registered workspace, instead of the role's." })),
    contextMode: Type.Union([Type.Literal("full"), Type.Literal("compact"), Type.Literal("clean")], {
        description: "full keeps the context, compact summarizes it guided by the note, clean starts from the note.",
    }),
    note: Type.Optional(Type.String({ description: "The handoff note. Required for compact and clean." })),
});

const textResult = (text: string, isError = false): ToolExecutionResult => ({
    output: [{ type: "text", text }],
    ...(isError && { isError }),
});

// A tool called from a closed conversation acts on nothing (S-001 REQ-026): its refusal names the conversation.
async function closedRefusal(options: CoordinationOptions, api: ToolExecutionApi): Promise<string | undefined> {
    const conversationId = String(api.conversationId);
    if (!(await isConversationClosed(options.host(), conversationId))) return undefined;
    return new ConversationClosedError(conversationId).message;
}

const invokedAgentParameters = Type.Object({
    role: Type.String({ description: "The role of the invoked agent." }),
    model: Type.Optional(Type.String({ description: "A model for the invoked agent, instead of the role's." })),
    thinkingLevel: Type.Optional(Type.String({ description: "A thinking level, instead of the role's." })),
    workspace: Type.Optional(Type.String({ description: "A registered workspace, instead of the role's." })),
    contextMode: Type.Union([Type.Literal("full"), Type.Literal("compact"), Type.Literal("clean")], {
        description: "full forks your context, compact forks and summarizes it, clean starts from the job prompt.",
    }),
    jobPrompt: Type.String({ description: "The part of the job the invoked agent does." }),
});

const invokeParameters = Type.Object({
    agents: Type.Array(invokedAgentParameters, { minItems: 1, description: "The agents to invoke, run in parallel." }),
    // biome-ignore lint/suspicious/noThenProperty: `then` is the parameter name the specification gives the tool
    then: Type.Union([Type.Literal("steerable"), Type.Literal("parked")], {
        description: "steerable keeps your run going; parked ends it until the invoked agents report.",
    }),
});

type InvokedAgentArguments = Static<typeof invokedAgentParameters>;

// An unknown role keeps the refused name and lists the roles that exist, so the agent need not guess again.
function refusalText(runtime: AgentsRuntime, error: RoleRefusedError | WorkspaceRefusedError): string {
    if (!(error instanceof RoleRefusedError) || error.kind !== "not_found") return error.message;
    const names = runtime.catalog.list().map((role) => role.name);
    return `${error.message}. The roles are: ${names.join(", ")}`;
}

function resolveSeat(runtime: AgentsRuntime, args: HandoffArguments): Seat | string {
    const { role, contextMode, note, ...overrides } = args;
    if (contextMode !== "full" && (note === undefined || note === "")) {
        return `A ${contextMode} handoff needs a note: it is the new agent's guide to the work.`;
    }
    try {
        return runtime.catalog.seatFor(role, overrides);
    } catch (error) {
        if (error instanceof RoleRefusedError || error instanceof WorkspaceRefusedError) {
            return refusalText(runtime, error);
        }
        throw error;
    }
}

// The note becomes the only input of the new context. The tool is running, so the conversation is busy: the reset and
// the input queue in the inbox and land together at the boundary after the tool round, which starts the next run
// without the conversation ever being idle.
async function queueCleanContext(tx: Tx, conversationId: ToolExecutionApi["conversationId"], note: string) {
    const items = (await tx.doc(InboxDoc, conversationId)).items;
    const reset = await tx.createSubmission({ conversationId, type: "write", status: "queued" });
    items.push({
        id: reset.id,
        mode: "write",
        entry: { kind: ResetEntry.kind, head: "self", data: { at: Date.now() } },
    } as never);
    const input = await tx.createSubmission({ conversationId, type: "input", status: "queued" });
    items.push({ id: input.id, mode: "followUp", content: note } as never);
}

async function compactWithNote(
    host: HarnessHost,
    api: ToolExecutionApi,
    change: SeatChange,
    context: never,
): Promise<string | undefined> {
    const conversationId = String(api.conversationId);
    // One commit writes the seat change and, with no model, the fact that keeps the compaction (ADR-014 decision 3): a
    // crash never leaves the seat without the compaction. The entry scan for the fact's order comes before the first
    // table write. With no model there is no compaction task: the release runs it, and the run ends `no_model`.
    const taskId = await inOpenConversation(host, conversationId, () =>
        api.commit(async (tx) => {
            const scanned = { order: await firstWaitingEntryId(tx, toConversationId(conversationId)) };
            await seatWrites(tx, conversationId, change);
            if (change.seat.model === null) {
                await markWaiting(
                    tx,
                    conversationId,
                    change.note === undefined ? {} : { instructions: change.note },
                    scanned,
                    host,
                );
                return undefined;
            }
            const input: CompactionInput = {
                reason: "manual",
                ...(change.note !== undefined && { instructions: change.note }),
            };
            return tx.createTask(CompactionTask, input, {
                ownership: { kind: "task", taskId: api.taskId },
                abandonOnRestart: true,
            });
        }, context),
    );
    if (taskId === undefined) return undefined;
    const settled = await api.waitForTask(taskId, context);
    const { outcome } = settled.state;
    return outcome.status === "completed" ? undefined : `the compaction did not finish (${outcome.status})`;
}

// The seat commit, and for Compact the commit that creates the compaction task, run in the job's section after the
// closed check, so the job's close never falls between the check and the commit (S-001 REQ-026). The compaction is
// awaited after the section is released. Returns why a compaction did not finish, if it did not.
async function commitSeatChange(
    host: HarnessHost,
    api: ToolExecutionApi,
    change: SeatChange,
    context: never,
): Promise<string | undefined> {
    if (change.contextMode === "compact") return compactWithNote(host, api, change, context);
    const conversationId = String(api.conversationId);
    await inOpenConversation(host, conversationId, () =>
        api.commit(async (tx) => {
            await seatWrites(tx, conversationId, change);
            if (change.contextMode === "clean") await queueCleanContext(tx, api.conversationId, change.note as string);
        }, context),
    );
    return undefined;
}

const handoffTool = (options: CoordinationOptions) =>
    defineTool({
        name: "handoff",
        description:
            "Hand this conversation to a new agent of another role. Your own work ends here. The new agent starts " +
            "working at once in the same conversation.",
        parameters: handoffParameters,
        async execute(args, api, context) {
            const closed = await closedRefusal(options, api);
            if (closed !== undefined) return textResult(`The handoff was refused: ${closed}`, true);
            const seat = resolveSeat(options.runtime(), args);
            if (typeof seat === "string") return textResult(`The handoff was refused: ${seat}`, true);
            const conversationId = String(api.conversationId);
            const meta = await readConversationMeta(options.host(), conversationId);
            if (meta === undefined) throw new Error(`Conversation ${conversationId} is not a seated conversation`);
            const { contextMode, note } = args;
            const actor = { kind: "agent", conversationId, role: meta.seat.role } as const;
            const change: SeatChange = { seat, actor, contextMode, ...(note !== undefined && { note }) };
            try {
                const failure = await commitSeatChange(options.host(), api, change, context as never);
                if (failure !== undefined) return textResult(`The seat is now ${seat.role}, but ${failure}.`, true);
            } catch (error) {
                if (error instanceof ConversationClosedError) {
                    return textResult(`The handoff was refused: ${error.message}`, true);
                }
                throw error;
            }
            return textResult(`This conversation is now handled by a new ${seat.role} agent.`);
        },
    });

// The park continues the invoking conversation on each report; "all" exists in the host for tests (S-001 REQ-019).
const PARK_ON_EACH_REPORT: ParkedState = { waitingFor: "reports", continueOn: "each" };

function resolveInvocationSeats(runtime: AgentsRuntime, agents: InvokedAgentArguments[]): InvocationRequest[] | string {
    const requests: InvocationRequest[] = [];
    for (const { role, contextMode, jobPrompt, ...overrides } of agents) {
        try {
            requests.push({ seat: runtime.catalog.seatFor(role, overrides), contextMode, jobPrompt });
        } catch (error) {
            if (error instanceof RoleRefusedError || error instanceof WorkspaceRefusedError) {
                return refusalText(runtime, error);
            }
            throw error;
        }
    }
    return requests;
}

// In pi-durable 1.12.0 `terminate` ends the run only when every call of the model turn asks for it, so the calls of the
// turn are read from the live state, which holds one slot per call. The newest entries are no sound source: each
// call's own task writes its result entry after the assistant entry, an unavailable call's included, so the results of
// calls that end first push the assistant entry out of any fixed window.
export async function countCallsOfRound(api: ToolExecutionApi, context: never): Promise<number> {
    const live = await api.snapshot(LiveDoc, api.conversationId, context);
    if (live?.tools === undefined) {
        throw new Error(
            `Conversation ${String(api.conversationId)} has no live tool calls to count for call ${api.callId}`,
        );
    }
    return live.tools.length;
}

const invokeTool = (options: CoordinationOptions) =>
    defineTool({
        name: "invoke",
        description:
            "Invoke one or more agents for parts of your job. They run in parallel, each in its own conversation of " +
            "this job. With steerable you keep working and can steer them; with parked your run ends and you continue " +
            "when they report. A parked invoke must be the only tool call of its turn.",
        parameters: invokeParameters,
        async execute(args, api, context) {
            const closed = await closedRefusal(options, api);
            if (closed !== undefined) {
                return textResult(`The invocation was refused: ${closed} Nothing was created.`, true);
            }
            if (args.then === "parked" && (await countCallsOfRound(api, context as never)) > 1) {
                return textResult(
                    "The invocation was refused: a parked invoke must be the only tool call of its turn. Nothing was created.",
                    true,
                );
            }
            const requests = resolveInvocationSeats(options.runtime(), args.agents);
            if (typeof requests === "string") return textResult(`The invocation was refused: ${requests}`, true);
            const invokingId = String(api.conversationId);
            const meta = await readConversationMeta(options.host(), invokingId);
            if (meta === undefined) throw new Error(`Conversation ${invokingId} is not a seated conversation`);
            const partText = await options.partInstructions();
            const isParked = args.then === "parked";
            try {
                const ids = await createInvokedConversations(options.host(), {
                    invokingId,
                    callId: api.callId,
                    agents: partText === undefined ? requests : requests.map((agent) => ({ ...agent, partText })),
                    actor: { kind: "agent", conversationId: invokingId, role: meta.seat.role },
                    ...(isParked && { parked: PARK_ON_EACH_REPORT }),
                });
                const result = textResult(`Invoked conversations: ${ids.join(", ")}.`);
                return isParked ? { ...result, control: { terminate: true } } : result;
            } catch (error) {
                if (error instanceof InvocationDepthError) {
                    return textResult(`The invocation was refused: ${error.message} Nothing was created.`, true);
                }
                // The invoking conversation's own check refuses before any creation; a closed invoked conversation
                // was created and closed with the others of the job.
                if (error instanceof ConversationClosedError) {
                    const created = error.conversationId === invokingId ? " Nothing was created." : "";
                    return textResult(`The invocation was refused: ${error.message}${created}`, true);
                }
                throw error;
            }
        },
    });

const steerParameters = Type.Object({
    conversationId: Type.String({ description: "The conversation to steer." }),
    message: Type.String({ description: "The message to send to the conversation." }),
    mode: Type.Union([Type.Literal("steer"), Type.Literal("followUp")], {
        description:
            "steer arrives after the conversation's current tool calls, followUp after its run ends. A parked " +
            "conversation holds either until it continues.",
    }),
});

const steerTool = (options: CoordinationOptions) =>
    defineTool({
        name: "steer",
        description:
            "Send a message to another conversation of the job, for example one you invoked. A running conversation " +
            "takes it after its current tool calls (steer) or after its run ends (followUp); a parked one holds it " +
            "until it continues.",
        parameters: steerParameters,
        async execute(args, api) {
            const closed = await closedRefusal(options, api);
            if (closed !== undefined) return textResult(`The steer was refused: ${closed}`, true);
            const steererId = String(api.conversationId);
            const meta = await readConversationMeta(options.host(), steererId);
            if (meta === undefined) throw new Error(`Conversation ${steererId} is not a seated conversation`);
            const { conversationId, message, mode } = args;
            if (conversationId === (await readFrontDeskId(options.host())))
                return textResult("The steer was refused: no agent can steer the front desk.", true);
            try {
                const { held } = await steerConversation(options.host(), conversationId, {
                    content: message,
                    mode,
                    actor: { kind: "agent", conversationId: steererId, role: meta.seat.role },
                    requestId: `steer:${steererId}:${api.callId}`,
                });
                return textResult(
                    held
                        ? `Conversation ${conversationId} is parked and will receive the message when it continues.`
                        : `The message was sent to conversation ${conversationId}.`,
                );
            } catch (error) {
                if (
                    error instanceof HostNotFoundError ||
                    error instanceof ConversationClosedError ||
                    error instanceof JobHeldError
                )
                    return textResult(`The steer was refused: ${error.message}`, true);
                throw error;
            }
        },
    });

export function createCoordinationExtension(options: CoordinationOptions): Extension {
    return defineExtension({
        name: COORDINATION_EXTENSION_NAME,
        tools: [handoffTool(options), invokeTool(options), steerTool(options)],
    });
}

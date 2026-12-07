/**
 * The intern's own agent tool (ADR-017 decision 4). A component defines its tools as `InternTool` values, and the host
 * adapts them to pi-durable, so a component imports no pi-durable module. TypeBox's `Type` and `Static` are re-exported
 * here, so a component writes its parameters without importing a pi package.
 */
import type { Static, TSchema } from "@earendil-works/pi-ai";

export { type Static, type TSchema, Type } from "@earendil-works/pi-ai";

/** What a tool learns of the call it answers. */
export type InternToolCall = {
    /** The conversation whose agent made the call. */
    readonly conversationId: string;
    /** The call's id, the same when a call is run again after a restart. */
    readonly callId: string;
    /** The conversation's workspace; undefined when the conversation has none. */
    readonly cwd: string | undefined;
    /** Aborts when the call is aborted; undefined when nothing can abort it. */
    readonly signal: AbortSignal | undefined;
};

/** The text the agent reads as the tool's answer. An error result names the reason, and the agent's run goes on. */
export type InternToolResult = {
    readonly text: string;
    readonly isError?: boolean;
};

export type InternTool<TParameters extends TSchema = TSchema> = {
    readonly name: string;
    readonly description: string;
    /** The arguments' schema; the call is validated against it before `execute` runs. */
    readonly parameters: TParameters;
    /**
     * Whether a call a restart interrupted may run again; `unsafe` when left out. Never `safe` for a tool with an
     * effect (coding guidelines, Durability rules).
     */
    readonly replay?: "safe" | "unsafe";
    /** Answers the call. A thrown error, other than a refusal the tool turns into an error result, is a failure. */
    execute(args: Static<TParameters>, call: InternToolCall): Promise<InternToolResult>;
};

/** Types a tool: `args` from `parameters`. */
export function defineInternTool<TParameters extends TSchema>(tool: InternTool<TParameters>): InternTool<TParameters> {
    return tool;
}

/**
 * Adapts a component's `InternTool` values to pi-durable (ADR-017 decision 4): one extension per component, named
 * `intern.<component>`, whose tools keep each tool's name, description, parameters and replay, and whose results carry
 * the tool's text and error flag unchanged. A thrown error reaches pi-durable as it was thrown.
 */
import { defineExtension, defineTool, type Extension, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { InternTool, InternToolResult } from "../core/api/tool.ts";

/** The name of the extension a component's tools are installed as; roles and seating select it by this name. */
export const componentToolsExtensionName = (componentName: string): string => `intern.${componentName}`;

export function toExecutionResult(result: InternToolResult): ToolExecutionResult {
    return {
        output: [{ type: "text", text: result.text }],
        ...(result.isError === true && { isError: true }),
    };
}

function toRegistration(tool: InternTool) {
    return defineTool({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        ...(tool.replay !== undefined && { replay: tool.replay }),
        async execute(args, api, context) {
            const result = await tool.execute(args, {
                conversationId: String(api.conversationId),
                callId: api.callId,
                cwd: api.env?.cwd,
                signal: context.abortSignal,
            });
            return toExecutionResult(result);
        },
    });
}

export function componentToolsExtension(componentName: string, tools: readonly InternTool[]): Extension {
    return defineExtension({ name: componentToolsExtensionName(componentName), tools: tools.map(toRegistration) });
}

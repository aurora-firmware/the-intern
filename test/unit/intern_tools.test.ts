/**
 * The host's adapter from a component's `InternTool` values to pi-durable (ADR-017 decision 4): the extension's name,
 * each tool's registration, the call it passes to the tool and the result and error it passes back, called the way
 * pi-durable calls a tool's `execute`.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defineInternTool, type InternToolCall, Type } from "../../src/core/api/tool.ts";
import { componentToolsExtension, componentToolsExtensionName } from "../../src/host/intern_tools.ts";

const echoParameters = Type.Object({ word: Type.String() });

function echoTool(answer: (args: { word: string }, call: InternToolCall) => { text: string; isError?: boolean }) {
    return defineInternTool({
        name: "echo",
        description: "Says the word back.",
        parameters: echoParameters,
        replay: "safe",
        async execute(args, call) {
            return answer(args, call);
        },
    });
}

function registrationOf(extension: ReturnType<typeof componentToolsExtension>, name: string) {
    const tool = (extension.tools ?? []).find((entry) => entry.name === name);
    assert.ok(tool, `the extension has ${name}`);
    return tool;
}

/** Calls the registration as pi-durable does: the arguments, the call's `api` and its `context`. */
function callAsPiDurable(
    extension: ReturnType<typeof componentToolsExtension>,
    name: string,
    args: unknown,
    input: { conversationId?: number; callId?: string; cwd?: string; signal?: AbortSignal } = {},
) {
    const api = {
        conversationId: input.conversationId ?? 7,
        callId: input.callId ?? "call-1",
        env: input.cwd === undefined ? undefined : { cwd: input.cwd },
    };
    return registrationOf(extension, name).execute(args as never, api as never, { abortSignal: input.signal } as never);
}

describe("componentToolsExtension", () => {
    it("names the extension intern.<component>, as roles and seating select it", () => {
        const extension = componentToolsExtension("mail", []);

        assert.equal(extension.name, "intern.mail");
        assert.equal(componentToolsExtensionName("schedules"), "intern.schedules");
    });

    it("keeps each tool's name, description, parameters and replay", () => {
        const unsafe = defineInternTool({
            name: "act",
            description: "Acts once.",
            parameters: Type.Object({}),
            async execute() {
                return { text: "done" };
            },
        });

        const extension = componentToolsExtension("probe", [echoTool(() => ({ text: "" })), unsafe]);

        const echo = registrationOf(extension, "echo");
        assert.equal(echo.description, "Says the word back.");
        assert.equal(echo.parameters, echoParameters);
        assert.equal(echo.replay, "safe");
        assert.equal("replay" in registrationOf(extension, "act"), false);
    });

    it("passes the conversation, the call id, the workspace and the abort signal to the tool", async () => {
        const seen: InternToolCall[] = [];
        const extension = componentToolsExtension("probe", [
            echoTool((args, call) => {
                seen.push(call);
                return { text: args.word };
            }),
        ]);
        const signal = new AbortController().signal;

        await callAsPiDurable(
            extension,
            "echo",
            { word: "a" },
            { conversationId: 12, callId: "c-9", cwd: "/w", signal },
        );
        await callAsPiDurable(extension, "echo", { word: "b" });

        assert.deepEqual(seen, [
            { conversationId: "12", callId: "c-9", cwd: "/w", signal },
            { conversationId: "7", callId: "call-1", cwd: undefined, signal: undefined },
        ]);
    });

    it("returns the tool's text as the output, with no error flag on a result that is not an error", async () => {
        const extension = componentToolsExtension("probe", [echoTool((args) => ({ text: `said ${args.word}` }))]);

        const result = await callAsPiDurable(extension, "echo", { word: "hello" });

        assert.deepEqual(result, { output: [{ type: "text", text: "said hello" }] });
    });

    it("returns an error result's text with the error flag", async () => {
        const extension = componentToolsExtension("probe", [
            echoTool(() => ({ text: "echo was refused: no word.", isError: true })),
        ]);

        const result = await callAsPiDurable(extension, "echo", { word: "" });

        assert.deepEqual(result, { output: [{ type: "text", text: "echo was refused: no word." }], isError: true });
    });

    it("lets an error the tool throws reach pi-durable unchanged", async () => {
        const failure = new Error("the store failed");
        const extension = componentToolsExtension("probe", [
            echoTool(() => {
                throw failure;
            }),
        ]);

        await assert.rejects(callAsPiDurable(extension, "echo", { word: "x" }), (error) => error === failure);
    });
});

/**
 * What the text commands print of a model request that failed (S-001 REQ-027, S-002 pi agent folder: the request fails
 * with an error the agent run shows). pi-durable records it as an assistant entry whose message has `stopReason`
 * "error", the provider's `errorMessage` and often no text.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatTranscript } from "../../src/cli/conversation_text.ts";
import { conversationEntryLine } from "../../src/cli/feed_text.ts";

const ESC = String.fromCharCode(27);
const PROVIDER_ERROR = "The 'model-one' model is not supported.";

const failed = (errorMessage: string | undefined, text?: string) => ({
    id: "1",
    kind: "pi.assistant",
    data: [
        {
            role: "assistant",
            content: text === undefined ? [] : [{ type: "text", text }],
            stopReason: "error",
            ...(errorMessage !== undefined && { errorMessage }),
        },
    ],
});

describe("a failed model request in bob conversations show", () => {
    it("prints the provider's error on one line without control sequences", () => {
        const [line] = formatTranscript([failed(`${ESC}[31mThe 'model-one' model\nis not supported.${ESC}[0m`)]);

        assert.equal(line, `assistant: model request failed: ${PROVIDER_ERROR}`);
    });

    it("prints the error after the text the model had written", () => {
        const [line] = formatTranscript([failed(PROVIDER_ERROR, "Half an answer")]);

        assert.equal(line, `assistant: Half an answer; model request failed: ${PROVIDER_ERROR}`);
    });

    it("says the request failed when the provider gave no message", () => {
        const [line] = formatTranscript([failed(undefined)]);

        assert.equal(line, "assistant: model request failed: no error message");
    });
});

describe("a failed model request in bob jobs follow", () => {
    it("prints the provider's error", () => {
        assert.equal(
            conversationEntryLine(failed(PROVIDER_ERROR)),
            `assistant: model request failed: ${PROVIDER_ERROR}`,
        );
    });

    it("prints the error after the text the model had written", () => {
        assert.equal(
            conversationEntryLine(failed(PROVIDER_ERROR, "Half an answer")),
            `assistant: Half an answer; model request failed: ${PROVIDER_ERROR}`,
        );
    });
});

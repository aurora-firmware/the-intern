/** A provider's error message goes to the log, so anything that reads like a credential leaves it (S-002 REQ-018). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { redactKeys } from "../../src/daemon/redact_keys.ts";

const RANDOM = "Zk3x9QpLm7TbV2nWc8RfY4hJd6sAg1uE";

describe("redactKeys", () => {
    for (const [name, message, secret] of [
        ["a key with a provider prefix", "Incorrect API key provided: sk-proj-Ab12**********9xYz.", "sk-proj"],
        ["a Google API key", "key AIzaSyA1234567890abcdefg is invalid", "AIzaSy"],
        ["a bearer token", "rejected header Authorization: Bearer abc.def-123", "abc.def"],
        ["a JSON web token", "token eyJhbGciOi.eyJzdWIiOi.c2lnbmF0 expired", "eyJzdWIiOi"],
        ["a value named as a credential", "bad request: api_key=hunter2hunter2", "hunter2"],
        ["a long random run", `unknown credential ${RANDOM}`, RANDOM],
    ] as const) {
        it(`removes ${name}`, () => {
            const redacted = redactKeys(message);

            assert.ok(!redacted.includes(secret), redacted);
            assert.match(redacted, /\[redacted\]/);
        });
    }

    it("keeps a message that holds no credential, model names and request ids included", () => {
        const message =
            "The 'claude-sonnet-4-5-20250929-thinking' model is not supported (request 123e4567-e89b-12d3-a456-426614174000).";

        assert.equal(redactKeys(message), message);
    });
});

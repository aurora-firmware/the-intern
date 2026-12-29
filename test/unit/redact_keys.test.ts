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
        ["an access token", "bad access_token=abcd-1234-efgh-5678", "efgh-5678"],
        ["a refresh token", "bad refresh_token: rt_abcd-1234_efgh-5678", "efgh-5678"],
        ["a client secret", 'bad {"client_secret":"hunter2hunter2"}', "hunter2"],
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

    it("keeps a provider's prefixed request id", () => {
        const message =
            '{"request_id":"req_011CSHoEeqs5C35K2UUqR7Fy"} req_7f3c9a1b2d4e5f60718293a4b5c6d7e8 ' +
            "resp_0a1b2c3d4e5f60718293a4b5c6d7e8f9 msg_01XFDUDYJgAACzvnptvVoYEL chatcmpl-9tK3bQm2Vx7LpR4sWc8NfZ1a";

        assert.equal(redactKeys(message), message);
    });
});

/**
 * The shipped triage instructions (S-009 REQ-015, REQ-019): a request that asks for something gets one email, the
 * result reply. The triage lead never mails the requested content itself before it hands off.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const TRIAGE = readFileSync(new URL("../../src/shipped/instructions/roles/triage.md", import.meta.url), "utf8");
const flat = TRIAGE.replace(/\s+/g, " ");

describe("the shipped triage instructions", () => {
    it("do not tell the lead to deliver what the sender asked for with the mail send tool (AC-015.2)", () => {
        assert.doesNotMatch(flat, /mail send tool/i);
        assert.doesNotMatch(flat, /Send anything the sender asked to receive/);
    });

    it("say the answer of complete_job is the one mail a request gets (REQ-015)", () => {
        assert.match(flat, /only mail the sender gets for a request is the result reply/);
    });
});

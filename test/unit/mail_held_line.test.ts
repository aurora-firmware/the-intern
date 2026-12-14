/**
 * The account line of a job held for a removed mail account (S-009 v0.10 REQ-003, "The Blocked reason").
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { heldMailLine } from "../../src/mail/mail_model.ts";

const START = "The mail account intern was removed. This job owes ";
const END = ". Tell it which owned account to send from, or cancel the job.";

describe("heldMailLine", () => {
    it("names the result reply and its recipient, AC-1", () => {
        assert.equal(
            heldMailLine("intern", [{ kind: "result", recipients: ["ana@example.com"] }]),
            "The mail account intern was removed. This job owes the result reply to ana@example.com. Tell it which owned account to send from, or cancel the job.",
        );
    });

    it("names a held question, AC-2", () => {
        assert.equal(
            heldMailLine("intern", [{ kind: "question", recipients: ["ana@example.com"] }]),
            `${START}the question to ana@example.com${END}`,
        );
    });

    it("names any other held email, AC-2", () => {
        assert.equal(
            heldMailLine("intern", [{ kind: "email", recipients: ["bo@example.com"] }]),
            `${START}an email to bo@example.com${END}`,
        );
    });

    it("joins the recipients of one mail with a comma, AC-2", () => {
        assert.equal(
            heldMailLine("intern", [{ kind: "email", recipients: ["a@x.org", "b@x.org", "c@x.org"] }]),
            `${START}an email to a@x.org, b@x.org, c@x.org${END}`,
        );
    });

    it("joins two mails with and, in the order held, AC-2", () => {
        assert.equal(
            heldMailLine("intern", [
                { kind: "email", recipients: ["b@x.org"] },
                { kind: "result", recipients: ["a@x.org"] },
            ]),
            `${START}an email to b@x.org and the result reply to a@x.org${END}`,
        );
    });

    it("joins three mails as A, B and C, AC-2", () => {
        assert.equal(
            heldMailLine("intern", [
                { kind: "question", recipients: ["a@x.org", "b@x.org"] },
                { kind: "email", recipients: ["c@x.org"] },
                { kind: "result", recipients: ["d@x.org"] },
            ]),
            `${START}the question to a@x.org, b@x.org, an email to c@x.org and the result reply to d@x.org${END}`,
        );
    });
});

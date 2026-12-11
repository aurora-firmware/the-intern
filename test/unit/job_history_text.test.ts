/** The text the Job page gives for a history entry (S-006 REQ-005, B-088). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { historyText } from "../../web/ui/model/job_history.ts";

const entry = (field: string, old: unknown, next: unknown) => ({ field, old, new: next });

describe("historyText", () => {
    it("names a field with the label the page uses for it", () => {
        assert.equal(historyText(entry("title", "A", "B")), "Title: A → B");
        assert.equal(historyText(entry("definitionOfDone", "A", "B")), "Definition of done: A → B");
        assert.equal(historyText(entry("blockedReason", "A", "B")), "Blocked reason: A → B");
        assert.equal(historyText(entry("requestMark", "A", "B")), "Request mark: A → B");
    });

    it("gives a status as the page gives it", () => {
        assert.equal(historyText(entry("status", "to_do", "in_progress")), "Status: To do → In progress");
        assert.equal(historyText(entry("status", "blocked", "done")), "Status: Blocked → Done");
    });

    it("gives an empty value as the word none, never null", () => {
        assert.equal(
            historyText(entry("blockedReason", null, "Which colour: blue or green?")),
            "Blocked reason: none → Which colour: blue or green?",
        );
        assert.equal(historyText(entry("related", "W-2", null)), "Related: W-2 → none");
    });

    it("gives a resolution as its kind and justification", () => {
        assert.equal(
            historyText(entry("resolution", null, { kind: "cancelled", justification: "the yard is gone" })),
            "Resolution: none → cancelled: the yard is gone",
        );
    });

    it("gives a repair as its rule and what the daemon did", () => {
        assert.equal(
            historyText(entry("repair", null, { rule: 2, did: "resumed the lead" })),
            "Repair: none → rule 2: resumed the lead",
        );
    });

    it("gives a mail entry as readable text, with no JSON", () => {
        const text = historyText(
            entry("mail", null, {
                mail: "held_back",
                from: "bob@x.test",
                to: ["ann@x.test", "cy@x.test"],
                subject: "Hello",
                notAllowed: ["cy@x.test"],
            }),
        );
        assert.equal(
            text,
            'Mail: none → Held back, from bob@x.test to ann@x.test, cy@x.test, subject "Hello", not allowed: cy@x.test',
        );
        assert.doesNotMatch(text, /[{}"]:|null/);
    });

    it("gives the text of a refused mail entry", () => {
        const text = historyText(
            entry("mail", null, {
                mail: "refused",
                from: "bob@x.test",
                to: ["ann@x.test"],
                subject: "Hi",
                serverAnswer: "550 no",
                text: "refused by the server",
            }),
        );
        assert.match(
            text,
            /^Mail: none → Refused, from bob@x\.test to ann@x\.test, subject "Hi", refused by the server/,
        );
        assert.match(text, /550 no/);
    });

    it("keeps an unknown field's name and a plain value", () => {
        assert.equal(historyText(entry("shape", 1, 2)), "shape: 1 → 2");
    });
});

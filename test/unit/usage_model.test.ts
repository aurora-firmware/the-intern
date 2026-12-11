/** The Usage report's model (S-006 REQ-027): what each row is called, and its sums. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ConversationFacts, conversationName, rowTotals } from "../../web/ui/model/usage.ts";

const facts = (extra: Partial<ConversationFacts> = {}): ConversationFacts => ({
    id: "c-1",
    isFrontDesk: false,
    jobId: null,
    isLead: false,
    role: null,
    ...extra,
});

describe("conversationName", () => {
    it("names the front desk with no job address, ac_1", () => {
        assert.deepEqual(conversationName(facts({ isFrontDesk: true }), null), { text: "Front desk" });
    });

    it("names a lead by job number, lead and role, with its address, ac_2", () => {
        const name = conversationName(facts({ jobId: "j-9", isLead: true, role: "developer" }), "W-41");
        assert.deepEqual(name, { text: "W-41 lead · developer", job: { number: "W-41", href: "#/jobs/W-41" } });
    });

    it("names another conversation of a job as invoked, ac_3", () => {
        const name = conversationName(facts({ jobId: "j-9", role: "reviewer" }), "W-41");
        assert.deepEqual(name, { text: "W-41 invoked · reviewer", job: { number: "W-41", href: "#/jobs/W-41" } });
    });

    it("names a conversation with no job by its id and role, with no address, ac_4", () => {
        assert.deepEqual(conversationName(facts({ role: "reviewer" }), null), { text: "Conversation c-1 · reviewer" });
    });

    it("leaves the role out for a seat with none, ac_2 ac_3 ac_4", () => {
        assert.equal(conversationName(facts({ jobId: "j", isLead: true }), "W-1").text, "W-1 lead");
        assert.equal(conversationName(facts({ jobId: "j" }), "W-1").text, "W-1 invoked");
        assert.equal(conversationName(facts(), null).text, "Conversation c-1");
    });
});

describe("rowTotals", () => {
    const figures = (input: number, output: number, total: number) => ({
        input,
        output,
        totalTokens: input + output,
        cost: { total },
    });

    it("sums tokens and cost over models and tools, ac_5", () => {
        const totals = rowTotals({
            models: { a: figures(10, 5, 0.5), b: figures(1, 2, 0.25) },
            tools: { t: figures(100, 200, 0.125) },
        });
        assert.deepEqual(totals, { input: 111, output: 207, cost: 0.875 });
    });

    it("gives zeros for no models and no tools, ac_5", () => {
        assert.deepEqual(rowTotals({ models: {}, tools: {} }), { input: 0, output: 0, cost: 0 });
    });
});

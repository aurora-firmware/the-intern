/** The date the Job page gives for an email of the job thread (S-006 REQ-005, AC-005.6). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { emailDateText } from "../../web/ui/model/email_date.ts";
import { timeText } from "../../web/ui/model/time_text.ts";

const ZONE = "Asia/Kolkata";
const NOW = new Date("2026-11-27T15:00:00.000Z");

describe("emailDateText", () => {
    it("gives an ISO 8601 date as timeText gives it, in the time zone (AC-1)", () => {
        const date = "2026-03-05T10:09:00.000Z";
        assert.equal(emailDateText(date, NOW, ZONE), timeText(date, NOW, ZONE));
        assert.doesNotMatch(emailDateText(date, NOW, ZONE), /\d{4}-\d{2}-\d{2}T/);
    });

    it("gives 'no date' for an email with no date (AC-2)", () => {
        assert.equal(emailDateText(null, NOW, ZONE), "no date");
    });

    it("gives the header's own text when it does not parse (AC-3)", () => {
        assert.equal(emailDateText("sometime last week", NOW, ZONE), "sometime last week");
    });
});

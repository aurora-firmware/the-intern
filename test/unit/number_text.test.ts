/** The readable cost and token count text the pages show (CR-006, Presentation decisions, Numbers). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { costText, tokenText } from "../../web/ui/model/number_text.ts";

describe("costText", () => {
    it("gives a US dollar amount with two decimals ac_1", () => {
        assert.equal(costText(1234.5, "en-US"), "$1,234.50");
    });

    it("rounds a cost under half a cent to two decimals ac_2", () => {
        assert.equal(costText(0.004, "en-US"), "$0.00");
    });
});

describe("tokenText", () => {
    it("gives a token count with the locale's thousands separators ac_3", () => {
        assert.equal(tokenText(1234567, "en-US"), "1,234,567");
    });
});

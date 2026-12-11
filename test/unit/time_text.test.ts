/** The readable time text the pages show (S-006 REQ-002, REQ-005, REQ-025). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { timeText, untilText } from "../../web/ui/model/time_text.ts";

const ZONE = "Europe/Madrid";
const NOW = new Date("2026-11-27T15:00:00.000Z");
const ISO_DATE_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

// The tests read digits only: month names and the 12 or 24 hour clock follow the runtime's locale.
describe("timeText", () => {
    it("shows the time alone for a time on the same local day", () => {
        const text = timeText("2026-11-27T11:38:06.301Z", NOW, ZONE);
        assert.match(text, /12\D+38/);
        assert.doesNotMatch(text, /27|2026/);
    });

    it("shows the date without the year and the time for another day of the current year", () => {
        const text = timeText("2026-03-05T10:09:00.000Z", NOW, ZONE);
        assert.match(text, /\b0?5\b/);
        assert.match(text, /11\D+09/);
        assert.doesNotMatch(text, /2026/);
    });

    it("shows the year with the date and the time for another year", () => {
        const text = timeText("2025-12-31T10:00:00.000Z", NOW, ZONE);
        assert.match(text, /31/);
        assert.match(text, /2025/);
        assert.match(text, /11\D+00/);
    });

    it("judges the same day in the given time zone, not in UTC", () => {
        const text = timeText("2026-11-26T23:30:00.000Z", new Date("2026-11-27T10:00:00.000Z"), ZONE);
        assert.match(text, /30/);
        assert.doesNotMatch(text, /26|27|2026/);
    });

    it("judges the year in the given time zone", () => {
        const text = timeText("2025-12-31T23:30:00.000Z", new Date("2026-06-01T10:00:00.000Z"), ZONE);
        assert.doesNotMatch(text, /202\d/);
    });

    it("never returns an ISO 8601 date-time", () => {
        for (const at of ["2026-11-27T11:38:06.301Z", "2026-03-05T10:09:00.000Z", "2025-12-31T10:00:00.000Z"]) {
            assert.doesNotMatch(timeText(at, NOW, ZONE), ISO_DATE_TIME);
            assert.doesNotMatch(timeText(at, NOW), ISO_DATE_TIME);
        }
    });

    it("uses the local time zone when none is given", () => {
        assert.match(timeText("2026-11-27T11:38:06.301Z", NOW), /\d{1,2}:\d{2}/);
    });
});

describe("untilText", () => {
    const at = "2026-11-27T15:00:00.000Z";
    const before = (ms: number) => new Date(Date.parse(at) - ms);
    const MINUTE = 60_000;

    it("says how long until a time later today, in hours and minutes", () => {
        assert.equal(untilText(at, before(12 * 60 * MINUTE + 33 * MINUTE + 20_000)), "in 12 h 33 min");
    });

    it("says minutes alone under an hour, and less than a minute under one", () => {
        assert.equal(untilText(at, before(33 * MINUTE)), "in 33 min");
        assert.equal(untilText(at, before(20_000)), "in less than a minute");
    });

    it("says days and hours from a day on", () => {
        assert.equal(untilText(at, before((2 * 24 + 18) * 60 * MINUTE + 5 * MINUTE)), "in 2 d 18 h");
    });

    it("says nothing for a time that has come", () => {
        assert.equal(untilText(at, new Date(at)), undefined);
        assert.equal(untilText(at, before(-MINUTE)), undefined);
    });
});

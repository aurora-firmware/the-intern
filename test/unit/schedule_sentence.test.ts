/** The Schedules page reads a cron expression as a sentence, and its presets write one (S-007 REQ-012). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    cronSentence,
    isServiceClockElsewhere,
    PRESETS,
    presetCron,
} from "../../web/ui/model/schedule_sentence.ts";

describe("cronSentence", () => {
    for (const [cron, sentence] of [
        ["0 2 * * *", "Every day at 02:00"],
        ["5 14 * * *", "Every day at 14:05"],
        ["  30   7 * * *  ", "Every day at 07:30"],
        ["0 9 * * 0-6", "Every day at 09:00"],
        ["30 7 * * 1", "Every Monday at 07:30"],
        ["0 9 * * 7", "Every Sunday at 09:00"],
        ["0 9 * * 0", "Every Sunday at 09:00"],
        ["0 8 * * 1-5", "Every weekday at 08:00"],
        ["0 8 * * 5,1-4", "Every weekday at 08:00"],
        ["0 9 * * 1,3,5", "Every Monday, Wednesday and Friday at 09:00"],
        ["0 10 * * 6,7", "Every Saturday and Sunday at 10:00"],
        ["15 6 1 * *", "Every month on the 1st at 06:15"],
        ["0 12 2 * *", "Every month on the 2nd at 12:00"],
        ["0 12 3 * *", "Every month on the 3rd at 12:00"],
        ["0 12 11 * *", "Every month on the 11th at 12:00"],
        ["0 12 22 * *", "Every month on the 22nd at 12:00"],
        ["0 12 28 * *", "Every month on the 28th at 12:00"],
        ["0 * * * *", "Every hour, on the hour"],
        ["15 * * * *", "Every hour at 15 minutes past"],
    ] as const) {
        it(`reads "${cron}" as "${sentence}"`, () => {
            assert.equal(cronSentence(cron), sentence);
        });
    }

    // Each of these either has no plain sentence or would get a wrong one: the page shows the cron itself instead.
    for (const cron of [
        "*/15 9-17 * * 1-5",
        "0 */2 * * *",
        "0 2,14 * * *",
        "0 9-17 * * *",
        "* 2 * * *",
        "0 2 * 1 *",
        "0 2 1 * 1",
        "0 2 29 * *",
        "0 2 31 * *",
        "0 2 1,15 * *",
        "0 2 * * 1-5/2",
        "0 * * * 1",
        "0 * 1 * *",
        "60 2 * * *",
        "0 24 * * *",
        "0 2 * * 8",
        "0 2 * * 5-1",
        "0 2 0 * *",
        "0 2 * *",
        "0 2 * * * *",
        "not a cron",
        "",
        "0 2 * * MON",
    ]) {
        it(`finds no sentence for "${cron}"`, () => {
            assert.equal(cronSentence(cron), undefined);
        });
    }
});

describe("presetCron", () => {
    it("keeps the cron's minute and hour when it has a plain time", () => {
        assert.deepEqual(
            PRESETS.map((preset) => presetCron(preset, "30 7 * * 1")),
            ["30 * * * *", "30 7 * * *", "30 7 * * 1-5", "30 7 * * 1", "30 7 1 * *"],
        );
    });

    it("starts from 09:00 when the cron has no plain time", () => {
        assert.deepEqual(
            PRESETS.map((preset) => presetCron(preset, "*/15 9-17 * * *")),
            ["0 * * * *", "0 9 * * *", "0 9 * * 1-5", "0 9 * * 1", "0 9 1 * *"],
        );
    });

    it("writes crons the sentence reads", () => {
        assert.deepEqual(
            PRESETS.map((preset) => cronSentence(presetCron(preset, ""))),
            [
                "Every hour, on the hour",
                "Every day at 09:00",
                "Every weekday at 09:00",
                "Every Monday at 09:00",
                "Every month on the 1st at 09:00",
            ],
        );
    });
});

describe("isServiceClockElsewhere", () => {
    it("is false when the browser's offset at that time is the one the service wrote", () => {
        assert.equal(isServiceClockElsewhere("2026-11-09T02:00:00.000+05:30", 330), false);
        assert.equal(isServiceClockElsewhere("2026-11-09T02:00:00.000-03:00", -180), false);
        assert.equal(isServiceClockElsewhere("2026-11-09T02:00:00.000Z", 0), false);
    });

    it("is true when the offsets differ", () => {
        assert.equal(isServiceClockElsewhere("2026-11-09T02:00:00.000+05:30", 0), true);
        assert.equal(isServiceClockElsewhere("2026-11-09T02:00:00.000Z", 60), true);
    });

    it("is true when the time names no offset, so the sentence never claims the browser's clock wrongly", () => {
        assert.equal(isServiceClockElsewhere("2026-11-09T02:00:00", 0), true);
    });
});

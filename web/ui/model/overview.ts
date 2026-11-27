/**
 * The overview's decision logic (S-006 REQ-025): which feed deltas make the page read again, the next schedule fires,
 * and the recent changes it shows. It reads no clock: the page passes the time in.
 */

import { type ScheduleDelta, shouldRereadSchedules } from "./schedules.ts";

/** One recent job change as the overview shows it. */
export type JobChangeView = { at: string; kind: string; number: string; title: string };

/** One upcoming schedule fire: the entry and its due time. */
export type NextFire = { entry: string; due: string };

/** What the page reads again after a delta: `jobs.counts` with the first page of changes, and `schedules.list`. */
export type OverviewReads = { changes: boolean; schedules: boolean };

const CHANGING_DELTAS: ReadonlySet<ScheduleDelta["type"]> = new Set(["job_created", "job_status_changed", "job_done"]);

/** Which reads the delta makes the overview repeat. A skipped fire also moves the next due time. */
export const overviewReadsAfter = (delta: ScheduleDelta): OverviewReads => ({
    changes: CHANGING_DELTAS.has(delta.type),
    schedules: shouldRereadSchedules(delta) || delta.type === "schedule_fire_skipped",
});

/** The entries that have a next due time, soonest first. */
export const nextFires = (entries: readonly { name: string; nextDueTime?: string | null }[]): NextFire[] =>
    entries
        .flatMap((entry) => (entry.nextDueTime ? [{ entry: entry.name, due: entry.nextDueTime }] : []))
        .sort((a, b) => Date.parse(a.due) - Date.parse(b.due));

/** Whether the soonest fire shown is earlier than `now`. */
export const soonestFirePassed = (fires: readonly { due: string }[], now: Date): boolean =>
    fires.some((fire) => Date.parse(fire.due) < now.getTime());

const changeKey = (change: JobChangeView): string => JSON.stringify([change.at, change.kind, change.number]);

/** Adds an older page to the changes shown: newest first, a change on both pages once. */
export const appendChanges = (shown: readonly JobChangeView[], older: readonly JobChangeView[]): JobChangeView[] => {
    const seen = new Set<string>();
    return [...shown, ...older]
        .filter((change) => {
            const key = changeKey(change);
            if (seen.has(key)) {
                return false;
            }
            seen.add(key);
            return true;
        })
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
};

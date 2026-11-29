import assert from "node:assert/strict";

/**
 * Takes the `at` the host stamps on every intern entry out of an entry's data, checks it is a number, and returns
 * the rest, so a test compares everything else exactly.
 */
export function withoutTime<T extends object>(data: T | undefined): Omit<T, "at"> {
    assert.ok(data, "the entry has data");
    const { at, ...rest } = data as T & { at?: unknown };
    assert.equal(typeof at, "number", "the entry's data carries the time it was written");
    return rest as Omit<T, "at">;
}

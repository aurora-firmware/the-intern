import { readFileSync } from "node:fs";

/** The shipped `part.md`, which an invoked agent's first input carries after its job prompt. */
export const SHIPPED_PART_TEXT = readFileSync(
    new URL("../../src/shipped/instructions/job-lifecycle/part.md", import.meta.url),
    "utf8",
);

const PART_SUFFIX = `\n\n${SHIPPED_PART_TEXT}`;

/** An input without the `part.md` text an invocation adds to the job prompt: the job prompt alone. */
export const withoutPartText = (input: string): string =>
    input.endsWith(PART_SUFFIX) ? input.slice(0, -PART_SUFFIX.length) : input;

/**
 * The text a script keys a conversation by: the Request text of a lead's first input (its number, the Request text
 * and, for a scheduled run, the notice, in separate paragraphs), or the job prompt of an invoked agent's.
 */
export function requestTextOf(input: string | undefined): string | undefined {
    if (input === undefined) return undefined;
    const own = withoutPartText(input);
    return own === input ? (input.split("\n\n")[1] ?? input) : own;
}

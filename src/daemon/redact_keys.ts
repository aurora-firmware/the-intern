/**
 * Takes out of a text whatever reads like a model credential, for a message from outside The Intern that goes to the
 * log (S-002 REQ-018). Model names and request ids stay. Imports nothing.
 */

const REDACTED = "[redacted]";

// Each pattern's first group, if it has one, is kept before the mark.
const KEY_PATTERNS: readonly RegExp[] = [
    /\b(Bearer\s+)[^\s"',;]+/gi,
    /\b((?:api[-_ ]?key|token|secret|password)["']?\s*[:=]\s*["']?)[^\s"',;[]{8,}/gi,
    // Keys that carry their provider's prefix, masked ones included.
    /\b(?:sk|rk|pk|ghp|gho|ghs|xox[abprs])[-_][\w*.-]{4,}/g,
    /\bAIza[\w-]{10,}/g,
    // JSON web tokens.
    /\beyJ[\w-]+\.[\w.-]+/g,
    // A long unbroken run of letters and digits. Model names and ids break theirs with "-" or "_".
    /(?<![A-Za-z0-9+=*])(?=[A-Za-z0-9+=*]*[A-Za-z])(?=[A-Za-z0-9+=*]*\d)[A-Za-z0-9+=*]{24,}/g,
];

export function redactKeys(text: string): string {
    return KEY_PATTERNS.reduce(
        (redacted, pattern) =>
            redacted.replace(pattern, (_match, kept) => `${typeof kept === "string" ? kept : ""}${REDACTED}`),
        text,
    );
}

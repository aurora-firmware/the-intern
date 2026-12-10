/**
 * The Status page's health conditions (S-006 REQ-011): whether anything needs a team member, as one of three outcomes,
 * and each condition, blocking or a warning. It decides from the answer of `daemon.status` and the mail accounts of
 * `mail.accounts.list`, and holds the sign-in steps of the no-default-model condition as text and code parts, so the
 * page shows commands as code with no backtick characters. It imports only a type, so Node tests it without a DOM.
 */
import type { MailAccountView, MailStatus } from "./mail.ts";

/** The fields of `daemon.status` the conditions read. */
export type HealthInput = {
    phase: string;
    defaultModel: { model: string; thinkingLevel?: string } | null;
    noDefaultModel: { piAgentDir: string } | null;
};

export type HealthCondition = { severity: "blocking" | "warning" } & (
    | { kind: "phase"; phase: string }
    | { kind: "no_default_model"; piAgentDir: string | null }
    | { kind: "mail_account"; name: string; accountKind: "owned" | "monitored"; status: MailStatus; href: "#/mail" }
);

export type Health = { outcome: "nothing" | "warnings" | "blocking"; conditions: HealthCondition[] };

export type SignInPart = { text: string } | { code: string };

const NEEDS_A_TEAM_MEMBER: readonly MailStatus[] = ["failing", "needs_sign_in"];

/** The conditions that apply, in the order the page lists them: the phase, the default model, then each account. */
export const healthOf = (status: HealthInput, accounts: readonly MailAccountView[]): Health => {
    const conditions: HealthCondition[] = [];
    if (status.phase !== "ready") {
        conditions.push({ severity: "blocking", kind: "phase", phase: status.phase });
    }
    if (status.defaultModel === null) {
        conditions.push({
            severity: "blocking",
            kind: "no_default_model",
            piAgentDir: status.noDefaultModel?.piAgentDir ?? null,
        });
    }
    for (const account of accounts) {
        if (NEEDS_A_TEAM_MEMBER.includes(account.status)) {
            conditions.push({
                severity: account.kind === "owned" ? "blocking" : "warning",
                kind: "mail_account",
                name: account.name,
                accountKind: account.kind,
                status: account.status,
                href: "#/mail",
            });
        }
    }
    const outcome = conditions.some((condition) => condition.severity === "blocking")
        ? "blocking"
        : conditions.length > 0
          ? "warnings"
          : "nothing";
    return { outcome, conditions };
};

/** The no-default-model sign-in steps; joined, their text is the daemon's `noDefaultModel.message` without backticks. */
export const signInSteps = (piAgentDir: string): SignInPart[] => [
    { text: "pi agent names no default model in " },
    { code: piAgentDir },
    { text: ". Run " },
    { code: "pi" },
    { text: ", sign in with " },
    { code: "/login" },
    { text: ", and choose a default model with " },
    { code: "/model" },
    { text: " when pi asks. Roles that have their own model still run." },
];

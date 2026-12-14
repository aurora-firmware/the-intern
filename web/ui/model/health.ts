/**
 * The Status page's health conditions (S-006 REQ-011): whether anything needs a team member, as one of three outcomes,
 * and each condition, blocking or a warning. It decides from the answer of `daemon.status` and the mail accounts of
 * `mail.accounts.list`, and carries the status's message in the no-default-model condition. It imports only a type,
 * so Node tests it without a DOM.
 */
import type { MailAccountView, MailStatus } from "./mail.ts";

/** The fields of `daemon.status` the conditions read. */
export type HealthInput = {
    phase: string;
    defaultModel: { model: string; thinkingLevel?: string } | null;
    noDefaultModel: { message: string } | null;
};

export type HealthCondition = { severity: "blocking" | "warning" } & (
    | { kind: "phase"; phase: string }
    | { kind: "no_default_model"; message: string | null }
    | { kind: "mail_account"; name: string; accountKind: "owned" | "monitored"; status: MailStatus; href: "#/mail" }
);

export type Health = { outcome: "nothing" | "warnings" | "blocking"; conditions: HealthCondition[] };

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
            message: status.noDefaultModel?.message ?? null,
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

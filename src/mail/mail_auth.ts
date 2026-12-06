/**
 * What the mail component tells the accounts layer (ADR-010 decision 1): the owner its accounts are kept under, an
 * account's `auth` settings, and the scopes its IMAP and SMTP logins need.
 */
import type { AccountAuth } from "../accounts/providers.ts";
import { accountKey, type MailAccount } from "./mail_model.ts";

export const MAIL_OWNER = "mail";

const SCOPES: Record<string, readonly string[]> = {
    google: ["https://mail.google.com/"],
    microsoft: [
        "offline_access",
        "https://outlook.office.com/IMAP.AccessAsUser.All",
        "https://outlook.office.com/SMTP.Send",
    ],
    microsoft_app: ["https://outlook.office365.com/.default"],
};

export const scopesOf = (account: MailAccount): readonly string[] => SCOPES[account.auth] ?? [];

export function authOf(account: MailAccount): AccountAuth {
    return {
        key: accountKey(account.name),
        kind: account.auth,
        login: account.login,
        ...(account.clientId !== undefined && { clientId: account.clientId }),
        ...(account.tenant !== undefined && { tenant: account.tenant }),
        ...(account.passwordCommand !== undefined && { passwordCommand: account.passwordCommand }),
    };
}

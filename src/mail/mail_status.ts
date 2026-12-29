/**
 * What Email publishes of its accounts' status (S-009 REQ-005): each account in `daemon.status` as `mailAccounts`, and
 * each change as the instance feed's `mail_account_status` delta (S-002 Interfaces), through the component API.
 */
import type { AccountStatusKind, AccountStatusView } from "../core/api/accounts.ts";
import type { MailSkips } from "./mail_store.ts";

/** One account as `daemon.status` reports it under `mailAccounts`. */
export type MailAccountStatus = {
    name: string;
    status: AccountStatusKind;
    lastError?: { message: string; at: string };
    lastCheck?: string;
    /** The emails the account skipped for a blocked sender, and the time of the last one (S-009 REQ-027). */
    skipped: MailSkips;
};

export type MailAccountStatusDelta = { type: "mail_account_status" } & MailAccountStatus;

declare module "../core/api/component.ts" {
    interface ComponentDeltas {
        mail_account_status: MailAccountStatusDelta;
    }
}

export function mailAccountStatusOf(
    { name, status, lastError, lastCheck }: AccountStatusView,
    skipped: MailSkips = { count: 0 },
): MailAccountStatus {
    return {
        name,
        status,
        ...(lastError && { lastError: { message: lastError.message, at: lastError.at.toISOString() } }),
        ...(lastCheck && { lastCheck: lastCheck.toISOString() }),
        skipped,
    };
}

export const mailAccountStatusDelta = (view: AccountStatusView, skipped?: MailSkips): MailAccountStatusDelta => ({
    type: "mail_account_status",
    ...mailAccountStatusOf(view, skipped),
});

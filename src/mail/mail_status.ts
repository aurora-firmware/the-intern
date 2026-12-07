/**
 * What Email publishes of its accounts' status (S-009 REQ-005): each account in `daemon.status` as `mailAccounts`, and
 * each change as the instance feed's `mail_account_status` delta (S-002 Interfaces), through the component API.
 */
import type { AccountStatusKind, AccountStatusView } from "../accounts/account_status.ts";

/** One account as `daemon.status` reports it under `mailAccounts`. */
export type MailAccountStatus = {
    name: string;
    status: AccountStatusKind;
    lastError?: { message: string; at: string };
    lastCheck?: string;
};

export type MailAccountStatusDelta = { type: "mail_account_status" } & MailAccountStatus;

declare module "../core/api/component.ts" {
    interface ComponentDeltas {
        mail_account_status: MailAccountStatusDelta;
    }
}

export function mailAccountStatusOf({ name, status, lastError, lastCheck }: AccountStatusView): MailAccountStatus {
    return {
        name,
        status,
        ...(lastError && { lastError: { message: lastError.message, at: lastError.at.toISOString() } }),
        ...(lastCheck && { lastCheck: lastCheck.toISOString() }),
    };
}

export const mailAccountStatusDelta = (view: AccountStatusView): MailAccountStatusDelta => ({
    type: "mail_account_status",
    ...mailAccountStatusOf(view),
});

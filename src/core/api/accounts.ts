/**
 * The accounts layer of ADR-010, the core's since ADR-017 decision 6: an account's sign-in, its credential and its
 * status, and the refusal that tells a credential failure apart.
 */
export type {
    AccountClock,
    AccountStatusHub,
    AccountStatusKind,
    AccountStatusView,
    CheckOutcome,
} from "../../accounts/account_status.ts";
export type { Accounts } from "../../accounts/accounts.ts";
export type { AccountAuth, Credential } from "../../accounts/providers.ts";
export type { SecretsStore } from "../../accounts/secrets_store.ts";
export { type AccountsLayer, CredentialFailure, type SignInStart } from "../../accounts/sign_in.ts";

/**
 * The accounts layer as the core wires it (ADR-010, ADR-017 decision 6): one secrets store, one status hub and one
 * sign-in layer for the daemon, which every component that keeps accounts receives. The store lives under the state
 * directory, so the daemon opens it at startup step 3, once it holds the ownership; a use before that throws.
 */
import { type AccountClock, createAccountStatusHub, realAccountClock } from "./account_status.ts";
import { type ProviderEndpoints, REAL_PROVIDER_ENDPOINTS } from "./providers.ts";
import { createSecretsStore, type SecretsStore } from "./secrets_store.ts";
import { type AccountsLayer, createAccountsLayer } from "./sign_in.ts";

export type Accounts = AccountsLayer & {
    /** The store the layer keeps the secrets in; a component reads and writes it only to put back a refused change. */
    secrets: SecretsStore;
    /** The clock the status and the sign-in read time from. */
    clock: AccountClock;
    /** Opens the store in the instance's secrets folder; the daemon calls it at step 3. */
    openSecrets(secretsDir: string): void;
};

export type AccountsOptions = {
    /** Test only: replaces the real clock. */
    clock?: AccountClock;
    /** Test only: the providers' OAuth endpoints, such as the fake provider's. */
    endpoints?: ProviderEndpoints;
};

export function createAccounts(options: AccountsOptions = {}): Accounts {
    const clock = options.clock ?? realAccountClock;
    let opened: SecretsStore | undefined;
    const store = (): SecretsStore => {
        if (opened === undefined) throw new Error("the secrets store is used before the daemon prepared its files");
        return opened;
    };
    const secrets: SecretsStore = {
        read: (key) => store().read(key),
        write: (key, secret) => store().write(key, secret),
        remove: (key) => store().remove(key),
        keys: () => store().keys(),
        removeAllExcept: (keys) => store().removeAllExcept(keys),
    };
    const layer = createAccountsLayer({
        secrets,
        status: createAccountStatusHub({ clock }),
        endpoints: options.endpoints ?? REAL_PROVIDER_ENDPOINTS,
        clock,
    });
    return {
        ...layer,
        secrets,
        clock,
        openSecrets(secretsDir) {
            opened = createSecretsStore({ secretsDir });
        },
    };
}

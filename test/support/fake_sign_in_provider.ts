/**
 * Fake model providers for the sign-in tests (CR-010): no real provider's sign-in can be a loop test. They are
 * pi-ai `Provider` values, registered on the real pi `ModelRuntime` through `createModelRuntime`'s `providers` or the
 * daemon's `testProviders`. They answer no model request. A key the team member enters is kept nowhere here: only the
 * credential pi stores holds it.
 */
import { createProvider, type Model, type OAuthCredential, type Provider } from "@earendil-works/pi-ai";

type ProviderAuthInteraction = Parameters<NonNullable<NonNullable<Provider["auth"]["oauth"]>["login"]>>[0];

/** The refusal message of the fake provider whose OAuth flow pi refuses. */
export const FAKE_REFUSAL_MESSAGE = "The fake provider refuses this sign-in.";
/** The device code the fake device-code flow shows. */
export const FAKE_DEVICE_CODE = "FAKE-CODE";
/** The address the manual-code flow shows, and the address of the redirect a team member pastes back. */
export const FAKE_AUTH_URL = "https://fake-sign-in.example/authorize";
export const FAKE_VERIFICATION_URI = "https://fake-sign-in.example/device";

export type FakeSignInProviders = {
    /** The five providers, in the order: device code, manual code, refused, API key, browser redirect. */
    readonly providers: readonly Provider[];
    readonly ids: {
        readonly deviceCode: string;
        readonly manualCode: string;
        readonly refused: string;
        readonly apiKey: string;
        readonly browserRedirect: string;
    };
    /** Tells the device-code flow that the code was entered; a login waiting for it completes. */
    reportDeviceCodeEntered(): void;
    /** Tells the browser-redirect flow that the browser finished: the pasted-code prompt is withdrawn and the login completes. */
    reportBrowserRedirect(): void;
};

function fakeModels(providerId: string): Model<"openai-completions">[] {
    const base = {
        api: "openai-completions" as const,
        provider: providerId,
        baseUrl: "http://127.0.0.1:9/v1",
        input: ["text" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 8000,
        maxTokens: 1000,
    };
    return [
        { ...base, id: "plain-model", name: "Plain model", reasoning: false },
        { ...base, id: "thinking-model", name: "Thinking model", reasoning: true },
    ];
}

function refuseRequests(): never {
    throw new Error("The fake sign-in provider answers no model request.");
}

const NO_REQUESTS = { stream: refuseRequests, streamSimple: refuseRequests };

function oauthCredential(): OAuthCredential {
    return { type: "oauth", access: "fake-access", refresh: "fake-refresh", expires: Date.now() + 3_600_000 };
}

/** The OAuth part every fake shares: a stored credential stays valid and gives the request its access token. */
function oauthWith(name: string, login: (interaction: ProviderAuthInteraction) => Promise<OAuthCredential>) {
    return {
        name,
        login,
        refresh: async (credential: OAuthCredential) => credential,
        toAuth: async (credential: OAuthCredential) => ({ apiKey: credential.access }),
    };
}

function fakeProvider(id: string, name: string, auth: Provider["auth"]): Provider {
    return createProvider({ id, name, auth, models: fakeModels(id), api: NO_REQUESTS });
}

export function createFakeSignInProviders(): FakeSignInProviders {
    const ids = {
        deviceCode: "fake-device-code",
        manualCode: "fake-manual-code",
        refused: "fake-refused",
        apiKey: "fake-api-key",
        browserRedirect: "fake-browser-redirect",
    };
    let isCodeEntered = false;
    const waiting = new Set<() => void>();
    const redirects = new Set<() => void>();

    const deviceCode = fakeProvider(ids.deviceCode, "Fake device code", {
        oauth: oauthWith("Fake device code", async (interaction) => {
            interaction.notify({
                type: "device_code",
                userCode: FAKE_DEVICE_CODE,
                verificationUri: FAKE_VERIFICATION_URI,
            });
            if (!isCodeEntered) {
                await new Promise<void>((resolve, reject) => {
                    const done = () => {
                        waiting.delete(done);
                        interaction.signal.removeEventListener("abort", aborted);
                        resolve();
                    };
                    const aborted = () => {
                        waiting.delete(done);
                        reject(new Error("The sign-in was cancelled."));
                    };
                    waiting.add(done);
                    interaction.signal.addEventListener("abort", aborted, { once: true });
                    if (interaction.signal.aborted) aborted();
                });
            }
            isCodeEntered = false;
            return oauthCredential();
        }),
    });

    const manualCode = fakeProvider(ids.manualCode, "Fake manual code", {
        oauth: oauthWith("Fake manual code", async (interaction) => {
            interaction.notify({
                type: "auth_url",
                url: FAKE_AUTH_URL,
                instructions: "Open the address, then paste the redirect.",
            });
            const redirect = await interaction.prompt({
                type: "manual_code",
                message: "Paste the redirect address",
                placeholder: "https://localhost/callback?code=...",
            });
            const code = new URL(redirect).searchParams.get("code");
            if (!code) throw new Error("The redirect address holds no code.");
            return oauthCredential();
        }),
    });

    const refused = fakeProvider(ids.refused, "Fake refused", {
        oauth: oauthWith("Fake refused", async () => {
            throw new Error(FAKE_REFUSAL_MESSAGE);
        }),
    });

    const apiKey = fakeProvider(ids.apiKey, "Fake API key", {
        apiKey: {
            name: "Fake API key",
            login: async (interaction) => ({
                type: "api_key",
                key: await interaction.prompt({ type: "secret", message: "API key" }),
            }),
            resolve: async ({ credential }) =>
                credential?.key === undefined ? undefined : { auth: { apiKey: credential.key } },
        },
    });

    // Races a pasted code against the browser's redirect, as pi-ai's anthropic and openai-chatgpt flows do: the
    // redirect withdraws the code prompt and completes the login.
    const browserRedirect = fakeProvider(ids.browserRedirect, "Fake browser redirect", {
        oauth: oauthWith("Fake browser redirect", async (interaction) => {
            interaction.notify({ type: "auth_url", url: FAKE_AUTH_URL });
            const withdrawn = new AbortController();
            const redirected = new Promise<void>((resolve) => {
                const done = () => {
                    redirects.delete(done);
                    withdrawn.abort();
                    resolve();
                };
                redirects.add(done);
            });
            const pasted = interaction
                .prompt({ type: "manual_code", message: "Paste the redirect address", signal: withdrawn.signal })
                .catch(() => undefined);
            await Promise.race([redirected, pasted]);
            return oauthCredential();
        }),
    });

    return {
        providers: [deviceCode, manualCode, refused, apiKey, browserRedirect],
        ids,
        reportDeviceCodeEntered() {
            isCodeEntered = true;
            for (const done of [...waiting]) done();
        },
        reportBrowserRedirect() {
            for (const done of [...redirects]) done();
        },
    };
}

/**
 * The model sign-in operations (S-002 REQ-023, ADR-018 decision 3): the providers pi offers and the sign-in session's
 * start, wait, answer and cancel, the sign-out and the default model. They act on the instance's own pi agent folder only. An error never echoes an input,
 * since an answer may be a secret, and nothing of a session goes on the feed or in the database.
 */
import { MAX_SUBMISSION_WAIT_MS } from "../daemon/constants.ts";
import type { InternModels, ModelChoice } from "../models/model_runtime.ts";
import { type SignIn, SignInError, type SignInMethod, type SignInState } from "../models/signin.ts";
import { defineOperation, type Operation, ServiceError } from "./operations.ts";

type SignInContext = { models: InternModels; signIn: SignIn };
type ProviderMethod = { method: "oauth"; name: string } | { method: "api_key" };
type ProviderSummary = { id: string; name: string; methods: ProviderMethod[]; signedIn: boolean };
type ProvidersList = {
    folder: { path: string; own: boolean };
    defaultModel: ModelChoice | null;
    providers: ProviderSummary[];
};
type StartInput = { provider: string; method: SignInMethod };
type WaitInput = { session: string; after: number; timeoutMs: number };
type AnswerInput = { session: string; prompt: number; value: string };
type SessionRef = { session: string };
type SignOutInput = { provider: string };
type SignOutResult = { provider: string; defaultModelRemoved: boolean };
type DefaultSetInput = { model: string; thinkingLevel: string };

const METHODS: readonly SignInMethod[] = ["oauth", "api_key"];

function asRecord(raw: unknown): Record<string, unknown> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("input must be an object");
    return raw as Record<string, unknown>;
}

function parseSessionRef(raw: unknown): SessionRef {
    const { session } = asRecord(raw);
    if (typeof session !== "string" || session === "") throw new Error("session must be a non-empty string");
    return { session };
}

function parseStartInput(raw: unknown): StartInput {
    const { provider, method } = asRecord(raw);
    if (typeof provider !== "string" || provider === "") throw new Error("provider must be a non-empty string");
    if (typeof method !== "string" || !METHODS.includes(method as SignInMethod))
        throw new Error(`method must be one of ${METHODS.join(", ")}`);
    return { provider, method: method as SignInMethod };
}

function parseWaitInput(raw: unknown): WaitInput {
    const { after, timeoutMs } = asRecord(raw);
    if (typeof after !== "number" || !Number.isInteger(after) || after < 0)
        throw new Error("after must be a non-negative integer");
    if (
        typeof timeoutMs !== "number" ||
        !Number.isInteger(timeoutMs) ||
        timeoutMs < 0 ||
        timeoutMs > MAX_SUBMISSION_WAIT_MS
    )
        throw new Error(`timeoutMs must be an integer from 0 to ${MAX_SUBMISSION_WAIT_MS}`);
    return { ...parseSessionRef(raw), after, timeoutMs };
}

function parseAnswerInput(raw: unknown): AnswerInput {
    const { prompt, value } = asRecord(raw);
    if (typeof prompt !== "number" || !Number.isInteger(prompt) || prompt < 1)
        throw new Error("prompt must be a positive integer");
    if (typeof value !== "string") throw new Error("value must be a string");
    return { ...parseSessionRef(raw), prompt, value };
}

function parseSignOutInput(raw: unknown): SignOutInput {
    const { provider } = asRecord(raw);
    if (typeof provider !== "string" || provider === "") throw new Error("provider must be a non-empty string");
    return { provider };
}

function parseDefaultSetInput(raw: unknown): DefaultSetInput {
    const { model, thinkingLevel } = asRecord(raw);
    if (typeof model !== "string" || model === "") throw new Error("model must be a non-empty string");
    if (typeof thinkingLevel !== "string" || thinkingLevel === "")
        throw new Error("thinkingLevel must be a non-empty string");
    return { model, thinkingLevel };
}

function refuseExternalFolder(models: InternModels): void {
    if (!models.folder.isOwn)
        throw new ServiceError(
            "invalid_input",
            "The pi agent folder in use is external and is managed with pi, so no sign-in can be made here.",
        );
}

async function signedInProviders(models: InternModels): Promise<Set<string>> {
    return new Set((await models.current().listCredentials()).map(({ providerId }) => providerId));
}

async function orServiceError<T>(work: Promise<T>): Promise<T> {
    try {
        return await work;
    } catch (error) {
        if (error instanceof SignInError) throw new ServiceError(error.code, error.message);
        throw error;
    }
}

function methodsOf(auth: { oauth?: { name: string }; apiKey?: { login?: unknown } }): ProviderMethod[] {
    const methods: ProviderMethod[] = [];
    if (auth.oauth) methods.push({ method: "oauth", name: auth.oauth.name });
    if (auth.apiKey?.login) methods.push({ method: "api_key" });
    return methods;
}

const providersList = defineOperation<SignInContext, Record<string, never>, ProvidersList>({
    name: "models.providers.list",
    kind: "read",
    parse: () => ({}),
    async run({ models }) {
        const runtime = models.current();
        const signedIn = new Set((await runtime.listCredentials()).map(({ providerId }) => providerId));
        return {
            folder: { path: models.folder.path, own: models.folder.isOwn },
            defaultModel: models.defaultChoice() ?? null,
            providers: runtime.getProviders().map((provider) => ({
                id: provider.id,
                name: provider.name,
                methods: methodsOf(provider.auth),
                signedIn: signedIn.has(provider.id),
            })),
        };
    },
});

const signInStart = defineOperation<SignInContext, StartInput, SignInState>({
    name: "models.signin.start",
    kind: "control",
    parse: parseStartInput,
    async run({ models, signIn }, { provider, method }) {
        refuseExternalFolder(models);
        const offered = models
            .current()
            .getProviders()
            .find(({ id }) => id === provider);
        if (!offered) throw new ServiceError("invalid_input", "The provider is unknown.");
        if (!methodsOf(offered.auth).some((candidate) => candidate.method === method))
            throw new ServiceError("invalid_input", "The provider does not offer that sign-in method.");
        return signIn.start(provider, method);
    },
});

const signInWait = defineOperation<SignInContext, WaitInput, SignInState>({
    name: "models.signin.wait",
    kind: "read",
    parse: parseWaitInput,
    run: ({ signIn }, { session, after, timeoutMs }) => orServiceError(signIn.wait(session, after, timeoutMs)),
});

const signInAnswer = defineOperation<SignInContext, AnswerInput, SignInState>({
    name: "models.signin.answer",
    kind: "control",
    parse: parseAnswerInput,
    run: ({ signIn }, { session, prompt, value }) => orServiceError(signIn.answer(session, prompt, value)),
});

const signInCancel = defineOperation<SignInContext, SessionRef, SignInState>({
    name: "models.signin.cancel",
    kind: "control",
    parse: parseSessionRef,
    run: ({ signIn }, { session }) => orServiceError(signIn.cancel(session)),
});

const signOut = defineOperation<SignInContext, SignOutInput, SignOutResult>({
    name: "models.signout",
    kind: "control",
    parse: parseSignOutInput,
    async run({ models, signIn }, { provider }) {
        refuseExternalFolder(models);
        if (!(await signedInProviders(models)).has(provider))
            throw new ServiceError("not_found", "The pi agent folder holds no credential for that provider.");
        await signIn.signOut(provider);
        const defaultModel = models.defaultChoice();
        const defaultModelRemoved = defaultModel?.model.startsWith(`${provider}/`) === true;
        if (defaultModelRemoved) await models.writeDefault(null);
        await models.readNow();
        return { provider, defaultModelRemoved };
    },
});

const defaultSet = defineOperation<SignInContext, DefaultSetInput, ModelChoice>({
    name: "models.default.set",
    kind: "control",
    parse: parseDefaultSetInput,
    async run({ models }, choice) {
        refuseExternalFolder(models);
        const provider = choice.model.slice(0, Math.max(choice.model.indexOf("/"), 0));
        if (!(await signedInProviders(models)).has(provider))
            throw new ServiceError("invalid_input", "The provider of that model is not signed in.");
        const checked = models.checkModelChoice(choice);
        if (!checked.ok) throw new ServiceError("invalid_input", checked.reason);
        await models.writeDefault(choice);
        await models.readNow();
        return choice;
    },
});

// biome-ignore lint/suspicious/noExplicitAny: the operations have differing input and output types
export const modelSignInOperations: readonly Operation<SignInContext, any, any>[] = [
    providersList,
    signInStart,
    signInWait,
    signInAnswer,
    signInCancel,
    signOut,
    defaultSet,
];

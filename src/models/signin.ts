/**
 * The sign-in session (S-002 REQ-023, ADR-018 decision 3): the only module that calls pi's `login` and `logout` and knows pi's
 * `AuthInteraction`. One session at a time runs pi's login into the own folder, keeps its steps in memory for the
 * callers that read them, and then asks for the default model. An answer goes to pi's promise and is kept nowhere.
 */
import { randomUUID } from "node:crypto";
import {
    type AuthEvent,
    type AuthInteraction,
    type AuthPrompt,
    getSupportedThinkingLevels,
} from "@earendil-works/pi-ai";
import type { Logger } from "../daemon/logger.ts";
import type { InternModels } from "./model_runtime.ts";

export type SignInMethod = "oauth" | "api_key";
export type SignInOutcome = "running" | "signed_in" | "failed" | "cancelled";
export type SignInOption = { id: string; label: string };

type EventStep =
    | { kind: "auth_url"; url: string; message?: string }
    | { kind: "device_code"; code: string; url: string }
    | { kind: "info"; message: string; links?: { url: string; label?: string }[] }
    | { kind: "progress"; message: string };
type PromptStep =
    | { kind: "text" | "secret" | "manual_code"; message: string; placeholder?: string; open: boolean }
    | { kind: "select"; message: string; options: SignInOption[]; open: boolean };

/** One step of a session: its number from 1 and its CR-010 kind with that kind's fields. No step holds an answer. */
export type SignInStep = { step: number } & (EventStep | PromptStep);

export type SignInState = {
    session: string;
    provider: string;
    method: SignInMethod;
    state: SignInOutcome;
    /** pi's message for `failed`, else null. */
    error: string | null;
    steps: SignInStep[];
};

/** A refusal the operations map to their error codes. */
export class SignInError extends Error {
    readonly code: "not_found" | "conflict" | "invalid_input";
    constructor(code: SignInError["code"], message: string) {
        super(message);
        this.code = code;
    }
}

export type SignIn = {
    /** Ends a running session `cancelled`, starts a new one and returns its state. */
    start(provider: string, method: SignInMethod): SignInState;
    /** Returns once a step after `after` exists or the session ended, else at the timeout. */
    wait(session: string, after: number, timeoutMs: number): Promise<SignInState>;
    /** Gives the value to the open prompt `prompt` (its step number). */
    answer(session: string, prompt: number, value: string): Promise<SignInState>;
    cancel(session: string): Promise<SignInState>;
    /** Runs pi's `logout`, which removes the provider's credential from the own folder. */
    signOut(provider: string): Promise<void>;
    /** Ends a running session `cancelled`: the daemon's stop hook. */
    stop(): Promise<void>;
};

export type SignInOptions = { models: InternModels; idleMs: number; logger: Logger };

type OpenPrompt = {
    step: number;
    options?: readonly SignInOption[];
    resolve: (value: string) => void;
    reject: (error: Error) => void;
};

type Session = {
    id: string;
    provider: string;
    method: SignInMethod;
    state: SignInOutcome;
    error: string | null;
    steps: SignInStep[];
    prompts: Map<number, OpenPrompt>;
    abort: AbortController;
    idleTimer: NodeJS.Timeout | undefined;
    wake: Set<() => void>;
};

const KEEP_ID = "keep";

function snapshot(session: Session): SignInState {
    return {
        session: session.id,
        provider: session.provider,
        method: session.method,
        state: session.state,
        error: session.error,
        steps: structuredClone(session.steps),
    };
}

function mapEvent(event: AuthEvent): EventStep {
    switch (event.type) {
        case "auth_url":
            return {
                kind: "auth_url",
                url: event.url,
                ...(event.instructions !== undefined && { message: event.instructions }),
            };
        case "device_code":
            return { kind: "device_code", code: event.userCode, url: event.verificationUri };
        case "info":
            return {
                kind: "info",
                message: event.message,
                ...(event.links && { links: event.links.map(({ url, label }) => ({ url, label })) }),
            };
        case "progress":
            return { kind: "progress", message: event.message };
    }
}

function mapPrompt(prompt: AuthPrompt): PromptStep {
    if (prompt.type === "select") {
        const options = prompt.options.map(({ id, label }) => ({ id, label }));
        return { kind: "select", message: prompt.message, options, open: true };
    }
    return {
        kind: prompt.type,
        message: prompt.message,
        ...(prompt.placeholder !== undefined && { placeholder: prompt.placeholder }),
        open: true,
    };
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function createSignIn(options: SignInOptions): SignIn {
    const { models, idleMs, logger } = options;
    let current: Session | undefined;
    let retireTimer: NodeJS.Timeout | undefined;

    const wakeAll = (session: Session) => {
        for (const wake of [...session.wake]) wake();
    };

    function restartIdle(session: Session) {
        clearTimeout(session.idleTimer);
        session.idleTimer = setTimeout(() => end(session, "cancelled"), idleMs);
        session.idleTimer.unref();
    }

    function end(session: Session, outcome: Exclude<SignInOutcome, "running">, error: string | null = null) {
        if (session.state !== "running") return;
        session.state = outcome;
        session.error = error;
        clearTimeout(session.idleTimer);
        if (outcome === "cancelled") session.abort.abort();
        for (const prompt of session.prompts.values()) prompt.reject(new Error("The sign-in ended."));
        session.prompts.clear();
        for (const step of session.steps) if ("open" in step) step.open = false;
        logger.info("model sign-in", { provider: session.provider, method: session.method, outcome });
        retireTimer = setTimeout(() => {
            if (current === session) current = undefined;
        }, idleMs);
        retireTimer.unref();
        wakeAll(session);
    }

    function addStep(session: Session, step: EventStep | PromptStep): number {
        const number = session.steps.length + 1;
        session.steps.push({ step: number, ...step } as SignInStep);
        restartIdle(session);
        wakeAll(session);
        return number;
    }

    function ask(session: Session, prompt: AuthPrompt): Promise<string> {
        if (session.state !== "running") return Promise.reject(new Error("The sign-in ended."));
        return new Promise<string>((resolve, reject) => {
            const step = addStep(session, mapPrompt(prompt));
            session.prompts.set(step, {
                step,
                ...(prompt.type === "select" && { options: prompt.options }),
                resolve,
                reject,
            });
            prompt.signal?.addEventListener(
                "abort",
                () => {
                    const entry = session.steps[step - 1];
                    if (entry && "open" in entry) entry.open = false;
                    session.prompts.delete(step);
                    reject(new Error("The prompt was withdrawn."));
                    wakeAll(session);
                },
                { once: true },
            );
        });
    }

    async function chooseDefault(session: Session): Promise<void> {
        await models.readNow();
        const available = await models.current().getAvailable(session.provider);
        const choices: SignInOption[] = available.map((model) => ({
            id: `${model.provider}/${model.id}`,
            label: model.name,
        }));
        if (choices.length === 0) return;
        const hasDefault = models.defaultChoice() !== undefined;
        const keep: SignInOption = { id: KEEP_ID, label: "Keep the current default model" };
        const chosen = await ask(session, {
            type: "select",
            message: "Choose the default model",
            options: hasDefault ? [keep, ...choices] : choices,
        });
        if (chosen !== KEEP_ID) {
            const model = available.find((candidate) => `${candidate.provider}/${candidate.id}` === chosen);
            const levels = model ? getSupportedThinkingLevels(model) : [];
            const level = await ask(session, {
                type: "select",
                message: "Choose the thinking level",
                options: levels.map((name) => ({ id: name, label: name })),
            });
            await models.writeDefault({ model: chosen, thinkingLevel: level });
        }
        await models.readNow();
    }

    async function run(session: Session): Promise<void> {
        const interaction: AuthInteraction = {
            signal: session.abort.signal,
            notify(event) {
                if (session.state === "running") addStep(session, mapEvent(event));
            },
            prompt: (prompt) => ask(session, prompt),
        };
        try {
            await models.current().login(session.provider, session.method, interaction);
            await chooseDefault(session);
            end(session, "signed_in");
        } catch (error) {
            end(session, "failed", errorMessage(error));
        }
    }

    function find(id: string): Session {
        if (current?.id !== id) throw new SignInError("not_found", "The sign-in is gone.");
        return current;
    }

    function start(provider: string, method: SignInMethod): SignInState {
        if (current) end(current, "cancelled");
        clearTimeout(retireTimer);
        const session: Session = {
            id: randomUUID(),
            provider,
            method,
            state: "running",
            error: null,
            steps: [],
            prompts: new Map(),
            abort: new AbortController(),
            idleTimer: undefined,
            wake: new Set(),
        };
        current = session;
        restartIdle(session);
        void run(session);
        return snapshot(session);
    }

    return {
        start,
        async wait(id, after, timeoutMs) {
            const session = find(id);
            if (session.steps.length > after || session.state !== "running" || timeoutMs <= 0) return snapshot(session);
            await new Promise<void>((resolve) => {
                const timer = setTimeout(done, timeoutMs);
                function done() {
                    clearTimeout(timer);
                    session.wake.delete(check);
                    resolve();
                }
                function check() {
                    if (session.steps.length > after || session.state !== "running") done();
                }
                session.wake.add(check);
            });
            return snapshot(session);
        },
        async answer(id, promptStep, value) {
            const session = find(id);
            const prompt = session.prompts.get(promptStep);
            if (!prompt) throw new SignInError("conflict", `Step ${promptStep} is not an open prompt.`);
            if (prompt.options && !prompt.options.some((option) => option.id === value)) {
                throw new SignInError("invalid_input", "The value is none of the options.");
            }
            session.prompts.delete(promptStep);
            const entry = session.steps[promptStep - 1];
            if (entry && "open" in entry) entry.open = false;
            restartIdle(session);
            prompt.resolve(value);
            return snapshot(session);
        },
        async cancel(id) {
            const session = find(id);
            end(session, "cancelled");
            return snapshot(session);
        },
        async signOut(provider) {
            await models.current().logout(provider);
        },
        async stop() {
            if (current) end(current, "cancelled");
            clearTimeout(retireTimer);
        },
    };
}

/**
 * The `bob models providers`, `signin`, `signout` and `default` commands (S-005 REQ-018): each calls the model sign-in
 * operations of S-002 REQ-023 and prints the answer, unchanged with `--json` except for `signin`, which prints the
 * session's events and asks its prompts. The service refuses an external pi agent folder and says why, so a refusal is
 * printed as the service gives it. A secret is read by `secret_prompt.ts`, never from a flag or the environment.
 * Imports no daemon code (ADR-005).
 */
import { createInterface } from "node:readline";
import type { Client } from "../client/client.ts";
import type { CommandInput, CommandIo, CommandSpec } from "./command_line.ts";
import { EXIT_CODES } from "./command_line.ts";
import { withClient } from "./connection.ts";
import { writeError, writeJson, writeLine } from "./output.ts";
import { readSecret } from "./secret_prompt.ts";
import { flat } from "./terminal_text.ts";

type ProviderMethod = { method: "oauth"; name: string } | { method: "api_key" };
type ModelChoice = { model: string; thinkingLevel: string };
type ProvidersList = {
    folder: { path: string; own: boolean };
    defaultModel: ModelChoice | null;
    providers: { id: string; name: string; methods: ProviderMethod[]; signedIn: boolean }[];
};
type SignInStep = { step: number } & (
    | { kind: "auth_url"; url: string; message?: string }
    | { kind: "device_code"; code: string; url: string }
    | { kind: "info"; message: string; links?: { url: string; label?: string }[] }
    | { kind: "progress"; message: string }
    | { kind: "text" | "secret" | "manual_code"; message: string; open: boolean }
    | { kind: "select"; message: string; options: { id: string; label: string }[]; open: boolean }
);
type PromptStep = Extract<SignInStep, { open: boolean }>;
type SignInState = {
    session: string;
    state: "running" | "signed_in" | "failed" | "cancelled";
    error: string | null;
    steps: SignInStep[];
};
type SignOutResult = { provider: string; defaultModelRemoved: boolean };

const providerPositional = { name: "provider", required: true };

function describeMethod(method: ProviderMethod): string {
    return method.method === "oauth" ? `oauth (${flat(method.name)})` : "api key";
}

function providersLines({ folder, defaultModel, providers }: ProvidersList): string[] {
    return [
        `Folder: ${flat(folder.path)} (${folder.own ? "own" : "external, managed with pi"})`,
        `Default model: ${defaultModel === null ? "none" : `${flat(defaultModel.model)}, thinking ${flat(defaultModel.thinkingLevel)}`}`,
        "Providers:",
        ...providers.map(
            ({ id, name, methods, signedIn }) =>
                `  ${flat(id)}  ${flat(name)}  ${methods.map(describeMethod).join(", ")}  ${signedIn ? "signed in" : "not signed in"}`,
        ),
    ];
}

function printAnswer(input: CommandInput, answer: unknown, lines: string[]): number {
    if (input.json) writeJson(input.io, answer);
    else for (const line of lines) writeLine(input.io, line);
    return EXIT_CODES.ok;
}

const providers: CommandSpec = {
    group: "models",
    verb: "providers",
    summary: "List the providers pi offers, the folder in use and the default model.",
    positionals: [],
    options: {},
    isData: true,
    callsService: true,
    run: (input) =>
        withClient(input, async (client) => {
            const answer = (await client.invoke("models.providers.list", {})) as ProvidersList;
            return printAnswer(input, answer, providersLines(answer));
        }),
};

const signout: CommandSpec = {
    group: "models",
    verb: "signout",
    summary: "Remove the credential of a provider from The Intern's own pi agent folder.",
    positionals: [providerPositional],
    options: {},
    isData: true,
    callsService: true,
    run: (input) =>
        withClient(input, async (client) => {
            const answer = (await client.invoke("models.signout", { provider: input.positionals[0] })) as SignOutResult;
            const lines = [`Signed out of ${flat(answer.provider)}.`];
            if (answer.defaultModelRemoved) lines.push("The default model was of that provider and is removed.");
            return printAnswer(input, answer, lines);
        }),
};

const setDefault: CommandSpec = {
    group: "models",
    verb: "default",
    summary: "Set the default model and its thinking level in The Intern's own pi agent folder.",
    positionals: [{ name: "provider/id", required: true }],
    options: { thinking: { type: "string", description: "The thinking level of the default model (required)." } },
    isData: true,
    callsService: true,
    run: async (input) => {
        const thinking = input.options.thinking;
        if (typeof thinking !== "string" || thinking === "") {
            writeError(input.io, "Missing option --thinking: name the thinking level of the default model.");
            return EXIT_CODES.usage;
        }
        return withClient(input, async (client) => {
            const choice = (await client.invoke("models.default.set", {
                model: input.positionals[0],
                thinkingLevel: thinking,
            })) as ModelChoice;
            return printAnswer(input, choice, [
                `Default model set to ${flat(choice.model)} with thinking ${flat(choice.thinkingLevel)}.`,
            ]);
        });
    },
};

const METHODS = ["oauth", "api_key"] as const;
// Shorter than the service's longest wait, so the loop reads again at least once a minute.
const WAIT_MS = 60_000;
const CANCELLED_MESSAGE = "The sign-in was cancelled.";

/** The sign-in cannot go on: the message says why, and the session is cancelled. */
class Stop extends Error {}

const stringOption = (input: CommandInput, name: string): string | undefined => {
    const value = input.options[name];
    return typeof value === "string" ? value : undefined;
};

// Rejects with `Stop` when the signal aborts first: Ctrl-C ends whatever the command waits for.
function orInterrupt<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(new Stop(CANCELLED_MESSAGE));
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
        work.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (error: unknown) => {
                signal.removeEventListener("abort", onAbort);
                reject(error);
            },
        );
    });
}

// One line from standard input, or null when it ends or the signal aborts first.
function readLine(io: CommandIo, prompt: string, signal: AbortSignal): Promise<string | null> {
    io.stderr.write(prompt);
    const lines = createInterface({ input: io.stdin, signal });
    return new Promise((resolve) => {
        lines.once("line", (line) => {
            resolve(line);
            lines.close();
        });
        lines.once("close", () => resolve(null));
    });
}

// A numbered choice, or an option's id, asked until it names one; null when no answer comes.
async function askChoice(
    io: CommandIo,
    heading: string,
    options: { id: string; label: string }[],
    signal: AbortSignal,
): Promise<string | null> {
    writeError(io, flat(heading));
    options.forEach(({ id, label }, index) => {
        writeError(io, `  ${index + 1}) ${flat(label)} (${flat(id)})`);
    });
    for (;;) {
        const answer = (await readLine(io, "Choose a number or an id: ", signal))?.trim();
        if (answer === undefined) return null;
        const chosen = options[Number(answer) - 1] ?? options.find(({ id }) => id === answer);
        if (chosen !== undefined) return chosen.id;
        writeError(io, `"${flat(answer)}" is not one of the options.`);
    }
}

// The method to use: the flag, else the provider's only one, else the team member's choice on a terminal.
async function methodFor(client: Client, input: CommandInput, signal: AbortSignal): Promise<string | number> {
    const flagged = stringOption(input, "method");
    if (flagged !== undefined) return flagged;
    const { io } = input;
    const [provider] = input.positionals as [string];
    const list = (await client.invoke("models.providers.list", {})) as ProvidersList;
    if (!list.folder.own) {
        writeError(
            io,
            `The pi agent folder in use (${flat(list.folder.path)}) is external and is managed with pi, so no sign-in can be made here.`,
        );
        return EXIT_CODES.refused;
    }
    const offered = list.providers.find(({ id }) => id === provider);
    if (offered === undefined) {
        writeError(io, `${flat(provider)} is not a provider pi offers; \`bob models providers\` lists them.`);
        return EXIT_CODES.refused;
    }
    const [only] = offered.methods;
    if (offered.methods.length === 1 && only !== undefined) return only.method;
    if (offered.methods.length === 0) {
        writeError(io, `${flat(provider)} offers no way to sign in.`);
        return EXIT_CODES.refused;
    }
    const names = offered.methods.map((method) => method.method).join(", ");
    if (!io.isStdinTerminal) {
        writeError(io, `${flat(provider)} offers several ways to sign in (${names}): pass --method.`);
        return EXIT_CODES.refused;
    }
    const options = offered.methods.map((method) => ({ id: method.method, label: describeMethod(method) }));
    const chosen = await askChoice(io, `${flat(provider)} offers several ways to sign in:`, options, signal);
    if (chosen !== null) return chosen;
    writeError(io, "No way to sign in was chosen.");
    return EXIT_CODES.refused;
}

function printEvent(io: CommandIo, step: SignInStep): void {
    if (step.kind === "auth_url") {
        writeError(io, `Open this address: ${flat(step.url)}`);
        if (step.message !== undefined) writeError(io, flat(step.message));
    } else if (step.kind === "device_code") {
        writeError(io, `Enter the code ${flat(step.code)} at ${flat(step.url)}`);
    } else if (step.kind === "info") {
        writeError(io, flat(step.message));
        for (const { url, label } of step.links ?? []) {
            writeError(io, `  ${label === undefined ? "" : `${flat(label)}: `}${flat(url)}`);
        }
    } else if (step.kind === "progress") {
        writeError(io, flat(step.message));
    }
}

// `--model` and `--thinking` answer the select prompt that has an option with that id.
function presetAnswer(input: CommandInput, step: PromptStep): string | undefined {
    if (step.kind !== "select") return undefined;
    return [stringOption(input, "model"), stringOption(input, "thinking")].find(
        (value) => value !== undefined && step.options.some(({ id }) => id === value),
    );
}

async function answerSecret(input: CommandInput, step: PromptStep): Promise<string> {
    const fromStdin = input.options["secret-stdin"] === true;
    if (!fromStdin && !input.io.isStdinTerminal) {
        throw new Stop(
            `The sign-in asks "${flat(step.message)}", a secret: pass --secret-stdin to give it on standard input.`,
        );
    }
    try {
        return await readSecret({ io: input.io, prompt: `${flat(step.message)}: `, fromStdin });
    } catch (error) {
        throw new Stop(error instanceof Error ? error.message : String(error));
    }
}

async function answerOf(input: CommandInput, step: PromptStep, signal: AbortSignal): Promise<string> {
    if (step.kind === "secret") return answerSecret(input, step);
    const preset = presetAnswer(input, step);
    if (preset !== undefined) return preset;
    const { io } = input;
    if (!io.isStdinTerminal) {
        throw new Stop(`The sign-in asks "${flat(step.message)}" and no terminal is attached to answer it.`);
    }
    const answer =
        step.kind === "select"
            ? await askChoice(io, step.message, step.options, signal)
            : await readLine(io, `${flat(step.message)}: `, signal);
    if (answer === null) throw new Stop(`No answer was given to "${flat(step.message)}".`);
    return answer;
}

// Reads the session until the service closes `step` (the pi flow settled it another way, such as the browser's
// redirect) or the session ends; returns that state. Stops with an error once `stop` aborts.
async function untilClosed(client: Client, session: string, step: PromptStep, stop: AbortSignal): Promise<SignInState> {
    let after = step.step;
    while (!stop.aborted) {
        const state = (await client.invoke("models.signin.wait", {
            session,
            after,
            timeoutMs: WAIT_MS,
        })) as SignInState;
        const seen = state.steps.find((candidate) => candidate.step === step.step);
        if (state.state !== "running" || (seen !== undefined && "open" in seen && !seen.open)) return state;
        after = state.steps.at(-1)?.step ?? after;
    }
    throw new Error("The prompt was answered.");
}

// The answer to an open prompt, or the state the session reached when the service closed the prompt first. A line
// prompt keeps no read open once the service has closed it, and no answer is sent for a closed prompt.
async function answerOrClosure(
    client: Client,
    input: CommandInput,
    session: string,
    step: PromptStep,
    signal: AbortSignal,
): Promise<{ value: string } | { closed: SignInState }> {
    if (step.kind === "secret" || presetAnswer(input, step) !== undefined) {
        return { value: await orInterrupt(answerOf(input, step, signal), signal) };
    }
    const settled = new AbortController();
    const answering = orInterrupt(answerOf(input, step, AbortSignal.any([signal, settled.signal])), signal).then(
        (value) => ({ value }),
    );
    const closing = untilClosed(client, session, step, settled.signal).then((closed) => ({ closed }));
    try {
        return await Promise.race([answering, closing]);
    } finally {
        settled.abort();
        answering.catch(() => {});
        closing.catch(() => {});
    }
}

// Prints the session's events and answers its prompts until it ends; returns the state it ended in.
async function followSession(client: Client, input: CommandInput, start: SignInState, signal: AbortSignal) {
    let state = start;
    let after = 0;
    for (;;) {
        const step = state.steps.find((candidate) => candidate.step > after);
        if (step !== undefined) {
            after = step.step;
            if (!("open" in step)) printEvent(input.io, step);
            else if (step.open) {
                const outcome = await answerOrClosure(client, input, state.session, step, signal);
                state =
                    "closed" in outcome
                        ? outcome.closed
                        : ((await client.invoke("models.signin.answer", {
                              session: state.session,
                              prompt: step.step,
                              value: outcome.value,
                          })) as SignInState);
            }
            continue;
        }
        if (state.state !== "running") return state;
        state = await orInterrupt(
            client.invoke("models.signin.wait", {
                session: state.session,
                after,
                timeoutMs: WAIT_MS,
            }) as Promise<SignInState>,
            signal,
        );
    }
}

async function runSignIn(client: Client, input: CommandInput, signal: AbortSignal): Promise<number> {
    const { io } = input;
    const method = await methodFor(client, input, signal);
    if (typeof method === "number") return method;
    const start = (await client.invoke("models.signin.start", {
        provider: input.positionals[0],
        method,
    })) as SignInState;
    try {
        const ended = await followSession(client, input, start, signal);
        if (ended.state === "signed_in") {
            writeLine(io, `Signed in to ${flat(input.positionals[0] as string)}.`);
            return EXIT_CODES.ok;
        }
        writeError(
            io,
            ended.state === "failed"
                ? `The sign-in failed: ${flat(ended.error ?? "no reason given")}`
                : CANCELLED_MESSAGE,
        );
        return EXIT_CODES.refused;
    } catch (error) {
        if (!(error instanceof Stop)) throw error;
        writeError(io, error.message);
        await client.invoke("models.signin.cancel", { session: start.session });
        return EXIT_CODES.refused;
    }
}

const signin: CommandSpec = {
    group: "models",
    verb: "signin",
    summary: "Sign in to a provider of pi in The Intern's own pi agent folder, answering its prompts.",
    positionals: [providerPositional],
    options: {
        method: { type: "string", description: `The sign-in method: ${METHODS.join(" or ")}.` },
        "secret-stdin": { type: "boolean", description: "Read the secret from standard input, not the terminal." },
        model: { type: "string", description: "The default model to choose, as provider/id." },
        thinking: { type: "string", description: "The thinking level of the default model to choose." },
    },
    isData: false,
    callsService: true,
    run: async (input) => {
        const method = stringOption(input, "method");
        if (method !== undefined && !(METHODS as readonly string[]).includes(method)) {
            writeError(input.io, `--method must be one of ${METHODS.join(", ")}, not "${flat(method)}".`);
            return EXIT_CODES.usage;
        }
        const stop = new AbortController();
        const requestStop = () => stop.abort();
        process.once("SIGINT", requestStop);
        try {
            return await withClient(input, (client) => runSignIn(client, input, stop.signal));
        } finally {
            process.off("SIGINT", requestStop);
        }
    },
};

export const MODEL_SIGNIN_COMMANDS: readonly CommandSpec[] = [providers, signin, signout, setDefault];

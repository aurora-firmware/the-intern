/**
 * The `bob models providers`, `signout` and `default` commands (S-005 REQ-018): each calls the model sign-in operation
 * of S-002 REQ-023 and prints its answer, unchanged with `--json`. The service refuses an external pi agent folder and
 * says why, so a refusal is printed as the service gives it. Imports no daemon code (ADR-005).
 */
import type { CommandInput, CommandSpec } from "./command_line.ts";
import { EXIT_CODES } from "./command_line.ts";
import { withClient } from "./connection.ts";
import { writeError, writeJson, writeLine } from "./output.ts";
import { flat } from "./terminal_text.ts";

type ProviderMethod = { method: "oauth"; name: string } | { method: "api_key" };
type ModelChoice = { model: string; thinkingLevel: string };
type ProvidersList = {
    folder: { path: string; own: boolean };
    defaultModel: ModelChoice | null;
    providers: { id: string; name: string; methods: ProviderMethod[]; signedIn: boolean }[];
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

export const MODEL_SIGNIN_COMMANDS: readonly CommandSpec[] = [providers, signout, setDefault];

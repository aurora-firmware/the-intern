/**
 * The `bob mail` commands that set an account up (S-009 REQ-017): `create`, `change` and `signin`. A secret is read by
 * `secret_prompt.ts`, never from a flag or the environment. The service validates every value, the categories of
 * `--categories` included, so a refusal is printed as the service gives it. Imports no daemon code.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { text as readStream } from "node:stream/consumers";
import { createClient } from "../client/client.ts";
import { nodeTransport } from "../client/node_transport.ts";
import type { MailAccountDetail, MailAccountWritten } from "../mail/mail_operations.ts";
import type { CommandInput, OptionSpec } from "./command_line.ts";
import { EXIT_CODES } from "./command_line.ts";
import { socketPathFor, withClient } from "./connection.ts";
import { followFeed } from "./feed_follower.ts";
import { mailCommand, namePositional, printAnswer } from "./mail_command_kit.ts";
import { formatAccountDetail, formatFolderOutcomes, formatSignInStart } from "./mail_text.ts";
import { writeError, writeJson, writeLine } from "./output.ts";
import { readSecret } from "./secret_prompt.ts";

const TEXT_SETTINGS = {
    kind: "kind",
    address: "address",
    "imap-host": "imap_host",
    "imap-security": "imap_security",
    "smtp-host": "smtp_host",
    "smtp-security": "smtp_security",
    login: "login",
    auth: "auth",
    "client-id": "client_id",
    tenant: "tenant",
    "triage-role": "triage_role",
} as const;
const NUMBER_SETTINGS = {
    "imap-port": "imap_port",
    "smtp-port": "smtp_port",
    "check-interval": "check_interval_seconds",
} as const;
// The auths that keep a secret of the team member's: the password, or the client secret of the app.
const SECRET_KEYS: Record<string, "password" | "clientSecret"> = {
    password: "password",
    google: "clientSecret",
    microsoft_app: "clientSecret",
};
const SECRET_LABELS = { password: "Password", clientSecret: "Client secret" } as const;
// The lists of entries: the key of the account's section, the flag that adds one entry and the flag that removes one.
const ENTRY_LISTS = [
    { key: "allow", add: "allow", remove: "disallow" },
    { key: "blocked", add: "block", remove: "unblock" },
    { key: "trusted", add: "trust", remove: "untrust" },
] as const;
const TRIAGE_SWITCH: Record<string, boolean> = { on: true, off: false };
const STDIN_FILE = "-";

const text = (description: string): OptionSpec => ({ type: "string", description });
const SETTING_OPTIONS: Record<string, OptionSpec> = {
    kind: text("owned or monitored."),
    address: text("The account's email address."),
    "imap-host": text("The IMAP server."),
    "imap-port": text("The IMAP port."),
    "imap-security": text("tls, starttls or none."),
    "smtp-host": text("The SMTP server."),
    "smtp-port": text("The SMTP port."),
    "smtp-security": text("tls, starttls or none."),
    login: text("The login name, when it is not the address."),
    auth: text("password, password_command, google, microsoft or microsoft_app."),
    "password-command": {
        type: "string",
        multiple: true,
        description: "One word of the command that prints the password; repeat for each word.",
    },
    "client-id": text("The OAuth client ID."),
    tenant: text("The Microsoft tenant."),
    "check-interval": text("Seconds between checks of the inbox."),
    "triage-role": text("The role that triages the account's mail."),
    allow: { type: "string", multiple: true, description: "An address or @domain allowed; repeat for several." },
    triage: text("on or off: whether a monitored account's new mail starts triage jobs."),
    block: {
        type: "string",
        multiple: true,
        description: "An address or @domain whose mail is skipped; repeat for several.",
    },
    trust: {
        type: "string",
        multiple: true,
        description: "An address or @domain that may ask an owned account for work; repeat for several.",
    },
    instructions: text("The text of the account's triage instructions."),
    "secret-stdin": { type: "boolean", description: "Read the secret from standard input, not the terminal." },
};

class UsageError extends Error {}

function wholeNumber(flag: string, value: string): number {
    if (!/^\d+$/.test(value)) throw new UsageError(`--${flag} must be a whole number, not "${value}".`);
    return Number(value);
}

function stringsOf(value: CommandInput["options"][string]): string[] {
    return Array.isArray(value) ? value : [];
}

// The flags given, as the keys of a `[[mail_account]]` table.
function settingsOf(input: CommandInput): Record<string, unknown> {
    const table: Record<string, unknown> = {};
    for (const [flag, key] of Object.entries(TEXT_SETTINGS)) {
        const value = input.options[flag];
        if (typeof value === "string") table[key] = value;
    }
    for (const [flag, key] of Object.entries(NUMBER_SETTINGS)) {
        const value = input.options[flag];
        if (typeof value === "string") table[key] = wholeNumber(flag, value);
    }
    const command = stringsOf(input.options["password-command"]);
    if (command.length > 0) table.password_command = command;
    const { triage } = input.options;
    if (typeof triage === "string") {
        const isOn = TRIAGE_SWITCH[triage];
        if (isOn === undefined) throw new UsageError(`--triage must be on or off, not "${triage}".`);
        table.triage = isOn;
    }
    return table;
}

// The instructions `--instructions` gives, as the field of a create or a change.
function instructionsOf(input: CommandInput): { instructions?: string } {
    const { instructions } = input.options;
    return typeof instructions === "string" ? { instructions } : {};
}

function hasEntryFlags(input: CommandInput): boolean {
    return ENTRY_LISTS.some(({ add, remove }) => [add, remove].some((flag) => stringsOf(input.options[flag]).length));
}

// Each list a flag adds to or removes from, whole, from the entries the account has now.
function entryLists(input: CommandInput, current?: MailAccountDetail): Record<string, string[]> {
    const lists: Record<string, string[]> = {};
    for (const { key, add, remove } of ENTRY_LISTS) {
        const added = stringsOf(input.options[add]);
        const removed = stringsOf(input.options[remove]);
        if (added.length === 0 && removed.length === 0) continue;
        lists[key] = [...new Set([...(current?.[key] ?? []), ...added])].filter((entry) => !removed.includes(entry));
    }
    return lists;
}

/**
 * The list `--categories <file>` holds, read from the file or, for `-`, from standard input. Only its being one JSON
 * list is checked here: the service applies the rules of a category, as it does for any caller.
 */
async function categoriesOf(input: CommandInput): Promise<{ categories?: unknown[] }> {
    const file = input.options.categories;
    if (typeof file !== "string") return {};
    const isStdin = file === STDIN_FILE;
    if (isStdin && input.options["secret-stdin"] === true) {
        throw new UsageError(
            "--categories - and --secret-stdin both read standard input: give the categories as a file.",
        );
    }
    const source = isStdin ? "standard input" : file;
    let content: string;
    try {
        content = isStdin ? await readStream(input.io.stdin) : await readFile(resolve(input.io.cwd, file), "utf8");
    } catch (error) {
        throw new UsageError(`--categories: can't read ${source}: ${error instanceof Error ? error.message : error}`);
    }
    let categories: unknown;
    try {
        categories = JSON.parse(content);
    } catch {
        throw new UsageError(`--categories: ${source} doesn't hold JSON.`);
    }
    if (!Array.isArray(categories)) {
        throw new UsageError(`--categories: ${source} must hold one JSON list of categories.`);
    }
    return { categories };
}

async function readSecretFor(input: CommandInput, key: "password" | "clientSecret"): Promise<string> {
    const fromStdin = input.options["secret-stdin"] === true;
    try {
        return await readSecret({ io: input.io, prompt: `${SECRET_LABELS[key]}: `, fromStdin });
    } catch (error) {
        throw new UsageError(error instanceof Error ? error.message : String(error));
    }
}

// Runs the action, turning a bad flag or an unreadable secret into the usage exit.
async function orUsage(input: CommandInput, action: () => Promise<number>): Promise<number> {
    try {
        return await action();
    } catch (error) {
        if (!(error instanceof UsageError)) throw error;
        writeError(input.io, error.message);
        return EXIT_CODES.usage;
    }
}

// The account as `bob mail show` prints it, then one line for each category folder the daemon tried to create.
const writtenText = ({ account, folders }: MailAccountWritten): string =>
    [formatAccountDetail(account), ...formatFolderOutcomes(folders ?? [])].join("\n");

export const mailCreate = mailCommand(
    {
        verb: "create",
        summary: "Create a mail account; a password or client secret is typed or read with --secret-stdin.",
        positionals: [namePositional],
        options: SETTING_OPTIONS,
    },
    (client, input) =>
        orUsage(input, async () => {
            const table = settingsOf(input);
            const secretKey = SECRET_KEYS[String(table.auth)];
            const secret = secretKey === undefined ? {} : { [secretKey]: await readSecretFor(input, secretKey) };
            const answer = (await client.invoke("mail.accounts.create", {
                name: input.positionals[0],
                ...table,
                ...entryLists(input),
                ...instructionsOf(input),
                ...secret,
            })) as MailAccountWritten;
            return printAnswer(input, answer, writtenText(answer));
        }),
);

export const mailChange = mailCommand(
    {
        verb: "change",
        summary: "Change a mail account; --new-secret reads a new secret as create does.",
        positionals: [namePositional],
        options: {
            ...SETTING_OPTIONS,
            disallow: {
                type: "string",
                multiple: true,
                description: "An allowed entry to remove; repeat for several.",
            },
            unblock: {
                type: "string",
                multiple: true,
                description: "A blocked entry to remove; repeat for several.",
            },
            untrust: {
                type: "string",
                multiple: true,
                description: "A trusted entry to remove; repeat for several.",
            },
            categories: text("A file holding the account's whole list of categories as JSON; - reads standard input."),
            "new-secret": { type: "boolean", description: "Read a new password or client secret." },
        },
    },
    (client, input) =>
        orUsage(input, async () => {
            const [name] = input.positionals;
            const table = settingsOf(input);
            const categories = await categoriesOf(input);
            const instructions = instructionsOf(input);
            // The account as it is gives the lists their entries, the secret its kind and the instructions their
            // version token, without which the service refuses to replace an instruction file.
            const needsAccount =
                input.options["new-secret"] === true || hasEntryFlags(input) || instructions.instructions !== undefined;
            const current = needsAccount
                ? ((await client.invoke("mail.accounts.get", { name })) as { account: MailAccountDetail }).account
                : undefined;
            const version = instructions.instructions === undefined ? undefined : current?.instructionsVersion;
            const secretKey =
                input.options["new-secret"] === true ? SECRET_KEYS[String(table.auth ?? current?.auth)] : undefined;
            if (input.options["new-secret"] === true && secretKey === undefined) {
                throw new UsageError(`The account's authentication ${current?.auth} keeps no secret.`);
            }
            const secret = secretKey === undefined ? {} : { [secretKey]: await readSecretFor(input, secretKey) };
            const answer = (await client.invoke("mail.accounts.change", {
                name,
                ...table,
                ...entryLists(input, current),
                ...categories,
                ...instructions,
                ...(version !== undefined && { instructionsVersion: version }),
                ...secret,
            })) as MailAccountWritten;
            return printAnswer(input, answer, writtenText(answer));
        }),
);

type AccountStatusDelta = { type: string; name?: string; status?: string; lastError?: { message: string } };

// Prints the start, then follows the instance feed until the account is `ready` or the sign-in ends `needs_sign_in`.
async function signIn(input: CommandInput): Promise<number> {
    const { io } = input;
    const [name] = input.positionals;
    return withClient(input, async () => {
        const stop = new AbortController();
        const requestStop = () => stop.abort();
        process.once("SIGINT", requestStop);
        let isStarted = false;
        // The feed opens with one delta per account telling its current status; before the sign-in it is not a result.
        let isReplayPending = false;
        let exitCode: number = EXIT_CODES.ok;
        const end = (code: number) => {
            exitCode = code;
            stop.abort();
        };
        try {
            await followFeed({
                connect: () => createClient(nodeTransport({ socketPath: socketPathFor(input) })),
                scope: { scope: "instance" },
                signal: stop.signal,
                isUnreachableFatalAtStart: true,
                onNotice: (notice) => writeError(io, notice),
                async onSnapshot(_snapshot, client) {
                    isReplayPending = !isStarted;
                    if (isStarted) return;
                    // The feed is open before the sign-in starts, so no change of the account is missed.
                    const start = (await client.invoke("mail.accounts.signin", { name })) as Parameters<
                        typeof formatSignInStart
                    >[0];
                    isStarted = true;
                    if (input.json) writeJson(io, start);
                    else writeLine(io, formatSignInStart(start));
                },
                async onDelta(delta) {
                    const change = delta as AccountStatusDelta;
                    if (!isStarted || change.type !== "mail_account_status" || change.name !== name) return;
                    if (isReplayPending) {
                        isReplayPending = false;
                        return;
                    }
                    if (change.status !== "ready" && change.status !== "needs_sign_in") return;
                    if (input.json) writeJson(io, delta);
                    if (change.status === "ready") {
                        if (!input.json) writeLine(io, `${name} is ready`);
                        return end(EXIT_CODES.ok);
                    }
                    writeError(io, `The sign-in of ${name} failed: ${change.lastError?.message ?? "no reason given"}`);
                    end(EXIT_CODES.refused);
                },
            });
        } finally {
            process.off("SIGINT", requestStop);
        }
        return exitCode;
    });
}

export const mailSignIn = mailCommand(
    {
        verb: "signin",
        summary: "Sign in a google or microsoft account and wait until it is ready.",
        positionals: [namePositional],
        options: {},
    },
    (_client, input) => signIn(input),
);

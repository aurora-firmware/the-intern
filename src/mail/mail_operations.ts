/**
 * The mail account and notice settings operations (S-009 REQ-001 to REQ-003, REQ-013, REQ-026 to REQ-029):
 * `mail.accounts.list`, `get`, `create`, `change`, `remove` and `folders`, and `mail.notices.get` and `set`. A write
 * checks the rules, writes the account's instruction file when it carries instructions, stores the secret it carries
 * and writes the configuration file as one step of the configuration store's queue, then creates the category folders
 * the mailbox lacks and starts the account afresh, or stops it. No result holds a secret.
 */
import type {
    AccountStatusHub,
    AccountStatusKind,
    AccountsLayer,
    Credential,
    SecretsStore,
    SignInStart,
} from "../core/api/accounts.ts";
import type { CoreApi } from "../core/api/component.ts";
import { ConfigChangeRefused, ConfigValueError } from "../core/api/config.ts";
import { accountInstructionPath, FileRefusedError } from "../core/api/files.ts";
import { asRecord, defineOperation, requireString, ServiceError } from "../core/api/operations.ts";
import { openImap } from "./imap_client.ts";
import { authOf, MAIL_OWNER, scopesOf } from "./mail_auth.ts";
import {
    accountKey,
    checkAccountWithNotice,
    checkNotice,
    hasIntake,
    type MailAccount,
    type MailCategory,
    type MailNotice,
    MailRuleError,
} from "./mail_model.ts";
import { mailAccountSection, mailSection } from "./mail_section.ts";
import { type MailSkips, readMail, writeMail } from "./mail_store.ts";
import { checkSmtpLogin } from "./smtp_client.ts";
import { categoriesInForce } from "./triage_categories.ts";

const SECRET_KEYS = ["password", "clientSecret"] as const;
const CHECK_IDLE_SECONDS = 60;
const SIGN_IN_KINDS: readonly string[] = ["google", "microsoft"];

/** What the account operations need of the mail component. */
export type MailOperationsDeps = {
    accounts: Pick<AccountsLayer, "setSecret" | "removeAccount" | "credentialFor" | "startSignIn">;
    /** The store the secrets are kept in; a refused write puts back what it held before the call. */
    secrets: Pick<SecretsStore, "read" | "write">;
    accountStatus: Pick<AccountStatusHub, "get" | "report">;
    control: { restartAccount(name: string): Promise<void>; stopAccount(name: string): void };
    /** Creates the account's category folders its mailbox lacks; nothing when the account isn't `ready`. */
    ensureCategoryFolders(account: MailAccount): Promise<FolderOutcome[]>;
    /** The folder names of a `ready` account's mailbox. */
    listFolders(name: string): Promise<string[]>;
};

/** A category folder the daemon tried to create (S-009 REQ-029); `message` is the server's own words when it refused. */
export type FolderOutcome = { folder: string; result: "created" | "refused"; message?: string };

/**
 * An account as `mail.accounts.list` gives it: its settings without its categories, its status, last error and last
 * check, the number of categories in force and the emails it skipped. It has no field for a secret.
 */
export type MailAccountView = Omit<MailAccount, "categories"> & {
    status: AccountStatusKind;
    lastError?: { message: string; at: string };
    lastCheck?: string;
    categoryCount: number;
    skipped: MailSkips;
};

/**
 * An account as `mail.accounts.get` gives it: the listed values, the categories in force, whether they are the default
 * set of its kind, and its instructions with the version token a change of them needs. `instructions` is absent when
 * the account has none; `instructionsVersion` is absent only while the account has no instruction file.
 */
export type MailAccountDetail = MailAccountView & {
    categories: MailCategory[];
    categoriesDefault: boolean;
    instructions?: string;
    instructionsVersion?: string;
};

/** What a create or a change returns; `folders` is present when it tried to create a category folder. */
export type MailAccountWritten = { account: MailAccountDetail; folders?: FolderOutcome[] };

export type MailNoticeView = { to?: string; from?: string };

/** One server's answer to a login check: `message` is the server's own words when it refused. */
export type ServerCheck = { ok: boolean; message?: string };
export type MailTestResult = { imap: ServerCheck; smtp?: ServerCheck };

type Secrets = { password?: string; clientSecret?: string };
type Change = {
    name: string;
    table: Record<string, unknown>;
    secrets: Secrets;
    instructions?: string;
    instructionsVersion?: string;
};

const NO_SKIPS: MailSkips = { count: 0 };

function nonEmptySecret(record: Record<string, unknown>, key: (typeof SECRET_KEYS)[number]): string | undefined {
    const value = record[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value === "") throw new Error(`${key} must be a non-empty string`);
    return value;
}

function parseWrite(raw: unknown): Change {
    const { password, clientSecret, instructions, instructionsVersion, ...table } = asRecord(raw);
    const secrets: Secrets = {};
    const given = { password, clientSecret };
    for (const key of SECRET_KEYS) {
        const value = nonEmptySecret(given, key);
        if (value !== undefined) secrets[key] = value;
    }
    const change: Change = { name: requireString(table, "name"), table, secrets };
    if (instructions !== undefined) {
        if (typeof instructions !== "string") throw new Error("instructions must be a string");
        change.instructions = instructions;
    }
    if (instructionsVersion !== undefined) {
        if (instructions === undefined) throw new Error("instructionsVersion is given with instructions");
        change.instructionsVersion = requireString({ instructionsVersion }, "instructionsVersion");
    }
    return change;
}

const parseName = (raw: unknown): { name: string } => ({ name: requireString(asRecord(raw), "name") });

async function mappingRefusals<T>(action: () => Promise<T>): Promise<T> {
    try {
        return await action();
    } catch (error) {
        if (error instanceof ConfigValueError || error instanceof MailRuleError) {
            throw new ServiceError("invalid_input", error.message);
        }
        if (error instanceof ConfigChangeRefused) {
            const codes = { invalid: "invalid_input", conflict: "conflict", write_failed: "internal" } as const;
            throw new ServiceError(codes[error.kind], error.message);
        }
        if (error instanceof FileRefusedError) {
            const codes = { invalid: "invalid_input", conflict: "conflict", not_found: "conflict" } as const;
            throw new ServiceError(codes[error.kind], `instructions: ${error.message}`);
        }
        throw error;
    }
}

// The section's own parser applies every rule of REQ-001, unknown keys included, to the table of one account.
const parseAccount = (table: Record<string, unknown>): MailAccount =>
    mailAccountSection.parse([table])[0] as MailAccount;

const hasSmtp = (account: MailAccount): boolean =>
    account.kind === "owned" && account.smtpHost !== undefined && account.smtpPort !== undefined;

const failureMessage = (error: unknown): string =>
    error instanceof Error && error.message !== "" ? error.message : "the login failed";

const hasSecrets = (secrets: Secrets): boolean => Object.keys(secrets).length > 0;

export function mailOperations(deps: MailOperationsDeps) {
    const { accounts, secrets, accountStatus, control } = deps;
    const missing = (name: string) => new ServiceError("not_found", `There is no mail account named "${name}".`);

    const view = (account: MailAccount, skips: Map<string, MailSkips>): MailAccountView => {
        const state = accountStatus.get(MAIL_OWNER, account.name);
        const { categories: _categories, ...settings } = account;
        return {
            ...settings,
            status: state?.status ?? "connecting",
            ...(state?.lastError && {
                lastError: { message: state.lastError.message, at: state.lastError.at.toISOString() },
            }),
            ...(state?.lastCheck && { lastCheck: state.lastCheck.toISOString() }),
            categoryCount: categoriesInForce(account).length,
            skipped: skips.get(account.name) ?? NO_SKIPS,
        };
    };

    const skipsOf = (ctx: CoreApi): Promise<Map<string, MailSkips>> => readMail(ctx.jobs, (tx) => tx.skips());

    // The instruction file's text and version; neither while the account has no file (S-009 REQ-026).
    const instructionsOf = async (
        ctx: CoreApi,
        name: string,
    ): Promise<{ text: string; version: string } | undefined> => {
        try {
            return await ctx.files.read(accountInstructionPath(ctx.dirs.dataDir, name));
        } catch (error) {
            if (error instanceof FileRefusedError && error.kind === "not_found") return undefined;
            throw error;
        }
    };

    const detail = async (ctx: CoreApi, account: MailAccount): Promise<MailAccountDetail> => {
        const file = await instructionsOf(ctx, account.name);
        return {
            ...view(account, await skipsOf(ctx)),
            categories: categoriesInForce(account),
            categoriesDefault: account.categories === undefined,
            ...(file !== undefined && file.text.trim() !== "" && { instructions: file.text }),
            ...(file !== undefined && { instructionsVersion: file.version }),
        };
    };

    const roleRefusal = (key: string, account: MailAccount, detailText: string): ServiceError =>
        new ServiceError("invalid_input", `${key}: account ${account.name}: ${detailText}`);

    const checkRules = (ctx: CoreApi, account: MailAccount, next: MailAccount[]): void => {
        const { triageRole } = account;
        if (!ctx.roles.exists(triageRole)) {
            throw roleRefusal("triage_role", account, `the role "${triageRole}" does not exist.`);
        }
        for (const category of account.categories ?? []) {
            if (category.role !== undefined && !ctx.roles.exists(category.role)) {
                const named = `category ${JSON.stringify(category.name)}`;
                throw roleRefusal("categories", account, `${named}: the role "${category.role}" does not exist.`);
            }
        }
        const notice = ctx.config.current(mailSection);
        if (notice === undefined) return;
        // The account's own key is named first, since the account is what this call changes (REQ-013).
        checkAccountWithNotice(account, notice.to);
        checkNotice(notice, next);
    };

    const removeInstructions = async (ctx: CoreApi, name: string): Promise<void> => {
        try {
            await ctx.files.remove(accountInstructionPath(ctx.dirs.dataDir, name), { announce: "account" });
        } catch (error) {
            if (!(error instanceof FileRefusedError && error.kind === "not_found")) throw error;
        }
    };

    // A change gives the instructions with the token of the read it starts from, so a hand edit is never overwritten
    // (REQ-026). An account that has no file yet has no token to give.
    const writeInstructions = async (ctx: CoreApi, change: Change): Promise<void> => {
        if (change.instructions === undefined) return;
        const path = accountInstructionPath(ctx.dirs.dataDir, change.name);
        const { instructionsVersion: version } = change;
        if (version === undefined && (await instructionsOf(ctx, change.name)) !== undefined) {
            throw new ServiceError(
                "invalid_input",
                "instructionsVersion: give the version token mail.accounts.get returned with the instructions.",
            );
        }
        await ctx.files.write(path, change.instructions, {
            announce: "account",
            ...(version !== undefined && { version }),
        });
    };

    // The folders are created on the connection the account has now, before it is started afresh (REQ-029); an
    // account that isn't `ready` gets them when it next turns `ready`.
    const settle = async (ctx: CoreApi, written: MailAccount): Promise<MailAccountWritten> => {
        const folders = await deps.ensureCategoryFolders(written);
        await control.restartAccount(written.name);
        // A monitored account whose triage is off keeps no starting point, so turning it on takes only later mail.
        if (!hasIntake(written)) await writeMail(ctx.jobs, (tx) => tx.removeIntake(written.name));
        return { account: await detail(ctx, written), ...(folders.length > 0 && { folders }) };
    };

    // The secret goes to the store before the file is written, so a stored account never lacks the secret it was
    // given. The store's fingerprint check comes after this step, so a refused write puts the old secret back.
    const writeAccounts = async (
        ctx: CoreApi,
        name: string,
        newSecrets: Secrets,
        change: (current: MailAccount[]) => MailAccount[],
    ): Promise<MailAccount> => {
        const key = accountKey(name);
        let written: MailAccount | undefined;
        let hasStoredSecret = false;
        let previous: Awaited<ReturnType<typeof secrets.read>>;
        try {
            await ctx.config.update(mailAccountSection, async (current) => {
                const next = change(current);
                written = next.find((account) => account.name === name) as MailAccount;
                checkRules(ctx, written, next);
                if (hasSecrets(newSecrets)) {
                    previous = await secrets.read(key);
                    hasStoredSecret = true;
                    await accounts.setSecret(key, newSecrets);
                }
                return next;
            });
        } catch (error) {
            if (hasStoredSecret) {
                if (previous === undefined) await accounts.removeAccount(key);
                else await secrets.write(key, previous);
            }
            throw error;
        }
        return written as MailAccount;
    };

    // The rules a write is refused by, checked before the instruction file is written so a refused write leaves it.
    const checkFirst = (ctx: CoreApi, name: string, change: (current: MailAccount[]) => MailAccount[]): void => {
        const next = change(ctx.config.current(mailAccountSection));
        checkRules(ctx, next.find((account) => account.name === name) as MailAccount, next);
    };

    const listOperation = defineOperation<CoreApi, Record<string, never>, { accounts: MailAccountView[] }>({
        name: "mail.accounts.list",
        kind: "read",
        parse: () => ({}),
        run: async (ctx) => {
            const skips = await skipsOf(ctx);
            return { accounts: ctx.config.current(mailAccountSection).map((account) => view(account, skips)) };
        },
    });

    const getOperation = defineOperation<CoreApi, { name: string }, { account: MailAccountDetail }>({
        name: "mail.accounts.get",
        kind: "read",
        parse: parseName,
        run: async (ctx, { name }) => {
            const account = ctx.config.current(mailAccountSection).find((candidate) => candidate.name === name);
            if (account === undefined) throw missing(name);
            return { account: await detail(ctx, account) };
        },
    });

    const foldersOperation = defineOperation<CoreApi, { name: string }, { folders: string[] }>({
        name: "mail.accounts.folders",
        kind: "read",
        parse: parseName,
        run: async ({ config }, { name }) => {
            if (!config.current(mailAccountSection).some((candidate) => candidate.name === name)) throw missing(name);
            const status = accountStatus.get(MAIL_OWNER, name)?.status ?? "connecting";
            if (status !== "ready") {
                throw new ServiceError("invalid_input", `The mail account "${name}" is ${status}, not ready.`);
            }
            return { folders: await deps.listFolders(name) };
        },
    });

    const createOperation = defineOperation<CoreApi, Change, MailAccountWritten>({
        name: "mail.accounts.create",
        kind: "control",
        parse: parseWrite,
        run: (ctx, change) =>
            mappingRefusals(async () => {
                const { name, table, secrets: newSecrets } = change;
                if (change.instructionsVersion !== undefined) {
                    throw new ServiceError("invalid_input", "instructionsVersion: a new account has no version token.");
                }
                const add = (current: MailAccount[]): MailAccount[] => {
                    const account = parseAccount(table);
                    if (current.some((candidate) => candidate.name === account.name)) {
                        throw new ServiceError("conflict", `There is already a mail account named "${account.name}".`);
                    }
                    return [...current, account];
                };
                checkFirst(ctx, name, add);
                // A file left by an account removed by hand is replaced, or removed when the create gives none.
                await removeInstructions(ctx, name);
                await writeInstructions(ctx, change);
                const created = await writeAccounts(ctx, name, newSecrets, add);
                await writeMail(ctx.jobs, (tx) => tx.recordAccountKind(created.name, created.kind));
                return settle(ctx, created);
            }),
    });

    // A value absent from the change stays; `null` removes an optional key, so the rules decide what that leaves.
    const mergeChange = (account: MailAccount, table: Record<string, unknown>): Record<string, unknown> => {
        const merged = { ...(mailAccountSection.serialize([account]) as Record<string, unknown>[])[0] };
        for (const [key, value] of Object.entries(table)) {
            if (key === "kind" && value !== account.kind) {
                throw new ServiceError("invalid_input", `kind: account ${account.name}: it can't be changed.`);
            }
            if (value === null) delete merged[key];
            else if (value !== undefined) merged[key] = value;
        }
        return merged;
    };

    const changeOperation = defineOperation<CoreApi, Change, MailAccountWritten>({
        name: "mail.accounts.change",
        kind: "control",
        parse: parseWrite,
        run: (ctx, change) =>
            mappingRefusals(async () => {
                const { name, table, secrets: newSecrets } = change;
                const apply = (current: MailAccount[]): MailAccount[] => {
                    const account = current.find((candidate) => candidate.name === name);
                    if (account === undefined) throw missing(name);
                    const next = parseAccount(mergeChange(account, table));
                    return current.map((candidate) => (candidate === account ? next : candidate));
                };
                checkFirst(ctx, name, apply);
                await writeInstructions(ctx, change);
                return settle(ctx, await writeAccounts(ctx, name, newSecrets, apply));
            }),
    });

    const removeOperation = defineOperation<CoreApi, { name: string }, { heldResultReplies: string[] }>({
        name: "mail.accounts.remove",
        kind: "control",
        parse: parseName,
        run: (ctx, { name }) =>
            mappingRefusals(async () => {
                const { config, jobs } = ctx;
                let address = name;
                let kind: MailAccount["kind"] = "owned";
                await config.update(mailAccountSection, (current) => {
                    const removed = current.find((candidate) => candidate.name === name);
                    if (removed === undefined) throw missing(name);
                    address = removed.address;
                    kind = removed.kind;
                    if (config.current(mailSection)?.from === name) {
                        throw new ServiceError(
                            "conflict",
                            `The mail account "${name}" sends the notice mail; clear the notice settings first.`,
                        );
                    }
                    return current.filter((candidate) => candidate.name !== name);
                });
                await accounts.removeAccount(accountKey(name));
                // The sender only takes `owed` rows, so an account added again under the name never sends these.
                // A monitored account sends nothing, so its jobs owe no mail through it and its removal holds none.
                const heldResultReplies = await writeMail(jobs, async (tx) => {
                    await tx.forgetAccountKind(name);
                    await tx.removeSkips(name);
                    return kind === "monitored" ? [] : tx.markAccountRemoved(name, address);
                });
                control.stopAccount(name);
                await removeInstructions(ctx, name);
                return { heldResultReplies };
            }),
    });

    const noticeView = (notice: MailNotice | undefined): MailNoticeView =>
        notice === undefined ? {} : { to: notice.to, from: notice.from };

    const getNoticeOperation = defineOperation<CoreApi, Record<string, never>, { notice: MailNoticeView }>({
        name: "mail.notices.get",
        kind: "read",
        parse: () => ({}),
        run: async ({ config }) => ({ notice: noticeView(config.current(mailSection)) }),
    });

    const setNoticeOperation = defineOperation<CoreApi, MailNoticeView, { notice: MailNoticeView }>({
        name: "mail.notices.set",
        kind: "control",
        parse: (raw) => {
            const { to, from } = asRecord(raw);
            if ((to === undefined) !== (from === undefined)) throw new Error("to and from are given together");
            if (to === undefined) return {};
            return { to: requireString({ to }, "to"), from: requireString({ from }, "from") };
        },
        run: ({ config }, { to, from }) =>
            mappingRefusals(async () => {
                const notice = to === undefined || from === undefined ? undefined : { to, from };
                await config.update(mailSection, () => {
                    if (notice !== undefined) checkNotice(notice, config.current(mailAccountSection));
                    return notice;
                });
                return { notice: noticeView(notice) };
            }),
    });

    const checkImap = async (account: MailAccount, credential: Credential, timeoutMs: number): Promise<ServerCheck> => {
        try {
            const imap = await openImap({
                host: account.imapHost,
                port: account.imapPort,
                security: account.imapSecurity,
                credential,
                idleSeconds: CHECK_IDLE_SECONDS,
                timeoutMs,
            });
            await imap.logout();
            return { ok: true };
        } catch (error) {
            return { ok: false, message: failureMessage(error) };
        }
    };

    const checkSmtp = async (
        account: MailAccount,
        credential: Credential,
        timeoutMs: number,
    ): Promise<ServerCheck | undefined> => {
        if (!hasSmtp(account)) return undefined;
        return checkSmtpLogin({
            host: account.smtpHost as string,
            port: account.smtpPort as number,
            security: account.smtpSecurity,
            credential,
            timeoutMs,
        });
    };

    const testOperation = defineOperation<CoreApi, { name: string }, MailTestResult>({
        name: "mail.accounts.test",
        kind: "control",
        parse: parseName,
        run: async ({ config, timings }, { name }) => {
            const account = config.current(mailAccountSection).find((candidate) => candidate.name === name);
            if (account === undefined) throw missing(name);
            const timeoutMs = timings.mailConnectionTimeoutMs;
            let credential: Credential;
            try {
                credential = await accounts.credentialFor(authOf(account), scopesOf(account));
            } catch (error) {
                const failed = { ok: false, message: failureMessage(error) };
                return { imap: failed, ...(hasSmtp(account) && { smtp: failed }) };
            }
            const smtp = await checkSmtp(account, credential, timeoutMs);
            return { imap: await checkImap(account, credential, timeoutMs), ...(smtp !== undefined && { smtp }) };
        },
    });

    const signInOperation = defineOperation<CoreApi, { name: string }, SignInStart>({
        name: "mail.accounts.signin",
        kind: "control",
        parse: parseName,
        run: async ({ config }, { name }) => {
            const account = config.current(mailAccountSection).find((candidate) => candidate.name === name);
            if (account === undefined) throw missing(name);
            if (!SIGN_IN_KINDS.includes(account.auth)) {
                throw new ServiceError(
                    "invalid_input",
                    `The mail account "${name}" uses auth ${account.auth}, which has no sign-in.`,
                );
            }
            return accounts.startSignIn(authOf(account), scopesOf(account), () => {
                // Nobody awaits the callback, so a failed restart goes to the account's status, where the team member sees it.
                control.restartAccount(name).catch((error: unknown) => {
                    accountStatus.report(MAIL_OWNER, name, { kind: "failing", message: failureMessage(error) });
                });
            });
        },
    });

    return [
        listOperation,
        getOperation,
        foldersOperation,
        createOperation,
        changeOperation,
        removeOperation,
        getNoticeOperation,
        setNoticeOperation,
        testOperation,
        signInOperation,
    ];
}

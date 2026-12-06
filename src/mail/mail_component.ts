/**
 * The mail daemon component (S-009): the `mail` and `mail_account` configuration sections, the startup checks of steps
 * 5 and 6, the repair of step 7 (rows left `sending`, rows of removed accounts, missing saved copies), and the start of
 * each account at step 8: the removal of the secrets of accounts the file no longer holds,
 * then a login check in the background that never holds readiness back.
 */

import {
    type AccountClock,
    type AccountStatusHub,
    type CheckOutcome,
    createAccountStatusHub,
} from "../accounts/account_status.ts";
import { type AccountAuth, type ProviderEndpoints, REAL_PROVIDER_ENDPOINTS } from "../accounts/providers.ts";
import { createSecretsStore, type SecretsStore } from "../accounts/secrets_store.ts";
import { type AccountsLayer, CredentialFailure, createAccountsLayer } from "../accounts/sign_in.ts";
import type { AgentsComponent } from "../agents/agents_component.ts";
import { ConfigError, type ConfigSection } from "../config/config_file.ts";
import type { ComponentDefinition } from "../core/api/component.ts";
import { MAIL_CONNECTION_TIMEOUT_MS } from "../daemon/constants.ts";
import type { ServiceContext } from "../daemon/daemon.ts";
import type { Logger } from "../daemon/logger.ts";
import type { JobsComponent } from "../jobs/jobs_component.ts";
import { setMailPolicy } from "../jobs/mail_policy.ts";
import { mailOperations } from "../service/mail_operations.ts";
import type { Operation } from "../service/operations.ts";
import { openImap } from "./imap_client.ts";
import { createIntake } from "./intake.ts";
import { accountKey, checkNotice, type MailAccount, MailRuleError } from "./mail_model.ts";
import { mailAccountSection, mailSection } from "./mail_section.ts";
import { createMailTools } from "./mail_tools.ts";
import { createMailPolicy, createOutbox, type Outbox } from "./outbox.ts";
import { hasSavedCopy, writeSavedCopy } from "./saved_copy.ts";
import { checkSmtpLogin } from "./smtp_client.ts";
import { createToolConnections } from "./tool_connection.ts";

const MAIL_OWNER = "mail";

const SCOPES: Record<string, readonly string[]> = {
    google: ["https://mail.google.com/"],
    microsoft: [
        "offline_access",
        "https://outlook.office.com/IMAP.AccessAsUser.All",
        "https://outlook.office.com/SMTP.Send",
    ],
    microsoft_app: ["https://outlook.office365.com/.default"],
};

/** The points of a mail write at which a test may stop the daemon. */
export type MailWritePoint = "mail-saved" | "mail-routed" | "mail-sending" | "mail-sent";

export type MailComponentOptions = {
    agents: AgentsComponent;
    jobs: JobsComponent;
    logger: Logger;
    clock?: AccountClock;
    /** The providers' OAuth endpoints; a test passes the fake provider's. */
    oauthEndpoints?: ProviderEndpoints;
    /** Test only: called after each write point. */
    afterWrite?: (point: MailWritePoint) => Promise<void>;
    /** Test only: replaces the bound of one stored email. */
    maxStoredMailBytes?: number;
};

/** What the account operations ask of the running accounts. */
export type MailControl = {
    /** Ends the account's check and starts it again from the file's current settings. */
    restartAccount(name: string): Promise<void>;
    stopAccount(name: string): void;
};

export type MailComponent = {
    component: ComponentDefinition;
    /** The component's sections and operations, for the wiring, which hands them to the daemon apart. */
    sections: readonly ConfigSection<unknown>[];
    // biome-ignore lint/suspicious/noExplicitAny: the operations have differing input and output types
    operations: Operation<ServiceContext, any, any>[];
    accountStatus: AccountStatusHub;
    accounts: AccountsLayer;
    control: MailControl;
};

const realClock: AccountClock = {
    now: () => new Date(),
    wait: (until, signal) =>
        new Promise<void>((resolve) => {
            const done = () => {
                clearTimeout(timer);
                signal.removeEventListener("abort", done);
                resolve();
            };
            const timer = setTimeout(done, Math.max(0, until.getTime() - Date.now()));
            signal.addEventListener("abort", done, { once: true });
            if (signal.aborted) done();
        }),
};

function authOf(account: MailAccount): AccountAuth {
    return {
        key: accountKey(account.name),
        kind: account.auth,
        login: account.login,
        ...(account.clientId !== undefined && { clientId: account.clientId }),
        ...(account.tenant !== undefined && { tenant: account.tenant }),
        ...(account.passwordCommand !== undefined && { passwordCommand: account.passwordCommand }),
    };
}

/** The secrets store lives under the state directory, which the daemon knows only once it has taken ownership. */
function lateSecretsStore(open: () => SecretsStore | undefined): SecretsStore {
    const store = (): SecretsStore => {
        const opened = open();
        if (opened === undefined) throw new Error("the secrets store is used before the daemon prepared its files");
        return opened;
    };
    return {
        read: (key) => store().read(key),
        write: (key, secret) => store().write(key, secret),
        remove: (key) => store().remove(key),
        keys: () => store().keys(),
        removeAllExcept: (keys) => store().removeAllExcept(keys),
    };
}

/** The address of a removed account, from the identity its intake record kept; the name when it kept none. */
function addressOfIdentity(identity: string | undefined, fallback: string): string {
    if (identity === undefined) return fallback;
    try {
        const parts: unknown = JSON.parse(identity);
        const found = Array.isArray(parts) ? parts[2] : undefined;
        return typeof found === "string" ? found : fallback;
    } catch {
        return fallback;
    }
}

/** Settles the outbox rows and the intake records the last run left (step 7). */
async function settleMailRows(ctx: ServiceContext, configured: readonly MailAccount[]): Promise<void> {
    const configuredNames = configured.map((account) => account.name);
    await ctx.jobStore.writeMail(async (tx) => {
        for (const row of await tx.rowsInState("sending")) {
            await tx.setOutboxState(row.id, "may_not_have_gone_out");
            const from = configured.find((account) => account.name === row.account)?.address ?? row.account ?? "";
            await tx.addMailHistory(
                row.job,
                { mail: "may_not_have_gone_out", from, to: row.recipients, subject: row.subject ?? "" },
                { kind: "daemon" },
            );
        }
        const removed = new Set<string>();
        for (const row of await tx.rowsInState("owed")) {
            if (row.account !== null && !configuredNames.includes(row.account)) removed.add(row.account);
        }
        for (const name of removed) {
            const address = addressOfIdentity((await tx.readIntake(name))?.identity, name);
            await tx.markAccountRemoved(name, address);
        }
        await tx.removeIntakeExcept(configuredNames);
    });
}

/** Writes out again each saved email whose copy folder is missing, as after an import (ADR-011 decision 4). */
async function restoreSavedCopies(ctx: ServiceContext): Promise<void> {
    let cursor: string | undefined;
    do {
        const page = await ctx.jobStore.listJobs({ limit: 200, ...(cursor !== undefined && { cursor }) });
        for (const job of page.jobs) {
            for (const email of await ctx.jobStore.readMail((tx) => tx.emailRowsOf(job.id))) {
                if (email.raw === null || (await hasSavedCopy(ctx.dirs.mailDir, email.id))) continue;
                await writeSavedCopy(ctx.dirs.mailDir, email.id, email.raw);
            }
        }
        cursor = page.cursor;
    } while (cursor !== undefined);
}

function outcomeOfFailure(error: unknown): CheckOutcome {
    if (error instanceof CredentialFailure) return { kind: error.kind, message: error.message };
    return { kind: "failing", message: error instanceof Error ? error.message : "the login check failed" };
}

export async function createMailComponent(options: MailComponentOptions): Promise<MailComponent> {
    const { agents, logger } = options;
    const clock = options.clock ?? realClock;
    let secrets: SecretsStore | undefined;
    const lateStore = lateSecretsStore(() => secrets);
    const accountStatus = createAccountStatusHub({ clock });
    const accounts = createAccountsLayer({
        secrets: lateStore,
        status: accountStatus,
        endpoints: options.oauthEndpoints ?? REAL_PROVIDER_ENDPOINTS,
        clock,
    });
    const checks = new Map<string, AbortController>();
    let context: ServiceContext | undefined;
    let removeMailPolicy: (() => void) | undefined;
    // The senders run only while the component is started: they write through the job store of the context.
    let outbox: Outbox | undefined;
    // The daemon is started with the timeout, so it is known once the component has started.
    const connectionTimeoutMs = (): number => context?.timings.mailConnectionTimeoutMs ?? MAIL_CONNECTION_TIMEOUT_MS;

    const toolConnections = createToolConnections({
        account: (name) => context?.config.current(mailAccountSection).find((entry) => entry.name === name),
        status: (name) => accountStatus.get(MAIL_OWNER, name)?.status,
        credential: (account) => accounts.credentialFor(authOf(account), SCOPES[account.auth] ?? []),
        connectionTimeoutMs,
    });

    const intake = createIntake({
        context: () => {
            if (context === undefined) throw new Error("intake runs only while the mail component is started");
            return context;
        },
        jobs: options.jobs.options,
        credential: (account) => accounts.credentialFor(authOf(account), SCOPES[account.auth] ?? []),
        clock,
        logger,
        fail: (name, message) => accountStatus.report(MAIL_OWNER, name, { kind: "failing", message }),
        noteError: (name, message) => accountStatus.noteError(MAIL_OWNER, name, message),
        ...(options.afterWrite && { afterWrite: options.afterWrite }),
    });

    const endCheck = (name: string): void => {
        checks.get(name)?.abort();
        checks.delete(name);
    };

    async function login(account: MailAccount, signal: AbortSignal): Promise<CheckOutcome> {
        try {
            const auth = authOf(account);
            const credential = await accounts.credentialFor(auth, SCOPES[account.auth] ?? []);
            const imap = await openImap({
                host: account.imapHost,
                port: account.imapPort,
                security: account.imapSecurity,
                credential,
                idleSeconds: account.checkIntervalSeconds,
                signal,
                timeoutMs: connectionTimeoutMs(),
            });
            await imap.logout();
            if (account.kind === "owned" && account.smtpHost !== undefined && account.smtpPort !== undefined) {
                const smtp = await checkSmtpLogin({
                    host: account.smtpHost,
                    port: account.smtpPort,
                    security: account.smtpSecurity,
                    credential,
                    signal,
                    timeoutMs: connectionTimeoutMs(),
                });
                if (!smtp.ok) return { kind: "failing", message: smtp.message };
            }
            return { kind: "ready" };
        } catch (error) {
            logger.debug("mail login check failed", { account: account.name, cause: outcomeOfFailure(error).kind });
            return outcomeOfFailure(error);
        }
    }

    /** Runs the account's login check without waiting; the outcome goes to the hub unless the check was ended. */
    function runCheck(account: MailAccount): void {
        endCheck(account.name);
        const controller = new AbortController();
        checks.set(account.name, controller);
        void login(account, controller.signal).then((outcome) => {
            if (controller.signal.aborted) return;
            checks.delete(account.name);
            accountStatus.report(MAIL_OWNER, account.name, outcome);
            if (outcome.kind !== "ready" || account.kind !== "owned") return;
            intake.start(account);
            outbox?.startAccount(account);
        });
    }

    async function startAccount(account: MailAccount): Promise<void> {
        const needsSignIn = await accounts.needsSignIn(authOf(account));
        accountStatus.start(MAIL_OWNER, account.name, {
            checkIntervalSeconds: account.checkIntervalSeconds,
            needsSignIn,
            retry: () => runCheck(account),
        });
        if (!needsSignIn) runCheck(account);
    }

    const stopAccount = (name: string): void => {
        endCheck(name);
        void intake.stop(name);
        outbox?.stopAccount(name);
        void toolConnections.close(name);
        accountStatus.stop(MAIL_OWNER, name);
    };

    const control: MailControl = {
        async restartAccount(name) {
            stopAccount(name);
            const account = context?.config.current(mailAccountSection).find((entry) => entry.name === name);
            if (account !== undefined) await startAccount(account);
        },
        stopAccount,
    };

    const sections = [mailSection, mailAccountSection];
    const operations = mailOperations({ agents, accounts, secrets: lateStore, accountStatus, control });
    const component: ComponentDefinition = {
        name: "mail",
        sections,
        tools: createMailTools({
            connections: () => toolConnections,
            host: () => context?.host,
            outbox: () => outbox,
        }),
        operations,
        async prepareFiles({ dirs }) {
            secrets = createSecretsStore({ secretsDir: dirs.secretsDir });
            return undefined;
        },
        async checkModels(ctx) {
            removeMailPolicy = setMailPolicy(
                ctx.host,
                createMailPolicy({
                    jobStore: ctx.jobStore,
                    accounts: () => ctx.config.current(mailAccountSection),
                    notice: () => ctx.config.current(mailSection),
                    mailDir: ctx.dirs.mailDir,
                    committed: () => outbox?.wake(),
                }),
            );
            agents.runtime().catalog.addReferenceSource({
                name: "mail",
                referrersOf: (role) =>
                    ctx.config
                        .current(mailAccountSection)
                        .filter((account) => account.kind === "owned" && account.triageRole === role)
                        .map((account) => account.name),
            });
        },
        async ensureWorkspaces(ctx) {
            const { catalog } = agents.runtime();
            const configured = ctx.config.current(mailAccountSection);
            for (const account of configured) {
                const { triageRole } = account;
                if (account.kind !== "owned" || triageRole === undefined || catalog.get(triageRole) !== undefined) {
                    continue;
                }
                throw new ConfigError(
                    ctx.dirs.configFile,
                    `the role "${triageRole}" does not exist`,
                    `mail_account.${account.name}.triage_role`,
                );
            }
            const notice = ctx.config.current(mailSection);
            if (notice === undefined) return;
            try {
                checkNotice(notice, configured);
            } catch (error) {
                if (!(error instanceof MailRuleError)) throw error;
                throw new ConfigError(ctx.dirs.configFile, error.reason, `mail.${error.key}`);
            }
        },
        async repair(ctx) {
            await settleMailRows(ctx, ctx.config.current(mailAccountSection));
            await restoreSavedCopies(ctx);
        },
        async start(ctx) {
            context = ctx;
            outbox = createOutbox({
                jobStore: ctx.jobStore,
                accounts: () => ctx.config.current(mailAccountSection),
                notice: () => ctx.config.current(mailSection),
                credential: (account) => accounts.credentialFor(authOf(account), SCOPES[account.auth] ?? []),
                isReady: (name) => accountStatus.get(MAIL_OWNER, name)?.status === "ready",
                fail: (name, message) => accountStatus.report(MAIL_OWNER, name, { kind: "failing", message }),
                logger,
                ...(options.afterWrite && { afterWrite: options.afterWrite }),
                ...(options.maxStoredMailBytes !== undefined && { maxStoredMailBytes: options.maxStoredMailBytes }),
                connectionTimeoutMs: ctx.timings.mailConnectionTimeoutMs,
                stopBoundMs: ctx.timings.stopBoundMs,
            });
            const configured = ctx.config.current(mailAccountSection);
            await accounts.removeUnknownAccounts(configured.map((account) => accountKey(account.name)));
            for (const account of configured) await startAccount(account);
        },
        async stop() {
            for (const name of [...checks.keys()]) endCheck(name);
            await intake.stopAll();
            await outbox?.stopAll();
            outbox = undefined;
            await toolConnections.closeAll();
            for (const account of accountStatus.list(MAIL_OWNER)) accountStatus.stop(MAIL_OWNER, account.name);
            removeMailPolicy?.();
            removeMailPolicy = undefined;
            context = undefined;
        },
    };

    return {
        component,
        sections,
        operations,
        accountStatus,
        accounts,
        control,
    };
}

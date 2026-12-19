/**
 * The mail daemon component (S-009): the `mail` and `mail_account` configuration sections, the startup checks of steps
 * 5 and 6, the repair of step 7 (rows left `sending`, rows of removed accounts, missing saved copies), and the start of
 * each account at step 8: the removal of the secrets of accounts the file no longer holds,
 * then a login check in the background that never holds readiness back.
 */

import { type Accounts, type CheckOutcome, CredentialFailure } from "../core/api/accounts.ts";
import type { ComponentDefinition, CoreApi } from "../core/api/component.ts";
import { ConfigError } from "../core/api/config.ts";
import { type Logger, MAIL_CONNECTION_TIMEOUT_MS } from "../core/api/daemon.ts";
import { openImap } from "./imap_client.ts";
import { createIntake } from "./intake.ts";
import { authOf, MAIL_OWNER, scopesOf } from "./mail_auth.ts";
import { accountKey, checkNotice, type MailAccount, MailRuleError } from "./mail_model.ts";
import { mailOperations } from "./mail_operations.ts";
import { registerMailPolicy } from "./mail_policy.ts";
import { MAIL_SCHEMA } from "./mail_schema.ts";
import { mailAccountSection, mailSection } from "./mail_section.ts";
import { mailAccountStatusDelta, mailAccountStatusOf } from "./mail_status.ts";
import { readMail, writeMail } from "./mail_store.ts";
import { createMailTools } from "./mail_tools.ts";
import { createMailPolicy, createOutbox, type Outbox } from "./outbox.ts";
import { createReminderMail, type ReminderMail } from "./reminder_mail.ts";
import { hasSavedCopy, writeSavedCopy } from "./saved_copy.ts";
import { checkSmtpLogin } from "./smtp_client.ts";
import { createToolConnections } from "./tool_connection.ts";

/** The points of a mail write at which a test may stop the daemon. */
export type MailWritePoint = "mail-saved" | "mail-routed" | "mail-sending" | "mail-sent";

export type MailComponentOptions = {
    logger: Logger;
    /** The core's accounts layer, which keeps the accounts' secrets and status under the owner `mail`. */
    accounts: Accounts;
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
    control: MailControl;
    /** What Email gives Reminders; its functions work while the component is started. */
    reminderMail: ReminderMail;
};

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

/**
 * Refuses an account whose kind differs from the one it had at its last start (S-009 REQ-001, REQ-002), records the
 * kind of a new account and forgets the accounts the file no longer holds, so one added again may have another kind.
 */
async function checkAccountKinds(ctx: CoreApi, configured: readonly MailAccount[]): Promise<void> {
    await writeMail(ctx.jobs, async (tx) => {
        const known = await tx.accountKinds();
        for (const account of configured) {
            const before = known.get(account.name);
            if (before !== undefined && before !== account.kind) {
                throw new ConfigError(
                    ctx.dirs.configFile,
                    `the kind can't be changed from ${before}; remove the account with \`bob mail remove\` or the Mail ` +
                        "page, or start once without its section, then add it again",
                    `mail_account.${account.name}.kind`,
                );
            }
            if (before === undefined) await tx.recordAccountKind(account.name, account.kind);
        }
        for (const name of known.keys()) {
            if (!configured.some((account) => account.name === name)) await tx.forgetAccountKind(name);
        }
    });
}

/** Settles the outbox rows and the intake records the last run left (step 7). */
async function settleMailRows(ctx: CoreApi, configured: readonly MailAccount[]): Promise<void> {
    const configuredNames = configured.map((account) => account.name);
    const heldResultReplies: { job: string; account: string }[] = [];
    await writeMail(ctx.jobs, async (tx) => {
        for (const row of await tx.rowsInState("sending")) {
            await tx.setOutboxState(row.id, "may_not_have_gone_out");
            const from = configured.find((account) => account.name === row.account)?.address ?? row.account ?? "";
            await tx.addMailHistory(
                row.job,
                { mail: "may_not_have_gone_out", from, to: row.recipients, subject: row.subject ?? "" },
                { kind: "daemon" },
            );
        }
        const named = new Set(await tx.accountsOfOpenJobs());
        for (const row of await tx.rowsInState("owed")) {
            if (row.account !== null) named.add(row.account);
        }
        for (const name of named) {
            if (configuredNames.includes(name)) continue;
            const address = addressOfIdentity((await tx.readIntake(name))?.identity, name);
            for (const job of await tx.markAccountRemoved(name, address))
                heldResultReplies.push({ job, account: name });
        }
        await tx.removeIntakeExcept(configuredNames);
    });
    for (const { job, account } of heldResultReplies) {
        ctx.logger.error("mail held for a removed account", { job, account });
    }
}

/** Writes out again each saved email whose copy folder is missing, as after an import (ADR-011 decision 4). */
async function restoreSavedCopies(ctx: CoreApi): Promise<void> {
    let cursor: string | undefined;
    do {
        const page = await ctx.jobs.listJobs({ limit: 200, ...(cursor !== undefined && { cursor }) });
        for (const job of page.jobs) {
            for (const email of await readMail(ctx.jobs, (tx) => tx.emailRowsOf(job.id))) {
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
    const { logger, accounts } = options;
    const { clock, status: accountStatus } = accounts;
    const checks = new Map<string, AbortController>();
    let context: CoreApi | undefined;
    let stopPublishing: (() => void) | undefined;
    // The senders run only while the component is started: they write through the job store of the context.
    let outbox: Outbox | undefined;
    // The daemon is started with the timeout, so it is known once the component has started.
    const connectionTimeoutMs = (): number => context?.timings.mailConnectionTimeoutMs ?? MAIL_CONNECTION_TIMEOUT_MS;

    const toolConnections = createToolConnections({
        account: (name) => context?.config.current(mailAccountSection).find((entry) => entry.name === name),
        status: (name) => accountStatus.get(MAIL_OWNER, name)?.status,
        credential: (account) => accounts.credentialFor(authOf(account), scopesOf(account)),
        connectionTimeoutMs,
    });

    const intake = createIntake({
        context: () => {
            if (context === undefined) throw new Error("intake runs only while the mail component is started");
            return context;
        },
        credential: (account) => accounts.credentialFor(authOf(account), scopesOf(account)),
        clock,
        logger,
        fail: (name, message) => accountStatus.report(MAIL_OWNER, name, { kind: "failing", message }),
        noteError: (name, message) => accountStatus.noteError(MAIL_OWNER, name, message),
        ...(options.afterWrite && { afterWrite: options.afterWrite }),
    });

    const reminderMail = createReminderMail({
        context: () => {
            if (context === undefined || outbox === undefined) {
                throw new Error("reminder emails go out only while the mail component is started");
            }
            return {
                jobStore: context.jobs,
                outbox,
                accounts: context.config.current(mailAccountSection),
                notice: context.config.current(mailSection),
                connectionTimeoutMs: connectionTimeoutMs(),
            };
        },
        connections: toolConnections,
        credential: (account) => accounts.credentialFor(authOf(account), scopesOf(account)),
        status: (name) => accountStatus.get(MAIL_OWNER, name),
        fail: (name, error) => accountStatus.report(MAIL_OWNER, name, outcomeOfFailure(error)),
        ...(options.afterWrite && { afterWrite: options.afterWrite }),
    });

    const endCheck = (name: string): void => {
        checks.get(name)?.abort();
        checks.delete(name);
    };

    async function login(account: MailAccount, signal: AbortSignal): Promise<CheckOutcome> {
        try {
            const auth = authOf(account);
            const credential = await accounts.credentialFor(auth, scopesOf(account));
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
    const operations = mailOperations({ accounts, secrets: accounts.secrets, accountStatus, control });
    const component: ComponentDefinition = {
        name: "mail",
        sections,
        schema: MAIL_SCHEMA,
        tools: createMailTools({
            connections: () => toolConnections,
            core: () => context,
            outbox: () => outbox,
        }),
        operations,
        status: () => ({ mailAccounts: accountStatus.list(MAIL_OWNER).map(mailAccountStatusOf) }),
        // The component starts before any client can connect, so a subscriber learns each account's status here.
        currentDeltas: () => accountStatus.list(MAIL_OWNER).map(mailAccountStatusDelta),
        async checkModels(ctx) {
            // The hooks stay after Email stops: agent runs can still change a job until the host closes, and each
            // change must commit with the mail it owes. They go with the job store that holds them.
            registerMailPolicy(
                ctx.jobs,
                createMailPolicy({
                    jobStore: ctx.jobs,
                    accounts: () => ctx.config.current(mailAccountSection),
                    notice: () => ctx.config.current(mailSection),
                    mailDir: ctx.dirs.mailDir,
                    committed: () => outbox?.wake(),
                }),
            );
            ctx.roles.addReferenceSource({
                name: "mail",
                referrersOf: (role) =>
                    ctx.config
                        .current(mailAccountSection)
                        .filter((account) => account.kind === "owned" && account.triageRole === role)
                        .map((account) => account.name),
            });
        },
        async ensureWorkspaces(ctx) {
            const configured = ctx.config.current(mailAccountSection);
            for (const account of configured) {
                const { triageRole } = account;
                if (account.kind !== "owned" || triageRole === undefined || ctx.roles.exists(triageRole)) {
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
            await checkAccountKinds(ctx, ctx.config.current(mailAccountSection));
            await settleMailRows(ctx, ctx.config.current(mailAccountSection));
            await restoreSavedCopies(ctx);
        },
        async start(ctx) {
            context = ctx;
            stopPublishing = accountStatus.onChange((view) => {
                if (view.owner === MAIL_OWNER) ctx.instanceFeed.publish(mailAccountStatusDelta(view));
            });
            outbox = createOutbox({
                jobStore: ctx.jobs,
                accounts: () => ctx.config.current(mailAccountSection),
                notice: () => ctx.config.current(mailSection),
                credential: (account) => accounts.credentialFor(authOf(account), scopesOf(account)),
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
            stopPublishing?.();
            stopPublishing = undefined;
            context = undefined;
        },
    };

    return { component, control, reminderMail };
}

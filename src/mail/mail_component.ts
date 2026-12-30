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
import { accountInstructionPath, FileRefusedError } from "../core/api/files.ts";
import { ImapFailure, openImap } from "./imap_client.ts";
import { createIntake } from "./intake.ts";
import { authOf, MAIL_OWNER, scopesOf } from "./mail_auth.ts";
import { accountKey, checkNotice, hasIntake, type MailAccount, MailRuleError } from "./mail_model.ts";
import { type FolderOutcome, mailOperations } from "./mail_operations.ts";
import { registerMailPolicy } from "./mail_policy.ts";
import { MAIL_SCHEMA } from "./mail_schema.ts";
import { mailAccountSection, mailSection } from "./mail_section.ts";
import { mailAccountStatusDelta, mailAccountStatusOf } from "./mail_status.ts";
import { type MailSkips, readMail, writeMail } from "./mail_store.ts";
import { createMailTools } from "./mail_tools.ts";
import { createMailPolicy, createOutbox, isModelErrorMail, modelErrorMail, type Outbox } from "./outbox.ts";
import { createReminderMail, type ReminderMail } from "./reminder_mail.ts";
import { hasSavedCopy, writeSavedCopy } from "./saved_copy.ts";
import { checkSmtpLogin } from "./smtp_client.ts";
import { createToolConnections } from "./tool_connection.ts";
import { renderAccountSection } from "./triage_prompt.ts";

/** The points of a mail write at which a test may stop the daemon. */
export type MailWritePoint = "mail-saved" | "mail-routed" | "mail-skipped" | "mail-sending" | "mail-sent";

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
    /** Stops a removed account and forgets its skip record, which the removal deletes from the database. */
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

/** Settles the outbox rows, the intake records and the skip records the last run left (step 7). */
async function settleMailRows(ctx: CoreApi, configured: readonly MailAccount[]): Promise<void> {
    const configuredNames = configured.map((account) => account.name);
    const heldResultReplies: { job: string; account: string }[] = [];
    const uncertainModelErrorMails: { account: string; subject: string }[] = [];
    await writeMail(ctx.jobs, async (tx) => {
        for (const row of await tx.rowsInState("sending")) {
            await tx.setOutboxState(row.id, "may_not_have_gone_out");
            if (isModelErrorMail(row)) {
                uncertainModelErrorMails.push({ account: row.account ?? "", subject: row.subject ?? "" });
            }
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
        // A monitored account whose triage is off keeps no starting point: turning it on starts from that moment.
        await tx.removeIntakeExcept(configured.filter(hasIntake).map((account) => account.name));
        await tx.removeSkipsExcept(configuredNames);
    });
    for (const { job, account } of heldResultReplies) {
        ctx.logger.error("mail held for a removed account", { job, account });
    }
    // A pi agent error's email has no job whose history would say it.
    for (const fields of uncertainModelErrorMails) {
        ctx.logger.error("pi agent error email may not have gone out", fields);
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
    // The skip record of each account, as the last commit left it; the status and the feed's delta carry it.
    let skips = new Map<string, MailSkips>();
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
        skipped(name, counted) {
            skips.set(name, counted);
            const view = accountStatus.get(MAIL_OWNER, name);
            if (view !== undefined) context?.instanceFeed.publish(mailAccountStatusDelta(view, counted));
        },
        ...(options.afterWrite && { afterWrite: options.afterWrite }),
    });

    /**
     * Creates each category folder the account's mailbox lacks (S-009 REQ-029), on the tools' connection. It lists
     * first, so a repeat creates nothing. A folder the server refuses goes to the account's last error, which leaves
     * the account `ready`. An account that isn't `ready` gets its folders when it next turns `ready`.
     */
    async function ensureCategoryFolders(account: MailAccount): Promise<FolderOutcome[]> {
        const wanted = [...new Set((account.categories ?? []).flatMap(({ folder }) => folder ?? []))];
        if (wanted.length === 0 || accountStatus.get(MAIL_OWNER, account.name)?.status !== "ready") return [];
        const outcomes: FolderOutcome[] = [];
        try {
            await toolConnections.use(account.name, async (imap) => {
                const existing = new Set((await imap.listFolders()).map((folder) => folder.path));
                for (const folder of wanted) {
                    if (existing.has(folder)) continue;
                    try {
                        await imap.createFolder(folder);
                        outcomes.push({ folder, result: "created" });
                    } catch (error) {
                        if (!(error instanceof ImapFailure && error.kind === "protocol")) throw error;
                        outcomes.push({ folder, result: "refused", message: error.message });
                    }
                }
            });
        } catch (error) {
            // A lost connection creates nothing more; the account's next successful connection tries again.
            logger.debug("mail category folders not created", {
                account: account.name,
                cause: error instanceof Error ? error.message : "unknown",
            });
        }
        const refused = outcomes.filter((outcome) => outcome.result === "refused");
        if (refused.length > 0) {
            const named = refused.map(({ folder, message }) => `${folder} (${message})`).join(", ");
            accountStatus.noteError(MAIL_OWNER, account.name, `the server refused to create the folder ${named}`);
        }
        return outcomes;
    }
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
            if (outcome.kind !== "ready") return;
            void ensureCategoryFolders(account);
            // A monitored account whose triage is off keeps its login check only (REQ-010).
            if (hasIntake(account)) intake.start(account);
            if (account.kind === "owned") outbox?.startAccount(account);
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

    // Returns once the account's intake has ended, so what follows a stop never races an email being taken in.
    const stopAccount = (name: string): Promise<void> => {
        endCheck(name);
        const intakeEnded = intake.stop(name);
        outbox?.stopAccount(name);
        void toolConnections.close(name);
        accountStatus.stop(MAIL_OWNER, name);
        return intakeEnded;
    };

    const control: MailControl = {
        async restartAccount(name) {
            await stopAccount(name);
            const account = context?.config.current(mailAccountSection).find((entry) => entry.name === name);
            if (account !== undefined) await startAccount(account);
        },
        stopAccount(name) {
            skips.delete(name);
            void stopAccount(name);
        },
    };

    const sections = [mailSection, mailAccountSection];
    const operations = mailOperations({
        accounts,
        secrets: accounts.secrets,
        accountStatus,
        control,
        ensureCategoryFolders,
        listFolders: (name) =>
            toolConnections.use(name, async (imap) => (await imap.listFolders()).map((folder) => folder.path)),
    });
    const statusOf = (view: Parameters<typeof mailAccountStatusOf>[0]) =>
        mailAccountStatusOf(view, skips.get(view.name));

    // The account section of a triage lead's prompt (S-009 REQ-026): only for the lead of a job that came by a
    // configured account, seated with the role the job started with.
    const accountOfLead = async (
        ctx: CoreApi,
        { jobId, seatRole }: { jobId: string; seatRole: string },
    ): Promise<MailAccount | undefined> => {
        const name = (await ctx.jobs.getJob(jobId)).mailAccount;
        if (name === undefined) return undefined;
        const account = ctx.config.current(mailAccountSection).find((entry) => entry.name === name);
        if (account === undefined || (await ctx.jobs.startingRole(jobId)) !== seatRole) return undefined;
        return account;
    };

    // A missing or empty file leaves the instructions out, with no diagnostic.
    const instructionsOf = async (ctx: CoreApi, name: string): Promise<string | undefined> => {
        try {
            return (await ctx.files.read(accountInstructionPath(ctx.dirs.dataDir, name))).text;
        } catch (error) {
            if (error instanceof FileRefusedError) return undefined;
            throw error;
        }
    };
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
        status: () => ({ mailAccounts: accountStatus.list(MAIL_OWNER).map(statusOf) }),
        // The component starts before any client can connect, so a subscriber learns each account's status here.
        currentDeltas: () =>
            accountStatus.list(MAIL_OWNER).map((view) => mailAccountStatusDelta(view, skips.get(view.name))),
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
            // Here, before step 7, which finds the unknown models (ADR-019 decision 8).
            ctx.modelErrors.onStarted(
                modelErrorMail({
                    accounts: () => ctx.config.current(mailAccountSection),
                    notice: () => ctx.config.current(mailSection),
                    committed: () => outbox?.wake(),
                }),
            );
            ctx.roles.addReferenceSource({
                name: "mail",
                referrersOf: (role) =>
                    ctx.config
                        .current(mailAccountSection)
                        .filter(
                            (account) =>
                                account.triageRole === role ||
                                (account.categories ?? []).some((category) => category.role === role),
                        )
                        .map((account) => account.name),
            });
            ctx.agents.addLeadPromptPart({
                key: "intern-mail-account",
                async read(input) {
                    const account = await accountOfLead(ctx, input);
                    if (account === undefined) return undefined;
                    return renderAccountSection(account, await instructionsOf(ctx, account.name));
                },
                async file(input) {
                    const account = await accountOfLead(ctx, input);
                    if (account === undefined) return undefined;
                    return { kind: "account", path: accountInstructionPath(ctx.dirs.dataDir, account.name) };
                },
            });
        },
        async ensureWorkspaces(ctx) {
            const configured = ctx.config.current(mailAccountSection);
            const refuse = (account: MailAccount, key: string, reason: string): never => {
                throw new ConfigError(ctx.dirs.configFile, reason, `mail_account.${account.name}.${key}`);
            };
            for (const account of configured) {
                const { triageRole } = account;
                if (!ctx.roles.exists(triageRole)) {
                    refuse(account, "triage_role", `the role "${triageRole}" does not exist`);
                }
                for (const category of account.categories ?? []) {
                    if (category.role === undefined || ctx.roles.exists(category.role)) continue;
                    const named = `category ${JSON.stringify(category.name)}`;
                    refuse(account, "categories", `${named}: the role "${category.role}" does not exist`);
                }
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
            skips = await readMail(ctx.jobs, (tx) => tx.skips());
            stopPublishing = accountStatus.onChange((view) => {
                if (view.owner !== MAIL_OWNER) return;
                ctx.instanceFeed.publish(mailAccountStatusDelta(view, skips.get(view.name)));
            });
            outbox = createOutbox({
                jobStore: ctx.jobs,
                accounts: () => ctx.config.current(mailAccountSection),
                notice: () => ctx.config.current(mailSection),
                credential: (account) => accounts.credentialFor(authOf(account), scopesOf(account)),
                isReady: (name) => accountStatus.get(MAIL_OWNER, name)?.status === "ready",
                fail: (name, error) => accountStatus.report(MAIL_OWNER, name, outcomeOfFailure(error)),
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

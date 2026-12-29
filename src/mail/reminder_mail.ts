/**
 * What Email gives Reminders (S-009 REQ-030; ADR-001 decision 4): the mail settings, the email a reminder is set from,
 * and one email for a key, sent at most once with no job behind it. Email keeps what became of a key in its outbox row;
 * when to send, and to whom, is the caller's to decide.
 */
import type { AccountStatusView, Credential } from "../core/api/accounts.ts";
import { ImapFailure } from "./imap_client.ts";
import { isAllowed, type MailAccount, type MailKind, type MailNotice } from "./mail_model.ts";
import { type MailMessageRow, type OutboxRow, REMINDER_KIND, readMail, writeMail } from "./mail_store.ts";
import { readParsed, refOf } from "./mail_tool_support.ts";
import { composeMessage, type ParsedMessage, parseOrUnreadable } from "./mime.ts";
import type { MailJobs, Outbox } from "./outbox.ts";
import { sendRaw } from "./smtp_client.ts";
import { MailToolRefusal, type ToolConnections } from "./tool_connection.ts";

export type ReminderEmail = {
    /** Names the email: a key that has an outcome is never sent again. */
    key: string;
    account: string;
    to: string;
    subject: string;
    text: string;
    inReplyTo?: string;
    references?: string[];
};

/** `unknown` says that the email may or may not have gone out. */
export type ReminderOutcome = { kind: "sent" } | { kind: "refused"; answer: string } | { kind: "unknown" };

/** `waiting`: the email can't go out now, nothing is kept of the key, and a later call tries again. */
export type ReminderSendResult = ReminderOutcome | { kind: "waiting"; reason: string };

export type ReminderMailAccount = {
    name: string;
    address: string;
    kind: MailKind;
    /** Whether it is an owned account with an SMTP host, whatever its status. */
    canSend: boolean;
    /** An owned account's trusted senders, when it has any (S-009 REQ-027). */
    trusted?: string[];
    status?: AccountStatusView["status"];
    lastError?: string;
};

export type ReminderMailSettings = {
    accounts: ReminderMailAccount[];
    notice?: MailNotice;
    /** Whether the account's allowlist allows the address; false for an account the file doesn't hold. */
    allows(account: string, address: string): boolean;
};

/** A message in a mail account, named as the mail tools name one. */
export type MailboxMessage = { account: string; folder: string; uidValidity: number; uid: number };

/** The email that started the job, another one the job received, by a path in its saved copy, or a mailbox message. */
export type OriginalEmailRef = { job: string; savedPath?: string } | MailboxMessage;

/** What an email says of itself, as the daemon reads it; a part it lacks is absent. */
export type OriginalEmail = {
    /** The account it came through; a monitored one has the address of its mailbox, absent when the account is gone. */
    account: { name: string; kind: "owned" } | { name: string; kind: "monitored"; address?: string };
    messageId?: string;
    references: string[];
    sender?: string;
    subject?: string;
    date?: string;
    /** Its `Auto-Submitted` header is there and isn't `no` (RFC 3834). */
    isAutomatic: boolean;
    isReminderEmail: boolean;
    /** Its `In-Reply-To` or `References` name a reminder email. */
    answersReminderEmail: boolean;
};

export type OriginalEmailRead = { kind: "read"; email: OriginalEmail } | { kind: "refused"; reason: string };

export type ReminderMail = {
    settings(): ReminderMailSettings;
    /** Reads the email a reminder is set from, or says why it can't. */
    readOriginal(which: OriginalEmailRef): Promise<OriginalEmailRead>;
    outcomeOf(key: string): Promise<ReminderOutcome | undefined>;
    /** Sends once for the key. Calls with one key must follow one another, never overlap. */
    send(mail: ReminderEmail): Promise<ReminderSendResult>;
};

/** What the started mail component has; the functions read it at each call. */
export type ReminderMailContext = {
    jobStore: MailJobs;
    outbox: Pick<Outbox, "refusalFor" | "record" | "wake">;
    accounts: readonly MailAccount[];
    notice: MailNotice | undefined;
    connectionTimeoutMs: number;
};

export type ReminderMailDeps = {
    /** Throws while the mail component isn't started. */
    context(): ReminderMailContext;
    /** The mail tools' connections, which read a mailbox message. */
    connections: Pick<ToolConnections, "use">;
    credential(account: MailAccount): Promise<Credential>;
    status(name: string): AccountStatusView | undefined;
    /** The account turns `needs_sign_in` for a credential failure of that kind, else `failing`. */
    fail(name: string, error: Error): void;
    afterWrite?: (point: "mail-sending") => Promise<void>;
};

function outcomeOfRow(row: OutboxRow): ReminderOutcome {
    if (row.state === "sent") return { kind: "sent" };
    if (row.state === "refused") return { kind: "refused", answer: row.serverAnswer ?? "" };
    return { kind: "unknown" };
}

const refused = (reason: string): OriginalEmailRead => ({ kind: "refused", reason });

// The value may be followed by parameters or a comment (RFC 3834).
const isAutomatic = (autoSubmitted: string | null): boolean =>
    autoSubmitted !== null && !/^\s*no\s*([;(]|$)/i.test(autoSubmitted);

// A saved copy is in a folder named by the email's id, so the id says which email a path means after an import too.
const isInCopyOf = (row: MailMessageRow, savedPath: string): boolean => savedPath.split("/").includes(row.id);

// A mailbox message is read over a connection, so its account exists and its kind is the configured one.
const configuredAccountOf = ({ name, kind, address }: MailAccount): OriginalEmail["account"] =>
    kind === "monitored" ? { name, kind, address } : { name, kind };

export function createReminderMail(deps: ReminderMailDeps): ReminderMail {
    const accountNamed = (name: string) => deps.context().accounts.find((account) => account.name === name);

    /**
     * The account a saved email came through, by the kind its row keeps. A monitored one has the address of the
     * monitored account the file holds under its name, and none when the file holds none or an owned one: it is gone.
     */
    function savedAccountOf(row: MailMessageRow): OriginalEmail["account"] {
        if (row.accountKind === "owned") return { name: row.account, kind: "owned" };
        const configured = accountNamed(row.account);
        return {
            name: row.account,
            kind: "monitored",
            ...(configured?.kind === "monitored" && { address: configured.address }),
        };
    }

    /** The facts of an email that came through the account. */
    async function originalOf(account: OriginalEmail["account"], parsed: ParsedMessage): Promise<OriginalEmailRead> {
        const { messageId, references, from, subject, date } = parsed;
        const answered = [...(parsed.inReplyTo === null ? [] : [parsed.inReplyTo]), ...references];
        const [isReminderEmail, answersReminderEmail] = await readMail(deps.context().jobStore, async (tx) => {
            let answersOne = false;
            for (const id of answered) answersOne ||= await tx.isReminderEmail(id);
            return [messageId !== null && (await tx.isReminderEmail(messageId)), answersOne] as const;
        });
        return {
            kind: "read",
            email: {
                account,
                ...(messageId && { messageId }),
                references,
                ...(from && { sender: from }),
                ...(subject && { subject }),
                ...(date && { date }),
                isAutomatic: isAutomatic(parsed.autoSubmitted),
                isReminderEmail,
                answersReminderEmail,
            },
        };
    }

    async function readSaved(job: string, savedPath: string | undefined): Promise<OriginalEmailRead> {
        const { starting, received } = await readMail(deps.context().jobStore, async (tx) => ({
            starting: await tx.startingEmailOf(job),
            received: savedPath === undefined ? [] : await tx.emailRowsOf(job),
        }));
        const row =
            savedPath === undefined
                ? starting
                : [...(starting ? [starting] : []), ...received].find((saved) => isInCopyOf(saved, savedPath));
        if (row === undefined) {
            return refused(
                savedPath === undefined
                    ? "this job didn't come by email, so name the email."
                    : `this job received no email saved at ${savedPath}.`,
            );
        }
        return originalOf(savedAccountOf(row), await parseOrUnreadable(row.raw ?? ""));
    }

    async function readInMailbox(message: MailboxMessage): Promise<OriginalEmailRead> {
        try {
            const { account, parsed } = await deps.connections.use(message.account, async (imap, used) => ({
                account: used,
                parsed: await readParsed(imap, refOf(message)),
            }));
            return await originalOf(configuredAccountOf(account), parsed);
        } catch (error) {
            if (error instanceof MailToolRefusal || error instanceof ImapFailure) return refused(error.message);
            throw error;
        }
    }

    async function outcomeOf(key: string): Promise<ReminderOutcome | undefined> {
        const row = await readMail(deps.context().jobStore, (tx) => tx.outboxByKey(key));
        return row && outcomeOfRow(row);
    }

    /** Why the account can't send now, or undefined when it is `ready`. */
    function reasonToWait(outbox: ReminderMailContext["outbox"], name: string): string | undefined {
        const refusal = outbox.refusalFor(name);
        if (refusal !== undefined) return refusal;
        const view = deps.status(name);
        if (view?.status === "ready") return undefined;
        const status = (view?.status ?? "connecting").replaceAll("_", " ");
        const cause = view?.lastError === undefined ? "." : `: ${view.lastError.message}`;
        return `The mail account "${name}" is ${status}${cause}`;
    }

    function waitAfterFailure(account: MailAccount, error: Error): ReminderSendResult {
        deps.fail(account.name, error);
        return { kind: "waiting", reason: error.message };
    }

    async function send(mail: ReminderEmail): Promise<ReminderSendResult> {
        const { jobStore, outbox, accounts, connectionTimeoutMs } = deps.context();
        const known = await outcomeOf(mail.key);
        if (known !== undefined) return known;
        const reason = reasonToWait(outbox, mail.account);
        if (reason !== undefined) return { kind: "waiting", reason };
        const account = accounts.find((entry) => entry.name === mail.account) as MailAccount;

        // Read before the row is written: a row left `sending` says that the email may have gone out.
        let credential: Credential;
        try {
            credential = await deps.credential(account);
        } catch (error) {
            return waitAfterFailure(account, error instanceof Error ? error : new Error("the sign-in failed"));
        }
        const { inReplyTo, references } = mail;
        const composed = await composeMessage({
            from: account.address,
            to: [mail.to],
            subject: mail.subject,
            text: mail.text,
            autoSubmitted: true,
            ...(inReplyTo !== undefined && { inReplyTo }),
            ...(references !== undefined && { references }),
        });
        const row = await writeMail(jobStore, async (tx) => {
            const inserted = await tx.insertOutbox({
                key: mail.key,
                job: null,
                account: account.name,
                kind: REMINDER_KIND,
                recipients: [mail.to],
                subject: mail.subject,
                mailText: mail.text,
                inReplyTo: inReplyTo ?? null,
                references: references?.join(" ") ?? null,
            });
            await tx.setOutboxState(inserted.id, "sending", { messageId: composed.messageId });
            return inserted;
        });
        await deps.afterWrite?.("mail-sending");
        const outcome = await sendRaw({
            host: account.smtpHost as string,
            port: account.smtpPort as number,
            security: account.smtpSecurity,
            credential,
            envelope: { from: account.address, to: row.recipients },
            raw: composed.raw,
            timeoutMs: connectionTimeoutMs,
        });
        if (outcome.kind === "not_taken") {
            await writeMail(jobStore, (tx) => tx.removeOutbox(row.id));
            return waitAfterFailure(account, new Error(outcome.message));
        }
        await outbox.record(row, account, outcome);
        if (outcome.kind === "sent") return { kind: "sent" };
        if (outcome.kind === "unknown") return { kind: "unknown" };
        // The refusal owes a notice, which the sender of the notice account takes.
        outbox.wake();
        return { kind: "refused", answer: outcome.answer };
    }

    return {
        settings() {
            const { accounts, notice } = deps.context();
            return {
                accounts: accounts.map((account) => {
                    const view = deps.status(account.name);
                    return {
                        name: account.name,
                        address: account.address,
                        kind: account.kind,
                        canSend: account.kind === "owned" && account.smtpHost !== undefined,
                        ...(account.kind === "owned" && account.trusted.length > 0 && { trusted: account.trusted }),
                        ...(view !== undefined && { status: view.status }),
                        ...(view?.lastError !== undefined && { lastError: view.lastError.message }),
                    };
                }),
                ...(notice !== undefined && { notice }),
                allows(name, address) {
                    const account = accounts.find((entry) => entry.name === name);
                    return account !== undefined && isAllowed(account.allow, address);
                },
            };
        },
        readOriginal: (which) => ("job" in which ? readSaved(which.job, which.savedPath) : readInMailbox(which)),
        outcomeOf,
        send,
    };
}

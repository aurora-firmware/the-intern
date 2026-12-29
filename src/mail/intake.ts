/**
 * Intake (S-009 REQ-006, REQ-007, REQ-009, REQ-010, REQ-021, REQ-023, REQ-027; ADR-001 decision 4): each `ready` owned
 * account, and each `ready` monitored account whose triage is on, holds one IMAP connection with INBOX selected. A
 * check runs when the server announces new mail and at every check interval. It skips each email of a blocked sender,
 * and takes each other email after the account's starting point into a job, or, in an owned inbox, into the open job
 * of its thread.
 */

import type { AccountClock, Credential } from "../core/api/accounts.ts";
import type { CoreApi } from "../core/api/component.ts";
import type { Logger } from "../core/api/daemon.ts";
import { ConversationClosedError, JobDoneError, JobHeldError } from "../core/api/jobs.ts";
import type { Caller } from "../core/api/operations.ts";
import { type ImapConnection, openImap } from "./imap_client.ts";
import {
    isBlockedSender,
    isTrustedSender,
    type MailAccount,
    type MailRoute,
    requestText,
    routeFor,
    threadParentOf,
} from "./mail_model.ts";
import { mailAccountSection, mailSection } from "./mail_section.ts";
import { emailJobFields, type MailMessageRow, type MailSkips, readMail, writeMail } from "./mail_store.ts";
import { type ParsedMessage, parseOrUnreadable } from "./mime.ts";
import { savedCopyPaths, writeSavedCopy } from "./saved_copy.ts";

export type IntakePoint = "mail-saved" | "mail-routed" | "mail-skipped";

export type IntakeDeps = {
    context(): CoreApi;
    credential(account: MailAccount): Promise<Credential>;
    clock: AccountClock;
    logger: Logger;
    /** The account's connection broke: it turns `failing` and is connected again at its next check. */
    fail(name: string, message: string): void;
    /** Sets the account's last error and leaves it `ready`. */
    noteError(name: string, message: string): void;
    /** An email of the account was skipped for a blocked sender, and the skip is committed (REQ-027). */
    skipped(name: string, skips: MailSkips): void;
    afterWrite?: (point: IntakePoint) => Promise<void>;
};

export type Intake = {
    start(account: MailAccount): void;
    /** Ends the account's intake; settles once its loop has ended. */
    stop(name: string): Promise<void>;
    stopAll(): Promise<void>;
};

type Session = { account: MailAccount; deps: IntakeDeps; imap: ImapConnection; ctx: CoreApi };

const ORIGIN_WAY_IN = "email";
// The job source a monitored account's triage job states (S-002 REQ-012).
const TRIAGE_SOURCE = "mail";
const SERVER_LOST_TRACK =
    "the server could no longer tell old mail from new, so the mail in the inbox at that moment was left alone";

const identityOf = (account: MailAccount): string => JSON.stringify([account.imapHost, account.login, account.address]);

/** The route of an email from the job its thread names: the newest `Message-ID` of `In-Reply-To`, then `References`. */
async function routeOf(ctx: CoreApi, parsed: ParsedMessage): Promise<{ route: MailRoute; job: string | null }> {
    const ids = [parsed.inReplyTo, ...parsed.references].filter((id): id is string => id !== null);
    const known = await readMail(ctx.jobs, (tx) => tx.jobsOfMessageIds(ids));
    const parent = threadParentOf(
        { ...(parsed.inReplyTo !== null && { inReplyTo: parsed.inReplyTo }), references: parsed.references },
        (id) => known.has(id),
    );
    if (parent === undefined) return { route: "new", job: null };
    const job = known.get(parent) as string;
    return { route: routeFor((await ctx.jobs.getJob(job)).status), job };
}

// The account as the configuration holds it now: the sender lists are read at each email (REQ-027).
const currentOf = ({ ctx, account }: Session): MailAccount =>
    ctx.config.current(mailAccountSection).find((entry) => entry.name === account.name) ?? account;

/**
 * The route the account gives the email. A monitored account's email never reaches a lead (REQ-010): it is a new job,
 * related to the job of its thread when that job came by the same account. In an owned inbox, a reply to an open job
 * from a sender the trusted list doesn't name is a new job related to it (REQ-027).
 */
async function accountRouteOf(
    session: Session,
    parsed: ParsedMessage,
): Promise<{ route: MailRoute; job: string | null }> {
    const { ctx } = session;
    const account = currentOf(session);
    const found = await routeOf(ctx, parsed);
    if (found.job === null) return found;
    if (account.kind === "monitored") {
        const isOwnThread = (await ctx.jobs.getJob(found.job)).mailAccount === account.name;
        return isOwnThread ? { route: "related", job: found.job } : { route: "new", job: null };
    }
    const noticeTo = ctx.config.current(mailSection)?.to;
    if (found.route === "input" && !isTrustedSender(account, parsed.from, noticeTo)) {
        return { route: "related", job: found.job };
    }
    return found;
}

async function save(session: Session, uid: number, uidvalidity: number, raw: Uint8Array, parsed: ParsedMessage) {
    const { ctx, account } = session;
    const { route, job } = await accountRouteOf(session, parsed);
    return writeMail(ctx.jobs, (tx) =>
        tx.saveMessage({
            account: account.name,
            accountKind: account.kind,
            uidvalidity,
            uid,
            messageId: parsed.messageId,
            inReplyTo: parsed.inReplyTo,
            references: parsed.references.length === 0 ? null : parsed.references.join(" "),
            sender: parsed.from,
            subject: parsed.subject,
            date: parsed.date,
            raw,
            size: raw.length,
            attachments: parsed.attachments.map(({ filename, contentType, size }) => ({ filename, contentType, size })),
            route,
            job,
        }),
    );
}

function requestTextOf(session: Session, saved: MailMessageRow, parsed: ParsedMessage): string {
    const paths = savedCopyPaths(
        session.ctx.dirs.mailDir,
        saved.id,
        parsed.attachments.map((attachment) => attachment.filename),
    );
    return requestText({
        sender: parsed.from ?? "",
        subject: parsed.subject,
        date: parsed.date ?? "",
        text: parsed.text,
        messagePath: paths.message,
        attachmentPaths: paths.attachments,
    });
}

// A monitored account's triage is a job source: no team member asked for the job (S-004 REQ-003).
const triageCaller: Caller = { actor: { kind: "job_source", source: TRIAGE_SOURCE } };

const triageOriginOf = (account: MailAccount, parsed: ParsedMessage) => ({
    kind: "mail_triage" as const,
    account: account.name,
    ...(parsed.from !== null && { sender: parsed.from }),
});

const callerOf = (account: MailAccount, parsed: ParsedMessage): Caller => ({
    actor: {
        kind: "team_member",
        wayIn: ORIGIN_WAY_IN,
        observed: {
            account: account.name,
            ...(parsed.messageId !== null && { messageId: parsed.messageId }),
            ...(parsed.from !== null && { sender: parsed.from }),
        },
    },
});

/** Routes the email: a new or related job, or input to the open job's lead. Returns the route taken and the job. */
async function route(session: Session, saved: MailMessageRow, parsed: ParsedMessage) {
    const { ctx, account } = session;
    const text = requestTextOf(session, saved, parsed);
    const requestId = `mail:${saved.id}`;
    let current: MailRoute = saved.route ?? "new";
    for (;;) {
        try {
            if (current === "input") {
                const lead = await ctx.jobs.leadConversation(saved.job as string);
                if (lead === undefined) {
                    // A job cancelled before its lead started is Done with no lead; a job still open is transient.
                    if ((await ctx.jobs.getJob(saved.job as string)).status !== "done") {
                        throw new Error(`Job ${saved.job} has no lead conversation to take input`);
                    }
                    current = "related";
                    continue;
                }
                const actor = { kind: "team_member", wayIn: ORIGIN_WAY_IN } as const;
                await ctx.conversations.steer(lead, { content: text, mode: "followUp", actor, requestId });
                return { route: current, job: saved.job as string };
            }
            const created = await ctx.jobs.create(
                {
                    text,
                    idempotencyKey: requestId,
                    role: currentOf(session).triageRole,
                    ...(account.kind === "monitored" && { origin: triageOriginOf(account, parsed) }),
                    ...emailJobFields({
                        account: account.name,
                        savedId: saved.id,
                        ...(parsed.messageId !== null && { messageId: parsed.messageId }),
                    }),
                    ...(current === "related" && saved.job !== null && { relatedTo: saved.job }),
                },
                account.kind === "monitored" ? triageCaller : callerOf(account, parsed),
            );
            return { route: current, job: created.id };
        } catch (error) {
            const isRefusedInput =
                error instanceof ConversationClosedError ||
                error instanceof JobDoneError ||
                error instanceof JobHeldError;
            if (current !== "input" || !isRefusedInput) throw error;
            current = "related";
        }
    }
}

/** Takes in one email by the four steps of the architecture: save, copy, route, record. */
async function takeIn(session: Session, uid: number, uidvalidity: number): Promise<void> {
    const { account, deps, ctx } = session;
    const raw = await session.imap.fetchRaw(uid);
    if (raw === undefined) {
        const next = { uidvalidity, nextUid: uid + 1, identity: identityOf(account) };
        return writeMail(ctx.jobs, (tx) => tx.writeIntake(account.name, next));
    }
    const parsed = await parseOrUnreadable(raw);
    const { messageId } = parsed;
    if (messageId !== null && (await readMail(ctx.jobs, (tx) => tx.isReminderEmail(messageId)))) {
        // The Intern's own reminder, come back by a mail rule, stays as it is (S-009 REQ-030).
        const next = { uidvalidity, nextUid: uid + 1, identity: identityOf(account) };
        return writeMail(ctx.jobs, (tx) => tx.writeIntake(account.name, next));
    }
    if (isBlockedSender(currentOf(session), parsed.from)) {
        // One transaction counts the skip and moves past the email, so a crash counts it once or not yet (REQ-021).
        const at = deps.clock.now().toISOString();
        const skips = await writeMail(ctx.jobs, async (tx) => {
            const counted = await tx.addSkip(account.name, at);
            await tx.writeIntake(account.name, { uidvalidity, nextUid: uid + 1, identity: identityOf(account) });
            return counted;
        });
        deps.skipped(account.name, skips);
        await deps.afterWrite?.("mail-skipped");
        return;
    }
    const saved = await save(session, uid, uidvalidity, raw, parsed);
    await deps.afterWrite?.("mail-saved");
    try {
        await writeSavedCopy(ctx.dirs.mailDir, saved.id, raw, parsed);
    } catch (error) {
        // Without the message: it holds the path, so the attachment's name, which the sender chose.
        const code = (error as NodeJS.ErrnoException).code ?? "unknown";
        deps.logger.error("mail saved copy not written", { account: account.name, uid, code });
        throw error;
    }
    const routed = await route(session, saved, parsed);
    await deps.afterWrite?.("mail-routed");
    const author =
        account.kind === "monitored"
            ? ({ kind: "daemon" } as const)
            : ({ kind: "team_member", wayIn: ORIGIN_WAY_IN } as const);
    await writeMail(ctx.jobs, async (tx) => {
        await tx.recordIntakeOutcome(saved.id, {
            outcome: routed.route === "input" ? "input_delivered" : "job_created",
            route: routed.route,
            job: routed.job,
        });
        const entry = {
            mail: "received" as const,
            from: parsed.from ?? "",
            to: [account.address],
            subject: parsed.subject,
        };
        await tx.addMailHistory(routed.job, entry, author);
        if (routed.route === "input" && parsed.messageId !== null) {
            await tx.addThread({ messageId: parsed.messageId, job: routed.job, direction: "in" });
        }
        await tx.writeIntake(account.name, { uidvalidity, nextUid: uid + 1, identity: identityOf(account) });
    });
}

/** One check: records the starting point, or takes in each UID from the next one on, in ascending order. */
async function check(session: Session): Promise<void> {
    const { account, deps, ctx } = session;
    const { uidValidity, uidNext } = await session.imap.inboxState();
    const identity = identityOf(account);
    const record = await readMail(ctx.jobs, (tx) => tx.readIntake(account.name));
    const startAt = (nextUid: number) =>
        writeMail(ctx.jobs, (tx) => tx.writeIntake(account.name, { uidvalidity: uidValidity, nextUid, identity }));
    if (record === undefined || record.identity !== identity) return startAt(uidNext);
    if (record.uidvalidity !== uidValidity) {
        await startAt(uidNext);
        deps.noteError(account.name, SERVER_LOST_TRACK);
        return;
    }
    for (let uid = record.nextUid; uid < uidNext; uid++) await takeIn(session, uid, uidValidity);
}

/** Connects, then checks at once, on each announcement of new mail, and at every check interval. */
async function watch(account: MailAccount, deps: IntakeDeps, signal: AbortSignal): Promise<void> {
    const imap = await openImap({
        host: account.imapHost,
        port: account.imapPort,
        security: account.imapSecurity,
        credential: await deps.credential(account),
        idleSeconds: account.checkIntervalSeconds,
        signal,
        timeoutMs: deps.context().timings.mailConnectionTimeoutMs,
    });
    try {
        const session: Session = { account, deps, imap, ctx: deps.context() };
        let isWoken = false;
        let hasChecked = false;
        let pause: AbortController | undefined;
        const wake = () => {
            isWoken = true;
            pause?.abort();
        };
        imap.onNewMail(wake);
        while (!signal.aborted) {
            isWoken = false;
            await check(session);
            // A check selects INBOX again, which ends IDLE; the library would restart it only 15 seconds later.
            imap.idle();
            if (!hasChecked) deps.logger.info("mail intake watching", { account: account.name });
            hasChecked = true;
            if (isWoken) continue;
            pause = new AbortController();
            const stop = () => pause?.abort();
            signal.addEventListener("abort", stop, { once: true });
            const until = new Date(deps.clock.now().getTime() + account.checkIntervalSeconds * 1000);
            await deps.clock.wait(until, pause.signal);
            signal.removeEventListener("abort", stop);
        }
    } finally {
        await imap.logout();
    }
}

export function createIntake(deps: IntakeDeps): Intake {
    const running = new Map<string, { controller: AbortController; done: Promise<void> }>();

    const stop = async (name: string): Promise<void> => {
        const entry = running.get(name);
        if (entry === undefined) return;
        running.delete(name);
        entry.controller.abort();
        await entry.done;
    };

    return {
        start(account) {
            void stop(account.name);
            const controller = new AbortController();
            const done = watch(account, deps, controller.signal).catch((error: unknown) => {
                if (controller.signal.aborted) return;
                running.delete(account.name);
                deps.fail(account.name, error instanceof Error ? error.message : "the inbox connection failed");
            });
            running.set(account.name, { controller, done });
        },
        stop,
        stopAll: async () => {
            await Promise.all([...running.keys()].map(stop));
        },
    };
}

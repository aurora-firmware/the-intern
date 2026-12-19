/**
 * The reminders daemon component (S-011): its own table, the tools of the front desk and of a job's agents, the read
 * operations and the look that sends what is due. It reaches Email only through `reminderMail`, which the wiring passes
 * in (ADR-017 decision 5).
 */
import type { AccountClock } from "../core/api/accounts.ts";
import type { ComponentDefinition, CoreApi } from "../core/api/component.ts";
import type { Logger } from "../core/api/daemon.ts";
import { reminderView } from "./reminder_feed.ts";
import type { OriginalEmail, ReminderEmailParts, ReminderMailSettings } from "./reminder_model.ts";
import { reminderOperations } from "./reminder_operations.ts";
import { createReminderSender, type ReminderSender } from "./reminder_sender.ts";
import { createReminderStore, type Reminder } from "./reminder_store.ts";
import { createReminderTools } from "./reminder_tools.ts";
import { REMINDERS_SCHEMA } from "./reminders_schema.ts";

/** One email of a reminder; the key names it, and a key is never sent twice. */
export type ReminderMailSend = ReminderEmailParts & { key: string; account: string; to: string };

/** A message in a mail account, as the mail tools name one. */
export type MailboxMessage = { account: string; folder: string; uidValidity: number; uid: number };

/** What became of an email for good. `unknown` says that it may or may not have gone out. */
export type ReminderMailOutcome = { kind: "sent" } | { kind: "refused"; answer: string } | { kind: "unknown" };

/** What Reminders needs of Email. */
export type ReminderMail = {
    settings(): ReminderMailSettings;
    /**
     * Reads the email that started the job, another one the job received, by its saved path, or a message in a mail
     * account. Refused with the reason when there is none, or when the account isn't ready.
     */
    readOriginal(
        which: { job: string; savedPath?: string } | MailboxMessage,
    ): Promise<{ kind: "read"; email: OriginalEmail } | { kind: "refused"; reason: string }>;
    /** The outcome of a send with the key, or undefined when none began. */
    outcomeOf(key: string): Promise<ReminderMailOutcome | undefined>;
    /** `waiting` says that the email can't go out now, and a later call tries again. */
    send(mail: ReminderMailSend): Promise<ReminderMailOutcome | { kind: "waiting"; reason: string }>;
};

/** `reminder-set`: a set call has written its reminder. `reminder-due`: a look found one due and hasn't asked Email. */
export type ReminderWritePoint = "reminder-set" | "reminder-due";

export type ReminderWriteHook = (point: ReminderWritePoint) => Promise<void> | undefined;

export type RemindersComponentOptions = {
    logger: Logger;
    /** The accounts layer's clock, so one clock moves the due times and the accounts' retries. */
    clock: AccountClock;
    reminderMail: ReminderMail;
    /** Test-only: awaited at each point, so a test can kill the daemon there. */
    afterWrite?: ReminderWriteHook;
};

export type RemindersComponent = {
    component: ComponentDefinition;
    /** Test-only: resolves once no look and no send runs. */
    settled(): Promise<void>;
};

export function createRemindersComponent(options: RemindersComponentOptions): RemindersComponent {
    const { clock, logger, reminderMail, afterWrite } = options;
    let core: CoreApi | undefined;
    let sender: ReminderSender | undefined;
    let stopListening: (() => void) | undefined;

    const settings = () => reminderMail.settings();
    const now = () => clock.now();
    const changed = (reminder: Reminder): void =>
        core?.instanceFeed.publish({ type: "reminder_changed", reminder: reminderView(reminder, settings(), now()) });

    const component: ComponentDefinition = {
        name: "reminders",
        schema: REMINDERS_SCHEMA,
        tools: createReminderTools({
            core: () => core,
            sender: () => sender,
            now,
            settings,
            readOriginal: (which) => reminderMail.readOriginal(which),
            changed,
            ...(afterWrite && { afterWrite }),
        }),
        operations: reminderOperations({ settings, now, sender: () => sender }),
        async start(ctx) {
            core = ctx;
            const started = createReminderSender({
                clock,
                store: createReminderStore(ctx.jobs),
                mail: reminderMail,
                phase: () => ctx.phase(),
                changed,
                logger,
                ...(afterWrite && { afterWrite }),
            });
            sender = started;
            stopListening = ctx.accounts.status.onChange((account) => {
                if (account.status === "ready") started.look();
            });
            await started.start();
        },
        async stop() {
            stopListening?.();
            await sender?.stop();
            sender = undefined;
            core = undefined;
        },
    };

    return { component, settled: async () => sender?.settled() };
}

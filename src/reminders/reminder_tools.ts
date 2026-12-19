/**
 * The reminder tools (S-011 REQ-003, REQ-016) and the rule that sets a reminder, apart from the tools. What agents are
 * told about reminders is in the tools' descriptions: they reach exactly the agents offered a tool.
 */
import type { ConversationFacts, CoreApi } from "../core/api/component.ts";
import { ServiceError } from "../core/api/operations.ts";
import {
    defineInternTool,
    type InternTool,
    type InternToolCall,
    type InternToolResult,
    type Static,
    Type,
} from "../core/api/tool.ts";
import { reminderView } from "./reminder_feed.ts";
import {
    destinationOf,
    draftChange,
    draftEmailReminder,
    draftReminder,
    dueTimeText,
    localClock,
    type OriginalEmail,
    originKeyOf,
    type ReminderChangeRequest,
    type ReminderMailSettings,
    ReminderRefusal,
} from "./reminder_model.ts";
import { parseList, readReminderList } from "./reminder_operations.ts";
import type { ReminderSender } from "./reminder_sender.ts";
import { createReminderStore, type NewReminder, type Reminder } from "./reminder_store.ts";
import type { ReminderMail, ReminderWriteHook } from "./reminders_component.ts";

export type ReminderToolsOptions = {
    /** The core, or undefined while the component isn't started. */
    core(): CoreApi | undefined;
    /** The sender that owns the serial section; undefined while the component isn't started. */
    sender(): ReminderSender | undefined;
    now(): Date;
    settings(): ReminderMailSettings;
    readOriginal: ReminderMail["readOriginal"];
    /** Called after the write of a reminder that is new. */
    changed(reminder: Reminder): void;
    afterWrite?: ReminderWriteHook;
};

const textResult = (text: string, isError = false): InternToolResult => ({ text, ...(isError && { isError }) });

const jsonResult = (value: unknown): InternToolResult => textResult(JSON.stringify(value, null, 2));

/** Sets the reminder that `draft` makes, once for the call; a refused one throws `ReminderRefusal`. */
async function setReminder(
    options: ReminderToolsOptions,
    core: CoreApi,
    call: InternToolCall,
    draft: (now: Date) => Promise<Omit<NewReminder, "createdAt">>,
): Promise<Reminder> {
    const store = createReminderStore(core.jobs);
    const callKey = `${call.conversationId}:${call.callId}`;
    // Before the rules: a call run again later may name a date that has passed since, or an email that is gone.
    const known = await store.byCallKey(callKey);
    if (known !== undefined) return known;
    const now = options.now();
    const { reminder, outcome } = await store.insertOnce(callKey, { ...(await draft(now)), createdAt: now });
    if (outcome === "repeated") {
        const state = reminder.state.replace("_", " ");
        throw new ReminderRefusal(
            `Reminder ${reminder.number}, which is ${state}, was already set from this email for the same date.`,
        );
    }
    if (outcome === "known") return reminder;
    await options.afterWrite?.("reminder-set");
    options.changed(reminder);
    return reminder;
}

/** What an agent is told of the reminder it set: its number, its address and its next due time. */
const setResult = (options: ReminderToolsOptions, { number, recipient, dueAt }: Reminder): InternToolResult =>
    jsonResult({
        number,
        address: destinationOf(recipient, options.settings())?.to,
        ...(dueAt !== null && { nextDue: dueTimeText(dueAt) }),
    });

/** Answers a refusal as an error result that names the tool, so the agent's run goes on. */
async function refusable(tool: string, run: () => Promise<InternToolResult>): Promise<InternToolResult> {
    try {
        return await run();
    } catch (error) {
        if (error instanceof ReminderRefusal) return textResult(`${tool} was refused: ${error.message}`, true);
        throw error;
    }
}

const STARTING = (tool: string) =>
    textResult(`${tool} was refused: the daemon is starting or stopping. Try again.`, true);

const whenParameters = {
    date: Type.Optional(Type.String({ description: "For a one-time reminder: its date, as YYYY-MM-DD." })),
    time: Type.Optional(
        Type.String({ description: "With a date: the time of day, as HH:MM in 24 hours. 09:00 when left out." }),
    ),
    cron: Type.Optional(
        Type.String({
            description:
                "For a recurring reminder, instead of a date: five cron fields, such as `0 9 * * 1` for every Monday " +
                "at 09:00. The minute and hour fields are each one number, so it is due at most once a day.",
        }),
    ),
};

const setParameters = Type.Object({
    text: Type.String({ description: "What the email says, written for the person who will read it." }),
    ...whenParameters,
    address: Type.Optional(
        Type.String({
            description:
                "The one email address the team member named. Leave it out when they named none: the reminder then " +
                "goes to the team's notice address.",
        }),
    ),
});

const setReminderTool = (options: ReminderToolsOptions) =>
    defineInternTool({
        name: "set_reminder",
        description:
            "Set a reminder: on its date, The Intern sends its text as one email, with no job and no agent. Use it " +
            "when the team member you are answering asks to be reminded, or to have someone else reminded, and create " +
            'no job for it. Call read_clock before you work out a date, such as the one of "Friday"; dates and times ' +
            "are in the machine's local time. Write the text for the person who will read the email and show nothing " +
            "internal in it: no job or reminder number, no job, conversation or request ID, no role or tool name and " +
            "no path of saved mail. Set no reminder because of an automatic reply, such as an out-of-office message. " +
            "The result has the reminder number, the address and the next due time with its weekday: tell the team " +
            "member all three.",
        parameters: setParameters,
        async execute(args, call) {
            const core = options.core();
            if (core === undefined) return STARTING("set_reminder");
            const wayIn = await core.conversations.latestWayIn(call.conversationId);
            if (wayIn === undefined) {
                return textResult("set_reminder was refused: no team member has written to you.", true);
            }
            return refusable("set_reminder", async () => {
                const reminder = await setReminder(options, core, call, async (now) => ({
                    ...draftReminder(args, options.settings(), now),
                    origin: { kind: "front_desk", wayIn },
                }));
                return setResult(options, reminder);
            });
        },
    });

const emailParameters = Type.Object({
    text: Type.String({ description: "What the reminder says, written for the person who will read it." }),
    ...whenParameters,
    senderAsked: Type.Boolean({
        description:
            "True only when the text of the email asks for a reminder; false when you decided on it yourself. It " +
            "decides who gets the reminder, so it is never left out.",
    }),
    savedEmail: Type.Optional(
        Type.String({
            description:
                "For another email this job received than the one that started it: the path of its saved message.",
        }),
    ),
    message: Type.Optional(
        Type.Object(
            {
                account: Type.String({ description: "The name of the mail account." }),
                folder: Type.String({ description: "The folder the message is in." }),
                uidValidity: Type.Number({ description: "The folder's UIDVALIDITY." }),
                uid: Type.Number({ description: "The message's UID." }),
            },
            { description: "For a message in a mail account, when you have the mail tools: as mail_search names it." },
        ),
    ),
});

// The mail tool that reads a message: an agent that isn't offered it may not name one here either (REQ-006).
const MAIL_READ_TOOL = "mail_read";

type EmailArguments = Static<typeof emailParameters>;

/** Reads the email the call names, or the one that started the job (REQ-004, REQ-006). */
async function readOriginal(
    options: ReminderToolsOptions,
    { savedEmail, message }: EmailArguments,
    { jobId, tools }: ConversationFacts & { jobId: string },
): Promise<OriginalEmail> {
    if (message !== undefined && savedEmail !== undefined) {
        throw new ReminderRefusal("Name a saved email or a message in a mail account, not both.");
    }
    if (message !== undefined && !tools.includes(MAIL_READ_TOOL)) {
        throw new ReminderRefusal("you have no mail tools, so you can't name a message in a mail account.");
    }
    const which = message ?? { job: jobId, ...(savedEmail !== undefined && { savedPath: savedEmail }) };
    const read = await options.readOriginal(which);
    if (read.kind === "refused") throw new ReminderRefusal(read.reason);
    return read.email;
}

const setEmailReminderTool = (options: ReminderToolsOptions) =>
    defineInternTool({
        name: "set_email_reminder",
        description:
            "Set a reminder from an email: on its date, The Intern sends its text as one email, with no job and no " +
            "agent. Set one when the email asks to be reminded, or when its context and your instructions call for " +
            "one, such as a due date someone must act on. Say that the sender asked only when the email's text asks " +
            "for a reminder. You name no address: a reminder the sender asked for goes to the sender, one you decided " +
            "on goes to the team, and one from a mailbox The Intern only watches goes to that mailbox's owner. Call " +
            'read_clock before you work out a date, such as the one of "Friday"; dates and times are in the ' +
            "machine's local time. Write the text for the person who will read it and show nothing internal in it: no " +
            "job or reminder number, no job, conversation or request ID, no role or tool name and no path of saved " +
            "mail. Set no reminder from an automatic reply, such as an out-of-office message. It is set from the " +
            "email that started this job, unless you name another one. The result has the reminder number, the " +
            "address and the next due time with its weekday.",
        parameters: emailParameters,
        async execute(args, call) {
            const core = options.core();
            if (core === undefined) return STARTING("set_email_reminder");
            const facts = await core.conversations.read(call.conversationId);
            const jobId = facts?.jobId;
            if (facts === undefined || jobId === undefined || jobId === null) {
                return textResult("set_email_reminder was refused: this conversation has no job.", true);
            }
            return refusable("set_email_reminder", async () => {
                const reminder = await setReminder(options, core, call, async (now) => {
                    const original = await readOriginal(options, args, { ...facts, jobId });
                    const { senderAsked: isAsked, savedEmail: _savedEmail, message: _message, ...request } = args;
                    const { messageId, references, sender, subject, date, account } = original;
                    const email = { messageId, account: account.name, sender, subject, date, references };
                    return {
                        ...draftEmailReminder({ ...request, isAsked }, original, options.settings(), now),
                        origin: {
                            kind: "job",
                            jobId,
                            job: (await core.jobs.getJob(jobId)).number,
                            asked: isAsked,
                            email,
                        },
                        originKey: originKeyOf(original),
                    };
                });
                return setResult(options, reminder);
            });
        },
    });

const readClockTool = (options: ReminderToolsOptions) =>
    defineInternTool({
        name: "read_clock",
        description:
            "Read the current date, weekday and time of the machine The Intern runs on, in its local time. Call it " +
            'before you work out a date, such as the one of "Friday" or "in two weeks". It changes nothing.',
        parameters: Type.Object({}),
        replay: "safe",
        execute: async () => jsonResult(localClock(options.now())),
    });

/**
 * Runs the call once for its tool call id and returns the first call's result, a refusal included, so a call run again
 * finds the answer it had (REQ-019).
 */
const once = (core: CoreApi, tool: string, call: InternToolCall, run: () => Promise<InternToolResult>) =>
    core.jobs.resultOnce({ scope: `reminders.${tool}`, key: `${call.conversationId}:${call.callId}` }, () =>
        refusable(tool, run),
    );

const changeParameters = Type.Object({
    number: Type.Integer({ description: "The number of the reminder, as list_reminders and set_reminder gave it." }),
    text: Type.Optional(
        Type.String({ description: "The new text of the email, written for the person who reads it." }),
    ),
    date: Type.Optional(Type.String({ description: "A new date for a one-time reminder, as YYYY-MM-DD." })),
    time: Type.Optional(
        Type.String({ description: "With a date: the time of day, as HH:MM in 24 hours. 09:00 when left out." }),
    ),
    cron: Type.Optional(
        Type.String({ description: "A new recurring date, as set_reminder takes it. Name it instead of a date." }),
    ),
    address: Type.Optional(Type.String({ description: "The one new email address, when the team member named one." })),
});

const changeReminderTool = (options: ReminderToolsOptions) =>
    defineInternTool({
        name: "change_reminder",
        description:
            "Change a waiting reminder: its text, its date or its address. Name only what changes. A new date " +
            "replaces the due time, and a late reminder then owes no email for the old one. A reminder that is sent, " +
            "not sent or cancelled can't be changed, and neither can a one-time reminder whose email is being sent. " +
            'Call read_clock before you work out a date, such as the one of "Friday". The result has the reminder ' +
            "number, the address and the next due time with its weekday: tell the team member all three.",
        parameters: changeParameters,
        async execute({ number, ...request }: { number: number } & ReminderChangeRequest, call) {
            const [core, sender] = [options.core(), options.sender()];
            if (core === undefined || sender === undefined) return STARTING("change_reminder");
            return once(core, "change_reminder", call, async () => {
                const change = draftChange(request, options.settings(), options.now());
                const view = reminderView(await sender.change(number, change), options.settings(), options.now());
                return jsonResult({
                    number,
                    address: view.recipient.address,
                    ...(view.nextDueAt !== undefined && { nextDue: dueTimeText(new Date(view.nextDueAt)) }),
                });
            });
        },
    });

const cancelReminderTool = (options: ReminderToolsOptions) =>
    defineInternTool({
        name: "cancel_reminder",
        description:
            "Cancel a waiting reminder, late or recurring or not: no email of it is sent after that. A reminder that " +
            "is sent, not sent or cancelled can't be cancelled, and neither can a one-time reminder whose email is " +
            "being sent. Tell the team member the reminder is cancelled.",
        parameters: Type.Object({
            number: Type.Integer({
                description: "The number of the reminder, as list_reminders and set_reminder gave it.",
            }),
        }),
        async execute({ number }, call) {
            const [core, sender] = [options.core(), options.sender()];
            if (core === undefined || sender === undefined) return STARTING("cancel_reminder");
            return once(core, "cancel_reminder", call, async () =>
                jsonResult({ number, state: (await sender.cancel(number)).state }),
            );
        },
    });

const listReminderTool = (options: ReminderToolsOptions) =>
    defineInternTool({
        name: "list_reminders",
        description:
            "List the reminders: the waiting ones first, soonest first, then the others, newest first. A late " +
            "reminder shows the due time it owes and why it can't be sent. The result also counts the late reminders " +
            "and those not sent in the last 7 days, over all reminders. Name a state (waiting, sent, not_sent or " +
            "cancelled) to list only those, and a limit and the cursor of the page before to read the next page.",
        parameters: Type.Object({
            state: Type.Optional(Type.String({ description: "waiting, sent, not_sent or cancelled." })),
            limit: Type.Optional(Type.Integer({ description: "How many to list, 50 when left out, at most 500." })),
            cursor: Type.Optional(Type.String({ description: "The cursor the page before returned." })),
        }),
        replay: "safe",
        async execute(args) {
            const core = options.core();
            if (core === undefined) return STARTING("list_reminders");
            const refused = (error: Error) => textResult(`list_reminders was refused: ${error.message}`, true);
            let page: ReturnType<typeof parseList>;
            try {
                page = parseList(args);
            } catch (error) {
                return refused(error as Error);
            }
            try {
                return jsonResult(await readReminderList(core, options, page));
            } catch (error) {
                // The cursor is read by the store, which refuses one it didn't return.
                if (error instanceof ServiceError && error.code === "invalid_input") return refused(error);
                throw error;
            }
        },
    });

export const createReminderTools = (options: ReminderToolsOptions): readonly InternTool[] => [
    setReminderTool(options),
    setEmailReminderTool(options),
    changeReminderTool(options),
    cancelReminderTool(options),
    listReminderTool(options),
    readClockTool(options),
];

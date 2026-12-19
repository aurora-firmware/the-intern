/**
 * The reminder tools (S-011 REQ-003, REQ-016) and the rule that sets a reminder, apart from the tools. What agents are
 * told about reminders is in the tools' descriptions: they reach exactly the agents offered a tool.
 */
import type { CoreApi } from "../core/api/component.ts";
import { defineInternTool, type InternTool, type InternToolResult, Type } from "../core/api/tool.ts";
import {
    destinationOf,
    draftReminder,
    dueTimeText,
    localClock,
    type ReminderMailSettings,
    ReminderRefusal,
    type ReminderRequest,
} from "./reminder_model.ts";
import { createReminderStore, type Reminder, type ReminderOrigin } from "./reminder_store.ts";
import type { ReminderWriteHook } from "./reminders_component.ts";

export type ReminderToolsOptions = {
    /** The core, or undefined while the component isn't started. */
    core(): CoreApi | undefined;
    now(): Date;
    settings(): ReminderMailSettings;
    /** Called after the write of a reminder that is new. */
    changed(reminder: Reminder): void;
    afterWrite?: ReminderWriteHook;
};

const textResult = (text: string, isError = false): InternToolResult => ({ text, ...(isError && { isError }) });

const jsonResult = (value: unknown): InternToolResult => textResult(JSON.stringify(value, null, 2));

/** Sets the reminder the request names, once for the call; a refused one throws `ReminderRefusal`. */
async function setReminder(
    options: ReminderToolsOptions,
    core: CoreApi,
    callKey: string,
    request: ReminderRequest,
    origin: ReminderOrigin,
): Promise<Reminder> {
    const store = createReminderStore(core.jobs);
    // Before the rules: a call run again later may name a date that has passed since.
    const known = await store.byCallKey(callKey);
    if (known !== undefined) return known;
    const now = options.now();
    const draft = draftReminder(request, options.settings(), now);
    const { reminder, isNew } = await store.insertOnce(callKey, { ...draft, origin, createdAt: now });
    if (!isNew) return reminder;
    await options.afterWrite?.("reminder-set");
    options.changed(reminder);
    return reminder;
}

const setParameters = Type.Object({
    text: Type.String({ description: "What the email says, written for the person who will read it." }),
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
            if (core === undefined) {
                return textResult("set_reminder was refused: the daemon is starting or stopping. Try again.", true);
            }
            const wayIn = await core.conversations.latestWayIn(call.conversationId);
            if (wayIn === undefined) {
                return textResult("set_reminder was refused: no team member has written to you.", true);
            }
            try {
                const callKey = `${call.conversationId}:${call.callId}`;
                const reminder = await setReminder(options, core, callKey, args, { kind: "front_desk", wayIn });
                return jsonResult({
                    number: reminder.number,
                    address: destinationOf(reminder.recipient, options.settings())?.to,
                    ...(reminder.dueAt !== null && { nextDue: dueTimeText(reminder.dueAt) }),
                });
            } catch (error) {
                if (error instanceof ReminderRefusal) {
                    return textResult(`set_reminder was refused: ${error.message}`, true);
                }
                throw error;
            }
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

export const createReminderTools = (options: ReminderToolsOptions): readonly InternTool[] => [
    setReminderTool(options),
    readClockTool(options),
];

/**
 * The `bob reminders` group (S-011 REQ-012): each command calls the reminder operations with the arguments given and
 * prints the answer. The service validates every value, so a refusal is printed as the service gives it. Imports no
 * daemon code.
 */
import type { Client } from "../client/client.ts";
import type { ReminderView } from "../reminders/reminder_feed.ts";
import type { CommandInput, CommandSpec, OptionSpec } from "./command_line.ts";
import { EXIT_CODES } from "./command_line.ts";
import { withClient } from "./connection.ts";
import { writeJson, writeLine } from "./output.ts";
import { type ReminderListView, remindersText, reminderText } from "./reminder_text.ts";

const numberPositional = { name: "number", required: true };

const LIST_OPTIONS: Record<string, OptionSpec> = {
    state: { type: "string", description: "Only reminders in this state: waiting, sent, not_sent or cancelled." },
    limit: { type: "string", description: "The most reminders to list." },
    cursor: { type: "string", description: "Continue after the cursor an earlier listing printed." },
};

function reminderCommand(
    spec: Pick<CommandSpec, "verb" | "summary" | "positionals"> & { options?: Record<string, OptionSpec> },
    action: (client: Client, input: CommandInput) => Promise<number>,
): CommandSpec {
    return {
        group: "reminders",
        options: {},
        ...spec,
        isData: true,
        callsService: true,
        run: (input) => withClient(input, (client) => action(client, input)),
    };
}

// The option's value when the team member gave one; the service validates it.
function givenOption({ options }: CommandInput, name: string): string | undefined {
    const value = options[name];
    return typeof value === "string" ? value : undefined;
}

const remindersList = reminderCommand(
    { verb: "list", summary: "List reminders, the waiting ones first.", positionals: [], options: LIST_OPTIONS },
    async (client, input) => {
        const [state, limit, cursor] = ["state", "limit", "cursor"].map((name) => givenOption(input, name));
        const page = (await client.invoke("reminders.list", {
            ...(state !== undefined && { state }),
            ...(limit !== undefined && { limit: Number(limit) }),
            ...(cursor !== undefined && { cursor }),
        })) as ReminderListView;
        if (input.json) {
            writeJson(input.io, page);
            return EXIT_CODES.ok;
        }
        if (page.reminders.length > 0) writeLine(input.io, remindersText(page));
        if (page.cursor !== undefined) writeLine(input.io, `More reminders: --cursor ${page.cursor}`);
        return EXIT_CODES.ok;
    },
);

const remindersShow = reminderCommand(
    { verb: "show", summary: "Show one reminder with its origin and last outcome.", positionals: [numberPositional] },
    async (client, input) => {
        const reminder = (await client.invoke("reminders.get", {
            number: Number(input.positionals[0]),
        })) as ReminderView;
        if (input.json) writeJson(input.io, reminder);
        else writeLine(input.io, reminderText(reminder));
        return EXIT_CODES.ok;
    },
);

const remindersCancel = reminderCommand(
    { verb: "cancel", summary: "Cancel a waiting reminder.", positionals: [numberPositional] },
    async (client, input) => {
        const reminder = (await client.invoke("reminders.cancel", {
            number: Number(input.positionals[0]),
        })) as ReminderView;
        if (input.json) writeJson(input.io, reminder);
        else writeLine(input.io, `${reminder.number} cancelled`);
        return EXIT_CODES.ok;
    },
);

export const REMINDERS_COMMANDS: readonly CommandSpec[] = [remindersList, remindersShow, remindersCancel];

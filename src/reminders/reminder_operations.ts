/** The read operations of reminders (S-011 REQ-011): `reminders.list` and `reminders.get`. */
import type { CoreApi } from "../core/api/component.ts";
import { asRecord, defineOperation, type Operation, requireString, ServiceError } from "../core/api/operations.ts";
import { type ReminderView, reminderView } from "./reminder_feed.ts";
import { REMINDER_STATES, type ReminderMailSettings, type ReminderState } from "./reminder_model.ts";
import { createReminderStore, type ReminderPage } from "./reminder_store.ts";

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 500;

function parseList(raw: unknown): ReminderPage {
    const record = asRecord(raw);
    const { state, limit = DEFAULT_LIST_LIMIT } = record;
    if (state !== undefined && !REMINDER_STATES.includes(state as ReminderState)) {
        throw new Error(`state must be one of ${REMINDER_STATES.join(", ")}`);
    }
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
        throw new Error(`limit must be a whole number from 1 to ${MAX_LIST_LIMIT}`);
    }
    return {
        limit,
        ...(state !== undefined && { state: state as ReminderState }),
        ...(record.cursor !== undefined && { cursor: requireString(record, "cursor") }),
    };
}

function parseNumber(raw: unknown): { number: number } {
    const { number } = asRecord(raw);
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
        throw new Error("number must be a whole number from 1");
    }
    return { number };
}

export function reminderOperations(options: {
    settings(): ReminderMailSettings;
    now(): Date;
    // biome-ignore lint/suspicious/noExplicitAny: the operations have differing input and output types
}): readonly Operation<CoreApi, any, any>[] {
    return [
        defineOperation<CoreApi, ReminderPage, { reminders: ReminderView[]; cursor?: string }>({
            name: "reminders.list",
            kind: "read",
            parse: parseList,
            async run(core, page) {
                const { reminders, ...rest } = await createReminderStore(core.jobs)
                    .list(page)
                    .catch((error: unknown) => {
                        if (error instanceof RangeError) throw new ServiceError("invalid_input", error.message);
                        throw error;
                    });
                const [settings, now] = [options.settings(), options.now()];
                return { reminders: reminders.map((reminder) => reminderView(reminder, settings, now)), ...rest };
            },
        }),
        defineOperation<CoreApi, { number: number }, ReminderView>({
            name: "reminders.get",
            kind: "read",
            parse: parseNumber,
            async run(core, { number }) {
                const reminder = await createReminderStore(core.jobs).get(number);
                if (reminder === undefined) throw new ServiceError("not_found", `There is no reminder ${number}.`);
                return reminderView(reminder, options.settings(), options.now());
            },
        }),
    ];
}

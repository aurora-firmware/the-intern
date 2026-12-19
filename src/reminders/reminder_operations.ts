/** The operations of reminders (S-011 REQ-011, S-002 REQ-012): `reminders.list`, `reminders.get` and `reminders.cancel`. */
import type { CoreApi } from "../core/api/component.ts";
import { asRecord, defineOperation, type Operation, requireString, ServiceError } from "../core/api/operations.ts";
import { type ReminderView, reminderView } from "./reminder_feed.ts";
import {
    REMINDER_STATES,
    ReminderConflict,
    type ReminderMailSettings,
    ReminderMissing,
    type ReminderState,
} from "./reminder_model.ts";
import type { ReminderSender } from "./reminder_sender.ts";
import { createReminderStore, type ReminderPage } from "./reminder_store.ts";

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 500;

export function parseList(raw: unknown): ReminderPage {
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

export type ReminderListView = { reminders: ReminderView[]; cursor?: string; late: number; notSent: number };

/** What `reminders.list` returns for the page, which the front desk's list tool returns too. */
export async function readReminderList(
    core: CoreApi,
    options: { settings(): ReminderMailSettings; now(): Date },
    page: ReminderPage,
): Promise<ReminderListView> {
    const [settings, now] = [options.settings(), options.now()];
    const { reminders, ...rest } = await createReminderStore(core.jobs)
        .list(page, now)
        .catch((error: unknown) => {
            if (error instanceof RangeError) throw new ServiceError("invalid_input", error.message);
            throw error;
        });
    return { reminders: reminders.map((reminder) => reminderView(reminder, settings, now)), ...rest };
}

export function reminderOperations(options: {
    settings(): ReminderMailSettings;
    now(): Date;
    /** The sender that owns the serial section; undefined while the component isn't started. */
    sender(): ReminderSender | undefined;
    // biome-ignore lint/suspicious/noExplicitAny: the operations have differing input and output types
}): readonly Operation<CoreApi, any, any>[] {
    return [
        defineOperation<CoreApi, ReminderPage, ReminderListView>({
            name: "reminders.list",
            kind: "read",
            parse: parseList,
            run: (core, page) => readReminderList(core, options, page),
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
        defineOperation<CoreApi, { number: number }, ReminderView>({
            name: "reminders.cancel",
            kind: "control",
            parse: parseNumber,
            async run(_core, { number }) {
                const sender = options.sender();
                if (sender === undefined) throw new ServiceError("unavailable", "The daemon is starting or stopping.");
                try {
                    return reminderView(await sender.cancel(number), options.settings(), options.now());
                } catch (error) {
                    if (error instanceof ReminderMissing) throw new ServiceError("not_found", error.message);
                    if (error instanceof ReminderConflict) throw new ServiceError("conflict", error.message);
                    throw error;
                }
            },
        }),
    ];
}

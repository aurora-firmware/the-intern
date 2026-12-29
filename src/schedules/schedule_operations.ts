/**
 * The schedule operations (S-007 REQ-009, REQ-001): `schedules.list` and `schedules.get`, and `schedules.create`,
 * `schedules.change` and `schedules.remove`, which check the entry and write the configuration file as one step.
 */
import { stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { CoreApi } from "../core/api/component.ts";
import { ConfigChangeRefused, ConfigValueError } from "../core/api/config.ts";
import {
    DEFAULT_LEAD_ROLE,
    HostInvalidKeyError,
    type JobOriginOnDemand,
    type JobView,
    RoleRefusedError,
    type Seat,
} from "../core/api/jobs.ts";
import {
    asRecord,
    defineOperation,
    MAX_KEY_LENGTH,
    type Operation,
    requireString,
    ServiceError,
    STORE_PAGE_SIZE,
} from "../core/api/operations.ts";
import { localTimeText, nextDueTime, parseCron } from "../core/api/time.ts";
import { latestScheduledRun as latestRunOf, listScheduleRuns } from "./schedule_history.ts";
import { checkEntry, type ScheduleEntry } from "./schedule_model.ts";
import { scheduleSection } from "./schedule_section.ts";
import type { SchedulesComponent } from "./schedules_component.ts";

const CLEARABLE_KEYS = ["role", "model", "thinkingLevel", "workspace"];
const CREATE_SCOPE = "schedules.create";
type CreateInput = { entry: Record<string, unknown>; idempotencyKey?: string };
type ChangeInput = { name: string; change: Record<string, unknown> };

export type ScheduleView = ScheduleEntry & { nextDueTime: string };

/** A page of the run history whose limit or cursor is refused is `invalid_input`, as the job operations refuse one. */
async function refusingPage<T>(page: Promise<T>): Promise<T> {
    try {
        return await page;
    } catch (error) {
        if (error instanceof RangeError) throw new ServiceError("invalid_input", error.message);
        throw error;
    }
}

function parseName(raw: unknown): { name: string } {
    const name = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>).name : undefined;
    if (typeof name !== "string" || name === "") throw new Error("name must be a non-empty string");
    return { name };
}

function parseCreate(raw: unknown): CreateInput {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("input must be an object");
    const { idempotencyKey, ...entry } = raw as Record<string, unknown>;
    if (idempotencyKey !== undefined && typeof idempotencyKey !== "string") {
        throw new Error("idempotencyKey must be a string");
    }
    return idempotencyKey === undefined ? { entry } : { entry, idempotencyKey };
}

function parseChange(raw: unknown): ChangeInput {
    const { name } = parseName(raw);
    const { name: _name, ...change } = raw as Record<string, unknown>;
    return { name, change };
}

// A value absent from the change stays; `null` clears an optional value. For any other key `null` stays in the merge,
// so the check refuses a required value as not text and an unknown key as not a schedule setting.
function mergeChange(entry: ScheduleEntry, change: Record<string, unknown>): Record<string, unknown> {
    const merged: Record<string, unknown> = { ...entry };
    for (const [key, value] of Object.entries(change)) {
        if (value === undefined) continue;
        if (value === null && CLEARABLE_KEYS.includes(key)) delete merged[key];
        else merged[key] = value;
    }
    return merged;
}

async function mappingRefusals<T>(action: () => Promise<T>): Promise<T> {
    try {
        return await action();
    } catch (error) {
        if (error instanceof ConfigValueError) throw new ServiceError("invalid_input", error.message);
        if (error instanceof ConfigChangeRefused) {
            const codes = { invalid: "invalid_input", conflict: "conflict", write_failed: "internal" } as const;
            throw new ServiceError(codes[error.kind], error.message);
        }
        if (error instanceof HostInvalidKeyError) throw new ServiceError("invalid_input", error.message);
        throw error;
    }
}

export type ScheduledRunOptions = {
    fireTime: string;
    onDemand?: JobOriginOnDemand;
    idempotencyKey?: string;
    /** A fire creates no job for a seat with no model; a run now does, and its lead waits for a model (S-007 REQ-006, REQ-008). */
    refuseNoModel?: boolean;
};

export const NO_MODEL_REASON = "no model";

const SCHEDULE_SOURCE = { kind: "job_source", source: "schedule" } as const;

async function requireFolder(path: string): Promise<void> {
    const found = await stat(path).then(
        (info) => info.isDirectory(),
        (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return false;
            throw error;
        },
    );
    if (!found) throw new ServiceError("invalid_input", `The workspace folder ${path} does not exist.`);
}

/**
 * Starts the job of a schedule entry: a fire and a run on demand make the same checks here, and differ only in what
 * they do with a refusal (S-007 REQ-006, REQ-008). The entry's values are stored with the job when it is written, so a
 * later change of the entry leaves the running job as it was (REQ-003).
 */
export async function startScheduledRun(
    ctx: CoreApi,
    entry: ScheduleEntry,
    options: ScheduledRunOptions,
): Promise<JobView> {
    const overrides = {
        ...(entry.model === undefined ? {} : { model: entry.model }),
        ...(entry.thinkingLevel === undefined ? {} : { thinkingLevel: entry.thinkingLevel }),
        ...(entry.workspace === undefined ? {} : { workspace: entry.workspace }),
    };
    let seat: Seat;
    try {
        seat = ctx.roles.seatFor(entry.role ?? DEFAULT_LEAD_ROLE, overrides);
    } catch (error) {
        if (error instanceof RoleRefusedError) throw new ServiceError("invalid_input", error.message);
        throw error;
    }
    if (options.refuseNoModel === true && seat.model === null) throw new ServiceError("invalid_input", NO_MODEL_REASON);
    await requireFolder(seat.workspace);
    const origin = {
        kind: "schedule",
        entry: entry.name,
        fireTime: options.fireTime,
        ...(options.onDemand !== undefined && { onDemand: options.onDemand }),
    };
    return ctx.jobs.create(
        {
            text: entry.request,
            ...(entry.role !== undefined && { role: entry.role }),
            ...overrides,
            origin,
            ...(options.idempotencyKey !== undefined && { idempotencyKey: options.idempotencyKey }),
        },
        { actor: SCHEDULE_SOURCE },
    );
}

export function scheduleOperations(component: Pick<SchedulesComponent, "clock">) {
    const view = (entry: ScheduleEntry): ScheduleView => ({
        ...entry,
        nextDueTime: localTimeText(nextDueTime(parseCron(entry.cron), component.clock.now())),
    });

    const missing = (name: string) => new ServiceError("not_found", `There is no schedule entry named "${name}".`);

    const listOperation = defineOperation<CoreApi, Record<string, never>, { schedules: ScheduleView[] }>({
        name: "schedules.list",
        kind: "read",
        parse: () => ({}),
        run: async ({ config, jobs }) => ({
            schedules: await Promise.all(
                config.current(scheduleSection).map(async (entry) => {
                    const latestScheduledRun = await latestRunOf(jobs, entry.name);
                    return { ...view(entry), ...(latestScheduledRun !== undefined && { latestScheduledRun }) };
                }),
            ),
        }),
    });

    const runsOperation = defineOperation({
        name: "schedules.runs",
        kind: "read",
        parse: (raw: unknown) => {
            const record = asRecord(raw);
            const name = requireString(record, "name");
            const limit = record.limit;
            if (
                limit !== undefined &&
                (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > STORE_PAGE_SIZE)
            ) {
                throw new Error(`limit must be a whole number from 1 to ${STORE_PAGE_SIZE}`);
            }
            const cursor = record.cursor === undefined ? undefined : requireString(record, "cursor");
            return { name, limit, cursor };
        },
        run: async ({ config, jobs }: CoreApi, { name, limit, cursor }) => {
            const page = await refusingPage(listScheduleRuns(jobs, name, { limit, cursor }));
            if (
                cursor === undefined &&
                page.items.length === 0 &&
                !config.current(scheduleSection).some((entry) => entry.name === name)
            ) {
                throw missing(name);
            }
            return page;
        },
    });

    const getOperation = defineOperation<CoreApi, { name: string }, { schedule: ScheduleView }>({
        name: "schedules.get",
        kind: "read",
        parse: parseName,
        run: async ({ config }, { name }) => {
            const entry = config.current(scheduleSection).find((candidate) => candidate.name === name);
            if (entry === undefined) throw missing(name);
            return { schedule: view(entry) };
        },
    });

    // The seat check is the one a fire makes, so a schedule that can't resolve a model is refused when it is created.
    const checkSeat = (ctx: CoreApi, entry: ScheduleEntry): void => {
        const overrides = {
            ...(entry.model === undefined ? {} : { model: entry.model }),
            ...(entry.thinkingLevel === undefined ? {} : { thinkingLevel: entry.thinkingLevel }),
            ...(entry.workspace === undefined ? {} : { workspace: entry.workspace }),
        };
        try {
            ctx.roles.seatFor(entry.role ?? DEFAULT_LEAD_ROLE, overrides);
        } catch (error) {
            if (!(error instanceof RoleRefusedError)) throw error;
            const key = error.kind === "not_found" ? "role" : (error.field ?? "role");
            throw new ServiceError("invalid_input", `Schedule entry "${entry.name}" ${key}: ${error.message}`);
        }
    };

    // A crash between the file write and the recorded key leaves the entry in place; the repeat then returns it.
    const createEntry = async (
        ctx: CoreApi,
        raw: Record<string, unknown>,
        isRepeatable: boolean,
    ): Promise<{ schedule: ScheduleView }> => {
        const { config } = ctx;
        let created: ScheduleEntry | undefined;
        const existing = (entry: ScheduleEntry) => config.current(scheduleSection).find((c) => c.name === entry.name);
        if (isRepeatable) {
            const entry = checkEntry(raw);
            const same = existing(entry);
            if (same !== undefined && isDeepStrictEqual(same, entry)) return { schedule: view(same) };
        }
        await config.update(scheduleSection, (current) => {
            const entry = checkEntry(raw);
            if (current.some((candidate) => candidate.name === entry.name)) {
                throw new ServiceError("conflict", `There is already a schedule entry named "${entry.name}".`);
            }
            checkSeat(ctx, entry);
            created = entry;
            return [...current, entry];
        });
        return { schedule: view(created as ScheduleEntry) };
    };

    const createOperation = defineOperation<CoreApi, CreateInput, { schedule: ScheduleView }>({
        name: "schedules.create",
        kind: "control",
        parse: parseCreate,
        run: (ctx, { entry, idempotencyKey }) =>
            mappingRefusals(() =>
                idempotencyKey === undefined
                    ? createEntry(ctx, entry, false)
                    : ctx.jobs.resultOnce({ scope: CREATE_SCOPE, key: idempotencyKey }, () =>
                          createEntry(ctx, entry, true),
                      ),
            ),
    });

    const changeOperation = defineOperation<CoreApi, ChangeInput, { schedule: ScheduleView }>({
        name: "schedules.change",
        kind: "control",
        parse: parseChange,
        run: (ctx, { name, change }) =>
            mappingRefusals(async () => {
                let changed: ScheduleEntry | undefined;
                await ctx.config.update(scheduleSection, (current) => {
                    const entry = current.find((candidate) => candidate.name === name);
                    if (entry === undefined) throw missing(name);
                    const merged = checkEntry(mergeChange(entry, change));
                    checkSeat(ctx, merged);
                    changed = merged;
                    return current.map((candidate) => (candidate === entry ? merged : candidate));
                });
                return { schedule: view(changed as ScheduleEntry) };
            }),
    });

    const runOperation = defineOperation({
        name: "schedules.run",
        kind: "control",
        parse: (raw: unknown) => {
            const { name } = parseName(raw);
            const { idempotencyKey } = raw as Record<string, unknown>;
            if (
                idempotencyKey !== undefined &&
                (typeof idempotencyKey !== "string" || idempotencyKey.length > MAX_KEY_LENGTH)
            ) {
                throw new Error(`idempotencyKey must be a string of at most ${MAX_KEY_LENGTH} characters`);
            }
            return { name, idempotencyKey: idempotencyKey as string | undefined };
        },
        run: async (ctx: CoreApi, { name, idempotencyKey }, { actor }) => {
            let onDemand: JobOriginOnDemand;
            if (actor.kind === "team_member") {
                onDemand = { wayIn: actor.wayIn ?? "in-process", ...(actor.observed && { observed: actor.observed }) };
            } else if (actor.kind === "front_desk") {
                onDemand = { wayIn: actor.wayIn, frontDesk: actor.conversationId };
            } else {
                throw new ServiceError("invalid_input", `A ${actor.kind} cannot run a schedule`);
            }
            const key = idempotencyKey === undefined ? undefined : `schedules.run:${idempotencyKey}`;
            if (key !== undefined) {
                const existing = await ctx.jobs.jobByKey(key);
                if (existing !== undefined) {
                    const leadConversation = await ctx.jobs.leadConversation(existing.id);
                    return { ...existing, ...(leadConversation !== undefined && { leadConversation }) };
                }
            }
            const entry = ctx.config.current(scheduleSection).find((candidate) => candidate.name === name);
            if (entry === undefined) throw missing(name);
            return startScheduledRun(ctx, entry, {
                fireTime: localTimeText(component.clock.now()),
                onDemand,
                ...(key !== undefined && { idempotencyKey: key }),
            });
        },
    });

    const removeOperation = defineOperation<CoreApi, { name: string }, Record<string, never>>({
        name: "schedules.remove",
        kind: "control",
        parse: parseName,
        run: ({ config }, { name }) =>
            mappingRefusals(async () => {
                await config.update(scheduleSection, (current) => {
                    if (!current.some((candidate) => candidate.name === name)) throw missing(name);
                    return current.filter((candidate) => candidate.name !== name);
                });
                return {};
            }),
    });

    // biome-ignore lint/suspicious/noExplicitAny: heterogeneous operations cannot share a narrower type
    const operations: Operation<CoreApi, any, any>[] = [
        listOperation,
        runsOperation,
        getOperation,
        createOperation,
        changeOperation,
        removeOperation,
        runOperation,
    ];
    return operations;
}

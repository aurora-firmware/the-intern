/**
 * The schedules daemon component (S-007): the `schedule` configuration section, its own table of skipped fires
 * (ADR-017 decision 3), the startup check of step 6 that every entry's role exists and its workspace is registered, and
 * the clock the entries are read against.
 */

import type { ComponentDefinition } from "../core/api/component.ts";
import { ConfigError } from "../core/api/config.ts";
import type { Logger } from "../core/api/daemon.ts";
import { DEFAULT_LEAD_ROLE, ScheduledRunBusyError } from "../core/api/jobs.ts";
import { ServiceError } from "../core/api/operations.ts";
import { localTimeText } from "../core/api/time.ts";
import { recordSkip } from "./schedule_history.ts";
import { fireKey } from "./schedule_model.ts";
import { scheduleOperations, startScheduledRun } from "./schedule_operations.ts";
import { scheduleSection } from "./schedule_section.ts";
import { createScheduler, type Scheduler } from "./scheduler.ts";
import { SCHEDULES_SCHEMA } from "./schedules_schema.ts";

/** What the schedules read time from. A test passes its own; the real one is `Date` and `setTimeout`. */
export type ScheduleClock = {
    now(): Date;
    /** Settles when the clock reaches `until`, or as soon as `signal` aborts. */
    wait(until: Date, signal: AbortSignal): Promise<void>;
};

export type SchedulesComponentOptions = {
    logger: Logger;
    clock?: ScheduleClock;
};

export type SchedulesComponent = {
    component: ComponentDefinition;
    clock: ScheduleClock;
    /** Test-only: resolves once the fires in flight at the call have settled, at once when the scheduler is not started. */
    firesSettled(): Promise<void>;
};

const realClock: ScheduleClock = {
    now: () => new Date(),
    wait: (until, signal) =>
        new Promise<void>((resolve) => {
            const done = () => {
                clearTimeout(timer);
                signal.removeEventListener("abort", done);
                resolve();
            };
            const timer = setTimeout(done, Math.max(0, until.getTime() - Date.now()));
            signal.addEventListener("abort", done, { once: true });
            if (signal.aborted) done();
        }),
};

export async function createSchedulesComponent(options: SchedulesComponentOptions): Promise<SchedulesComponent> {
    let scheduler: Scheduler | undefined;

    const clock = options.clock ?? realClock;
    const component: ComponentDefinition = {
        name: "schedules",
        sections: [scheduleSection],
        schema: SCHEDULES_SCHEMA,
        operations: scheduleOperations({ clock }),
        async start(ctx) {
            scheduler = createScheduler({
                clock,
                phase: () => ctx.phase(),
                entries: () => ctx.config.current(scheduleSection),
                fire: async (entry, dueTime) => {
                    const fireTime = localTimeText(dueTime);
                    try {
                        await startScheduledRun(ctx, entry, {
                            fireTime,
                            refuseNoModel: true,
                            idempotencyKey: fireKey(entry.name, fireTime),
                        });
                    } catch (error) {
                        // Failures of the service stay missed due times; the scheduler logs them.
                        if (
                            !(error instanceof ServiceError) ||
                            error.code === "unavailable" ||
                            error.code === "internal"
                        ) {
                            throw error;
                        }
                        await recordSkip(ctx, {
                            entry: entry.name,
                            dueAt: dueTime.toISOString(),
                            dueTime: fireTime,
                            reason: error.message,
                            openRun: error instanceof ScheduledRunBusyError ? error.openRun : null,
                        });
                    }
                },
                logger: options.logger,
            });
            scheduler.start();
        },
        async stop() {
            await scheduler?.stop();
            scheduler = undefined;
        },
        async checkModels(ctx) {
            const entries = () => ctx.config.current(scheduleSection);
            ctx.roles.addReferenceSource({
                name: "schedules",
                referrersOf: (role) => {
                    const defaults = ctx.workspaces.defaultsOf(role);
                    return entries()
                        .filter(
                            (entry) =>
                                entry.role === role ||
                                (entry.workspace !== undefined && defaults.includes(entry.workspace)),
                        )
                        .map((entry) => entry.name);
                },
            });
            ctx.workspaces.addReferenceSource({
                name: "schedules",
                referrersOf: (path) =>
                    entries()
                        .filter((entry) => entry.workspace === path)
                        .map((entry) => entry.name),
            });
        },
        async ensureWorkspaces(ctx) {
            for (const entry of ctx.config.current(scheduleSection)) {
                const at = (key: string) => `schedule.${entry.name}.${key}`;
                const role = entry.role ?? DEFAULT_LEAD_ROLE;
                if (!ctx.roles.exists(role)) {
                    throw new ConfigError(ctx.dirs.configFile, `the role "${role}" does not exist`, at("role"));
                }
                if (entry.workspace !== undefined && !ctx.workspaces.isRegistered(entry.workspace)) {
                    throw new ConfigError(
                        ctx.dirs.configFile,
                        `the workspace ${entry.workspace} is not registered`,
                        at("workspace"),
                    );
                }
            }
        },
    };

    return {
        component,
        clock,
        firesSettled: async () => {
            await scheduler?.settled();
        },
    };
}

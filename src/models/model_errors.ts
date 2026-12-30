/**
 * The pi agent errors (S-002 REQ-024, ADR-019): one row of `intern_model_errors` for each model that can't be used,
 * kept across restarts. This module owns the rows: the check of the connection removes them, and reconciling adds and
 * removes those of the models the service's pi doesn't know. The jobs and
 * conversations an error affects are not stored: they are read from the seats when the errors are listed, so a lead
 * that was moved counts for the model it has now.
 */
import { flat } from "../cli/terminal_text.ts";
import type { ServiceContext } from "../daemon/daemon.ts";
import type { Logger } from "../daemon/logger.ts";
import { redactKeys } from "../daemon/redact_keys.ts";
import type { HarnessHost, Models } from "../host/harness_host.ts";
import type { ModelFailure, ModelFailureKind } from "../host/model_failure.ts";
import { awaitedModelOf } from "../host/model_wait.ts";
import { type ConversationMeta, readConversationMeta } from "../host/seating.ts";
import type { JobTransaction } from "../jobs/job_hooks.ts";
import type { JobStore, OpenJob } from "../jobs/job_store.ts";
import { rolesSection } from "../roles/roles_section.ts";
import { leadConversationOf } from "../service/job_operations.ts";
import { ServiceError } from "../service/operations.ts";
import { whatToDo } from "./model_error_text.ts";
import type { HarnessSettingsMapping } from "./settings_mapping.ts";

/** The one user message of a check's request. */
export const CHECK_TEXT = "This is a connection check. Reply with OK.";

/**
 * A conversation on the model of an error, or one that waits because it is its role's model. `job` is the short number,
 * or null for the front desk.
 */
export type AffectedConversation = { conversationId: string; job: string | null; role: string };

export type ModelErrorStatus = {
    model: string;
    kind: ModelFailureKind;
    message: string;
    /** When the error started, in ISO form. A later failure on the model keeps it. */
    since: string;
    /** The short numbers of the jobs Blocked for a pi agent error whose lead is seated on the model. */
    jobs: string[];
    conversations: AffectedConversation[];
    whatToDo: string;
};

/** The models whose error a check cleared, and the errors that stay. */
export type ModelCheckResult = { cleared: string[]; kept: ModelErrorStatus[] };

/** A pi agent error as it starts: what its new row holds. */
export type ModelErrorStart = Pick<ModelErrorStatus, "model" | "kind" | "message" | "since">;

/**
 * A component's work when a pi agent error starts (ADR-019 decision 8). It runs in the transaction that adds the
 * error's row, and cannot refuse it. What it returns is called back after the commit.
 */
export type ModelErrorHook = (tx: JobTransaction, error: ModelErrorStart) => Promise<(() => void) | undefined>;

export type ModelErrors = {
    /** Adds a hook on the errors that start from now on. Returns the function that removes it. */
    onStarted(hook: ModelErrorHook): () => void;
    /** Keeps the failure as its model's error. An error the model already has keeps its time and gets the message. */
    record(failure: ModelFailure): Promise<void>;
    /**
     * Adds the failure in the transaction of a job's block when its model has no error, as after a crash before
     * `record`.
     */
    addMissing(tx: JobTransaction, failure: ModelFailure): Promise<void>;
    /** Every error, oldest first, with the jobs and conversations it affects now. */
    list(): Promise<ModelErrorStatus[]>;
    /**
     * Gives each model in use that the service's pi doesn't know its error, and removes the error of each unknown model
     * that pi now knows or that is no longer in use. It then runs `rerun` when it removed one (ADR-019 decision 4).
     */
    reconcile(): Promise<void>;
    /** Whether a model has the error of an unknown model. */
    hasUnknown(): Promise<boolean>;
    /** Removes the errors of the models, then runs `rerun`. */
    remove(models: readonly string[]): Promise<void>;
    /**
     * Checks the connection of each model with an error: one request to a model in use that the service's pi knows. It
     * removes the error of a model that answers or is not in use. A call while a check runs gets that check's result.
     */
    check(): Promise<ModelCheckResult>;
    /**
     * Resumes each job that is Blocked for a pi agent error, and not held, whose lead is seated on a model without
     * one, the longest Blocked first. A job that can't be resumed is logged and stays Blocked. It never rejects, and
     * does nothing until the Jobs component has given the function that resumes a job.
     */
    rerun(): Promise<void>;
    /**
     * The lead of a job that `rerun` may resume as things stand now: Blocked for a pi agent error, not held, and its
     * lead seated on a model without one. Undefined for any other job.
     */
    leadToRerun(jobId: string): Promise<string | undefined>;
    /** Sets the function `rerun` resumes a job with; undefined takes it away. */
    setJobResume(resume: JobResume | undefined): void;
    /** Ends the requests of a running check, which then fails `unavailable`, and settles once every write is done. */
    stop(): Promise<void>;
};

export type JobResume = (jobId: string) => Promise<void>;

export type ModelErrorsOptions = {
    host: HarnessHost;
    jobStore: JobStore;
    /** The models the harness sends its requests to. */
    models: () => Models;
    streamSettings: HarnessSettingsMapping["stream"];
    /** Reads the pi agent folder now. */
    readFolder: () => Promise<void>;
    modelsInUse: () => Promise<ReadonlySet<string>>;
    /** How long a check waits for a model's answer. */
    checkTimeoutMs: number;
    logger: Logger;
};

const INSERT_SQL =
    "INSERT INTO intern_model_errors (model, kind, message, since) VALUES (?, ?, ?, ?) ON CONFLICT (model)";

// An error the model already has keeps its time.
const UPSERT_SQL = `${INSERT_SQL} DO UPDATE SET kind = excluded.kind, message = excluded.message`;

type SeatedConversation = AffectedConversation & {
    model: string | null;
    /** The unknown model it waits for, while its seat has none. */
    awaitedModel: string | undefined;
    isLeadOfBlockedJob: boolean;
};

function seatedConversation(
    host: HarnessHost,
    conversationId: string,
    meta: ConversationMeta | undefined,
    openJobs: ReadonlyMap<string, OpenJob>,
): SeatedConversation | undefined {
    if (meta === undefined) return undefined;
    const { model, role } = meta.seat;
    const job = meta.jobId === null ? undefined : openJobs.get(meta.jobId);
    if (job === undefined && meta.origin.kind !== "front_desk") return undefined;
    const isLeadOfBlockedJob = meta.isLead && job?.isBlockedForModelError === true;
    const awaitedModel = awaitedModelOf(host, meta);
    return { conversationId, job: job?.number ?? null, role, model, awaitedModel, isLeadOfBlockedJob };
}

/** The front desk and the conversations of open jobs, with the model of each one's seat. */
async function seatedConversations(host: HarnessHost, jobStore: JobStore): Promise<SeatedConversation[]> {
    const openJobs = new Map((await jobStore.listOpenJobs()).map((job) => [job.id, job]));
    const seated: SeatedConversation[] = [];
    for (const { id } of await host.listConversations()) {
        const conversation = seatedConversation(host, id, await readConversationMeta(host, id), openJobs);
        if (conversation !== undefined) seated.push(conversation);
    }
    return seated;
}

/**
 * The models in use (ADR-019 decision 1): pi agent's default, each role's own model, and the model of the seat of the
 * front desk and of each conversation of an open job.
 */
export async function modelsInUse(ctx: ServiceContext): Promise<Set<string>> {
    const { teamRoles, shippedChanges } = ctx.config.current(rolesSection);
    const roles = [...Object.values(teamRoles), ...Object.values(shippedChanges)];
    const seated = await seatedConversations(ctx.host, ctx.jobStore);
    const models = [ctx.models.defaultChoice()?.model, ...[...roles, ...seated].map(({ model }) => model)];
    return new Set(models.filter((model) => model != null));
}

async function deleteRows(tx: JobTransaction, models: readonly string[]): Promise<void> {
    for (const model of models) await tx.run("DELETE FROM intern_model_errors WHERE model = ?", model);
}

function findModel(models: Models, reference: string) {
    const separator = reference.indexOf("/");
    return models.getModel(reference.slice(0, separator), reference.slice(separator + 1));
}

export function createModelErrors(options: ModelErrorsOptions): ModelErrors {
    const { host, jobStore, checkTimeoutMs } = options;
    const stopping = new AbortController();
    let queue: Promise<unknown> = Promise.resolve();
    let running: Promise<ModelCheckResult> | undefined;
    let resumeJob: JobResume | undefined;
    // The models on which a request of a conversation failed since the check's own request to them began.
    const failedSinceRequest = new Set<string>();
    const hooks = new Set<ModelErrorHook>();
    // What the hooks give to call back for the job block being written. Its status-write hook replaces the list in the
    // block's transaction, and the job store calls `committed` only once that transaction has committed.
    let blockCalls: (() => void)[] = [];
    jobStore.onStatusChange(async ({ action }) => {
        if (action !== "block") return undefined;
        const calls: (() => void)[] = [];
        return {
            write: async () => {
                blockCalls = calls;
            },
            committed: () => callBack(calls),
        };
    });

    // Every write of a row waits for the earlier ones, so a failure recorded after a removal is kept.
    const inQueue = <T>(work: () => Promise<T>): Promise<T> => {
        const result = queue.then(work);
        queue = result.catch(() => undefined);
        return result;
    };

    function callBack(calls: readonly (() => void)[]): void {
        for (const call of calls) call();
    }

    /**
     * Writes the failure's row with `sql`, and tells the hooks when the model had no error before. It returns what
     * they gave, to call back once the transaction has committed.
     */
    async function writeRow(tx: JobTransaction, sql: string, failure: ModelFailure): Promise<(() => void)[]> {
        const { model, kind, message } = failure;
        const isNew = (await tx.get("SELECT 1 FROM intern_model_errors WHERE model = ?", model)) === undefined;
        const since = new Date().toISOString();
        await tx.run(sql, model, kind, message, since);
        const calls: (() => void)[] = [];
        if (!isNew) return calls;
        for (const hook of hooks) {
            const call = await hook(tx, { model, kind, message, since });
            if (call !== undefined) calls.push(call);
        }
        return calls;
    }

    const readRows = () =>
        jobStore.read((tx) =>
            tx.all<ModelErrorStart>(
                "SELECT model, kind, message, since FROM intern_model_errors ORDER BY since, model",
            ),
        );

    const write = (failure: ModelFailure): Promise<void> =>
        inQueue(async () => {
            callBack(await jobStore.transaction((tx) => writeRow(tx, UPSERT_SQL, failure)));
        });

    async function reconcileRows(): Promise<{ hasRemoved: boolean }> {
        const inUse = await options.modelsInUse();
        const models = options.models();
        const isUnknown = (model: string) => findModel(models, model) === undefined;
        const listed = (await readRows()).filter(({ kind }) => kind === "unknown").map(({ model }) => model);
        const missing = [...inUse].filter((model) => isUnknown(model) && !listed.includes(model));
        const outdated = listed.filter((model) => !inUse.has(model) || !isUnknown(model));
        if (missing.length === 0 && outdated.length === 0) return { hasRemoved: false };
        const calls = await jobStore.transaction(async (tx) => {
            const added: (() => void)[] = [];
            for (const model of missing) {
                const message = redactKeys(flat(`Model ${model} is not available`));
                added.push(...(await writeRow(tx, UPSERT_SQL, { kind: "unknown", model, message })));
            }
            await deleteRows(tx, outdated);
            return added;
        });
        callBack(calls);
        return { hasRemoved: outdated.length > 0 };
    }

    async function reconcile(): Promise<void> {
        const { hasRemoved } = await inQueue(reconcileRows);
        if (hasRemoved) await rerun();
    }

    async function removeRows(models: readonly string[]): Promise<void> {
        await jobStore.transaction((tx) => deleteRows(tx, models));
    }

    const logRerunFailure = (error: unknown, job?: string) =>
        options.logger.error("could not run a job again after its pi agent error", {
            ...(job !== undefined && { job }),
            cause: error instanceof Error ? error.message : String(error),
        });

    async function leadToRerun(jobId: string): Promise<string | undefined> {
        if (!(await jobStore.listJobsToRerun()).includes(jobId)) return undefined;
        const leadId = await leadConversationOf(host, jobId);
        if (leadId === undefined) return undefined;
        const model = (await readConversationMeta(host, leadId))?.seat.model;
        const hasError = (await readRows()).some((row) => row.model === model);
        return model && !hasError ? leadId : undefined;
    }

    async function rerunJobs(): Promise<void> {
        if (resumeJob === undefined) return;
        for (const job of await jobStore.listJobsToRerun()) {
            // Decided for each job as its turn comes: a job, a seat or an error may change, and the daemon may stop,
            // while an earlier job is resumed.
            if (resumeJob === undefined || stopping.signal.aborted) return;
            try {
                if ((await leadToRerun(job)) !== undefined) await resumeJob(job);
            } catch (error) {
                logRerunFailure(error, job);
            }
        }
    }

    const rerun = (): Promise<void> => inQueue(rerunJobs).catch((error: unknown) => logRerunFailure(error));

    async function list(): Promise<ModelErrorStatus[]> {
        const rows = await readRows();
        if (rows.length === 0) return [];
        const seated = await seatedConversations(host, jobStore);
        return rows.map(({ model, kind, message, since }) => {
            const affected = seated.filter((each) => each.model === model || each.awaitedModel === model);
            return {
                model,
                kind,
                message,
                since,
                // A lead that only waits for the model isn't seated on it: another model's error blocked its job.
                jobs: affected.flatMap(({ job, isLeadOfBlockedJob, model: seatModel }) =>
                    isLeadOfBlockedJob && job && seatModel === model ? [job] : [],
                ),
                conversations: affected.map(({ conversationId, job, role }) => ({ conversationId, job, role })),
                whatToDo: whatToDo(kind),
            };
        });
    }

    /**
     * Sends one request to the model, outside pi-durable and with no retry, and returns why it failed, or undefined
     * when the model answered. A provider that ignores the abort is not waited for.
     */
    async function requestFailure(model: NonNullable<ReturnType<typeof findModel>>): Promise<string | undefined> {
        const failIfStopping = () => {
            if (stopping.signal.aborted) throw new ServiceError("unavailable", "The daemon is stopping");
        };
        failIfStopping();
        const timeout = AbortSignal.timeout(checkTimeoutMs);
        const signal = AbortSignal.any([timeout, stopping.signal]);
        const aborted = new Promise<undefined>((resolve) => {
            signal.addEventListener("abort", () => resolve(undefined), { once: true });
        });
        const context = { messages: [{ role: "user" as const, content: CHECK_TEXT, timestamp: Date.now() }] };
        const request = options
            .models()
            .completeSimple(model, context, { ...options.streamSettings, maxRetries: 0, signal })
            .catch((error: unknown) => ({
                stopReason: "error" as const,
                errorMessage: error instanceof Error ? error.message : String(error),
            }));
        const answer = await Promise.race([request, aborted]);
        failIfStopping();
        if (answer === undefined || timeout.aborted) {
            return `The model gave no answer within ${checkTimeoutMs / 1000} seconds`;
        }
        if (answer.stopReason !== "error" && answer.stopReason !== "aborted") return undefined;
        return redactKeys(flat(answer.errorMessage ?? "")) || "no error message";
    }

    /** Checks one model with an error, and returns whether its error was removed. */
    async function clears(reference: string, isInUse: boolean): Promise<boolean> {
        if (isInUse) {
            const model = findModel(options.models(), reference);
            if (model === undefined) return false;
            failedSinceRequest.delete(reference);
            const message = await requestFailure(model);
            if (message !== undefined) {
                await write({ kind: "failed", model: reference, message });
                return false;
            }
        }
        const isRemoved = await inQueue(async () => {
            if (isInUse && failedSinceRequest.has(reference)) return false;
            await removeRows([reference]);
            return true;
        });
        // A model that is slow to answer holds back no job of another model.
        if (isRemoved) await rerun();
        return isRemoved;
    }

    async function runCheck(): Promise<ModelCheckResult> {
        const before = (await readRows()).map(({ model }) => model);
        await options.readFolder();
        await reconcile();
        const checked = (await readRows()).map(({ model }) => model);
        // Reading the folder and reconciling clear an unknown model without a request.
        const cleared = before.filter((model) => !checked.includes(model));
        if (checked.length === 0) return { cleared, kept: [] };
        const inUse = await options.modelsInUse();
        const outcomes = await Promise.all(checked.map((model) => clears(model, inUse.has(model))));
        cleared.push(...checked.filter((_, index) => outcomes[index]));
        const kept = (await list()).filter(({ model }) => checked.includes(model) && !cleared.includes(model));
        return { cleared, kept };
    }

    return {
        onStarted(hook) {
            hooks.add(hook);
            return () => hooks.delete(hook);
        },
        record(failure) {
            failedSinceRequest.add(failure.model);
            return write(failure);
        },
        async addMissing(tx, failure) {
            blockCalls.push(...(await writeRow(tx, `${INSERT_SQL} DO NOTHING`, failure)));
        },
        list,
        reconcile,
        hasUnknown: async () => (await readRows()).some(({ kind }) => kind === "unknown"),
        async remove(models) {
            await inQueue(() => removeRows(models));
            await rerun();
        },
        rerun,
        leadToRerun,
        setJobResume(resume) {
            resumeJob = resume;
        },
        check() {
            running ??= runCheck().finally(() => {
                running = undefined;
            });
            return running;
        },
        async stop() {
            stopping.abort();
            await running?.catch(() => undefined);
            await queue;
        },
    };
}

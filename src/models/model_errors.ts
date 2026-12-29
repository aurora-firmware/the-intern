/**
 * The pi agent errors (S-002 REQ-024, ADR-019): one row of `intern_model_errors` for each model that can't be used,
 * kept across restarts. This module owns the rows. The jobs and conversations an error affects are not stored: they
 * are read from the seats when the errors are listed, so a lead that was moved counts for the model it has now.
 */
import type { HarnessHost } from "../host/harness_host.ts";
import type { ModelFailure, ModelFailureKind } from "../host/model_failure.ts";
import { type ConversationMeta, readConversationMeta } from "../host/seating.ts";
import type { JobTransaction } from "../jobs/job_hooks.ts";
import type { JobStore, OpenJob } from "../jobs/job_store.ts";
import { whatToDo } from "./model_error_text.ts";

/** A conversation on the model of an error. `job` is the short number, or null for the front desk. */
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

export type ModelErrors = {
    /** Keeps the failure as its model's error. An error the model already has keeps its time and gets the message. */
    record(failure: ModelFailure): Promise<void>;
    /** Adds the failure in the caller's transaction when its model has no error, as after a crash before `record`. */
    addMissing(tx: JobTransaction, failure: ModelFailure): Promise<void>;
    /** Every error, oldest first, with the jobs and conversations it affects now. */
    list(): Promise<ModelErrorStatus[]>;
};

type ErrorRow = Pick<ModelErrorStatus, "model" | "kind" | "message" | "since">;

const INSERT_SQL =
    "INSERT INTO intern_model_errors (model, kind, message, since) VALUES (?, ?, ?, ?) ON CONFLICT (model)";

const insertValues = ({ model, kind, message }: ModelFailure) =>
    [model, kind, message, new Date().toISOString()] as const;

type SeatedConversation = AffectedConversation & { model: string | null; isLeadOfBlockedJob: boolean };

function seatedConversation(
    conversationId: string,
    meta: ConversationMeta | undefined,
    openJobs: ReadonlyMap<string, OpenJob>,
): SeatedConversation | undefined {
    if (meta === undefined) return undefined;
    const { model, role } = meta.seat;
    const job = meta.jobId === null ? undefined : openJobs.get(meta.jobId);
    if (job === undefined && meta.origin.kind !== "front_desk") return undefined;
    const isLeadOfBlockedJob = meta.isLead && job?.isBlockedForModelError === true;
    return { conversationId, job: job?.number ?? null, role, model, isLeadOfBlockedJob };
}

export function createModelErrors(options: { host: HarnessHost; jobStore: JobStore }): ModelErrors {
    const { host, jobStore } = options;

    async function seatedConversations(): Promise<SeatedConversation[]> {
        const openJobs = new Map((await jobStore.listOpenJobs()).map((job) => [job.id, job]));
        const seated: SeatedConversation[] = [];
        for (const { id } of await host.listConversations()) {
            const conversation = seatedConversation(id, await readConversationMeta(host, id), openJobs);
            if (conversation !== undefined) seated.push(conversation);
        }
        return seated;
    }

    return {
        record: (failure) =>
            jobStore.transaction((tx) =>
                tx.run(
                    `${INSERT_SQL} DO UPDATE SET kind = excluded.kind, message = excluded.message`,
                    ...insertValues(failure),
                ),
            ),
        addMissing: (tx, failure) => tx.run(`${INSERT_SQL} DO NOTHING`, ...insertValues(failure)),
        async list() {
            const rows = await jobStore.read((tx) =>
                tx.all<ErrorRow>("SELECT model, kind, message, since FROM intern_model_errors ORDER BY since, model"),
            );
            if (rows.length === 0) return [];
            const seated = await seatedConversations();
            return rows.map(({ model, kind, message, since }) => {
                const affected = seated.filter((conversation) => conversation.model === model);
                return {
                    model,
                    kind,
                    message,
                    since,
                    jobs: affected.flatMap(({ job, isLeadOfBlockedJob }) => (isLeadOfBlockedJob && job ? [job] : [])),
                    conversations: affected.map(({ conversationId, job, role }) => ({ conversationId, job, role })),
                    whatToDo: whatToDo(kind),
                };
            });
        },
    };
}

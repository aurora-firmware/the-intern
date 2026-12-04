/**
 * The instance scope of the observation feed (S-002 REQ-014, REQ-011, REQ-022): every conversation with its status, the
 * worker threads in use, and then conversations being created, runs starting and finishing, admission changes,
 * settings changes and file changes. Publishing never waits for a subscriber; one that falls too far behind is closed
 * with reason `lagging`.
 */

import type { AccountStatusHub, AccountStatusKind, AccountStatusView } from "../accounts/account_status.ts";
import type { Admission, AdmissionSnapshot } from "../admission/admission.ts";
import type { ConfigStore } from "../config/config_writer.ts";
import type { HarnessHost } from "../host/harness_host.ts";
import { type InstanceEvent, watchConversationMeta, watchInstance } from "../host/host_observation.ts";
import type { ConversationMeta, SeatSummary } from "../host/seating.ts";
import { readConversationMeta } from "../host/seating.ts";
import type { JobStatus } from "../jobs/job_model.ts";
import type { Job, JobAnswer, JobChange, JobStore } from "../jobs/job_store.ts";
import { type ConversationListing, conversationStatus } from "../service/conversation_read_operations.ts";
import type { FileChange, FileChangeHub } from "../skills/file_store.ts";
import { createSubscription, FEED_MAX_PENDING, type Subscription } from "./observation_feed.ts";

const MAIL_OWNER = "mail";

export type InstanceSnapshot = {
    conversations: Pick<ConversationListing, "id" | "jobId" | "isLead" | "seat" | "enabledSkills" | "status">[];
    admission: AdmissionSnapshot;
    workerThreads: { count: number; inUse: number };
    jobs: { number: string; title: string; status: JobStatus }[];
};

export type InstanceDelta = { seq: number } & (
    | { type: "conversation_created" | "run_started" | "run_finished"; conversationId: string }
    | { type: "seat_changed"; conversationId: string; seat: SeatSummary }
    | { type: "skills_changed"; conversationId: string; enabledSkills: string[] }
    | { type: "status_changed"; conversationId: string; status: ConversationListing["status"] }
    | { type: "admission_changed"; admission: AdmissionSnapshot }
    | { type: "settings_changed"; section: string }
    | ({ type: "files_changed" } & FileChange)
    | {
          type: "mail_account_status";
          name: string;
          status: AccountStatusKind;
          lastError?: { message: string; at: string };
          lastCheck?: string;
      }
    | { type: "job_created"; job: Job }
    | { type: "job_changed"; number: string; fields: Extract<JobChange, { type: "job_changed" }>["fields"] }
    | { type: "job_worklog_added"; number: string; entry: Extract<JobChange, { type: "worklog_added" }>["entry"] }
    | { type: "job_status_changed"; number: string; old: JobStatus; new: JobStatus; blockedReason?: string }
    | {
          type: "job_done";
          number: string;
          resolution: Extract<JobChange, { type: "job_done" }>["resolution"];
          answer?: JobAnswer;
      }
    | { type: "job_related_changed"; numbers: [string, string] }
    | { type: "schedule_fire_skipped"; entry: string; dueTime: string; reason: string; openRun?: string }
);

export type InstanceFeed = {
    subscribe(): Subscription<InstanceSnapshot, InstanceDelta>;
    close(): void;
};

type DeltaBody = InstanceDelta extends infer D ? (D extends unknown ? Omit<D, "seq"> : never) : never;
type ConversationFacts = {
    jobId: string | null;
    isLead: boolean;
    seat: SeatSummary;
    enabledSkills: string[];
    isParked: boolean;
    isClosed: boolean;
};
type Sink = { push(delta: InstanceDelta): void; end(reason: "stopped" | "unsubscribed"): void };

function factsOf(meta: ConversationMeta): ConversationFacts {
    const { role, model, thinkingLevel, workspace } = meta.seat;
    return {
        jobId: meta.jobId,
        isLead: meta.isLead,
        seat: { role, model, ...(thinkingLevel !== undefined && { thinkingLevel }), workspace },
        enabledSkills: [...(meta.enabledSkills ?? [])],
        isParked: meta.parked !== null,
        isClosed: meta.closed === true,
    };
}

export async function createInstanceFeed(options: {
    host: HarnessHost;
    admission: Admission;
    config: ConfigStore;
    jobStore: JobStore;
    fileChanges: FileChangeHub;
    accountStatus?: AccountStatusHub;
    maxPending?: number;
}): Promise<InstanceFeed> {
    const { host, admission, config, jobStore, fileChanges, accountStatus, maxPending = FEED_MAX_PENDING } = options;
    const sinks = new Set<Sink & { nextSeq(): number }>();
    const busyById = new Map<string, boolean>();
    const factsById = new Map<string, ConversationFacts>();

    function publish(body: DeltaBody): void {
        for (const sink of [...sinks]) sink.push({ ...body, seq: sink.nextSeq() } as InstanceDelta);
    }

    // The watch can report events before it returns; they are applied once the map holds its snapshot.
    const early: InstanceEvent[] = [];
    let isReady = false;
    function onEvent(event: InstanceEvent): void {
        if (!isReady) {
            early.push(event);
            return;
        }
        applyEvent(event);
    }
    function applyEvent(event: InstanceEvent): void {
        busyById.set(event.conversationId, event.type === "run_started");
        publish(event);
    }

    function statusOf(id: string, facts: ConversationFacts): ConversationListing["status"] {
        const { isParked, isClosed } = facts;
        return conversationStatus({ id, busy: busyById.get(id) ?? false, isParked, isClosed }, admission.state());
    }

    // A change of the conversation's document publishes the seat or the status only when that part of it changed; a
    // conversation heard of for the first time has nothing to compare with and is announced by its creation.
    function applyMeta(conversationId: string, meta: ConversationMeta): void {
        const before = factsById.get(conversationId);
        const after = factsOf(meta);
        factsById.set(conversationId, after);
        if (!before || !isReady) return;
        const isSeatChanged = JSON.stringify(before.seat) !== JSON.stringify(after.seat);
        if (isSeatChanged) {
            publish({ type: "seat_changed", conversationId, seat: after.seat });
        }
        // A seat change resets the set, so its delta follows `seat_changed` even when the set came out the same.
        if (isSeatChanged || JSON.stringify(before.enabledSkills) !== JSON.stringify(after.enabledSkills)) {
            publish({ type: "skills_changed", conversationId, enabledSkills: after.enabledSkills });
        }
        if (before.isParked !== after.isParked || before.isClosed !== after.isClosed) {
            publish({ type: "status_changed", conversationId, status: statusOf(conversationId, after) });
        }
    }

    const earlyMeta: { conversationId: string; meta: ConversationMeta }[] = [];
    const metaWatch = await watchConversationMeta(host, (change) => {
        if (isReady) applyMeta(change.conversationId, change.meta);
        else earlyMeta.push(change);
    });
    let watch: Awaited<ReturnType<typeof watchInstance>>;
    try {
        watch = await watchInstance(host, onEvent);
        for (const { id, busy } of watch.snapshot.conversations) {
            busyById.set(id, busy);
            const meta = await readConversationMeta(host, id);
            if (meta !== undefined) factsById.set(id, factsOf(meta));
        }
    } catch (error) {
        metaWatch.stop();
        throw error;
    }
    isReady = true;
    for (const event of early.splice(0)) applyEvent(event);
    for (const { conversationId, meta } of earlyMeta.splice(0)) applyMeta(conversationId, meta);

    // Jobs that aren't Done, by short number. Commits that arrive while the store is read are replayed in order.
    const jobsByNumber = new Map<string, { title: string; status: JobStatus }>();
    function applyJobChange(change: JobChange): void {
        switch (change.type) {
            case "job_created":
                jobsByNumber.set(change.job.number, { title: change.job.title, status: change.job.status });
                publish({ type: "job_created", job: change.job });
                return;
            case "job_changed": {
                const known = jobsByNumber.get(change.number);
                if (known && change.fields.title !== undefined) known.title = change.fields.title;
                publish({ type: "job_changed", number: change.number, fields: change.fields });
                return;
            }
            case "worklog_added":
                publish({ type: "job_worklog_added", number: change.number, entry: change.entry });
                return;
            case "status_changed": {
                const known = jobsByNumber.get(change.number);
                if (known) known.status = change.new;
                const { type: _type, ...body } = change;
                publish({ type: "job_status_changed", ...body });
                return;
            }
            case "job_done":
                jobsByNumber.delete(change.number);
                publish({
                    type: "job_done",
                    number: change.number,
                    resolution: change.resolution,
                    ...(change.answer !== undefined && { answer: change.answer }),
                });
                return;
            case "related_changed":
                publish({ type: "job_related_changed", numbers: change.numbers });
                return;
            case "schedule_fire_skipped": {
                const { entry, dueTime, reason, openRun } = change.skip;
                publish({
                    type: "schedule_fire_skipped",
                    entry,
                    dueTime,
                    reason,
                    ...(openRun !== null && { openRun }),
                });
                return;
            }
        }
    }
    const earlyJobChanges: JobChange[] = [];
    let isJobsReady = false;
    const stopJobs = jobStore.onCommit((change) => {
        if (isJobsReady) applyJobChange(change);
        else earlyJobChanges.push(change);
    });
    try {
        for (const status of ["to_do", "in_progress", "blocked"] as const) {
            let cursor: string | undefined;
            do {
                const page = await jobStore.listJobs({ status, ...(cursor !== undefined && { cursor }) });
                for (const job of page.jobs) jobsByNumber.set(job.number, { title: job.title, status: job.status });
                cursor = page.cursor;
            } while (cursor !== undefined);
        }
    } catch (error) {
        stopJobs();
        watch.stop();
        metaWatch.stop();
        throw error;
    }
    isJobsReady = true;
    for (const change of earlyJobChanges.splice(0)) applyJobChange(change);

    const stopAdmission = admission.onChange((snapshot) => publish({ type: "admission_changed", admission: snapshot }));
    const stopConfig = config.onChange(({ section }) => publish({ type: "settings_changed", section }));
    const stopFiles = fileChanges.onChange(({ path, kind }) => publish({ type: "files_changed", path, kind }));
    function accountDelta(view: AccountStatusView): DeltaBody {
        const { name, status, lastError, lastCheck } = view;
        return {
            type: "mail_account_status",
            name,
            status,
            ...(lastError && { lastError: { message: lastError.message, at: lastError.at.toISOString() } }),
            ...(lastCheck && { lastCheck: lastCheck.toISOString() }),
        };
    }
    const stopAccounts = accountStatus?.onChange((view) => {
        if (view.owner === MAIL_OWNER) publish(accountDelta(view));
    });
    let isClosed = false;

    function snapshot(): InstanceSnapshot {
        const state = admission.state();
        return {
            conversations: [...busyById.keys()].map((id) => {
                const facts = factsById.get(id);
                return {
                    id,
                    jobId: facts?.jobId ?? null,
                    isLead: facts?.isLead ?? false,
                    seat: facts?.seat ?? null,
                    enabledSkills: facts?.enabledSkills ?? [],
                    status: conversationStatus(
                        { id, busy: busyById.get(id) ?? false, isParked: facts?.isParked, isClosed: facts?.isClosed },
                        state,
                    ),
                };
            }),
            admission: state,
            workerThreads: { count: state.capacity, inUse: state.active.length },
            jobs: [...jobsByNumber].map(([number, { title, status }]) => ({ number, title, status })),
        };
    }

    return {
        subscribe() {
            if (isClosed) throw new Error("The instance feed is closed; it accepts no new subscriptions.");
            let seq = 0;
            const { subscription, push, end } = createSubscription<InstanceSnapshot, InstanceDelta>(
                snapshot(),
                maxPending,
            );
            // Mirrors the subscription's own buffer so a subscriber it closes as lagging is dropped from the feed
            // at once, not when (if ever) it reads again.
            let undelivered = 0;
            let isReaderWaiting = false;
            const sink = {
                push(delta: InstanceDelta) {
                    push(delta);
                    if (isReaderWaiting) {
                        isReaderWaiting = false;
                        return;
                    }
                    undelivered++;
                    if (undelivered > maxPending) sinks.delete(sink);
                },
                end,
                nextSeq: () => ++seq,
            };
            sinks.add(sink);
            // The mail component starts before any client can connect, so a subscriber is told each account's
            // current status here; the snapshot carries none.
            for (const view of accountStatus?.list(MAIL_OWNER) ?? []) {
                sink.push({ ...accountDelta(view), seq: sink.nextSeq() } as InstanceDelta);
            }
            return {
                ...subscription,
                close() {
                    sinks.delete(sink);
                    subscription.close();
                },
                async next() {
                    if (undelivered > 0) undelivered--;
                    else isReaderWaiting = true;
                    const result = await subscription.next();
                    if ("closed" in result) sinks.delete(sink);
                    return result;
                },
            };
        },
        close() {
            isClosed = true;
            watch.stop();
            metaWatch.stop();
            stopAdmission();
            stopConfig();
            stopFiles();
            stopAccounts?.();
            stopJobs();
            for (const sink of [...sinks]) sink.end("stopped");
            sinks.clear();
        },
    };
}

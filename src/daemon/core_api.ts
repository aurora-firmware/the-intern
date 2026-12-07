/**
 * Builds the parts of the component API (ADR-017 decision 1) that the service context doesn't already hold: jobs,
 * conversations, roles, workspaces and the phase. Each method reads the context when it is called, so the API can be
 * built before startup step 4 binds the host and the job store.
 */
import type { AgentsComponent } from "../agents/agents_component.ts";
import type { CoreApi } from "../core/api/component.ts";
import { settingsResultOnce } from "../host/idempotency.ts";
import { readConversationMeta } from "../host/seating.ts";
import { steerConversation } from "../host/steering.ts";
import type { JobsComponent } from "../jobs/jobs_component.ts";
import { setMailPolicy } from "../jobs/mail_policy.ts";
import { createJob, leadConversationOf } from "../service/job_operations.ts";
import { refusing } from "../service/job_record_operations.ts";
import type { ServiceContext } from "./daemon.ts";

/** The core components the API reaches, which the wiring hands to the daemon. */
export type CoreParts = {
    agents?: Pick<AgentsComponent, "runtime">;
    jobs?: Pick<JobsComponent, "options">;
};

export type CoreApiParts = Pick<CoreApi, "jobs" | "conversations" | "roles" | "workspaces" | "phase">;

export function createCoreApi(ctx: ServiceContext, parts: CoreParts): CoreApiParts {
    const runtime = () => {
        if (parts.agents === undefined) throw new Error("The daemon was started without the agents component");
        return parts.agents.runtime();
    };
    const jobsOptions = () => {
        if (parts.jobs === undefined) throw new Error("The daemon was started without the jobs component");
        return parts.jobs.options;
    };
    return {
        jobs: {
            create: async (request, caller) => createJob(ctx, jobsOptions(), request, caller),
            leadConversation: (jobId) => leadConversationOf(ctx.host, jobId),
            getJob: (ref) => ctx.jobStore.getJob(ref),
            jobByKey: (key) => ctx.jobStore.jobByKey(key),
            listJobs: (filter) => ctx.jobStore.listJobs(filter),
            listHistory: (ref, page) => ctx.jobStore.listHistory(ref, page),
            readAnswerFile: (jobRef, position) => ctx.jobStore.readAnswerFile(jobRef, position),
            latestScheduledRun: (entry) => ctx.jobStore.latestScheduledRun(entry),
            listScheduleRuns: (entry, page) => refusing(ctx.jobStore.listScheduleRuns(entry, page)),
            recordSkip: (skip) => ctx.jobStore.recordSkip(skip),
            readMail: (work) => ctx.jobStore.readMail(work),
            writeMail: (work) => ctx.jobStore.writeMail(work),
            resultOnce: (input, create) => settingsResultOnce(ctx.host, input, create),
            setMailPolicy: (policy) => setMailPolicy(ctx.host, policy),
        },
        conversations: {
            steer: (conversationId, input) => steerConversation(ctx.host, conversationId, input),
            async read(conversationId) {
                const meta = await readConversationMeta(ctx.host, conversationId);
                if (meta === undefined) return undefined;
                return { jobId: meta.jobId, isLead: meta.isLead, role: meta.seat.role };
            },
        },
        roles: {
            exists: (role) => runtime().catalog.get(role) !== undefined,
            seatFor: (role, overrides) => runtime().catalog.seatFor(role, overrides),
            addReferenceSource: (source) => runtime().catalog.addReferenceSource(source),
        },
        workspaces: {
            isRegistered: (path) => runtime().workspaces.isRegistered(path),
            defaultsOf: (role) =>
                runtime()
                    .workspaces.list()
                    .filter((listing) => listing.kind === "role_default" && listing.role === role)
                    .map((listing) => listing.path),
            addReferenceSource: (source) => runtime().workspaces.addReferenceSource(source),
        },
        phase: () => ctx.status.phase(),
    };
}

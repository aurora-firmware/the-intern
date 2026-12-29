/**
 * Builds the parts of the component API (ADR-017 decision 1) that the service context doesn't already hold: jobs,
 * conversations, roles, workspaces and the phase. Each method reads the context when it is called, so the API can be
 * built before startup step 4 binds the host and the job store.
 */
import type { AgentsComponent } from "../agents/agents_component.ts";
import type { CoreApi } from "../core/api/component.ts";
import { latestWayIn } from "../desk/desk_tools_extension.ts";
import { settingsResultOnce } from "../host/idempotency.ts";
import { readConversationMeta } from "../host/seating.ts";
import { steerConversation } from "../host/steering.ts";
import type { JobsComponent } from "../jobs/jobs_component.ts";
import { addTurnEndHook } from "../jobs/turn_end_rule.ts";
import { DEFAULT_LEAD_ROLE } from "../roles/shipped_roles.ts";
import { createJob, leadConversationOf } from "../service/job_operations.ts";
import type { ServiceContext } from "./daemon.ts";

/** The core components the API reaches, which the wiring hands to the daemon. */
export type CoreParts = {
    agents?: Pick<AgentsComponent, "runtime" | "addLeadPromptPart" | "skills">;
    jobs?: Pick<JobsComponent, "options">;
};

export type CoreApiParts = Pick<
    CoreApi,
    "jobs" | "conversations" | "roles" | "agents" | "files" | "workspaces" | "phase"
>;

export function createCoreApi(ctx: ServiceContext, parts: CoreParts): CoreApiParts {
    const agents = () => {
        if (parts.agents === undefined) throw new Error("The daemon was started without the agents component");
        return parts.agents;
    };
    const runtime = () => agents().runtime();
    const fileStore = () => agents().skills.fileStore;
    const jobsOptions = () => {
        if (parts.jobs === undefined) throw new Error("The daemon was started without the jobs component");
        return parts.jobs.options;
    };
    return {
        jobs: {
            create: async (request, caller) => createJob(ctx, jobsOptions(), request, caller),
            leadConversation: (jobId) => leadConversationOf(ctx.host, jobId),
            async startingRole(jobId) {
                const stored = (await ctx.jobStore.leadStartOf(jobId)) as { role?: string } | null;
                return stored?.role ?? DEFAULT_LEAD_ROLE;
            },
            getJob: (ref) => ctx.jobStore.getJob(ref),
            jobByKey: (key) => ctx.jobStore.jobByKey(key),
            listJobs: (filter) => ctx.jobStore.listJobs(filter),
            listHistory: (ref, page) => ctx.jobStore.listHistory(ref, page),
            readAnswerFile: (jobRef, position) => ctx.jobStore.readAnswerFile(jobRef, position),
            transaction: (work) => ctx.jobStore.transaction(work),
            read: (work) => ctx.jobStore.read(work),
            onStatusChange: (hook) => ctx.jobStore.onStatusChange(hook),
            onRead: (hook) => ctx.jobStore.onRead(hook),
            onLeadMark: (hook) => ctx.jobStore.onLeadMark(hook),
            onTurnEnd: (hook) => addTurnEndHook(ctx.jobStore, hook),
            resultOnce: (input, create) => settingsResultOnce(ctx.host, input, create),
        },
        conversations: {
            steer: (conversationId, input) => steerConversation(ctx.host, conversationId, input),
            async read(conversationId) {
                const meta = await readConversationMeta(ctx.host, conversationId);
                if (meta === undefined) return undefined;
                const { role, tools } = meta.seat;
                return { jobId: meta.jobId, isLead: meta.isLead, role, tools };
            },
            latestWayIn: (conversationId) => latestWayIn(ctx.host, conversationId),
        },
        roles: {
            exists: (role) => runtime().catalog.get(role) !== undefined,
            seatFor: (role, overrides) => runtime().catalog.seatFor(role, overrides),
            addReferenceSource: (source) => runtime().catalog.addReferenceSource(source),
        },
        agents: { addLeadPromptPart: (part) => agents().addLeadPromptPart(part) },
        files: {
            read: (path) => fileStore().read(path),
            write: (path, text, options) => fileStore().write(path, text, options),
            remove: (path, options) => fileStore().remove(path, options),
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

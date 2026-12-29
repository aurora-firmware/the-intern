/**
 * The job operations and the in-process start of a job's lead conversation (S-001 REQ-012, S-002 REQ-012, REQ-013).
 * `jobs.create` starts the lead through `startLeadConversation`; no catalogue operation starts one. The job id is the
 * idempotency key: a job has one lead conversation, and a repeated start returns it and submits the first input once,
 * because the input's request id is derived from the job id.
 */
import type { AgentsComponent } from "../agents/agents_component.ts";
import type { ServiceContext } from "../daemon/daemon.ts";
import { submitInput } from "../host/conversation_control.ts";
import type { HarnessHost } from "../host/harness_host.ts";
import { ConversationClosedError, inJobSection, JobDoneError, refuseIfJobDone } from "../host/job_section.ts";
import { createSeatedConversation, type Origin, readConversationMeta, type SeatActor } from "../host/seating.ts";
import { type JobAuthor, type JobOrigin, type JobOriginOnDemand, letterFor } from "../jobs/job_model.ts";
import { type Job, JobNotFoundError, JobRefusedError, type NewJob, OpenScheduledRunError } from "../jobs/job_store.ts";
import type { JobsComponentOptions } from "../jobs/jobs_component.ts";
import { scheduledRunNotice } from "../prompt/role_prompt.ts";
import { RoleRefusedError } from "../roles/role_catalog.ts";
import type { Seat } from "../roles/role_model.ts";
import { DEFAULT_LEAD_ROLE } from "../roles/shipped_roles.ts";
import { type Caller, defineOperation, ServiceError } from "./operations.ts";
import { seatActorFor } from "./seat_operations.ts";

type LeadOrigin = Exclude<Origin, { kind: "invocation" | "front_desk" }>;
type SourceOrigin = Extract<JobOrigin, { kind: "schedule" | "mail_triage" }>;
type Overrides = { model?: string; thinkingLevel?: string; workspace?: string };
type StartLeadResult = { conversationId: string; created: boolean };

const IN_PROCESS_WAY_IN = "in-process";
const OVERRIDE_FIELDS = ["model", "thinkingLevel", "workspace"] as const;
// Only a job source states its origin's details; the details of the other kinds come from the caller.
const ORIGIN_FIELDS: Record<LeadOrigin["kind"], readonly string[]> = {
    request: [],
    schedule: ["entry", "fireTime"],
    mail_triage: ["account"],
    follow_up: [],
};

function asRecord(raw: unknown, name: string): Record<string, unknown> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${name} must be an object`);
    return raw as Record<string, unknown>;
}

function requireString(record: Record<string, unknown>, field: string): string {
    const value = record[field];
    if (typeof value !== "string" || value === "") throw new Error(`${field} must be a non-empty string`);
    return value;
}

function parseOnDemand(raw: unknown): JobOriginOnDemand {
    const record = asRecord(raw, "origin.onDemand");
    const onDemand: JobOriginOnDemand = { wayIn: requireString(record, "wayIn") };
    if (record.observed !== undefined) onDemand.observed = asRecord(record.observed, "origin.onDemand.observed");
    if (record.frontDesk !== undefined) onDemand.frontDesk = requireString(record, "frontDesk");
    return onDemand;
}

function parseOrigin(raw: unknown): SourceOrigin {
    const record = asRecord(raw, "origin");
    const kind = record.kind as LeadOrigin["kind"];
    const fields = ORIGIN_FIELDS[kind];
    if (fields === undefined) throw new Error(`origin.kind must be one of ${Object.keys(ORIGIN_FIELDS).join(", ")}`);
    const origin: Record<string, unknown> = { kind };
    for (const field of fields) origin[field] = requireString(record, field);
    if (kind === "schedule" && record.onDemand !== undefined) origin.onDemand = parseOnDemand(record.onDemand);
    if (kind === "mail_triage" && record.sender !== undefined) origin.sender = requireString(record, "sender");
    return origin as SourceOrigin;
}

function refusalCode(error: RoleRefusedError): "not_found" | "invalid_input" | "conflict" {
    return error.kind === "invalid" ? "invalid_input" : error.kind;
}

/** What a job's lead conversation starts with; the job store keeps the parts the job itself doesn't hold. */
export type LeadStart = {
    jobId: string;
    firstInput: string;
    origin: Origin;
    role?: string;
    overrides: Overrides;
    actor: SeatActor;
};

/** The request id of a lead's first input; repair rule 1 looks for the submission that carries it. */
export const leadStartRequestId = (jobId: string): string => `lead:${jobId}`;

/**
 * Seats the job's lead conversation (S-002 REQ-013). The job id is the idempotency key, so a repeat returns the
 * conversation. The creation is refused with `JobDoneError` when the job is Done. `afterWrite` is awaited after the
 * creation commit.
 */
export async function seatLeadConversation(
    ctx: ServiceContext,
    agents: AgentsComponent,
    input: LeadStart,
    afterWrite?: JobsComponentOptions["afterWrite"],
): Promise<StartLeadResult> {
    const { host } = ctx;
    const { jobId, role, overrides, origin, actor } = input;
    let seat: Seat;
    try {
        seat = agents.runtime().catalog.seatFor(role ?? DEFAULT_LEAD_ROLE, overrides);
    } catch (error) {
        if (error instanceof RoleRefusedError) throw new ServiceError(refusalCode(error), error.message);
        throw error;
    }
    // The Done check and the creation share the job's section, so the job abort can't list the job's conversations
    // between them. `afterWrite` runs after the section is released: a cancel there enters the section itself.
    const result = await inJobSection(host, jobId, async () => {
        await refuseIfJobDone(host, jobId);
        return createSeatedConversation(host, {
            scope: "job.lead",
            key: jobId,
            job: { jobId, isLead: true, origin: origin as LeadOrigin, depth: 0 },
            seat,
            actor,
        });
    });
    await afterWrite?.("lead-created", jobId);
    return result;
}

/**
 * Submits the first input of a job's lead conversation. Every call submits: pi-durable deduplicates the request id, so
 * a repeat repairs a crash before this point. Refused with `ConversationClosedError` when the job is Done. The
 * submission turns pi-durable's scheduling on.
 */
export async function submitLeadFirstInput(
    ctx: ServiceContext,
    conversationId: string,
    input: Pick<LeadStart, "jobId" | "firstInput">,
): Promise<void> {
    await submitInput(ctx.host, conversationId, {
        content: input.firstInput,
        requestId: leadStartRequestId(input.jobId),
        busyMode: "followUp",
    });
}

/** Seats the job's lead conversation and submits its first input (S-002 REQ-013); the two are separate commits. */
export async function startLeadConversation(
    ctx: ServiceContext,
    agents: AgentsComponent,
    input: LeadStart,
    afterWrite?: JobsComponentOptions["afterWrite"],
): Promise<StartLeadResult> {
    const result = await seatLeadConversation(ctx, agents, input, afterWrite);
    await submitLeadFirstInput(ctx, result.conversationId, input);
    return result;
}

/** A start of a schedule entry refused because a job of that entry is still open (S-007 REQ-006). */
export class ScheduledRunBusyError extends ServiceError {
    readonly openRun: string;

    constructor(openRun: string) {
        super("busy", `A job of this schedule entry is still open: ${openRun}.`);
        this.name = "ScheduledRunBusyError";
        this.openRun = openRun;
    }
}

export type JobView = Job & { leadConversation?: string };

export type CreateJobRequest = {
    text: string;
    title?: string;
    statedBy?: string;
    idempotencyKey?: string;
    role?: string;
    model?: string;
    thinkingLevel?: string;
    workspace?: string;
    origin?: unknown;
    // Set by an agent's create job call to relate the follow-up to the job it came from; never read from jobs.create input.
    related?: boolean;
    // Set only by Email's in-process intake: the email the job comes from. Never read from jobs.create input.
    email?: { account: string; savedId: string };
    // Set only in-process: a component's write in the new job's insert transaction. Never read from jobs.create input.
    writeOnCreate?: NewJob["writeOnCreate"];
    // Set only by Email's in-process intake: the job a `related` email's job relates to. Never read from jobs.create input.
    relatedTo?: string;
};

export const MAX_KEY_LENGTH = 200;
const CREATE_STRING_FIELDS = [
    "title",
    "statedBy",
    "idempotencyKey",
    "role",
    "model",
    "thinkingLevel",
    "workspace",
] as const;

function parseCreateJob(raw: unknown): CreateJobRequest {
    const record = asRecord(raw, "input");
    const request: CreateJobRequest = { text: requireString(record, "text") };
    for (const field of CREATE_STRING_FIELDS) {
        if (record[field] !== undefined) request[field] = requireString(record, field);
    }
    if (record.origin !== undefined) request.origin = record.origin;
    return request;
}

function sourceOrigin(raw: unknown, source: string): SourceOrigin {
    const mustName = `Job source ${source} must name a schedule origin or a mail triage origin`;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
        throw new ServiceError("invalid_input", mustName);
    const kind = (raw as { kind?: unknown }).kind;
    if (kind !== "schedule" && kind !== "mail_triage") throw new ServiceError("invalid_input", mustName);
    try {
        return parseOrigin(raw);
    } catch (error) {
        throw new ServiceError("invalid_input", `Invalid origin: ${error instanceof Error ? error.message : error}`);
    }
}

type CallerFacts = { origin: JobOrigin; author: JobAuthor; actor: SeatActor; relatedTo?: string };

// The job's origin and the lead's seat actor come from the caller; only a job source names an origin of its own.
async function describeCaller(host: HarnessHost, request: CreateJobRequest, caller: Caller): Promise<CallerFacts> {
    const { actor } = caller;
    if (actor.kind === "job_source") {
        return {
            origin: sourceOrigin(request.origin, actor.source),
            author: { kind: "daemon" },
            actor: seatActorFor(caller),
        };
    }
    if (request.origin !== undefined) {
        throw new ServiceError("invalid_input", `A ${actor.kind} call cannot name an origin; it comes from the caller`);
    }
    if (actor.kind === "team_member") {
        const wayIn = actor.wayIn ?? IN_PROCESS_WAY_IN;
        const origin: JobOrigin = { kind: "request", wayIn, ...(actor.observed && { observed: actor.observed }) };
        return { origin, author: { kind: "team_member", wayIn }, actor: seatActorFor(caller) };
    }
    const meta = await readConversationMeta(host, actor.conversationId);
    if (meta === undefined) {
        throw new ServiceError("not_found", `There is no conversation ${actor.conversationId} to follow up`);
    }
    if (actor.kind === "front_desk") {
        // The front desk answers a team member's input, so the job is a request over that input's way in.
        return {
            origin: { kind: "request", wayIn: actor.wayIn, frontDesk: actor.conversationId },
            author: { kind: "agent", conversationId: actor.conversationId, role: meta.seat.role },
            actor: seatActorFor(caller, meta.seat.role),
        };
    }
    if (meta.jobId === null) {
        throw new ServiceError("invalid_input", `Conversation ${actor.conversationId} has no job to follow up`);
    }
    return {
        origin: { kind: "follow_up", jobId: meta.jobId, conversationId: actor.conversationId },
        author: { kind: "agent", conversationId: actor.conversationId, role: meta.seat.role },
        actor: seatActorFor(caller, meta.seat.role),
        ...(request.related === true && { relatedTo: meta.jobId }),
    };
}

function storeRefusal(error: unknown): unknown {
    if (error instanceof JobRefusedError) return new ServiceError(error.code, error.message);
    if (error instanceof JobNotFoundError) return new ServiceError("not_found", error.message);
    if (error instanceof OpenScheduledRunError) return new ScheduledRunBusyError(error.openRun);
    return error;
}

/** The lead conversation of a job: the one whose `intern.conversation` document names the job with `isLead`. */
export async function leadConversationOf(host: HarnessHost, jobId: string): Promise<string | undefined> {
    for (const { id } of await host.listConversations()) {
        const meta = await readConversationMeta(host, id);
        if (meta?.jobId === jobId && meta.isLead) return id;
    }
    return undefined;
}

function leadOrigin(origin: JobOrigin): Origin {
    if (origin.kind === "request") return { kind: "request", wayIn: origin.wayIn };
    if (origin.kind === "follow_up") return { kind: "follow_up", conversationId: origin.conversationId };
    if (origin.kind === "mail_triage") {
        const { account, sender } = origin;
        return { kind: "mail_triage", account, ...(sender !== undefined && { sender }) };
    }
    return { kind: "schedule", entry: origin.entry, fireTime: origin.fireTime };
}

type StoredLeadStart = { role?: string; overrides: Overrides; actor: SeatActor };

/** Builds the lead's start from the job and what `createJob` stored with it. Repair uses it too. */
export async function leadStartFor(ctx: ServiceContext, job: Job): Promise<LeadStart> {
    const stored = (await ctx.jobStore.leadStartOf(job.id)) as StoredLeadStart;
    const { origin } = job.request;
    const notice = origin.kind === "schedule" ? `\n\n${scheduledRunNotice(origin.entry)}` : "";
    return {
        jobId: job.id,
        firstInput: `${job.number}\n\n${job.request.text}${notice}`,
        origin: leadOrigin(job.request.origin),
        ...(stored.role !== undefined && { role: stored.role }),
        overrides: stored.overrides,
        actor: stored.actor,
    };
}

/** The justification of the cancel that follows a lead start the role catalogue refused (S-004 REQ-007). */
export const leadRefusedJustification = (error: ServiceError): string =>
    `The lead could not be started: ${error.message}`;

function viewOf(job: Job, leadConversation: string | undefined): JobView {
    return leadConversation === undefined ? job : { ...job, leadConversation };
}

// Everything that can be refused is refused here, before the first write.
function checkBeforeWrite(
    options: JobsComponentOptions,
    request: CreateJobRequest,
    origin: JobOrigin,
): { letter: NonNullable<ReturnType<typeof letterFor>>; overrides: Overrides } {
    const letter = letterFor(origin);
    if (letter === undefined) {
        throw new ServiceError(
            "invalid_input",
            "A job needs a way in with a letter: command line, web interface or email",
        );
    }
    // A job source's key carries a prefix its caller already checked against MAX_KEY_LENGTH.
    const isJobSource = origin.kind === "schedule" || origin.kind === "mail_triage";
    if (!isJobSource && request.idempotencyKey !== undefined && request.idempotencyKey.length > MAX_KEY_LENGTH) {
        throw new ServiceError("invalid_input", `idempotencyKey must have 1 to ${MAX_KEY_LENGTH} characters`);
    }
    const overrides: Overrides = {};
    for (const field of OVERRIDE_FIELDS) {
        if (request[field] !== undefined) overrides[field] = request[field];
    }
    if (origin.kind === "follow_up" && Object.keys(overrides).length > 0) {
        throw new ServiceError("invalid_input", "A follow-up cannot name a model, thinking level or workspace");
    }
    try {
        options.agents.runtime().catalog.seatFor(request.role ?? DEFAULT_LEAD_ROLE, overrides);
    } catch (error) {
        // S-004 REQ-007: an unknown role or an unresolvable override is invalid input, whatever the catalog calls it.
        if (error instanceof RoleRefusedError) throw new ServiceError("invalid_input", error.message);
        throw error;
    }
    return { letter, overrides };
}

function idempotencyScopeOf(request: CreateJobRequest, origin: JobOrigin): NonNullable<NewJob["idempotencyScope"]> {
    if (request.email !== undefined) return "mail.intake";
    if (origin.kind !== "schedule") return "jobs.create";
    return origin.onDemand ? "schedules.run" : "schedule.fire";
}

/**
 * Creates a job and starts its lead (S-004 REQ-002, REQ-003, REQ-007). The role and overrides are checked before any
 * write, so a refused call leaves no job and uses no number. A lead that cannot start after the write cancels the job.
 */
export async function createJob(
    ctx: ServiceContext,
    options: JobsComponentOptions,
    request: CreateJobRequest,
    caller: Caller,
): Promise<JobView> {
    const { host, jobStore } = ctx;
    const { origin, author, actor, relatedTo } = await describeCaller(host, request, caller);
    const { letter, overrides } = checkBeforeWrite(options, request, origin);
    const leadStart: StoredLeadStart = { ...(request.role !== undefined && { role: request.role }), overrides, actor };
    let inserted: { job: Job; created: boolean };
    try {
        inserted = await jobStore.insertJob({
            letter,
            requestText: request.text,
            origin,
            ...(origin.kind === "schedule" && { schedule: { entry: origin.entry, firedAt: origin.fireTime } }),
            ...(request.title !== undefined && { title: request.title }),
            ...(request.statedBy !== undefined && { statedBy: request.statedBy }),
            ...(request.idempotencyKey !== undefined && {
                idempotencyKey: request.idempotencyKey,
                idempotencyScope: idempotencyScopeOf(request, origin),
            }),
            ...(request.email !== undefined && { email: request.email }),
            ...(request.writeOnCreate !== undefined && { writeOnCreate: request.writeOnCreate }),
            ...((relatedTo ?? request.relatedTo) !== undefined && {
                relatedTo: (relatedTo ?? request.relatedTo) as string,
                author,
            }),
            leadStart,
        });
    } catch (error) {
        throw storeRefusal(error);
    }
    const { job, created } = inserted;
    // A repeat of a Done job returns it unchanged; a repeat of a live one finishes a creation cut short in-process.
    if (job.status === "done") return viewOf(job, await leadConversationOf(host, job.id));
    if (created) await options.afterWrite?.("job-created", job.id);
    try {
        const { conversationId } = await startLeadConversation(
            ctx,
            options.agents,
            await leadStartFor(ctx, job),
            options.afterWrite,
        );
        return viewOf(await jobStore.getJob(job.id), conversationId);
    } catch (error) {
        // A start refused because the job is already Done must not cancel it again (S-004 REQ-007).
        if (error instanceof JobDoneError || error instanceof ConversationClosedError) {
            return viewOf(await jobStore.getJob(job.id), await leadConversationOf(host, job.id));
        }
        if (!(error instanceof ServiceError)) throw error;
        const justification = leadRefusedJustification(error);
        try {
            return await jobStore.applyAction(job.id, "cancel", { justification }, { kind: "daemon" });
        } catch (cancelError) {
            throw storeRefusal(cancelError);
        }
    }
}

export function createJobOperation(options: JobsComponentOptions) {
    return defineOperation<ServiceContext, CreateJobRequest, JobView>({
        name: "jobs.create",
        kind: "control",
        parse: parseCreateJob,
        run: (ctx, request, caller) => createJob(ctx, options, request, caller),
    });
}

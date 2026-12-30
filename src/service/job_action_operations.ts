/**
 * The operations that act on a job (S-004 REQ-005 to REQ-007): resume a Blocked job, and complete or cancel one. There
 * is no block operation for team members. A refusal of the job store is a service refusal of the same code.
 */
import type { ServiceContext } from "../daemon/daemon.ts";
import { ConversationClosedError } from "../host/job_section.ts";
import { type SteerInput, steerConversation } from "../host/steering.ts";
import { cancelJob, completeJob, releaseJob, resumeJob } from "../jobs/job_actions.ts";
import { JobChangeRefusedError } from "../jobs/job_hooks.ts";
import { blockResumeCount, type JobAuthor, resumeRefusal, resumeRequestId } from "../jobs/job_model.ts";
import type { Job } from "../jobs/job_store.ts";
import type { JobsComponentOptions } from "../jobs/jobs_component.ts";
import { leadConversationOf } from "./job_operations.ts";
import {
    allEntries,
    asRecord,
    authorOf,
    refuseFrontDesk,
    refusing,
    requireString,
    STORE_PAGE_SIZE,
} from "./job_record_operations.ts";
import { defineOperation, type Operation, ServiceError } from "./operations.ts";

/** What the lead receives when a team member resumes the job without text. */
export const RESUMED_NOTE = "A team member resumed the job.";

type ResumeInput = { job: string; text?: string; mailAccount?: string };
type FinishInput = { job: string; justification: string };
type CompleteInput = FinishInput & { answer?: string };

// The steer's actor is the author, who is a team member or an agent: authorOf refuses a job source.
function actorOfAuthor(author: JobAuthor) {
    if (author.kind === "team_member") return { kind: "team_member", wayIn: author.wayIn } as const;
    if (author.kind === "agent") return author;
    throw new Error("A daemon author does not resume a job");
}

function parseResume(raw: unknown): ResumeInput {
    const record = asRecord(raw);
    const input: ResumeInput = { job: requireString(record, "job") };
    if (record.text !== undefined) input.text = requireString(record, "text");
    if (record.mailAccount !== undefined) input.mailAccount = requireString(record, "mailAccount");
    return input;
}

function parseFinish(raw: unknown): FinishInput {
    const record = asRecord(raw);
    return { job: requireString(record, "job"), justification: requireString(record, "justification") };
}

function parseComplete(raw: unknown): CompleteInput {
    const input: CompleteInput = parseFinish(raw);
    const record = asRecord(raw);
    // An empty text is a string: the status-change hooks decide what a blank answer means.
    if (record.answer !== undefined) {
        if (typeof record.answer !== "string") throw new Error("answer must be a string");
        input.answer = record.answer;
    }
    return input;
}

// A cancel or complete that lands after the resume read the job Blocked closes the lead, and the steer finds it so.
async function steerRefusingClosed(ctx: ServiceContext, leadId: string, input: SteerInput): Promise<void> {
    try {
        await steerConversation(ctx.host, leadId, input);
    } catch (error) {
        if (error instanceof ConversationClosedError) throw new ServiceError("conflict", error.message);
        throw error;
    }
}

// A hook's refusal of the change is the caller's: `invalid_input` unless the hook said `conflict`.
async function refusingHook<T>(action: Promise<T>): Promise<T> {
    try {
        return await refusing(action);
    } catch (error) {
        if (error instanceof JobChangeRefusedError) throw new ServiceError(error.code, error.message);
        throw error;
    }
}

export function jobActionOperations(options: JobsComponentOptions) {
    const resume = defineOperation<ServiceContext, ResumeInput, Job>({
        name: "jobs.resume",
        kind: "control",
        parse: parseResume,
        async run(ctx, input, caller) {
            await refuseFrontDesk(ctx.host, input.job);
            const author = await authorOf(caller, ctx.host);
            const job = await refusing(ctx.jobStore.getJob(input.job));
            if (job.status !== "blocked") {
                throw new ServiceError("conflict", `Job ${job.number} is not Blocked, so it cannot resume`);
            }
            const refusal = resumeRefusal({
                status: job.status,
                ...(job.hold !== undefined && { hold: job.hold }),
                ...(input.mailAccount !== undefined && { mailAccount: input.mailAccount }),
                ...(input.text !== undefined && { text: input.text }),
            });
            if (refusal !== undefined) throw new ServiceError(refusal.code, refusal.reason);
            // Release first, input after: a held lead takes no input, and a hook may refuse the account.
            if (job.hold !== undefined && input.mailAccount !== undefined) {
                const released = await refusingHook(releaseJob({ ctx, options }, job.id, input.mailAccount, author));
                if (job.hold.then !== "resume") {
                    // A job the hold kept from its rerun resumes now when its model has no pi agent error.
                    await ctx.modelErrors.rerun();
                    return ctx.jobStore.getJob(released.id);
                }
            }
            const leadId = await leadConversationOf(ctx.host, job.id);
            if (leadId !== undefined) {
                const history = await allEntries((cursor) =>
                    ctx.jobStore.listHistory(job.id, { limit: STORE_PAGE_SIZE, ...(cursor && { cursor }) }),
                );
                // The text reaches the parked lead before the job is written, so a crash in between leaves a
                // Blocked job whose lead has the answer, which the recovery of rule 3 resumes.
                await steerRefusingClosed(ctx, leadId, {
                    content: input.text ?? RESUMED_NOTE,
                    mode: "followUp",
                    actor: actorOfAuthor(author),
                    requestId: resumeRequestId(job.id, blockResumeCount(history)),
                });
            }
            return refusing(resumeJob({ ctx, options }, job.id, author));
        },
    });
    const complete = defineOperation<ServiceContext, CompleteInput, Job>({
        name: "jobs.complete",
        kind: "control",
        parse: parseComplete,
        async run(ctx, input, caller) {
            await refuseFrontDesk(ctx.host, input.job);
            const author = await authorOf(caller, ctx.host);
            return refusing(
                completeJob(
                    { ctx, options },
                    input.job,
                    input.justification,
                    author,
                    undefined,
                    input.answer === undefined ? undefined : { text: input.answer },
                ),
            );
        },
    });
    const cancel = defineOperation<ServiceContext, FinishInput, Job>({
        name: "jobs.cancel",
        kind: "control",
        parse: parseFinish,
        async run(ctx, input, caller) {
            await refuseFrontDesk(ctx.host, input.job);
            const author = await authorOf(caller, ctx.host);
            return refusing(cancelJob({ ctx, options }, input.job, input.justification, author));
        },
    });
    // biome-ignore lint/suspicious/noExplicitAny: heterogeneous operations cannot share a narrower type
    const operations: Operation<ServiceContext, any, any>[] = [resume, complete, cancel];
    return operations;
}

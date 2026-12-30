/**
 * The job tools extension (S-004 Interfaces, job tools): the tools an agent uses to read and change the job of its own
 * conversation, to create a follow-up job and to relate two jobs. It is built before the host opens, like the
 * coordination extension, so it takes the host, the job store, the create function and the job actions as functions
 * that are bound once startup has reached them.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
    defineExtension,
    defineTool,
    type Extension,
    LiveDoc,
    type ToolExecutionApi,
    type ToolExecutionResult,
    type ToolPark,
} from "@earendil-works/pi-durable";
import { type Static, Type } from "typebox";
import { countCallsOfRound } from "../coordination/coordination_extension.ts";
import type { HarnessHost } from "../host/harness_host.ts";
import { ConversationClosedError, isConversationClosed } from "../host/job_section.ts";
import { readConversationMeta } from "../host/seating.ts";
import type { CreateJobRequest, JobView } from "../service/job_operations.ts";
import { readJob, refuseFrontDesk } from "../service/job_record_operations.ts";
import { type Caller, ServiceError } from "../service/operations.ts";
import { blockJob, completeJob, type JobActionDeps } from "./job_actions.ts";
import { JobChangeRefusedError } from "./job_hooks.ts";
import { EDITABLE_FIELDS, type JobAuthor } from "./job_model.ts";
import { JobNotFoundError, JobRefusedError, type JobStore } from "./job_store.ts";

export const JOB_TOOLS_EXTENSION_NAME = "intern.jobs";

const ANSWER_CHUNK_BYTES = 1024 * 1024;

export type JobToolsOptions = {
    host(): HarnessHost;
    jobStore(): JobStore;
    createJob(request: CreateJobRequest, caller: Caller): Promise<JobView>;
    actions(): JobActionDeps;
};

/** The job of a tool's conversation and the author its writes carry. */
type ToolSeat = {
    jobId: string;
    conversationId: string;
    isLead: boolean;
    author: Extract<JobAuthor, { kind: "agent" }>;
};

const textResult = (text: string, isError = false): ToolExecutionResult => ({
    output: [{ type: "text", text }],
    ...(isError && { isError }),
});

const jsonResult = (value: unknown): ToolExecutionResult => textResult(JSON.stringify(value, null, 2));

// A conversation with no job has nothing for a job tool to act on (S-001 REQ-021).
class NoJobError extends Error {
    constructor(conversationId: string) {
        super(`Conversation ${conversationId} has no job.`);
        this.name = "NoJobError";
    }
}

async function seatOf(options: JobToolsOptions, api: ToolExecutionApi): Promise<ToolSeat> {
    const conversationId = String(api.conversationId);
    const meta = await readConversationMeta(options.host(), conversationId);
    if (meta === undefined) throw new Error(`Conversation ${conversationId} is not a seated conversation`);
    if (meta.jobId === null) throw new NoJobError(conversationId);
    return {
        jobId: meta.jobId,
        conversationId,
        isLead: meta.isLead,
        author: { kind: "agent", conversationId, role: meta.seat.role },
    };
}

// A refused call is an error result for the agent and its run goes on; anything else is a real failure.
async function refusable(tool: string, action: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> {
    try {
        return await action();
    } catch (error) {
        if (
            error instanceof JobRefusedError ||
            error instanceof JobNotFoundError ||
            error instanceof ServiceError ||
            error instanceof JobChangeRefusedError ||
            error instanceof AnswerRefusal
        ) {
            return textResult(`${tool} was refused: ${error.message}`, true);
        }
        throw error;
    }
}

// An answer or an attached file that can't be kept is an error result for the agent and the job stays In progress.
class AnswerRefusal extends Error {
    constructor(message: string) {
        super(message);
        this.name = "AnswerRefusal";
    }
}

const isRegularFile = async (file: string): Promise<boolean> => (await stat(file)).isFile();

// Only a failure of the read is the file's; a failure of the store is a real failure and is thrown as it is.
async function streamAnswerFile(store: JobStore, jobId: string, file: string, staged: string[]): Promise<void> {
    const fail = (reason: string) => new AnswerRefusal(`The file ${file} ${reason}; the job stays In progress.`);
    if (!(await isRegularFile(file).catch(() => false))) throw fail("is not a regular file you can read");
    const id = await store.stageAnswerFile(jobId, file);
    staged.push(id);
    const stream = createReadStream(file, { highWaterMark: ANSWER_CHUNK_BYTES });
    const chunks = stream[Symbol.asyncIterator]();
    try {
        for (;;) {
            const next = await chunks.next().catch(() => {
                throw fail("can't be read");
            });
            if (next.done === true) return;
            await store.appendAnswerChunk(id, next.value as Uint8Array);
        }
    } finally {
        // A failed store write leaves the stream paused; the manual iterator never closes the file on its own.
        stream.destroy();
    }
}

/** Keeps a copy of each file of the answer, in order, and returns the staged ids. A refusal leaves no staged row. */
async function stageAnswerFiles(
    options: JobToolsOptions,
    jobId: string,
    workspace: string | undefined,
    paths: string[],
) {
    const store = options.jobStore();
    const staged: string[] = [];
    try {
        for (const path of paths) {
            if (!isAbsolute(path) && workspace === undefined) {
                throw new AnswerRefusal(`The file ${path} can't be resolved: the conversation has no workspace.`);
            }
            const file = isAbsolute(path) ? path : resolve(workspace as string, path);
            await streamAnswerFile(store, jobId, file, staged);
        }
    } catch (error) {
        await store.removeStagedAnswerFiles(staged).catch((removeError: unknown) => {
            options.actions().ctx.logger.error("could not remove the staged answer files", {
                jobId,
                cause: removeError instanceof Error ? removeError.message : String(removeError),
            });
        });
        throw error;
    }
    return staged;
}

const readJobTool = (options: JobToolsOptions) =>
    defineTool({
        name: "read_job",
        description: "Read a job with its worklog and history, or the job of this conversation if none is named.",
        parameters: Type.Object({
            job: Type.Optional(Type.String({ description: "The job, by ID or short number such as S-14." })),
        }),
        async execute(args, api) {
            const { jobId } = await seatOf(options, api);
            return refusable("read_job", async () =>
                jsonResult(await readJob(options.actions().ctx, args.job ?? jobId)),
            );
        },
    });

// It only reads, so a replayed call is safe to run again (pi-durable knowledge: read-only tools may be replay-safe).
const readScheduleRunsTool = (options: JobToolsOptions) =>
    defineTool({
        name: "read_schedule_runs",
        description:
            "Read the history of a schedule entry, newest first: the jobs it started and the due times it skipped. " +
            "A page ends with a cursor when more follow; pass it back to read the next page.",
        parameters: Type.Object({
            name: Type.String({ description: "The name of the schedule entry." }),
            limit: Type.Optional(Type.Number({ description: "The most items to return." })),
            cursor: Type.Optional(Type.String({ description: "The cursor of the previous page." })),
        }),
        replay: "safe",
        async execute(args, api) {
            const caller: Caller = { actor: { kind: "agent", conversationId: String(api.conversationId) } };
            return refusable("read_schedule_runs", async () =>
                jsonResult(await options.actions().ctx.catalogue.invoke("schedules.runs", args, caller)),
            );
        },
    });

const updateJobParameters = Type.Object({
    title: Type.Optional(Type.String({ description: "The new title." })),
    description: Type.Optional(Type.String({ description: "The new description: goal, needs, plan and analysis." })),
    definitionOfDone: Type.Optional(Type.String({ description: "The new definition of done." })),
});

const updateJobTool = (options: JobToolsOptions) =>
    defineTool({
        name: "update_job",
        description: "Change the title, the description or the definition of done of the job of this conversation.",
        parameters: updateJobParameters,
        async execute(args: Static<typeof updateJobParameters>, api) {
            const { jobId, author } = await seatOf(options, api);
            const fields = Object.fromEntries(
                EDITABLE_FIELDS.flatMap((name) => (name in args ? [[name, args[name]]] : [])),
            );
            if (Object.keys(fields).length === 0) {
                return textResult(`update_job was refused: name at least one of ${EDITABLE_FIELDS.join(", ")}.`, true);
            }
            return refusable("update_job", async () =>
                jsonResult(await options.jobStore().updateFields(jobId, fields, author)),
            );
        },
    });

const addWorklogTool = (options: JobToolsOptions) =>
    defineTool({
        name: "add_worklog",
        description: "Add a note to the worklog of the job of this conversation: what you tried, did or left.",
        parameters: Type.Object({ text: Type.String({ description: "The worklog entry." }) }),
        async execute(args, api) {
            const { jobId, author } = await seatOf(options, api);
            return refusable("add_worklog", async () =>
                jsonResult(await options.jobStore().addWorklog(jobId, args.text, author)),
            );
        },
    });

const createJobTool = (options: JobToolsOptions) =>
    defineTool({
        name: "create_job",
        description:
            "Create a follow-up job. Set related to true to relate it to the job of this conversation; without it " +
            "the two jobs are not related. Repeating the same call returns the same job.",
        parameters: Type.Object({
            text: Type.String({ description: "The request of the new job." }),
            title: Type.Optional(Type.String({ description: "A title for the new job." })),
            role: Type.Optional(
                Type.String({ description: "The role of the new job's lead, instead of the default." }),
            ),
            related: Type.Optional(
                Type.Boolean({ description: "True to relate the new job to the job of this conversation." }),
            ),
        }),
        async execute(args, api) {
            const { conversationId } = await seatOf(options, api);
            const request: CreateJobRequest = {
                ...args,
                idempotencyKey: `create_job:${conversationId}:${api.callId}`,
            };
            const caller: Caller = { actor: { kind: "agent", conversationId } };
            return refusable("create_job", async () => jsonResult(await options.createJob(request, caller)));
        },
    });

const relateJobsTool = (options: JobToolsOptions) =>
    defineTool({
        name: "relate_jobs",
        description: "Relate the job of this conversation and another job, or unrelate them.",
        parameters: Type.Object({
            job: Type.String({ description: "The other job, by ID or short number such as E-14." }),
            unrelate: Type.Optional(Type.Boolean({ description: "True to remove the link instead of adding it." })),
        }),
        async execute(args, api) {
            const { jobId, author } = await seatOf(options, api);
            const store = options.jobStore();
            return refusable("relate_jobs", async () => {
                await refuseFrontDesk(options.host(), args.job);
                const change = args.unrelate === true ? store.unrelate : store.relate;
                const { a, b } = await change.call(store, jobId, args.job, author);
                return textResult(
                    `${a.number} and ${b.number} are ${args.unrelate === true ? "no longer " : ""}related.`,
                );
            });
        },
    });

// Only a job's lead blocks or completes it (S-004 REQ-013); a refused specialist's run goes on.
const leadOnly = (tool: string, verb: string) =>
    textResult(`${tool} was refused: only the job's lead can ${verb} the job.`, true);

const blockJobTool = (options: JobToolsOptions) =>
    defineTool({
        name: "block_job",
        description:
            "Block the job of this conversation with the reason you need an answer, and end your run until one " +
            "arrives. Only the job's lead can use it, and it must be the only tool call of its turn. It is refused " +
            "while an agent you invoked still runs. Give a mailText, the email's text, when the question is mailed.",
        parameters: Type.Object({
            reason: Type.String({ description: "What you need answered, and why." }),
            mailText: Type.Optional(Type.String({ description: "The text of the email that asks the question." })),
        }),
        async execute(args, api, context) {
            const { jobId, isLead, author } = await seatOf(options, api);
            if (!isLead) return leadOnly("block_job", "block");
            if ((await countCallsOfRound(api, context as never)) > 1) {
                return textResult("block_job was refused: it must be the only tool call of its turn.", true);
            }
            const result = await refusable("block_job", async () => {
                await blockJob(options.actions(), jobId, args.reason, author, args.mailText);
                return textResult(`The job is blocked: ${args.reason}`);
            });
            return result.isError === true ? result : { ...result, control: { terminate: true } };
        },
    });

const completeJobTool = (options: JobToolsOptions) =>
    defineTool({
        name: "complete_job",
        description:
            "Complete the job of this conversation, with the justification that its definition of done is met. " +
            "Only the job's lead can use it, the job needs a definition of done, and it must be the only tool call of " +
            "its turn. Your run ends at this call. Every job needs an answer, written for the person who asked: " +
            "the result they will read, not the reasons you give in the justification. You may attach files.",
        parameters: Type.Object({
            justification: Type.String({ description: "Why the definition of done is met." }),
            answer: Type.String({ description: "The answer, written for the person who asked." }),
            files: Type.Optional(
                Type.Array(Type.String(), {
                    description:
                        "Paths of files to keep with the answer; a relative path is relative to your workspace.",
                }),
            ),
        }),
        async execute(args, api, context) {
            const { jobId, conversationId, isLead, author } = await seatOf(options, api);
            if (!isLead) return leadOnly("complete_job", "complete");
            // pi-durable ends a run only when every call of the model turn asks, so the model turn is read from the
            // live state, not from the newest entries, which `countCallsOfRound` scans only in part.
            const live = await api.snapshot(LiveDoc, api.conversationId, context as never);
            if (live?.tools?.length !== 1) {
                return textResult("complete_job was refused: it must be the only tool call of its turn.", true);
            }
            const result = await refusable("complete_job", async () => {
                const { justification, answer, files } = args;
                if (typeof answer !== "string" || answer.trim() === "") {
                    throw new AnswerRefusal(
                        "Give the answer, written for the person who asked; the job stays In progress.",
                    );
                }
                const stagedFiles = await stageAnswerFiles(options, jobId, api.env?.cwd, files ?? []);
                const done = await completeJob(options.actions(), jobId, justification, author, conversationId, {
                    text: answer,
                    stagedFiles,
                });
                if (done.status === "blocked") return textResult(`${done.number} is blocked: ${done.blockedReason}`);
                return textResult(`${done.number} is Done.`);
            });
            return result.isError === true ? result : { ...result, control: { terminate: true } };
        },
    });

const markRequestTool = (options: JobToolsOptions) =>
    defineTool({
        name: "mark_request",
        description:
            "Set or clear the request mark of the job of this conversation: whether its email asks The Intern for " +
            "something. Only the lead of a job that came by email can use it.",
        parameters: Type.Object({
            marked: Type.Boolean({ description: "True when the email asks for something, false when it does not." }),
        }),
        async execute(args, api) {
            const { jobId, isLead, author } = await seatOf(options, api);
            if (!isLead) return leadOnly("mark_request", "mark the request of");
            return refusable("mark_request", async () => {
                const store = options.jobStore();
                const current = await store.getJob(jobId);
                if (current.mailAccount === undefined) {
                    return textResult("mark_request was refused: the job did not come by email.", true);
                }
                const reason = await store.leadMarkRefusal(current, { mark: "request", marked: args.marked });
                if (reason !== undefined) return textResult(`mark_request was refused: ${reason}`, true);
                const job = await store.setRequestMark(jobId, args.marked, author);
                return textResult(`The request mark of ${job.number} is ${job.requestMark}.`);
            });
        },
    });

const setCategoryTool = (options: JobToolsOptions) =>
    defineTool({
        name: "set_category",
        description:
            "Record the category of the email of the job of this conversation, by the name its mail account gives " +
            "the category, or clear it by leaving the category out. Only the lead of a job that came by email can " +
            "use it.",
        parameters: Type.Object({
            category: Type.Optional(
                Type.Union([Type.String(), Type.Null()], {
                    description: "The category's name as the account lists it; leave it out when no category fits.",
                }),
            ),
        }),
        async execute(args, api) {
            const { jobId, isLead, author } = await seatOf(options, api);
            if (!isLead) return leadOnly("set_category", "set the category of");
            return refusable("set_category", async () => {
                const store = options.jobStore();
                const current = await store.getJob(jobId);
                if (current.mailAccount === undefined) {
                    return textResult("set_category was refused: the job did not come by email.", true);
                }
                const category = args.category ?? null;
                const reason = await store.leadMarkRefusal(current, { mark: "category", category });
                if (reason !== undefined) return textResult(`set_category was refused: ${reason}`, true);
                const job = await store.setMailCategory(jobId, category, author);
                return textResult(
                    job.mailCategory === undefined
                        ? `${job.number} has no category.`
                        : `The category of ${job.number} is ${job.mailCategory}.`,
                );
            });
        },
    });

// A job tool called in a conversation with no job is an error result for the agent and its run goes on.
function refusingWithoutJob<
    T extends { name: string; execute: (...args: never[]) => Promise<ToolExecutionResult | ToolPark> },
>(tool: T): T {
    const execute = async (...args: never[]): Promise<ToolExecutionResult | ToolPark> => {
        try {
            return await tool.execute(...args);
        } catch (error) {
            if (error instanceof NoJobError) return textResult(`${tool.name} was refused: ${error.message}`, true);
            throw error;
        }
    };
    return { ...tool, execute };
}

// A job tool called from a closed conversation (S-001 REQ-026) is an error result before it acts, and changes no job.
function refusingWhenClosed(options: JobToolsOptions) {
    return <T extends { name: string; execute: (...args: never[]) => Promise<ToolExecutionResult | ToolPark> }>(
        tool: T,
    ): T => {
        const execute = async (...args: never[]): Promise<ToolExecutionResult | ToolPark> => {
            const conversationId = String((args[1] as ToolExecutionApi).conversationId);
            if (await isConversationClosed(options.host(), conversationId)) {
                const { message } = new ConversationClosedError(conversationId);
                return textResult(`${tool.name} was refused: ${message}`, true);
            }
            return tool.execute(...args);
        };
        return { ...tool, execute };
    };
}

export function createJobToolsExtension(options: JobToolsOptions): Extension {
    return defineExtension({
        name: JOB_TOOLS_EXTENSION_NAME,
        tools: [
            readJobTool(options),
            updateJobTool(options),
            addWorklogTool(options),
            createJobTool(options),
            relateJobsTool(options),
            blockJobTool(options),
            completeJobTool(options),
            markRequestTool(options),
            setCategoryTool(options),
            readScheduleRunsTool(options),
        ]
            .map(refusingWithoutJob)
            .map(refusingWhenClosed(options)),
    });
}

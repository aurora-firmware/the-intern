// Pure core of the job model (S-004): the decisions the store, the operations, the tools and the turn-end rule
// share. It imports neither pi-durable nor any I/O.

export type JobStatus = "to_do" | "in_progress" | "blocked" | "done";
export type JobAction = "start" | "block" | "resume" | "complete" | "cancel";
export type Letter = "C" | "W" | "E" | "S" | "A";
export type Resolution = { kind: "completed" | "cancelled"; justification: string };

export type JobChangeKind = "created" | "blocked" | "answered" | "completed" | "cancelled";
export type JobChange = { at: string; kind: JobChangeKind; number: string; title: string };

export const changeKindOf = (
    old: JobStatus,
    next: JobStatus,
    resolution?: Resolution["kind"],
): JobChangeKind | undefined => {
    if (next === "blocked" && old !== "blocked") return "blocked";
    if (old === "blocked" && next === "in_progress") return "answered";
    if (next === "done" && old !== "done") return resolution;
    return undefined;
};

export type ObservedDetails = {
    remoteAddress?: string;
    remotePort?: number;
    account?: string;
    messageId?: string;
    sender?: string;
};

export type JobAuthor =
    | { kind: "agent"; conversationId: string; role: string }
    | { kind: "team_member"; wayIn: string; observed?: ObservedDetails }
    | { kind: "daemon" };

/** How a team member started a scheduled job on demand; recorded in the job's origin only. */
export type JobOriginOnDemand = { wayIn: string; observed?: ObservedDetails; frontDesk?: string };

export type JobOrigin =
    | { kind: "request"; wayIn: string; observed?: ObservedDetails; frontDesk?: string }
    | { kind: "schedule"; entry: string; fireTime: string; onDemand?: JobOriginOnDemand }
    /** The triage of a monitored mail account, started by the team's standing request; it names no team member. */
    | { kind: "mail_triage"; account: string; sender?: string }
    | { kind: "follow_up"; jobId: string; conversationId: string };

const REQUEST_LETTERS: Readonly<Record<string, Letter>> = { "command line": "C", "web interface": "W", email: "E" };
const LETTERS: readonly string[] = ["C", "W", "E", "S", "A"];
const SHORT_NUMBER_PATTERN = /^([A-Za-z])-([1-9][0-9]*)$/;

export const letterFor = (origin: JobOrigin): Letter | undefined => {
    switch (origin.kind) {
        case "request":
            return Object.hasOwn(REQUEST_LETTERS, origin.wayIn) ? REQUEST_LETTERS[origin.wayIn] : undefined;
        case "schedule":
            return "S";
        case "mail_triage":
            return "E";
        case "follow_up":
            return "A";
    }
};

export const formatNumber = (letter: Letter, n: number): string => `${letter}-${n}`;

export const parseJobRef = (text: string): { letter: Letter; n: number } | { id: string } => {
    const match = SHORT_NUMBER_PATTERN.exec(text);
    const letter = match?.[1]?.toUpperCase();
    if (match && letter && LETTERS.includes(letter)) {
        return { letter: letter as Letter, n: Number(match[2]) };
    }
    return { id: text };
};

export type ActionInput = {
    blockedReason?: string;
    justification?: string;
    definitionOfDone?: string;
    activeInvocation?: string;
    /** The ID of the lead's newest transcript entry when the block is written. */
    blockedAfterEntry?: string;
};

export type JobCheck =
    | { ok: true; to: JobStatus }
    | { ok: false; code: "conflict" | "invalid_input"; field?: string; message: string };

const TRANSITIONS: Readonly<Record<JobAction, Readonly<Partial<Record<JobStatus, JobStatus>>>>> = {
    start: { to_do: "in_progress" },
    block: { in_progress: "blocked" },
    resume: { blocked: "in_progress" },
    complete: { in_progress: "done" },
    cancel: { to_do: "done", in_progress: "done", blocked: "done" },
};

const isEmpty = (value: string | undefined): boolean => value === undefined || value.trim() === "";

const invalid = (field: string, message: string): JobCheck => ({ ok: false, code: "invalid_input", field, message });

const guardFailure = (action: JobAction, input: ActionInput): JobCheck | undefined => {
    if (action === "block") {
        if (isEmpty(input.blockedReason)) return invalid("blockedReason", "block needs a non-empty blockedReason");
        if (input.activeInvocation !== undefined) {
            return invalid(
                "activeInvocation",
                `block refused: invocation ${input.activeInvocation} is still running or awaited`,
            );
        }
    }
    if (action === "complete") {
        if (isEmpty(input.definitionOfDone)) {
            return invalid("definitionOfDone", "complete needs a non-empty definition of done");
        }
        if (isEmpty(input.justification)) return invalid("justification", "complete needs a non-empty justification");
    }
    if (action === "cancel" && isEmpty(input.justification)) {
        return invalid("justification", "cancel needs a non-empty justification");
    }
    return undefined;
};

export const checkAction = (status: JobStatus, action: JobAction, input: ActionInput): JobCheck => {
    if (status === "done") {
        return { ok: false, code: "conflict", message: `${action} refused: the job is Done and Done is final` };
    }
    const to = TRANSITIONS[action][status];
    if (to === undefined) {
        return { ok: false, code: "conflict", message: `${action} is not possible from status ${status}` };
    }
    return guardFailure(action, input) ?? { ok: true, to };
};

export type ResumeRefusal = { code: "conflict" | "invalid_input"; reason: string };

/**
 * The refusals of `jobs.resume`, in order, before any hook runs: a job that isn't Blocked, an account on a job that
 * isn't held, a held job without an account, and a text on a held job whose `then` isn't `resume`. Whether the account
 * itself may send is the mail hook's check.
 */
export const resumeRefusal = (input: {
    status: JobStatus;
    hold?: { line: string; then: "complete" | "block" | "resume" };
    mailAccount?: string;
    text?: string;
}): ResumeRefusal | undefined => {
    const { status, hold, mailAccount, text } = input;
    if (status !== "blocked") {
        return { code: "conflict", reason: `resume is not possible from status ${status}` };
    }
    if (hold === undefined) {
        if (mailAccount === undefined) return undefined;
        return { code: "invalid_input", reason: "mailAccount is for a job held on mail; this job is not held" };
    }
    if (mailAccount === undefined) {
        return { code: "conflict", reason: `the job is held on mail (${hold.line}); resume it naming a mailAccount` };
    }
    if (text !== undefined && hold.then !== "resume") {
        return {
            code: "invalid_input",
            reason: `text is refused: the held mail (${hold.line}) completes or blocks the job; resume gives no text`,
        };
    }
    return undefined;
};

export const EDITABLE_FIELDS = ["title", "description", "definitionOfDone"] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];

export const checkEdit = (status: JobStatus, names: readonly string[]): JobCheck => {
    if (status === "done") {
        return { ok: false, code: "conflict", message: "edit refused: the job is Done and Done is final" };
    }
    const other = names.find((name) => !(EDITABLE_FIELDS as readonly string[]).includes(name));
    if (other !== undefined) {
        return invalid(other, `${other} is not an editable field (editable: ${EDITABLE_FIELDS.join(", ")})`);
    }
    return { ok: true, to: status };
};

export type TurnEndDecision = { kind: "remind" } | { kind: "block" | "block_for_model_error"; reason: string };

export const turnEndDecision = (input: {
    definitionOfDone: string;
    isReminderSpent: boolean;
    isStopped: boolean;
    /** The pi agent error the turn ended on. */
    modelError?: { model: string; message: string };
}): TurnEndDecision => {
    if (input.isStopped) return { kind: "block", reason: "stopped by a team member" };
    if (input.modelError !== undefined) {
        const { model, message } = input.modelError;
        return { kind: "block_for_model_error", reason: `pi agent error on ${model}: ${message}` };
    }
    if (isEmpty(input.definitionOfDone)) return { kind: "block", reason: "no definition of done" };
    if (!input.isReminderSpent) return { kind: "remind" };
    return { kind: "block", reason: "the lead stopped without completing or blocking" };
};

export const reminderRequestId = (jobId: string, n: number): string => `reminder:${jobId}:${n}`;
export const resumeRequestId = (jobId: string, n: number): string => `resume:${jobId}:${n}`;
/** Not the id of `jobs.resume`: both can arrive for the same block, and each text must reach the lead (ADR-004). */
export const rerunRequestId = (jobId: string, n: number): string => `rerun:${jobId}:${n}`;

export const blockResumeCount = (history: readonly { field: string; old: unknown; new: unknown }[]): number =>
    history.filter((entry) => entry.field === "status" && (entry.old === "blocked" || entry.new === "blocked")).length;

export const JOB_TOOL_NAMES = [
    "read_job",
    "update_job",
    "add_worklog",
    "create_job",
    "relate_jobs",
    "block_job",
    "complete_job",
    "mark_request",
    "set_category",
    "read_schedule_runs",
] as const;

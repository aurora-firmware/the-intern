/**
 * A daemon for the process-level tests. `startDaemon` (daemon_process.ts) runs it as a child process: argv[2] holds the
 * test-only switches as JSON, the rest are the four directory flags. It answers `{ id, op, input }` messages on Node's
 * IPC channel with `{ id, result }` or `{ id, error: { code, message } }`, posts `{ ready: true }` once the daemon is
 * ready, and stops on SIGTERM as `src/cli/bob.ts` does. It opens the local socket as `bob serve` does, so a client can
 * reach it over `bob.sock` too.
 */
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { defineExtension, defineTool, type StorageWrite } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { Type } from "typebox";
import { createAccounts } from "../../src/accounts/accounts.ts";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import { type DaemonComponent, runDaemon, type ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createDeskComponent, type DeskCreatePoint } from "../../src/desk/desk_component.ts";
import { onInputSubmitted, submissionIdFor, submissionState } from "../../src/host/conversation_control.ts";
import type { Models, Storage } from "../../src/host/harness_host.ts";
import { readConversationMeta, SEAT_RECORD_KIND } from "../../src/host/seating.ts";
import { blockJob, cancelJob } from "../../src/jobs/job_actions.ts";
import { createJobsComponent, type JobsComponentOptions } from "../../src/jobs/jobs_component.ts";
import { createLocalSocketComponent } from "../../src/listeners/local_socket.ts";
import { createNetworkListenerComponent, type NetworkListenerComponent } from "../../src/listeners/network_listener.ts";
import { networkSection } from "../../src/listeners/network_section.ts";
import { createMailComponent, type MailComponentOptions, type MailWritePoint } from "../../src/mail/mail_component.ts";
import { CHECK_TEXT } from "../../src/models/model_errors.ts";
import type { InternModels } from "../../src/models/model_runtime.ts";
import { createRemindersComponent } from "../../src/reminders/reminders_component.ts";
import { createSchedulesComponent } from "../../src/schedules/schedules_component.ts";
import { createJob, type JobView } from "../../src/service/job_operations.ts";
import { type Caller, defineOperation, ServiceError, type ServiceErrorCode } from "../../src/service/operations.ts";
import {
    type AnswerSwitch,
    CONTROL_ERROR_MESSAGE,
    HELD_INPUT,
    MODEL_ERROR_MESSAGE,
    type ModelRequestRecord,
    NETWORK_STATE_OPERATION,
    RESUME_MARKER,
    type StartDaemonOptions,
    SUMMARY_ERROR_MESSAGE,
} from "./daemon_process.ts";
import {
    createFakeModel,
    type FakeReply,
    type FakeRequest,
    type FakeTranscript,
    untilOrAborted,
} from "./fake_model.ts";
import { createFakeSignInProviders } from "./fake_sign_in_provider.ts";
import { HELPER_ROLE } from "./helper_role.ts";
import { withoutPartText } from "./part_text.ts";
import { createTestClock, type TestClock } from "./schedule_rig.ts";
import { createTestOperations, type StorageSwitch } from "./test_operations.ts";

const TEAM_MEMBER: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
const READY_POLL_INTERVAL_MS = 10;
const DEFAULT_SLOW_DELAY_MS = 1_000;
const DEFAULT_SLEEP_SECONDS = "1";
const FAILURE_EXIT_STATUS = 1;
const LOOPBACK_ADDRESS = "127.0.0.1";
// The listener ignores the configured port when it listens on a free one, but the section must hold a valid port.
const UNUSED_CONFIGURED_PORT = 1;
const LONG_OUTPUT_LENGTH = 1024 * 1024;
const INVOKE_MANY_COUNT = 8;

type Switches = Omit<StartDaemonOptions, "hermetic">;

type Request = { id: number; op: string; input: unknown };

/**
 * A price per million tokens, so conversations differ in cost by their tokens (the Usage report orders by cost). A
 * priced fake model has a provider name of its own, not `faux`, which many tests name in settings they write, so only
 * a test that sets `PRICED_MODEL_ENV` in the daemon's environment gets it.
 */
const FAKE_MODEL_PRICE = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const PRICED_MODEL_ENV = "BOB_TEST_PRICED_MODEL";

function lastUserText(transcript: FakeTranscript): string {
    return withoutPartText(transcript.findLast((turn) => turn.role === "user")?.text ?? "");
}

function hasToolResult(transcript: FakeTranscript): boolean {
    return transcript.some((turn) => turn.role === "toolResult");
}

const DESK_STEER_PREFIX = "steer ";
const DESK_STEER_MESSAGE = "from-desk";
const HANDOFF_NOTE = "CLEAN-NOTE";
const INVOKED_JOB_PROMPT_PREFIX = "job";
const HANDOFF_CALL = { name: "handoff", arguments: { role: HELPER_ROLE, contextMode: "clean", note: HANDOFF_NOTE } };
const PARKED_INVOKE_CALL = {
    name: "invoke",
    arguments: {
        agents: [
            { role: HELPER_ROLE, contextMode: "clean", jobPrompt: `${INVOKED_JOB_PROMPT_PREFIX} A` },
            { role: HELPER_ROLE, contextMode: "clean", jobPrompt: `${INVOKED_JOB_PROMPT_PREFIX} B` },
        ],
        // biome-ignore lint/suspicious/noThenProperty: `then` is the invoke tool's parameter name
        then: "parked",
    },
};

/** The invoked agent of `invoke-parked-failing-agent` whose requests fail; the other one's answer is slow. */
const FAILING_JOB_PROMPT = `${INVOKED_JOB_PROMPT_PREFIX} A`;

const NESTED_PARENT_PROMPT = `${INVOKED_JOB_PROMPT_PREFIX} A`;
const NESTED_INVOKE_CALL = {
    name: "invoke",
    arguments: {
        agents: [{ role: HELPER_ROLE, contextMode: "clean", jobPrompt: `${INVOKED_JOB_PROMPT_PREFIX} A1` }],
        // biome-ignore lint/suspicious/noThenProperty: `then` is the invoke tool's parameter name
        then: "parked",
    },
};

const DEFINITION_OF_DONE = "The invoked agent has reported";
const UPDATE_JOB_CALL = { name: "update_job", arguments: { definitionOfDone: DEFINITION_OF_DONE } };
const SINGLE_INVOKE_CALL = {
    name: "invoke",
    arguments: {
        agents: [{ role: HELPER_ROLE, contextMode: "clean", jobPrompt: `${INVOKED_JOB_PROMPT_PREFIX} A` }],
        // biome-ignore lint/suspicious/noThenProperty: `then` is the invoke tool's parameter name
        then: "parked",
    },
};
const COMPLETE_JOB_CALL = {
    name: "complete_job",
    arguments: {
        answer: "The work is done.",
        justification: "The invoked agent reported, so the definition of done is met",
    },
};

/** The lead sets its definition of done, invokes one agent (it parks), and completes the job on the report. */
function invokeAndCompleteReply(transcript: FakeTranscript): FakeReply {
    const lastText = lastUserText(transcript);
    const hasReport = lastText.includes(`echo: ${INVOKED_JOB_PROMPT_PREFIX}`);
    if (hasReport) return { toolCall: COMPLETE_JOB_CALL };
    if (lastText.startsWith(INVOKED_JOB_PROMPT_PREFIX)) return `echo: ${lastText}`;
    return { toolCall: hasToolResult(transcript) ? SINGLE_INVOKE_CALL : UPDATE_JOB_CALL };
}

/**
 * The lead of a request job of an email marks the request, sets its definition of done and completes with a result
 * reply, one tool call for each model request. Its last request waits for `releaseRuns()`.
 */
function mailRequestCompleteReply(transcript: FakeTranscript): FakeReply {
    const results = toolResultCount(transcript);
    if (results === 0) return { toolCall: { name: "mark_request", arguments: { marked: true } } };
    if (results === 1) return { toolCall: UPDATE_JOB_CALL };
    if (results === MAIL_REQUEST_COMPLETE_AT) {
        return {
            toolCall: {
                name: "complete_job",
                arguments: { answer: "The report is made.", justification: "Internal: done" },
            },
        };
    }
    return "done";
}

const MAIL_REQUEST_COMPLETE_AT = 2;

const BLOCK_JOB_NAME = "block_job";
const LONG_OUTPUT_CALL = { name: "bash", arguments: { command: "print the long output" } };
const LONG_OUTPUT_TEXT = "0123456789abcdef".repeat(LONG_OUTPUT_LENGTH / 16);
// pi-durable's compaction summary request wraps the conversation in this tag (pi-durable 1.12.0).
const SUMMARY_REQUEST_TAG = "<conversation>";
// How long `long-output-failing-summary` holds back the summary answer, so a test can send an input during the
// compaction.
const FAILING_SUMMARY_DELAY_MS = 3000;
/** An input starting with this text is answered with text and no tool call by the lead of `long-output`. */
const TEXT_ONLY_INPUT_PREFIX = "text only: ";
const DESK_CREATE_JOB_PREFIX = "create job ";
const DESK_SET_REMINDER_PREFIX = "set reminder ";
const SET_EMAIL_REMINDER_PREFIX = "set email reminder ";
const INVOKE_MANY_CALL = {
    name: "invoke",
    arguments: {
        agents: Array.from({ length: INVOKE_MANY_COUNT }, (_, index) => ({
            role: HELPER_ROLE,
            contextMode: "clean",
            jobPrompt: `${INVOKED_JOB_PROMPT_PREFIX} ${index + 1}`,
        })),
        // biome-ignore lint/suspicious/noThenProperty: `then` is the invoke tool's parameter name
        then: "parked",
    },
};

/**
 * The lead of `long-output` calls the tool unless the transcript already holds a result, the input is marked for a
 * text answer, or the request is a compaction summary, which only text can answer. Compaction drops an old result, so
 * every unmarked input after one gets a new long result.
 */
function longOutputReply(transcript: FakeTranscript, isSummaryFailing: boolean): FakeReply {
    const lastText = lastUserText(transcript);
    if (lastText.includes(SUMMARY_REQUEST_TAG)) return isSummaryFailing ? { toolCall: LONG_OUTPUT_CALL } : "summary";
    if (lastText.startsWith(TEXT_ONLY_INPUT_PREFIX) || hasToolResult(transcript)) return "done";
    return { toolCall: LONG_OUTPUT_CALL };
}

function firstUserText(transcript: FakeTranscript): string {
    return transcript.find((turn) => turn.role === "user")?.text ?? "";
}

function toolResultCount(transcript: FakeTranscript): number {
    return transcript.filter((turn) => turn.role === "toolResult").length;
}

/** The lead's answer has arrived: its block call has a result, and a team member's text follows it. */
function isAnswerToBlock(transcript: FakeTranscript): boolean {
    return toolResultCount(transcript) === 1 && transcript.at(-1)?.role === "user";
}

/** Blocks with the job's text, then after the answer sets a definition of done, completes the job, and says so. */
function blockWithReasonReply(transcript: FakeTranscript): FakeReply {
    const results = toolResultCount(transcript);
    if (results === 0) return { toolCall: { name: BLOCK_JOB_NAME, arguments: { reason: firstUserText(transcript) } } };
    if (results === 1) return isAnswerToBlock(transcript) ? { toolCall: UPDATE_JOB_CALL } : "blocked";
    return results === 2 ? { toolCall: COMPLETE_JOB_CALL } : "done";
}

function invokeManyReply(transcript: FakeTranscript): FakeReply {
    const isInvokedAgent = lastUserText(transcript).startsWith(INVOKED_JOB_PROMPT_PREFIX);
    const reply = `echo: ${lastUserText(transcript)}`;
    return isInvokedAgent || hasToolResult(transcript) ? reply : { toolCall: INVOKE_MANY_CALL };
}

function deskCreateJobReply(transcript: FakeTranscript): FakeReply {
    const lastText = lastUserText(transcript);
    if (!lastText.startsWith(DESK_CREATE_JOB_PREFIX) || hasToolResult(transcript)) return `echo: ${lastText}`;
    return { toolCall: { name: "create_job", arguments: { text: lastText.slice(DESK_CREATE_JOB_PREFIX.length) } } };
}

function deskSetReminderReply(transcript: FakeTranscript): FakeReply {
    const lastText = lastUserText(transcript);
    if (hasToolResult(transcript)) return `echo: ${lastText}`;
    for (const [prefix, name] of [
        [DESK_SET_REMINDER_PREFIX, "set_reminder"],
        [SET_EMAIL_REMINDER_PREFIX, "set_email_reminder"],
    ] as const) {
        if (lastText.startsWith(prefix)) {
            return { toolCall: { name, arguments: JSON.parse(lastText.slice(prefix.length)) } };
        }
    }
    return `echo: ${lastText}`;
}

const STEPS_INPUT_PREFIX = '{"steps":';

/** The newest input's step for this request: the answers after that input say how many steps are done. */
function stepsReply(transcript: FakeTranscript): FakeReply {
    const lastText = lastUserText(transcript);
    if (lastText.includes(SUMMARY_REQUEST_TAG)) return { modelError: SUMMARY_ERROR_MESSAGE };
    const input = lastText.split("\n\n").find((paragraph) => paragraph.startsWith(STEPS_INPUT_PREFIX));
    if (input === undefined) return `echo: ${lastText}`;
    const answered = transcript.slice(transcript.findLastIndex((turn) => turn.role === "user"));
    const { steps } = JSON.parse(input) as { steps: FakeReply[] };
    return steps[answered.filter((turn) => turn.role === "assistant").length] ?? "done";
}

type Script = NonNullable<Switches["script"]>;

/** The scripts whose runs wait for `releaseRuns()`, and which answers of them wait. */
const GATED_ANSWERS: Partial<Record<Script, (transcript: FakeTranscript) => boolean>> = {
    gated: () => true,
    // A lead's first input holds the request text in a paragraph of its own.
    steps: (transcript) => lastUserText(transcript).split("\n\n").includes(HELD_INPUT),
    "block-with-reason": isAnswerToBlock,
    "mail-request-complete": (transcript) => toolResultCount(transcript) === MAIL_REQUEST_COMPLETE_AT,
    "invoke-many": (transcript) => lastUserText(transcript).startsWith(INVOKED_JOB_PROMPT_PREFIX),
};

/** `bash-sleep` takes its duration in seconds from the input, so a test sets how long the tool runs. */
function replyFor(script: Script, transcript: FakeTranscript): FakeReply {
    const lastText = lastUserText(transcript);
    const echo = `echo: ${lastText}`;
    if (script === "handoff-clean") {
        return lastText === HANDOFF_NOTE || hasToolResult(transcript) ? echo : { toolCall: HANDOFF_CALL };
    }
    if (script === "invoke-parked" || script === "invoke-parked-slow-lead") {
        const isInvokedAgent = lastText.startsWith(INVOKED_JOB_PROMPT_PREFIX);
        return isInvokedAgent || hasToolResult(transcript) ? echo : { toolCall: PARKED_INVOKE_CALL };
    }
    if (script === "invoke-parked-failing-agent") {
        if (lastText.startsWith(FAILING_JOB_PROMPT)) return { modelError: MODEL_ERROR_MESSAGE };
        const isInvokedAgent = lastText.startsWith(INVOKED_JOB_PROMPT_PREFIX);
        return isInvokedAgent || hasToolResult(transcript) ? echo : { toolCall: PARKED_INVOKE_CALL };
    }
    if (script === "invoke-and-complete") return invokeAndCompleteReply(transcript);
    if (script === "invoke-nested") {
        if (hasToolResult(transcript)) return echo;
        if (lastText === NESTED_PARENT_PROMPT) return { toolCall: NESTED_INVOKE_CALL };
        return lastText.startsWith(INVOKED_JOB_PROMPT_PREFIX) ? echo : { toolCall: PARKED_INVOKE_CALL };
    }
    if (script === "desk-steer") {
        if (!lastText.startsWith(DESK_STEER_PREFIX) || hasToolResult(transcript)) return echo;
        const conversationId = lastText.slice(DESK_STEER_PREFIX.length);
        return {
            toolCall: {
                name: "send_to_conversation",
                arguments: { conversationId, message: DESK_STEER_MESSAGE, mode: "steer" },
            },
        };
    }
    if (script === "block-with-reason") return blockWithReasonReply(transcript);
    if (script === "mail-request-complete") return mailRequestCompleteReply(transcript);
    if (script === "invoke-many") return invokeManyReply(transcript);
    if (script === "long-output") return longOutputReply(transcript, false);
    if (script === "long-output-failing-summary") return longOutputReply(transcript, true);
    if (script === "desk-create-job") return deskCreateJobReply(transcript);
    if (script === "desk-set-reminder") return deskSetReminderReply(transcript);
    if (script === "steps") return stepsReply(transcript);
    if (script === "model-error") return { modelError: MODEL_ERROR_MESSAGE };
    if (script === "model-error-controls") return { modelError: CONTROL_ERROR_MESSAGE };
    if (script !== "bash-sleep") return echo;
    if (hasToolResult(transcript)) return "slept";
    const seconds = /^\d+(\.\d+)?$/.test(lastText) ? lastText : DEFAULT_SLEEP_SECONDS;
    return { toolCall: { name: "bash", arguments: { command: `sleep ${seconds}` } } };
}

/**
 * The answers a kill is meant to interrupt: all of `slow`, the answer after the tool of `desk-steer`, the lead's answers
 * to reports for `invoke-parked-slow-lead`, and the answers after the call of the others.
 */
function isSlowAnswer(script: Script, transcript: FakeTranscript): boolean {
    const lastText = lastUserText(transcript);
    if (script === "slow") return true;
    if (script === "desk-steer") return hasToolResult(transcript);
    if (script === "handoff-clean") return lastText === HANDOFF_NOTE;
    if (script === "invoke-parked") return lastText.startsWith(INVOKED_JOB_PROMPT_PREFIX);
    if (script === "invoke-parked-failing-agent") {
        return lastText.startsWith(INVOKED_JOB_PROMPT_PREFIX) && !lastText.startsWith(FAILING_JOB_PROMPT);
    }
    if (script === "invoke-parked-slow-lead") return lastText.includes(`echo: ${INVOKED_JOB_PROMPT_PREFIX}`);
    return false;
}

/**
 * Holds back the slow answers by `delayMs`, unless `holdSlowAnswers` holds them by the gate, and the summary answer of
 * `long-output-failing-summary`.
 */
function delayFor(switches: Switches, transcript: FakeTranscript): number {
    const script = switches.script ?? "echo";
    if (script === "long-output-failing-summary")
        return lastUserText(transcript).includes(SUMMARY_REQUEST_TAG) ? FAILING_SUMMARY_DELAY_MS : 0;
    if (switches.holdSlowAnswers || !isSlowAnswer(script, transcript)) return 0;
    return switches.delayMs ?? DEFAULT_SLOW_DELAY_MS;
}

/** The answers that wait for `releaseRuns()`: those of the gated scripts, and the slow answers with `holdSlowAnswers`. */
function gatedAnswers(switches: Switches): ((transcript: FakeTranscript) => boolean) | undefined {
    const script = switches.script ?? "echo";
    const isGated = GATED_ANSWERS[script];
    if (!switches.holdSlowAnswers) return isGated;
    return (transcript) => isSlowAnswer(script, transcript) || (isGated?.(transcript) ?? false);
}

/**
 * A stand-in for pi-durable's bash tool that only waits for its command, and ends it when the call is aborted. Its
 * result is `ran: <command>`, or the given text, which the lead of `long-output` gets: pi's own bash tool would keep at
 * most 50 KiB of it.
 */
function createBashExtension(resultText?: string) {
    const bash = defineTool({
        name: "bash",
        description: "Runs a shell command",
        parameters: Type.Object({ command: Type.String() }),
        // The harness keeps 50 KiB of a result by default; a given text is kept whole.
        ...(resultText !== undefined && {
            outputLimits: { maxBytes: resultText.length * 2, maxLines: resultText.length },
        }),
        execute: async ({ command }, _api, toolContext) => {
            const shell = spawn("bash", ["-c", command], { stdio: "ignore", signal: toolContext.abortSignal });
            await new Promise<void>((resolve) => {
                shell.on("error", () => resolve());
                shell.on("close", () => resolve());
            });
            return { output: [{ type: "text", text: resultText ?? `ran: ${command}` }] };
        },
    });
    return defineExtension({ name: "bash", tools: [bash] });
}

function modelsWithFake(runtime: InternModels, fake: ReturnType<typeof createFakeModel>): Models {
    const implementation = getApiProvider(fake.api);
    if (!implementation) throw new Error("The fake model's api is not registered");
    runtime.models.registerNativeProvider(
        createProvider({
            id: fake.getModel().provider,
            auth: { apiKey: { name: "Fake", resolve: async () => ({ auth: {} }) } },
            models: fake.models,
            api: { stream: implementation.stream, streamSimple: implementation.streamSimple },
        }),
    );
    return runtime.models;
}

/** The fake model wins; then the `model` switch, which the registry must accept; then the pi agent folder's default. */
function modelFor(ctx: ServiceContext, fakeModelId: string | undefined, requestedModel: string | undefined): string {
    if (fakeModelId) return fakeModelId;
    if (requestedModel !== undefined) {
        const check = ctx.models.checkModelChoice({ model: requestedModel });
        if (!check.ok) throw new Error(check.reason);
        return requestedModel;
    }
    const defaultModel = ctx.models.defaultChoice()?.model;
    if (!defaultModel) throw new Error("No model to create a conversation with: the pi agent folder has no default");
    return defaultModel;
}

/**
 * The front desk is created at startup and needs a model, so a daemon on the fake model gets the pi agent folder's
 * default from it, unless the test wrote its own settings before starting.
 */
async function writeFakeModelDefault(fake: ReturnType<typeof createFakeModel>): Promise<void> {
    const { provider, id } = fake.getModel();
    const settings = JSON.stringify({ defaultProvider: provider, defaultModel: id });
    try {
        await writeFile(join(process.env.PI_CODING_AGENT_DIR ?? "", "settings.json"), settings, { flag: "wx" });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
}

function failingOnDemand(storage: Storage, storageSwitch: StorageSwitch): Storage {
    return new Proxy(storage, {
        get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver);
            if (typeof value !== "function") return value;
            if (property === "commit" && storageSwitch.isFailing) {
                return () => Promise.reject(new Error("storage commit refused"));
            }
            return value.bind(target);
        },
    });
}

/** True when the commit writes a seat record that continues from an earlier seat, as a seat change does. */
function changesSeat(writes: readonly StorageWrite[]): boolean {
    return writes.some(
        (write) =>
            write.type === "entry" &&
            write.value.kind === SEAT_RECORD_KIND &&
            (write.value.data as { previous: unknown }).previous !== null,
    );
}

/** Kills the process just before, or just after, the first commit of a seat change; the work after the kill never runs. */
function killingAtSeatChange(storage: Storage, point: "before" | "after"): Storage {
    return new Proxy(storage, {
        get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver);
            if (typeof value !== "function") return value;
            if (property !== "commit") return value.bind(target);
            return async (batches: readonly (readonly StorageWrite[])[], ...rest: unknown[]) => {
                if (!batches.some(changesSeat)) return value.call(target, batches, ...rest);
                if (point === "after") await value.call(target, batches, ...rest);
                process.kill(process.pid, "SIGKILL");
                return new Promise<never>(() => undefined);
            };
        },
    });
}

/** True when the commit ends a task as failed, as the end of a run on a model error does. */
function endsTaskAsFailed(writes: readonly StorageWrite[]): boolean {
    return writes.some(
        (write) =>
            write.type === "task" &&
            write.value.state.status === "terminal" &&
            write.value.state.outcome.status === "failed",
    );
}

/** Kills the process just after the first commit that ends a task as failed, before anyone hears of it. */
function killingAtTaskFailure(storage: Storage): Storage {
    return new Proxy(storage, {
        get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver);
            if (typeof value !== "function") return value;
            if (property !== "commit") return value.bind(target);
            return async (batches: readonly (readonly StorageWrite[])[], ...rest: unknown[]) => {
                if (!batches.some(endsTaskAsFailed)) return value.call(target, batches, ...rest);
                await value.call(target, batches, ...rest);
                process.kill(process.pid, "SIGKILL");
                return new Promise<never>(() => undefined);
            };
        },
    });
}

/** Kills the process once an agent's steer is placed, and never lets the steering call return. */
function killOnSteerComponent(): DaemonComponent {
    return {
        name: "kill-on-steer",
        async start(ctx: ServiceContext) {
            onInputSubmitted(ctx.host, async (input) => {
                if (!input.requestId.startsWith("steer:")) return;
                process.kill(process.pid, "SIGKILL");
                return new Promise<void>(() => undefined);
            });
        },
    };
}

/** Kills the process once the host has resumed, before the Jobs component delivers the inputs the repair owes. */
function killAfterResumeComponent(): DaemonComponent {
    return {
        name: "kill-after-resume",
        async afterResume() {
            process.kill(process.pid, "SIGKILL");
            return new Promise<void>(() => undefined);
        },
    };
}

function createComponents(switches: Switches, release: Promise<void>): DaemonComponent[] {
    const components: DaemonComponent[] = [];
    if (switches.script === "bash-sleep") {
        components.push({ name: "bash", extensions: [createBashExtension()] });
    }
    const { checkModel, holdAtTurnEnd } = switches;
    if (holdAtTurnEnd !== undefined) {
        components.push({
            name: "hold-at-turn-end",
            async checkModels(ctx: ServiceContext) {
                ctx.jobs.onTurnEnd(async () => ({ line: holdAtTurnEnd }));
            },
        });
    }
    if (checkModel !== undefined) {
        components.push({
            name: "check-model",
            async checkModels(ctx: ServiceContext) {
                const check = ctx.models.checkModelChoice({ model: checkModel });
                if (!check.ok) throw new Error(check.reason);
            },
        });
    }
    if (switches.script === "long-output" || switches.script === "long-output-failing-summary") {
        components.push({ name: "bash", extensions: [createBashExtension(LONG_OUTPUT_TEXT)] });
    }
    if (switches.killOnSteer) components.push(killOnSteerComponent());
    if (switches.holdStart) components.push({ name: "hold-start", start: () => release });
    return components;
}

/** Kills the process the first time a component reaches its write point `crashAt`, and never lets the work after it run. */
function killingAt<Point extends string>(crashAt: Point): (point: Point) => Promise<void> | undefined {
    return (point) => {
        if (point !== crashAt) return undefined;
        process.kill(process.pid, "SIGKILL");
        return new Promise<void>(() => undefined);
    };
}

/** Kills the process at the front desk's creation point `crashAt`, and never lets the work after it run. */
function killingDeskAt(
    crashAt: DeskCreatePoint,
): NonNullable<Parameters<typeof createDeskComponent>[0]["afterCreate"]> {
    return (point) => {
        if (point !== crashAt) return undefined;
        process.kill(process.pid, "SIGKILL");
        return new Promise<void>(() => undefined);
    };
}

/** Kills the process at the mail component's write point `crashAt`; its `afterWrite` always returns a promise. */
function killingMailAt(crashAt: MailWritePoint): NonNullable<MailComponentOptions["afterWrite"]> {
    const kill = killingAt(crashAt);
    return async (point) => {
        await kill(point);
    };
}

/** Blocks a job as a team member at the command line, so a test drives a block without scripting the model. */
function blockJobOperation(jobs: { options: JobsComponentOptions }) {
    return defineOperation<ServiceContext, { job: string; reason: string }, Record<string, never>>({
        name: "test.blockJob",
        kind: "control",
        parse: (raw) => raw as { job: string; reason: string },
        async run(ctx, { job, reason }) {
            await blockJob({ ctx, options: jobs.options }, job, reason, { kind: "team_member", wayIn: "command line" });
            return {};
        },
    });
}

/** Creates a job that is cancelled before its lead conversation exists, which the service never does on its own. */
function createJobCancelledBeforeLeadOperation(jobs: { options: JobsComponentOptions }) {
    return defineOperation<ServiceContext, { text: string }, JobView>({
        name: "test.createJobCancelledBeforeLead",
        kind: "control",
        parse: (raw) => raw as { text: string },
        run(ctx, { text }, caller) {
            const cancelAtCreation: NonNullable<JobsComponentOptions["afterWrite"]> = async (point, jobId) => {
                if (point !== "job-created") return;
                const author = { kind: "team_member", wayIn: "command line" } as const;
                await cancelJob({ ctx, options: jobs.options }, jobId, "Cancelled before its lead", author);
            };
            return createJob(ctx, { ...jobs.options, afterWrite: cancelAtCreation }, { text }, caller);
        },
    });
}

/**
 * Cancels the jobs one after the other, each stopping right after its conversations' closed marks are committed, then
 * kills the process. The jobs' runs are left unfinished and the jobs are Done, as after a `kill -9` at that point.
 */
function cancelJobsThenKillOperation(jobs: { options: JobsComponentOptions }) {
    const stopMessage = "stopped after the closed marks";
    const stopAfterClosedMarks: NonNullable<JobsComponentOptions["afterWrite"]> = (point) => {
        if (point === "conversations-closed") throw new Error(stopMessage);
    };
    return defineOperation<ServiceContext, { jobs: string[] }, Record<string, never>>({
        name: "test.cancelJobsThenKill",
        kind: "control",
        parse: (raw) => raw as { jobs: string[] },
        async run(ctx, input) {
            const deps = { ctx, options: { ...jobs.options, afterWrite: stopAfterClosedMarks } };
            const author = { kind: "team_member", wayIn: "command line" } as const;
            for (const jobId of input.jobs) {
                await cancelJob(deps, jobId, "no longer needed", author).catch((error: unknown) => {
                    if (!(error instanceof Error) || error.message !== stopMessage) throw error;
                });
            }
            process.kill(process.pid, "SIGKILL");
            return new Promise<never>(() => undefined);
        },
    });
}

/** The answers a test switches with `test.setAnswers` (`AnswerSwitch`), for each model and kind of request. */
function createAnswerSwitches() {
    type Entry = { answers: AnswerSwitch; replaced: PromiseWithResolvers<void> };
    const switches = new Map<string, Entry>();
    const keyOf = ({ model, requests }: Pick<AnswerSwitch, "model" | "requests">) => `${requests} of ${model}`;
    const operation = defineOperation<ServiceContext, AnswerSwitch, Record<string, never>>({
        name: "test.setAnswers",
        kind: "control",
        parse: (raw) => raw as AnswerSwitch,
        async run(_ctx, answers) {
            const earlier = switches.get(keyOf(answers));
            switches.set(keyOf(answers), { answers, replaced: Promise.withResolvers<void>() });
            earlier?.replaced.resolve();
            return {};
        },
    });
    async function override(transcript: FakeTranscript, request: FakeRequest): Promise<FakeReply | undefined> {
        const requests = lastUserText(transcript) === CHECK_TEXT ? "checks" : "conversations";
        const key = keyOf({ model: request.model, requests });
        let entry = switches.get(key);
        while (entry?.answers.isHeld && !request.signal?.aborted) {
            await untilOrAborted(entry.replaced.promise, request.signal);
            entry = switches.get(key);
        }
        return entry?.answers.error === undefined ? undefined : { modelError: entry.answers.error };
    }
    return { operation, override };
}

/** Lists the model requests the daemon received, in the order they started. */
function modelRequestsOperation(requests: ModelRequestRecord[]) {
    return defineOperation<ServiceContext, Record<string, never>, ModelRequestRecord[]>({
        name: "test.modelRequests",
        kind: "read",
        parse: (raw) => raw as Record<string, never>,
        run: async () => [...requests],
    });
}

/** Records the name of each operation the catalogue receives, so a test can tell that a client has made a call. */
function operationsReceivedComponent(received: Map<string, number>): DaemonComponent {
    return {
        name: "operations-received",
        async start(ctx: ServiceContext) {
            const { catalogue } = ctx;
            const invoke = catalogue.invoke.bind(catalogue);
            catalogue.invoke = (name, input, caller) => {
                received.set(name, (received.get(name) ?? 0) + 1);
                return invoke(name, input, caller);
            };
        },
    };
}

/** Counts the calls the catalogue received for an operation name, since the daemon started. */
function operationsReceivedOperation(received: Map<string, number>) {
    return defineOperation<ServiceContext, { name: string }, number>({
        name: "test.operationsReceived",
        kind: "read",
        parse: (raw) => raw as { name: string },
        run: async (_ctx, { name }) => received.get(name) ?? 0,
    });
}

/** Lists what each conversation of a job still waits for, which no service operation shows. */
function waitingOperation() {
    return defineOperation<ServiceContext, { job: string }, { id: string; awaiting: string[]; held: number }[]>({
        name: "test.waiting",
        kind: "read",
        parse: (raw) => raw as { job: string },
        async run(ctx, { job }) {
            const waiting: { id: string; awaiting: string[]; held: number }[] = [];
            for (const { id } of await ctx.host.listConversations()) {
                const meta = await readConversationMeta(ctx.host, id);
                if (meta?.jobId === job) waiting.push({ id, awaiting: meta.awaiting, held: meta.held.length });
            }
            return waiting;
        },
    });
}

/** Reads how the input with a request id settled, which no service operation shows. */
function submissionStateOperation() {
    return defineOperation<
        ServiceContext,
        { conversationId: string; requestId: string },
        Awaited<ReturnType<typeof submissionState>>
    >({
        name: "test.submissionState",
        kind: "read",
        parse: (raw) => raw as { conversationId: string; requestId: string },
        async run(ctx, { conversationId, requestId }) {
            const submissionId = await submissionIdFor(ctx.host, conversationId, requestId);
            if (submissionId === undefined) {
                throw new Error(`Conversation ${conversationId} holds no submission for request ${requestId}`);
            }
            return submissionState(ctx.host, submissionId);
        },
    });
}

/** Moves a test clock to a time, forward or back, as the operation of the given name. */
function setClockOperation(name: string, clock: TestClock) {
    return defineOperation<ServiceContext, { time: string }, Record<string, never>>({
        name,
        kind: "control",
        parse: (raw) => raw as { time: string },
        async run(_ctx, { time }) {
            const moved = new Date(time);
            if (Number.isNaN(moved.getTime())) throw new Error(`${name} needs an ISO time, got ${time}`);
            clock.set(moved);
            return {};
        },
    });
}

type NetworkState = { hasStarted: boolean; port?: number };

/** The network listener, noting that its start hook ran. */
function observedNetworkListener(options: { freePort: boolean }) {
    const listener: NetworkListenerComponent = createNetworkListenerComponent({ freePort: options.freePort });
    const state = (): NetworkState => {
        const address = listener.address();
        return { hasStarted, ...(address && { port: address.port }) };
    };
    let hasStarted = false;
    const component: NetworkListenerComponent = {
        ...listener,
        async start(ctx) {
            await listener.start?.(ctx);
            hasStarted = true;
        },
    };
    return { component, state };
}

function networkStateOperation(state: () => NetworkState) {
    return defineOperation<ServiceContext, Record<string, never>, NetworkState>({
        name: NETWORK_STATE_OPERATION,
        kind: "read",
        parse: (raw) => raw as Record<string, never>,
        run: async () => state(),
    });
}

const NETWORK_SECTION_PATTERN = /^\[network\][^\n]*\n(?:(?!\[)[^\n]*\n?)*/m;

/** Rewrites the `[network]` section of `config.toml`, so a restart on the same directories never repeats it. */
async function writeNetworkSection(configFile: string, port: number | undefined): Promise<void> {
    const existing = await readFile(configFile, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
    });
    const others = existing.replace(NETWORK_SECTION_PATTERN, "");
    const section = port === undefined ? "" : `[network]\naddress = "${LOOPBACK_ADDRESS}"\nport = ${port}\n`;
    await writeFile(configFile, `${others}${section}`);
}

function errorFields(error: unknown): { code: ServiceErrorCode; message: string } {
    if (error instanceof ServiceError) return { code: error.code, message: error.message };
    return { code: "internal", message: error instanceof Error ? error.message : String(error) };
}

function parseFlags(args: readonly string[]) {
    const { values } = parseArgs({
        args: [...args],
        options: {
            "config-dir": { type: "string" },
            "state-dir": { type: "string" },
            "data-dir": { type: "string" },
            "runtime-dir": { type: "string" },
        },
    });
    return {
        configDir: values["config-dir"],
        stateDir: values["state-dir"],
        dataDir: values["data-dir"],
        runtimeDir: values["runtime-dir"],
    };
}

async function main(): Promise<void> {
    const switches = JSON.parse(process.argv[2] ?? "{}") as Switches;
    const flags = parseFlags(process.argv.slice(3));
    const send = process.send?.bind(process);
    if (!send) throw new Error("daemon_child.ts must be started with an IPC channel");

    const runGate = Promise.withResolvers<void>();
    const isGated = gatedAnswers(switches);
    const modelRequests: ModelRequestRecord[] = [];
    const recordRequest = (model: string, first: string, last: string): ModelRequestRecord => {
        const phase = currentPhase();
        const record = { model, firstUserText: first, lastUserText: last, phase, isAborted: false };
        modelRequests.push(record);
        return record;
    };
    const answerSwitches = createAnswerSwitches();
    const operationsReceived = new Map<string, number>();
    let currentPhase: () => string = () => "none";
    const fake = switches.realModels
        ? undefined
        : createFakeModel((transcript) => replyFor(switches.script ?? "echo", transcript), {
              ...(process.env[PRICED_MODEL_ENV] === "1" && { cost: FAKE_MODEL_PRICE }),
              delayMs: (transcript) => delayFor(switches, transcript),
              ...(switches.moreModels && { moreModels: switches.moreModels }),
              override: (transcript, request) => {
                  const record = recordRequest(request.model, firstUserText(transcript), lastUserText(transcript));
                  request.signal?.addEventListener("abort", () => {
                      record.isAborted = true;
                  });
                  return answerSwitches.override(transcript, request);
              },
              ...(isGated && { gate: runGate.promise, isGated }),
              ...(switches.script === "streaming-gated" && { streamGate: runGate.promise }),
          });
    const fakeModelId = fake ? `${fake.getModel().provider}/${fake.getModel().id}` : undefined;
    const storageSwitch: StorageSwitch = { isFailing: false };
    const hold = Promise.withResolvers<void>();
    const network = switches.networkListener
        ? observedNetworkListener({ freePort: switches.fixedPort === undefined })
        : undefined;
    if (network) {
        const configured = switches.omitNetworkSection ? undefined : (switches.fixedPort ?? UNUSED_CONFIGURED_PORT);
        await writeNetworkSection(join(flags.configDir ?? "", "config.toml"), configured);
    }

    if (fake) await writeFakeModelDefault(fake);
    const logger = createLogger({ verbose: false });
    const agents = await createAgentsComponent({ logger });
    const jobs = await createJobsComponent({
        agents,
        logger,
        ...(switches.turnEndRule !== undefined && { turnEndRule: switches.turnEndRule }),
        ...(switches.jobCrashAt !== undefined && { afterWrite: killingAt(switches.jobCrashAt) }),
    });
    const desk = await createDeskComponent({
        agents,
        jobs,
        logger,
        ...(switches.deskCrashAt !== undefined && { afterCreate: killingDeskAt(switches.deskCrashAt) }),
    });
    const testClock =
        switches.scheduleClock === undefined ? undefined : createTestClock(new Date(switches.scheduleClock));
    const mailClock = switches.mailClock === undefined ? undefined : createTestClock(new Date(switches.mailClock));
    const accounts = createAccounts({
        ...(mailClock && { clock: mailClock }),
        ...(switches.oauthEndpoints && { endpoints: switches.oauthEndpoints }),
    });
    const mail = await createMailComponent({
        logger,
        accounts,
        ...(switches.mailCrashAt !== undefined && { afterWrite: killingMailAt(switches.mailCrashAt) }),
    });
    const schedules = await createSchedulesComponent({
        logger,
        ...(testClock && { clock: testClock }),
    });
    const reminders = createRemindersComponent({
        logger,
        clock: accounts.clock,
        reminderMail: mail.reminderMail,
        ...(switches.reminderCrashAt !== undefined && { afterWrite: killingAt(switches.reminderCrashAt) }),
    });
    const signIn = switches.signInProviders ? createFakeSignInProviders() : undefined;
    const daemon = runDaemon({
        agents,
        jobs,
        flags,
        env: process.env,
        homeDir: process.env.HOME ?? "",
        logger,
        // The network listener brings its section; without it the settings operations still read the section.
        sections: [...agents.sections, ...(network ? [] : [networkSection])],
        // The jobs and desk components and the local socket follow the agents component, as in `src/cli/bob.ts`.
        components: [
            operationsReceivedComponent(operationsReceived),
            // First, so its hook runs in the tick that resumes the host, before any model request can start.
            {
                name: "mark-resume",
                afterResume: async () => void recordRequest("", RESUME_MARKER, RESUME_MARKER),
            },
            agents.component,
            // Before the Jobs component, so the kill lands before its `afterResume` delivers anything.
            ...(switches.killAfterResume ? [killAfterResumeComponent()] : []),
            jobs.component,
            desk.component,
            mail.component,
            schedules.component,
            reminders.component,
            createLocalSocketComponent(),
            ...(network ? [network.component] : []),
            ...createComponents(switches, hold.promise),
        ],
        operations: [
            ...agents.operations,
            ...jobs.operations,
            ...desk.operations,
            ...(testClock ? [setClockOperation("test.setClock", testClock)] : []),
            ...(mailClock ? [setClockOperation("test.mail.clock.set", mailClock)] : []),
            blockJobOperation(jobs),
            createJobCancelledBeforeLeadOperation(jobs),
            cancelJobsThenKillOperation(jobs),
            modelRequestsOperation(modelRequests),
            answerSwitches.operation,
            operationsReceivedOperation(operationsReceived),
            waitingOperation(),
            submissionStateOperation(),
            networkStateOperation(() => network?.state() ?? { hasStarted: false }),
            ...createTestOperations({
                storageSwitch,
                modelFor: (ctx) => modelFor(ctx, fakeModelId, switches.model),
            }),
        ],
        accounts,
        ...(switches.workerThreads !== undefined && { workerThreadCount: switches.workerThreads }),
        ...(switches.timings && { timings: switches.timings }),
        ...(signIn && { testProviders: signIn.providers }),
        ...(fake && { prepareModels: (runtime: InternModels) => modelsWithFake(runtime, fake) }),
        openStorage: async (database) => {
            const storage = failingOnDemand(await SqliteStorage.open(database), storageSwitch);
            if (switches.killAtTaskFailure) return killingAtTaskFailure(storage);
            return switches.killAtSeatChange ? killingAtSeatChange(storage, switches.killAtSeatChange) : storage;
        },
    });

    currentPhase = () => daemon.phase();

    process.on(
        "message",
        async (
            message:
                | Request
                | { release: true }
                | { releaseRuns: true }
                | { deviceCodeEntered: true }
                | { browserRedirected: true },
        ) => {
            if ("release" in message) return hold.resolve();
            if ("deviceCodeEntered" in message) return signIn?.reportDeviceCodeEntered();
            if ("browserRedirected" in message) return signIn?.reportBrowserRedirect();
            if ("releaseRuns" in message) return runGate.resolve();
            const { id, op, input } = message;
            try {
                send({ id, result: await daemon.catalogue.invoke(op, input, TEAM_MEMBER) });
            } catch (error) {
                send({ id, error: errorFields(error) });
            }
        },
    );

    let isStopping = false;
    const requestStop = () => {
        if (isStopping) return;
        isStopping = true;
        void daemon.stop();
    };
    process.on("SIGTERM", requestStop);
    process.on("SIGINT", requestStop);

    const readyPoll = setInterval(() => {
        if (daemon.phase() !== "ready") return;
        clearInterval(readyPoll);
        send({ ready: true });
    }, READY_POLL_INTERVAL_MS);

    daemon.exited.then(
        (status) => process.exit(status),
        () => process.exit(FAILURE_EXIT_STATUS),
    );
}

await main();

/**
 * Starts `test/support/daemon_child.ts` as a child process and drives it over Node's IPC channel, so process-level
 * tests can kill and restart a daemon. Everything the child sees comes from `options.hermetic`: nothing is inherited
 * from the test process.
 */
import { fork } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import type { ProviderEndpoints } from "../../src/accounts/providers.ts";
import type { Timings } from "../../src/daemon/constants.ts";
import type { DeskCreatePoint } from "../../src/desk/desk_component.ts";
import type { WritePoint } from "../../src/jobs/jobs_component.ts";
import type { MailWritePoint } from "../../src/mail/mail_component.ts";
import type { ReminderWritePoint } from "../../src/reminders/reminders_component.ts";
import { ServiceError, type ServiceErrorCode } from "../../src/service/operations.ts";
import type { DaemonStatus } from "../../src/service/status_operation.ts";
import { deferCleanup } from "./cleanup.ts";
import type { FakeReply } from "./fake_model.ts";
import type { HermeticEnv } from "./hermetic_env.ts";
import { guardProcess } from "./process_guard.ts";
import { scaled } from "./time_scale.ts";
import { within } from "./wait.ts";

const CHILD_ENTRY = join(import.meta.dirname, "daemon_child.ts");
const READY_POLL_TIMEOUT_MS = scaled(30_000);

/**
 * A reading period of the pi agent folder for a test that changes the folder while the daemon runs (S-001 AC-027.8):
 * the test waits for the outcome, and the short period only keeps that wait short.
 */
export const SHORT_READ_PERIOD_MS = 200;

/**
 * The scripts that hand off or invoke name the team role `helper`, so a test using one declares it (`helper_role.ts`).
 * `handoff-clean`: a seated agent's first answer is a Clean handoff to `helper` with the note `CLEAN-NOTE`; the new
 * agent's answer is slow. `invoke-parked`: a lead's first answer is a parked invoke of two `helper` agents with the job
 * prompts `job A` and `job B`; the invoked agents' answers are slow. `invoke-parked-slow-lead`: as `invoke-parked`, but
 * the invoked agents answer at once and the lead's answer to each report is slow, so a kill lands while a report is being delivered.
 * `invoke-parked-failing-agent`: as `invoke-parked`, but the requests of the agent on `job A` fail with
 * `MODEL_ERROR_MESSAGE`, and only the answer of the agent on `job B` is slow.
 * `model-error`: every model request fails with `MODEL_ERROR_MESSAGE`.
 * `model-error-controls`: every model request fails with `CONTROL_ERROR_MESSAGE`.
 * `gated`: every answer waits until the test calls `releaseRuns()`, so a run lasts exactly as long as the test wants.
 * `streaming-gated`: every answer streams its first piece of text and then waits until the test calls `releaseRuns()`,
 * so a partial answer is committed while the turn is still running.
 * `desk-steer`: an input `steer <conversationId>` makes the answering agent call `send_to_conversation` to that
 * conversation with the message `from-desk`, and its answer after the tool result is slow, so a kill lands in that run.
 * `block-with-reason`: a lead blocks its job with the job's text as the reason; after an answer it waits until the test
 * calls `releaseRuns()`, then sets a definition of done and completes the job.
 * `invoke-many`: a lead's first answer is a parked invoke of 8 `helper` agents, whose answers wait until the test calls
 * `releaseRuns()`.
 * `long-output`: a lead's first answer, and that of any input after its old result is compacted away, calls a test tool
 * whose result is 1 MiB of text; an input starting `text only: ` and a compaction summary request are answered with text.
 * `long-output-failing-summary`: as `long-output`, but a compaction summary request is answered with a tool call, so
 * the compaction fails.
 * `mail-request-complete`: the lead of a request job of an email marks the request, sets its definition of done and
 * completes with a result reply; its answer to the definition of done waits until the test calls `releaseRuns()`.
 * `desk-create-job`: an input `create job <text>` makes the answering agent call `create_job` with that text.
 * `desk-set-reminder`: an input `set reminder <JSON arguments>` makes the answering agent call `set_reminder` with
 * them, and `set email reminder <JSON arguments>`, to a job's agent, `set_email_reminder`.
 * `steps`: an input made by `stepsInput` is answered by its steps, one for each model request, so a test decides in the
 * input what the agent does and which provider message a request fails with. The input `HELD_INPUT`, which a step may
 * give an invoked agent, waits until the test calls `releaseRuns()`, and a compaction summary request fails with
 * `SUMMARY_ERROR_MESSAGE`.
 * All of the others answer anything else with an echo.
 */
export type FakeScript =
    | "echo"
    | "bash-sleep"
    | "slow"
    | "handoff-clean"
    | "invoke-parked"
    | "invoke-parked-slow-lead"
    | "invoke-parked-failing-agent"
    | "invoke-nested"
    | "invoke-and-complete"
    | "gated"
    | "streaming-gated"
    | "desk-steer"
    | "block-with-reason"
    | "invoke-many"
    | "long-output"
    | "long-output-failing-summary"
    | "desk-create-job"
    | "desk-set-reminder"
    | "mail-request-complete"
    | "model-error"
    | "model-error-controls"
    | "steps";

/** An input of the `steps` script: the agent's answer to each model request that follows it, in order. */
export const stepsInput = (...steps: FakeReply[]): string => JSON.stringify({ steps });

/** An input of the `steps` script whose answer waits until the test calls `releaseRuns()`. */
export const HELD_INPUT = "hold this answer";

/**
 * How the fake model `model` answers from now on, as `test.setAnswers` takes it: with the provider message `error`, or
 * not at all while `isHeld`. Without either, the script answers. A later call for the same requests replaces it, and a
 * held request then gets the new answer. `requests` limits it to the requests of `models.check` or to all the others.
 */
export type AnswerSwitch = {
    model: string;
    requests: "checks" | "conversations";
    error?: string;
    isHeld?: boolean;
};

/** A model request as `test.modelRequests` lists it. `isAborted` turns true once its signal ends it. */
export type ModelRequestRecord = {
    model: string;
    firstUserText: string;
    lastUserText: string;
    phase: string;
    isAborted: boolean;
};

/** The provider message a compaction summary request of the `steps` script fails with. */
export const SUMMARY_ERROR_MESSAGE = "the summary request was refused";

/** The provider message every model request of the `model-error` script fails with. */
export const MODEL_ERROR_MESSAGE = "The 'faux-1' model is not supported when using this account.";

/** A provider message that carries a colour sequence, a C1 control, a reordering character and a line break. */
export const CONTROL_ERROR_MESSAGE = "bad\u001b[31mred\u001b[0m \u009b2J \u202eon\nsecond line";

/** A model the pi agent folder's own `models.json` adds beside the fake one. Nothing answers for it by default. */
export const SECOND_MODEL = "second/model-two";

/** Adds `SECOND_MODEL` to the pi agent folder, so a seat can name it until `removeSecondModel` takes it away. */
export async function writeSecondModel(env: HermeticEnv, baseUrl = "http://127.0.0.1:1"): Promise<void> {
    const [provider, id] = SECOND_MODEL.split("/") as [string, string];
    const models = [{ id, reasoning: false }];
    const config = { baseUrl, api: "openai-completions", apiKey: "not-a-real-key", models };
    await writeFile(join(env.piAgentDir, "models.json"), JSON.stringify({ providers: { [provider]: config } }));
}

export const removeSecondModel = (env: HermeticEnv): Promise<void> => rm(join(env.piAgentDir, "models.json"));

/** Recorded among the child's model requests at the point the host resumes, so a test can tell which came before. */
export const RESUME_MARKER = "<host resumed>";

/** The child's test operation that tells whether its network listener started and the port it is in use on. */
export const NETWORK_STATE_OPERATION = "test.networkListener";

const PORT_PICK_ATTEMPTS = 50;
// Below Linux's default ephemeral range (32768-60999), so a socket the system numbers itself cannot take the port
// between the pick and the daemon child's bind.
const FIXED_PORT_LOW = 20_000;
const FIXED_PORT_SPAN = 12_000;

function canListenOn(port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const server = createServer();
        server.once("error", () => resolve(false));
        server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
    });
}

/**
 * A port nothing listens on at the moment, to pass as `fixedPort`. It is picked at random below the range the system
 * hands out to other sockets, so no unrelated process takes it before the daemon child binds it.
 */
export async function freeLoopbackPort(): Promise<number> {
    for (let attempt = 0; attempt < PORT_PICK_ATTEMPTS; attempt++) {
        const port = FIXED_PORT_LOW + Math.floor(Math.random() * FIXED_PORT_SPAN);
        if (await canListenOn(port)) return port;
    }
    throw new Error(`No free loopback port found in ${PORT_PICK_ATTEMPTS} attempts`);
}

export type StartDaemonOptions = {
    hermetic: HermeticEnv;
    workerThreads?: number;
    script?: FakeScript;
    /** The ids of models the fake provider `faux` serves beside `faux-1`. */
    moreModels?: string[];
    /**
     * How long a slow answer of the `slow`, `handoff-clean`, `invoke-parked`, `invoke-parked-slow-lead` and
     * `desk-steer` scripts is held back.
     */
    delayMs?: number;
    /**
     * Those slow answers wait until the test calls `releaseRuns()` instead of `delayMs`. Each child starts with its gate
     * closed, so a child started again on the same instance holds them again until its own `releaseRuns()`.
     */
    holdSlowAnswers?: boolean;
    realModels?: boolean;
    /** Live tests only: the model new conversations use with `realModels`, instead of the pi agent folder's default. */
    model?: string;
    checkModel?: string;
    holdStart?: boolean;
    /** A component holds each job at its lead's turn end with this line, as Email does for a removed account. */
    holdAtTurnEnd?: string;
    /** `false` applies no turn-end rule to leads (`true` by default), for tests about conversations, not jobs. */
    turnEndRule?: boolean;
    /** The child kills itself with `SIGKILL` the first time the Jobs component reaches this write point. */
    jobCrashAt?: WritePoint;
    /** The child kills itself with `SIGKILL` the first time the mail component reaches this write point. */
    mailCrashAt?: MailWritePoint;
    /** The child kills itself with `SIGKILL` the first time the reminders component reaches this write point. */
    reminderCrashAt?: ReminderWritePoint;
    /** The child kills itself with `SIGKILL` just before, or just after, the commit that creates the front desk. */
    deskCrashAt?: DeskCreatePoint;
    /**
     * The child kills itself with `SIGKILL` as the first steer of an agent (request id `steer:...`) has been placed
     * and its caller is still waiting, so the kill lands inside the steering tool call, before its result is saved.
     */
    killOnSteer?: boolean;
    /**
     * The child kills itself with `SIGKILL` in the `afterResume` of a component placed before the Jobs component: the
     * host has resumed and the inputs the repair owes are not yet delivered.
     */
    killAfterResume?: boolean;
    /**
     * The child kills itself with `SIGKILL` just before, or just after, the first storage commit that changes a seat
     * that already had one (a handoff or a seat change), and never lets the work after the kill run.
     */
    killAtSeatChange?: "before" | "after";
    /**
     * The child kills itself with `SIGKILL` just after the first storage commit that ends a task as failed, such as a
     * run on a model error, so nothing has acted on the failure.
     */
    killAtTaskFailure?: boolean;
    /**
     * Adds the network listener, with a `[network]` section on the loopback address written to the instance's
     * `config.toml` before the daemon starts. It listens on a free port, which `networkPort()` gives.
     */
    networkListener?: boolean;
    /** With `networkListener`: listens on this port, so a restart finds the same address (see `freeLoopbackPort`). */
    fixedPort?: number;
    /** With `networkListener`: keeps the component and writes no `[network]` section, so it opens no port. */
    omitNetworkSection?: boolean;
    /**
     * The time (an ISO instant) the schedules' test clock starts at. With it, the child's operation `test.setClock`
     * moves the clock forward or back; without it, the real clock runs.
     */
    scheduleClock?: string;
    /**
     * The time (an ISO instant) the mail component's test clock starts at. With it, the child's operation
     * `test.mail.clock.set` moves the clock forward or back; without it, the real clock runs.
     */
    mailClock?: string;
    /** The OAuth endpoints the mail component uses, in place of the providers' own: the fake provider's. */
    oauthEndpoints?: ProviderEndpoints;
    /** Durations the daemon is started with in place of the built-in ones, such as `SHORT_READ_PERIOD_MS`. */
    timings?: Partial<Timings>;
    /** Starts the child without `PI_CODING_AGENT_DIR`, so the daemon uses its own pi agent folder, `<state dir>/pi-agent`. */
    ownPiAgentFolder?: boolean;
    /** Gives the daemon the fake sign-in providers (`fake_sign_in_provider.ts`); `reportDeviceCodeEntered()` drives them. */
    signInProviders?: boolean;
};

export type DaemonProcess = {
    pid: number;
    ready: Promise<void>;
    invoke(op: string, input: unknown): Promise<unknown>;
    release(): void;
    /** Lets the held answers through, now and from then on: those of the gated scripts and of `holdSlowAnswers`. */
    releaseRuns(): void;
    /** With `signInProviders`: tells the fake device-code flow the code was entered, so a login waiting for it completes. */
    reportDeviceCodeEntered(): void;
    /** With `signInProviders`: tells the fake browser-redirect flow the browser finished, so its pasted-code prompt is withdrawn. */
    reportBrowserRedirect(): void;
    /** The port the network listener is in use on; rejects when it listens on none. */
    networkPort(): Promise<number>;
    stderr(): string;
    signal(sig: NodeJS.Signals): void;
    kill9(): void;
    exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
};

type Reply = { id: number; result?: unknown; error?: { code: ServiceErrorCode; message: string } };
type Pending = { resolve(result: unknown): void; reject(error: Error): void };

function isReply(message: unknown): message is Reply {
    return typeof message === "object" && message !== null && typeof (message as Reply).id === "number";
}

function isReadyMessage(message: unknown): boolean {
    return typeof message === "object" && message !== null && (message as { ready?: unknown }).ready === true;
}

function directoryFlags(hermetic: HermeticEnv): string[] {
    return [
        "--config-dir",
        hermetic.configDir,
        "--state-dir",
        hermetic.stateDir,
        "--data-dir",
        hermetic.dataDir,
        "--runtime-dir",
        hermetic.runtimeDir,
    ];
}

function childEnv(options: StartDaemonOptions): NodeJS.ProcessEnv {
    if (!options.ownPiAgentFolder) return options.hermetic.env;
    const { PI_CODING_AGENT_DIR: _external, ...own } = options.hermetic.env;
    return own;
}

function childSwitches(options: StartDaemonOptions): string {
    const { hermetic: _hermetic, ...switches } = options;
    return JSON.stringify(switches);
}

/**
 * Starts a daemon child on `options.hermetic`. It is killed when the test that started it ends, or the file when
 * started outside a test (`cleanup.ts`); a test that stops or kills it itself first is fine.
 */
export function startDaemon(options: StartDaemonOptions): DaemonProcess {
    const child = fork(CHILD_ENTRY, [childSwitches(options), ...directoryFlags(options.hermetic)], {
        env: childEnv(options),
        cwd: options.hermetic.root,
        stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    guardProcess(child, options.hermetic.root);
    let stderrText = "";
    child.stderr?.on("data", (chunk) => {
        stderrText += chunk;
    });

    const pending = new Map<number, Pending>();
    let nextId = 1;
    let hasExited = false;
    const readyMessage = Promise.withResolvers<void>();

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.on("exit", (code, signal) => {
            hasExited = true;
            const failure = new Error(`The daemon child exited (code ${code}, signal ${signal}) before answering`);
            for (const request of pending.values()) request.reject(failure);
            pending.clear();
            resolve({ code, signal });
        });
        // `close` follows `exit` once stderr has been read to its end, so the rejection can carry the child's error.
        child.on("close", (code, signal) => {
            const detail = stderrText.trim();
            const reason = `The daemon child exited (code ${code}, signal ${signal}) before answering`;
            readyMessage.reject(new Error(detail ? `${reason}: ${detail}` : reason));
        });
    });

    child.on("message", (message) => {
        if (isReadyMessage(message)) readyMessage.resolve();
        if (!isReply(message)) return;
        const request = pending.get(message.id);
        if (!request) return;
        pending.delete(message.id);
        if (message.error) request.reject(new ServiceError(message.error.code, message.error.message));
        else request.resolve(message.result);
    });

    function invoke(op: string, input: unknown): Promise<unknown> {
        if (hasExited) return Promise.reject(new Error(`The daemon child has exited; cannot invoke ${op}`));
        const id = nextId++;
        return new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject });
            child.send({ id, op, input }, (error) => {
                if (!error) return;
                pending.delete(id);
                reject(error);
            });
        });
    }

    async function confirmReady(): Promise<void> {
        await within(readyMessage.promise, READY_POLL_TIMEOUT_MS, "the daemon child to become ready");
        const status = (await invoke("daemon.status", {})) as DaemonStatus;
        if (status.phase !== "ready") throw new Error(`daemon.status reported ${status.phase} after the ready message`);
    }

    deferCleanup(async () => {
        if (!hasExited) child.kill("SIGKILL");
        await exited;
    });

    const ready = confirmReady();
    // A test that never awaits `ready` must not crash on the rejection of a child that exits early.
    ready.catch(() => undefined);

    return {
        pid: child.pid ?? 0,
        ready,
        invoke,
        release: () => child.send({ release: true }),
        releaseRuns: () => child.send({ releaseRuns: true }),
        reportDeviceCodeEntered: () => child.send({ deviceCodeEntered: true }),
        reportBrowserRedirect: () => child.send({ browserRedirected: true }),
        networkPort: async () => {
            const state = (await invoke(NETWORK_STATE_OPERATION, {})) as { port?: number };
            if (state.port === undefined) throw new Error("The daemon child has no network port in use");
            return state.port;
        },
        stderr: () => stderrText,
        signal: (sig) => child.kill(sig),
        kill9: () => child.kill("SIGKILL"),
        exited,
    };
}

/**
 * The daemon's startup and shutdown (S-002 Lifecycle, REQ-002 to REQ-005, REQ-007). Startup is eight steps in a fixed
 * order. A failing step is logged with its number, name and cause, the earlier steps are undone, and `exited` settles
 * with 1. Shutdown undoes the same steps in reverse and settles with 0, or with 1 when it overruns the stop bound. A
 * storage failure runs the shutdown without closing the host and settles with 1. `runDaemon` never throws.
 */

import type { Provider } from "@earendil-works/pi-ai";
import { type Accounts, createAccounts } from "../accounts/accounts.ts";
import { type Admission, createAdmission } from "../admission/admission.ts";
import { createAdmissionGate } from "../admission/admission_extension.ts";
import { type ConfigSection, type LoadedConfig, loadConfig } from "../config/config_file.ts";
import { createConfigStore } from "../config/config_writer.ts";
import type { ComponentShape, CoreApi } from "../core/api/component.ts";
import { createInstanceFeed, type InstanceFeed } from "../feed/instance_feed.ts";
import { createObservationFeed, type ObservationFeed } from "../feed/observation_feed.ts";
import {
    type Extension,
    type HarnessHost,
    type HostDatabase,
    hostDatabase,
    type Models,
    openHarnessHost,
    type SqliteDatabase,
    type Storage,
} from "../host/harness_host.ts";
import { logCompactionFailures, watchModelFailures } from "../host/host_observation.ts";
import { componentToolsExtension } from "../host/intern_tools.ts";
import { recordOpenedVersions, runningVersions } from "../host/versions.ts";
import {
    checkJobSchemaVersion,
    createJobStore,
    JobSchemaTooNewError,
    type JobStore,
    migrateJobStore,
} from "../jobs/job_store.ts";
import { createModelErrors, type ModelErrors, modelsInUse } from "../models/model_errors.ts";
import { createModelRuntime, type InternModels, resolvePiAgentFolder } from "../models/model_runtime.ts";
import { createSignIn, type SignIn } from "../models/signin.ts";
import { conversationControlOperations } from "../service/conversation_control_operations.ts";
import { conversationReadOperations } from "../service/conversation_read_operations.ts";
import { feedOperations } from "../service/feed_operations.ts";
import { modelErrorOperations } from "../service/model_error_operations.ts";
import { modelSignInOperations } from "../service/model_signin_operations.ts";
import { type Catalogue, createCatalogue, type DaemonPhase, type Operation } from "../service/operations.ts";
import { runtimeReadOperations } from "../service/runtime_read_operations.ts";
import { type StatusSources, statusOperation } from "../service/status_operation.ts";
import { createFileChangeHub, type FileChangeHub } from "../skills/file_store.ts";
import { DEFAULT_TIMINGS, type Timings, WORKER_THREAD_COUNT } from "./constants.ts";
import { type CoreParts, createCoreApi } from "./core_api.ts";
import type { Logger } from "./logger.ts";
import { acquireOwnership } from "./ownership.ts";
import { isReportableStateDir, readStartupReport, type StartupReport, writeStartupReport } from "./startup_report.ts";
import {
    ensureInstanceDirs,
    InstanceDirError,
    type InstanceDirFlags,
    type InstanceDirs,
    resolveInstanceDirs,
} from "./state_layout.ts";

const DATABASE_STEP = 4;
const LAST_STEP = 8;
// The error pi-durable's SQLite migrations throw when the file's data is newer than the library's (no error class).
const NEWER_DURABLE_SCHEMA_MESSAGE = /SQLite schema version \d+ is newer than supported version/;

/**
 * What the core's operations and components get: the component API (ADR-017 decision 1), which is all a component
 * outside the core sees of it, and the core's own parts besides.
 */
export type ServiceContext = CoreApi & {
    host: HarnessHost;
    admission: Admission;
    models: InternModels;
    modelErrors: ModelErrors;
    signIn: SignIn;
    feed: ObservationFeed;
    instanceFeed: InstanceFeed;
    status: StatusSources;
    catalogue: Catalogue;
    jobStore: JobStore;
    fileChanges: FileChangeHub;
};

/**
 * A component as the daemon runs it: a `ComponentDefinition` whose hooks and operations get the service context, with
 * the pi-durable extensions of the core components. A component outside the core is a `ComponentDefinition`, which sees
 * only the `CoreApi` part of the context. The daemon installs a component's `tools` as the extension `intern.<name>`
 * (ADR-017 decision 4), and reads its sections and operations with those it is given apart.
 */
export type DaemonComponent = ComponentShape<ServiceContext> & {
    extensions?: readonly Extension[];
    /** Installed like `extensions` but left out of the default selection: a conversation selects them by name. */
    optInExtensions?: readonly Extension[];
};

export type DaemonOptions = CoreParts & {
    /** Providers a test registers on every pi `ModelRuntime`; `bob serve` never sets it. */
    testProviders?: readonly Provider[];
    flags: InstanceDirFlags & { verbose?: boolean };
    env: NodeJS.ProcessEnv;
    homeDir: string;
    logger: Logger;
    /** Sections besides the components' own, read first. A section given twice is read once. */
    sections?: readonly ConfigSection<unknown>[];
    components?: readonly DaemonComponent[];
    /** Operations besides the components' own. */
    // biome-ignore lint/suspicious/noExplicitAny: the operations have differing input and output types
    operations?: readonly Operation<ServiceContext, any, any>[];
    /** Test-only: replaces the built-in worker-thread count. */
    workerThreadCount?: number;
    /** Test-only: replaces durations of `DEFAULT_TIMINGS`, so a test waits for an outcome, not a length of time. */
    timings?: Partial<Timings>;
    /** Test-only: replaces the timer of the stop bound, so a test chooses when the bound passes. */
    startStopBound?: StopBoundTimer;
    /**
     * Test-only: replaces the models handed to the harness, to use the fake model. Called again after a reading of the
     * pi agent folder that opened a new pi `ModelRuntime`.
     */
    prepareModels?: (models: InternModels) => Models;
    /** Test-only: replaces the SQLite storage, to make it fail. */
    openStorage?: (database: SqliteDatabase) => Promise<Storage>;
    /** Test-only: wraps the database the job store writes to, to make a write fail. */
    wrapJobDatabase?: (database: HostDatabase) => HostDatabase;
    /**
     * The accounts layer, which the wiring also hands to the components that keep accounts; the daemon opens its
     * secrets store at step 3. Without one the daemon makes its own.
     */
    accounts?: Accounts;
};

/** The component's extensions, its tools' extension after the ones it gives itself. */
function extensionsOf(component: DaemonComponent): readonly Extension[] {
    const { extensions = [], tools = [] } = component;
    return tools.length === 0 ? extensions : [...extensions, componentToolsExtension(component.name, tools)];
}

/** Calls `onPassed` once `boundMs` has passed, unless the returned function cancels it first. */
export type StopBoundTimer = (onPassed: () => void, boundMs: number) => () => void;

const realStopBoundTimer: StopBoundTimer = (onPassed, boundMs) => {
    const timer = setTimeout(onPassed, boundMs);
    return () => clearTimeout(timer);
};

export type RunningDaemon = {
    catalogue: Catalogue;
    phase(): DaemonPhase;
    /**
     * Reports "stopping" and starts the shutdown, or joins the one already running, before it returns: the promise it
     * returns does no more work, it waits for that shutdown and settles with `exited`'s status.
     */
    stop(): Promise<number>;
    exited: Promise<number>;
};

const STEP_NAMES = {
    loadConfiguration: "load configuration",
    ensureDirectories: "ensure directories",
    takeOwnership: "take ownership",
    createModelRuntime: "create model runtime",
    checkModels: "check models",
    ensureWorkspaces: "ensure workspaces",
    restoreAndResume: "restore admission and resume",
    startComponents: "start components",
} as const;

class StartupFailure extends Error {
    readonly step: number;
    readonly stepName: string;

    constructor(step: number, stepName: string, cause: unknown) {
        super(cause instanceof Error ? cause.message : String(cause), { cause });
        this.name = "StartupFailure";
        this.step = step;
        this.stepName = stepName;
    }
}

type Undo = () => Promise<void>;

/** Resolves the directories, falling back to the defaults when the flags are invalid so `daemon.status` still has some. */
function resolveDirs(options: DaemonOptions): { dirs: InstanceDirs; failure?: StartupFailure } {
    const { flags, env, homeDir } = options;
    try {
        return { dirs: resolveInstanceDirs({ flags, env, homeDir }) };
    } catch (error) {
        const dirs = resolveInstanceDirs({ flags: {}, env, homeDir });
        if (error instanceof InstanceDirError)
            return { dirs, failure: new StartupFailure(2, STEP_NAMES.ensureDirectories, error) };
        throw error;
    }
}

function causeChain(error: unknown): unknown[] {
    const chain: unknown[] = [];
    for (let link = error; link !== undefined && chain.length < 10; link = (link as Error | undefined)?.cause) {
        chain.push(link);
    }
    return chain;
}

/**
 * Whether step 4 refused the database: its job schema (the core's version or a component's, ADR-017 decision 3) or its
 * pi-durable data is newer than this release's.
 */
function isUnreadableDatabase(failure: StartupFailure): boolean {
    if (failure.step !== DATABASE_STEP) return false;
    return causeChain(failure).some(
        (link) =>
            link instanceof JobSchemaTooNewError ||
            (link instanceof Error && NEWER_DURABLE_SCHEMA_MESSAGE.test(link.message)),
    );
}

export function runDaemon(options: DaemonOptions): RunningDaemon {
    const { logger } = options;
    const accounts = options.accounts ?? createAccounts();
    const components = options.components ?? [];
    const sections = [
        ...new Set([...(options.sections ?? []), ...components.flatMap((component) => component.sections ?? [])]),
    ];
    const workerThreadCount = options.workerThreadCount ?? WORKER_THREAD_COUNT;
    const timings: Timings = { ...DEFAULT_TIMINGS, ...options.timings };
    const startedAt = new Date();
    const versions = runningVersions();
    const undoStack: Undo[] = [];
    const startedComponents: DaemonComponent[] = [];
    let phase: DaemonPhase = "starting";
    let admission: Admission | undefined;
    let modelRuntime: InternModels | undefined;
    let modelErrors: ModelErrors | undefined;
    let isHostClosedByStorageFailure = false;
    const serviceLabel = options.env.BOB_SERVICE_LABEL || null;
    let furthestStep = 0;
    let isFurthestStepRead = false;
    let reportWrites: Promise<void> = Promise.resolve();

    const { dirs, failure: pathFailure } = resolveDirs(options);
    const folder = resolvePiAgentFolder(options.env, dirs.stateDir);
    const status: StatusSources = {
        phase: () => phase,
        startedAt,
        versions,
        dirs,
        admission: () => admission?.state() ?? { capacity: workerThreadCount, active: [], waiting: [] },
        components: () => Object.assign({}, ...components.map((component) => component.status?.() ?? {})),
        noDefaultModel: () => (modelRuntime?.noDefaultModel() ? { piAgentDir: folder.path, own: folder.isOwn } : null),
        defaultModel: () => modelRuntime?.defaultChoice() ?? null,
        modelErrors: async () => modelErrors?.list() ?? [],
    };
    // The operations are rejected by phase until ready, so the context is complete by the time any of them runs.
    const context = { status, dirs, logger, timings, accounts } as ServiceContext;
    Object.assign(context, createCoreApi(context, options));
    const catalogue = createCatalogue<ServiceContext>(
        [
            statusOperation,
            ...conversationReadOperations,
            ...runtimeReadOperations,
            ...modelSignInOperations,
            ...modelErrorOperations,
            ...conversationControlOperations,
            ...feedOperations,
            ...(options.operations ?? []),
            ...components.flatMap((component) => component.operations ?? []),
        ],
        { context, phase: () => phase, logger },
    );
    context.catalogue = catalogue;

    /** Writes the startup report after the earlier writes; a write that fails is logged and never stops the startup. */
    function reportStartup(
        update: Pick<Partial<StartupReport>, "ready" | "unreadableDatabase" | "noDefaultModel"> & {
            failure?: StartupFailure;
            reachedStep?: number;
        },
    ): Promise<void> {
        reportWrites = reportWrites.then(() => writeReport(update));
        return reportWrites;
    }

    async function writeReport(update: Parameters<typeof reportStartup>[0]): Promise<void> {
        if (pathFailure) return;
        try {
            if (!(await isReportableStateDir(dirs.stateDir))) return;
            if (!isFurthestStepRead) {
                isFurthestStepRead = true;
                furthestStep = (await readStartupReport(dirs.stateDir).catch(() => undefined))?.furthestStep ?? 0;
            }
            furthestStep = Math.max(furthestStep, update.reachedStep ?? 0);
            await writeStartupReport(dirs.stateDir, {
                format: 1,
                version: versions.intern,
                pid: process.pid,
                serviceLabel,
                furthestStep,
                failedStep: update.failure?.step ?? null,
                failedStepName: update.failure?.stepName ?? null,
                reason: update.failure?.message ?? null,
                unreadableDatabase: update.unreadableDatabase ?? false,
                ready: update.ready ?? false,
                ...(update.ready && { noDefaultModel: update.noDefaultModel ?? false }),
            });
        } catch (error) {
            logger.error("could not write the startup report", {
                cause: error instanceof Error ? error.message : String(error),
            });
        }
    }

    async function step<T>(number: number, name: string, action: () => Promise<T>): Promise<T> {
        logger.debug("startup step", { step: number, name });
        await reportStartup({ reachedStep: number });
        try {
            return await action();
        } catch (error) {
            throw new StartupFailure(number, name, error);
        }
    }

    async function undoAll(): Promise<void> {
        for (const component of startedComponents.splice(0).reverse()) {
            await component.stop?.().catch((error: unknown) => logUndoError(`component ${component.name}`, error));
        }
        for (const undo of undoStack.splice(0).reverse()) {
            await undo().catch((error: unknown) => logUndoError("startup step", error));
        }
    }

    function logUndoError(what: string, error: unknown): void {
        logger.error(`could not undo ${what}`, { cause: error instanceof Error ? error.message : String(error) });
    }

    async function openModelRuntime(): Promise<{
        models: InternModels;
        signIn: SignIn;
        host: HarnessHost;
        gateAdmission: Admission;
        jobStore: JobStore;
        errors: ModelErrors;
    }> {
        const models = await createModelRuntime({
            folder,
            providers: options.testProviders,
            readPeriodMs: timings.piAgentReadPeriodMs,
            onReadError: (error) => logger.error("could not read the pi agent folder again", { cause: error.message }),
        });
        undoStack.push(() => models.close());
        modelRuntime = models;
        const signIn = createSignIn({ models, idleMs: timings.signInIdleMs, logger });
        undoStack.push(() => signIn.stop());
        const gate = createAdmissionGate();
        let prepared = options.prepareModels?.(models);
        // Registered before any component's listener, so those find the fake model in the new registry.
        models.onReading(({ hasChanged }) => {
            if (hasChanged) prepared = options.prepareModels?.(models);
        });
        const harnessModels = () => prepared ?? models.current();
        const host = await openHarnessHost({
            databaseFile: dirs.databaseFile,
            models: harnessModels,
            harnessSettings: models.harnessSettings,
            extensions: [gate.extension, ...components.flatMap(extensionsOf)],
            optInExtensions: components.flatMap((component) => component.optInExtensions ?? []),
            defaultCwd: dirs.dataDir,
            logger,
            // The core's and every component's schema version, before pi-durable opens the file (ADR-017 decision 3).
            beforeStorageOpen: (database) => checkJobSchemaVersion(database, components),
            ...(options.openStorage && { openStorage: options.openStorage }),
        });
        // After a storage failure the harness has already closed itself, and closing it again would only fail.
        undoStack.push(async () => {
            if (!isHostClosedByStorageFailure) await host.close();
        });
        const compactionLog = logCompactionFailures(host, logger);
        undoStack.push(async () => compactionLog.stop());
        const gateAdmission = createAdmission({ host, capacity: workerThreadCount, logger, gate });
        undoStack.push(async () => gateAdmission.stop());
        await migrateJobStore(hostDatabase(host), components);
        const jobDatabase = hostDatabase(host);
        // A failed write is a storage error: the daemon exits and the supervisor restarts it (S-002 REQ-007).
        const jobStore = createJobStore(options.wrapJobDatabase?.(jobDatabase) ?? jobDatabase, {
            onWriteFailure: (error) => void exitAfterFailure("job store write failed; the daemon exits", error),
        });
        // Subscribed here, before the host resumes, so a run resumed at startup is heard.
        const errors = createModelErrors({
            host,
            jobStore,
            models: harnessModels,
            streamSettings: models.harnessSettings.stream,
            readFolder: () => models.readNow(),
            modelsInUse: () => modelsInUse(context),
            checkTimeoutMs: timings.modelCheckTimeoutMs,
            logger,
        });
        modelErrors = errors;
        const failureWatch = watchModelFailures(host, {
            logger,
            jobNumber: async (jobId) => (await jobStore.getJob(jobId)).number,
            record: errors.record,
        });
        undoStack.push(async () => {
            // The status is answered while the daemon stops, when the database may be closed.
            modelErrors = undefined;
            await failureWatch.stop();
            await errors.stop();
        });
        return { models, signIn, host, gateAdmission, jobStore, errors };
    }

    async function runComponents(hook: "checkModels" | "ensureWorkspaces" | "repair" | "afterResume"): Promise<void> {
        for (const component of components) await component[hook]?.(context);
    }

    async function recordVersions(host: HarnessHost): Promise<void> {
        const result = await recordOpenedVersions(host, versions);
        if (!result.changed || !result.previous) return;
        logger.info("versions changed", {
            previousIntern: result.previous.intern,
            previousPi: result.previous.pi,
            intern: versions.intern,
            pi: versions.pi,
        });
    }

    async function prepareComponentFiles(loaded: LoadedConfig): Promise<LoadedConfig> {
        let current = loaded;
        for (const component of components) {
            current = (await component.prepareFiles?.({ dirs, config: current, logger })) ?? current;
        }
        return current;
    }

    async function startUp(): Promise<void> {
        if (pathFailure) throw pathFailure;
        let config = await step(1, STEP_NAMES.loadConfiguration, () => loadConfig(dirs.configFile, sections));
        await step(2, STEP_NAMES.ensureDirectories, () => ensureInstanceDirs(dirs));
        await step(3, STEP_NAMES.takeOwnership, async () => {
            const ownership = await acquireOwnership(dirs.stateDir);
            undoStack.push(() => ownership.release());
            accounts.openSecrets(dirs.secretsDir);
            config = await prepareComponentFiles(config);
        });
        const opened = await step(4, STEP_NAMES.createModelRuntime, async () => {
            const runtime = await openModelRuntime();
            const store = createConfigStore(dirs.configFile, sections, config);
            const feed = createObservationFeed({ host: runtime.host });
            undoStack.push(async () => feed.close());
            const fileChanges = createFileChangeHub();
            const instanceFeed = await createInstanceFeed({
                host: runtime.host,
                admission: runtime.gateAdmission,
                config: store,
                jobStore: runtime.jobStore,
                fileChanges,
                currentDeltas: () => components.flatMap((component) => component.currentDeltas?.() ?? []),
            });
            undoStack.push(async () => instanceFeed.close());
            Object.assign(context, {
                host: runtime.host,
                admission: runtime.gateAdmission,
                models: runtime.models,
                modelErrors: runtime.errors,
                signIn: runtime.signIn,
                jobStore: runtime.jobStore,
                config: store,
                feed,
                instanceFeed,
                fileChanges,
            });
            return runtime;
        });
        admission = opened.gateAdmission;
        await step(5, STEP_NAMES.checkModels, () => runComponents("checkModels"));
        await step(6, STEP_NAMES.ensureWorkspaces, () => runComponents("ensureWorkspaces"));
        await step(7, STEP_NAMES.restoreAndResume, async () => {
            await recordVersions(opened.host);
            await opened.gateAdmission.restore();
            await runComponents("repair");
            opened.host.resume();
            await runComponents("afterResume");
        });
        await step(8, STEP_NAMES.startComponents, async () => {
            for (const component of components) {
                await component.start?.(context);
                startedComponents.push(component);
            }
        });
    }

    let resolveExit: (status: number) => void = () => {};
    const exited = new Promise<number>((resolve) => {
        resolveExit = resolve;
    });

    let shutdownInFlight: Promise<void> | undefined;

    /**
     * Undoes everything within the stop bound: shutdown that code stalls by ignoring its abort ends with status 1.
     * The first request decides the status; a later request waits for that shutdown instead of starting another.
     */
    function shutDown(successStatus: number): Promise<void> {
        phase = "stopping";
        shutdownInFlight ??= undoWithinBound(successStatus);
        return shutdownInFlight;
    }

    async function undoWithinBound(successStatus: number): Promise<void> {
        const startBound = options.startStopBound ?? realStopBoundTimer;
        let cancelBound = () => {};
        const bound = new Promise<"overran">((resolve) => {
            cancelBound = startBound(() => resolve("overran"), timings.stopBoundMs);
        });
        const outcome = await Promise.race([undoAll().then(() => "finished" as const), bound]);
        cancelBound();
        if (outcome === "overran") {
            logger.error("shutdown did not finish within the bound", { boundMs: timings.stopBoundMs });
            resolveExit(1);
            return;
        }
        resolveExit(successStatus);
    }

    async function exitAfterFailure(description: string, error: unknown): Promise<void> {
        logger.error(description, { cause: error instanceof Error ? error.message : String(error) });
        await shutDown(1);
    }

    function watchHostAfterReady(host: HarnessHost): void {
        host.closed.then(
            (end) => {
                if (end.reason !== "failed") return;
                isHostClosedByStorageFailure = true;
                return exitAfterFailure("storage failed; the daemon exits", end.error);
            },
            (error: unknown) => exitAfterFailure("daemon failed after ready", error),
        );
    }

    startUp().then(
        async () => {
            if (shutdownInFlight) {
                // A shutdown began during startup (a failed job store write, or a stop): never ready. Components the
                // startup went on to start after the shutdown's undo ran are stopped here.
                await shutdownInFlight;
                await undoAll();
                return;
            }
            await reportStartup({
                reachedStep: LAST_STEP,
                ready: true,
                noDefaultModel: modelRuntime?.noDefaultModel() ?? false,
            });
            if (shutdownInFlight) {
                await shutdownInFlight;
                await undoAll();
                return;
            }
            phase = "ready";
            logger.info("ready", {
                stateDir: dirs.stateDir,
                intern: versions.intern,
                pi: versions.pi,
                workerThreads: workerThreadCount,
            });
            if (context.host) watchHostAfterReady(context.host);
        },
        async (error: unknown) => {
            phase = "stopping";
            const failure = error instanceof StartupFailure ? error : new StartupFailure(0, "startup", error);
            logger.error("startup failed", { step: failure.step, name: failure.stepName, cause: failure.message });
            if (shutdownInFlight) {
                // A stop made the step fail: the shutdown owns the report and the exit status. Only what the startup
                // added after the shutdown's undo ran is undone here, once the shutdown has finished.
                await shutdownInFlight;
                await undoAll();
                return;
            }
            await reportStartup({ failure, unreadableDatabase: isUnreadableDatabase(failure) });
            await undoAll();
            resolveExit(1);
        },
    );
    return {
        catalogue,
        phase: () => phase,
        stop() {
            return shutDown(0).then(() => exited);
        },
        exited,
    };
}

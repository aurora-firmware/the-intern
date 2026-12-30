/**
 * The model runtime (S-002 Model runtime): models and credentials come from the service account's pi agent folder and
 * are used in place (S-002 REQ-018, ADR-002 decision 5). The folder is only read here, except that the own folder's
 * default model is written through `writeDefault` and pi's credential store writes logins and OAuth refreshes to
 * `auth.json` under its own lock. The folder is read again once every reading period, 10 seconds unless a test starts
 * the daemon with a shorter one (S-001 REQ-027, ADR-014 decision 6). No pi-durable import.
 */
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
    type CredentialStore,
    getSupportedThinkingLevels,
    InMemoryModelsStore,
    type Provider,
} from "@earendil-works/pi-ai";
import { closeOpenAICodexWebSocketSessions } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { PI_AGENT_READ_PERIOD_MS } from "../daemon/constants.ts";
import { readPiSettings, writePiDefault } from "./pi_settings_file.ts";
import { type HarnessSettingsMapping, mapPiSettings } from "./settings_mapping.ts";

export type ModelChoice = { model: string; thinkingLevel?: string };
export type ModelChoiceCheck = { ok: true } | { ok: false; reason: string };

/** `hasChanged` is true when the folder's files differ from the reading before. */
export type ReadingListener = (reading: { hasChanged: boolean }) => void;

export type InternModels = {
    /** The current pi `ModelRuntime`: a new one replaces it when the folder's files change. */
    readonly models: ModelRuntime;
    /** The current pi `ModelRuntime`, for the harness's `models` function. */
    current(): ModelRuntime;
    harnessSettings: HarnessSettingsMapping;
    listModels(): { model: string; thinkingLevels: string[] }[];
    checkModelChoice(choice: ModelChoice): ModelChoiceCheck;
    defaultChoice(): ModelChoice | undefined;
    /** True while the settings name no default model. */
    noDefaultModel(): boolean;
    /**
     * Calls `listener` after every reading of the folder that succeeded, once its result is in place; returns the way
     * to remove it.
     */
    onReading(listener: ReadingListener): () => void;
    /** The pi agent folder in use. */
    readonly folder: PiAgentFolder;
    /** Reads the folder now; resolves once its own reading is done, after any reading already running. */
    readNow(): Promise<void>;
    /**
     * Sets the default model and thinking level in the own folder's settings, or removes them; fails for an external
     * folder.
     */
    writeDefault(choice: ModelChoice | null): Promise<void>;
    close(): Promise<void>;
};

/** The pi agent folder in use, and whether it is the instance's own one in the state directory. */
export type PiAgentFolder = { path: string; isOwn: boolean };

/**
 * Returns the folder `PI_CODING_AGENT_DIR` names, or `<state dir>/pi-agent` when it is unset or empty. The folder is
 * the own one when its resolved path is `<state dir>/pi-agent`; a symbolic link to it counts as external.
 */
export function resolvePiAgentFolder(env: NodeJS.ProcessEnv, stateDir: string): PiAgentFolder {
    const ownPath = join(stateDir, "pi-agent");
    const configured = env.PI_CODING_AGENT_DIR;
    if (!configured || resolve(configured) === resolve(ownPath)) return { path: ownPath, isOwn: true };
    return { path: configured, isOwn: false };
}

function readDefaultChoice(piSettings: Record<string, unknown>): ModelChoice | undefined {
    const { defaultProvider, defaultModel, defaultThinkingLevel } = piSettings;
    if (typeof defaultProvider !== "string" || typeof defaultModel !== "string") return undefined;
    const choice: ModelChoice = { model: `${defaultProvider}/${defaultModel}` };
    if (typeof defaultThinkingLevel === "string") choice.thinkingLevel = defaultThinkingLevel;
    return choice;
}

function checkChoice(models: ModelRuntime, choice: ModelChoice): ModelChoiceCheck {
    const separator = choice.model.indexOf("/");
    const model =
        separator > 0
            ? models.getModel(choice.model.slice(0, separator), choice.model.slice(separator + 1))
            : undefined;
    if (!model) {
        return { ok: false, reason: `Model "${choice.model}" is not in the model registry (expected provider/id).` };
    }
    if (choice.thinkingLevel === undefined) return { ok: true };
    const supported: string[] = getSupportedThinkingLevels(model);
    if (supported.includes(choice.thinkingLevel)) return { ok: true };
    return {
        ok: false,
        reason: `Thinking level "${choice.thinkingLevel}" is not supported by model "${choice.model}" (supported: ${supported.join(", ")}).`,
    };
}

/**
 * Stands in for pi's credential store while the folder has no `auth.json`: pi's own store would create the file. It
 * holds no logins and refuses to store one, so a login made with pi afterwards takes effect when the daemon restarts.
 */
function createNoLoginStore(authPath: string): CredentialStore {
    return {
        read: async () => undefined,
        list: async () => [],
        modify: async (providerId, fn) => {
            if ((await fn(undefined)) === undefined) return undefined;
            throw new Error(`No pi login at ${authPath}: log in to "${providerId}" with pi, then restart the daemon.`);
        },
        delete: async () => {},
    };
}

/** Calls `tick` every `periodMs` and returns the function that stops it. The timer never keeps the process alive. */
export type Schedule = (tick: () => Promise<void>, periodMs: number) => () => void;

const intervalSchedule: Schedule = (tick, periodMs) => {
    const timer = setInterval(() => void tick(), periodMs);
    timer.unref();
    return () => clearInterval(timer);
};

/** The file's size and modification time, or `absent`. */
async function fileStamp(path: string): Promise<string> {
    try {
        const { size, mtimeMs } = await stat(path);
        return `${size}:${mtimeMs}`;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
        throw error;
    }
}

type FolderState = { settings: Record<string, unknown>; stamp: string };

async function readFolder(piAgentDir: string): Promise<FolderState> {
    const settings = await readPiSettings(join(piAgentDir, "settings.json"));
    const [auth, models] = await Promise.all([
        fileStamp(join(piAgentDir, "auth.json")),
        fileStamp(join(piAgentDir, "models.json")),
    ]);
    return { settings, stamp: JSON.stringify([settings, auth, models]) };
}

/**
 * Opens a pi `ModelRuntime` on the folder. The own folder gets pi's file credential store, so a login can create
 * `auth.json`. An external folder without an `auth.json` has no logins and never gets the file. Each test provider is
 * registered on the runtime it opens.
 */
async function openRuntime(folder: PiAgentFolder, providers: readonly Provider[]): Promise<ModelRuntime> {
    const authPath = join(folder.path, "auth.json");
    const hasAuth = folder.isOwn || (await fileStamp(authPath)) !== "absent";
    const runtime = await ModelRuntime.create({
        authPath,
        ...(!hasAuth && { credentials: createNoLoginStore(authPath) }),
        modelsPath: join(folder.path, "models.json"),
        allowModelNetwork: false,
        // The catalog cache would add a models-store.json to the folder, and nothing refreshes a catalog offline.
        modelsStore: new InMemoryModelsStore(),
    });
    for (const provider of providers) runtime.registerNativeProvider(provider);
    return runtime;
}

export type ModelRuntimeOptions = {
    folder: PiAgentFolder;
    /** The reading period: `PI_AGENT_READ_PERIOD_MS` unless a test starts the daemon with a shorter one. */
    readPeriodMs?: number;
    /** Replaces the timer of the re-read, so a test fires it by hand. */
    schedule?: Schedule;
    /** Receives the error of a re-read that failed; the state stays as it was. */
    onReadError?: (error: Error) => void;
    /** Providers a test adds to every pi `ModelRuntime` opened, the first and each one a reading opens. */
    providers?: readonly Provider[];
};

/**
 * Opens the pi agent folder's model registry and settings, and reads the folder again once every reading period. A
 * missing `auth.json` leaves the registry without logins until the file appears.
 */
export async function createModelRuntime(options: ModelRuntimeOptions): Promise<InternModels> {
    const {
        folder,
        readPeriodMs = PI_AGENT_READ_PERIOD_MS,
        schedule = intervalSchedule,
        onReadError,
        providers = [],
    } = options;
    let runtime = await openRuntime(folder, providers);
    let state = await readFolder(folder.path);
    const harnessSettings = mapPiSettings(state.settings);
    const listeners = new Set<ReadingListener>();
    let isClosed = false;

    const reportError = (error: unknown) => onReadError?.(error instanceof Error ? error : new Error(String(error)));

    /** Reads the folder and takes over what changed. Returns undefined for a reading that failed or came too late. */
    async function readOnce(): Promise<{ hasChanged: boolean } | undefined> {
        try {
            const next = await readFolder(folder.path);
            const hasChanged = next.stamp !== state.stamp;
            const nextRuntime = hasChanged ? await openRuntime(folder, providers) : runtime;
            if (isClosed) return undefined;
            runtime = nextRuntime;
            state = next;
            return { hasChanged };
        } catch (error) {
            reportError(error);
            return undefined;
        }
    }

    async function reread(): Promise<void> {
        if (isClosed) return;
        const reading = await readOnce();
        if (reading === undefined) return;
        for (const listener of [...listeners]) {
            try {
                listener(reading);
            } catch (error) {
                reportError(error);
            }
        }
    }

    // The timer's readings and `readNow()` run one after the other on this chain (ADR-018 decision 4).
    let chain: Promise<void> = Promise.resolve();
    const readOnChain = (): Promise<void> => {
        const reading = chain.then(reread);
        chain = reading;
        return reading;
    };

    const stopTimer = schedule(readOnChain, readPeriodMs);
    return {
        get models() {
            return runtime;
        },
        current: () => runtime,
        harnessSettings,
        listModels: () =>
            runtime.getModels().map((model) => ({
                model: `${model.provider}/${model.id}`,
                thinkingLevels: getSupportedThinkingLevels(model),
            })),
        checkModelChoice: (choice) => checkChoice(runtime, choice),
        defaultChoice: () => readDefaultChoice(state.settings),
        noDefaultModel: () => readDefaultChoice(state.settings) === undefined,
        onReading: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        folder,
        readNow: readOnChain,
        writeDefault: (choice) => writePiDefault(folder, choice),
        close: async () => {
            isClosed = true;
            stopTimer();
            closeOpenAICodexWebSocketSessions();
        },
    };
}

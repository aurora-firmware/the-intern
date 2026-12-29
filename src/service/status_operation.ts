/**
 * The `daemon.status` operation (S-002 Status, REQ-003, REQ-011, REQ-020, REQ-024): the daemon's phase, versions,
 * instance directories, worker-thread capacity and pi agent errors, and the fields the components add, such as Email's `mailAccounts`. It is
 * allowed in every phase so it can report `starting` until ready.
 */
import type { AdmissionSnapshot } from "../admission/admission.ts";
import type { InstanceDirs } from "../daemon/state_layout.ts";
import type { Versions } from "../host/versions.ts";
import type { ModelErrorStatus } from "../models/model_errors.ts";
import type { ModelChoice } from "../models/model_runtime.ts";
import { type DaemonPhase, defineOperation } from "./operations.ts";

export type StatusSources = {
    phase(): DaemonPhase;
    startedAt: Date;
    versions: Versions;
    dirs: InstanceDirs;
    admission(): AdmissionSnapshot;
    /** The fields the components add (ADR-017 decision 1); the daemon's own fields win over one of the same name. */
    components?(): Record<string, unknown>;
    /** `null` until the model runtime opens and while pi agent's settings name a default model. */
    noDefaultModel?(): { piAgentDir: string; own: boolean } | null;
    /** The model pi agent's settings name as the default, with its thinking level; `null` while they name none. */
    defaultModel?(): ModelChoice | null;
    /** The pi agent errors; none until the database opens. */
    modelErrors?(): Promise<ModelErrorStatus[]>;
};

export type NoDefaultModelStatus = { piAgentDir: string; own: boolean; message: string };

/** Where pi's documentation says how to manage an external pi agent folder. */
export const PI_DOCUMENTATION_URL = "https://docs.pi.dev";

export type DaemonStatus = {
    phase: DaemonPhase;
    startedAt: string;
    versions: Versions;
    instance: { configDir: string; stateDir: string; dataDir: string; runtimeDir: string };
    workerThreads: { count: number; inUse: number; waiting: { conversationId: string; position: number }[] };
    noDefaultModel: NoDefaultModelStatus | null;
    defaultModel: ModelChoice | null;
    modelErrors: ModelErrorStatus[];
} & { readonly [componentField: string]: unknown };

export const statusOperation = defineOperation<{ status: StatusSources }, Record<string, never>, DaemonStatus>({
    name: "daemon.status",
    kind: "read",
    phases: ["starting", "ready", "stopping"],
    parse: () => ({}),
    async run({ status }) {
        const admission = status.admission();
        const { configDir, stateDir, dataDir, runtimeDir } = status.dirs;
        return {
            phase: status.phase(),
            startedAt: status.startedAt.toISOString(),
            versions: status.versions,
            instance: { configDir, stateDir, dataDir, runtimeDir },
            workerThreads: {
                count: admission.capacity,
                inUse: admission.active.length,
                waiting: admission.waiting,
            },
            ...componentFields(status.components?.() ?? {}),
            noDefaultModel: noDefaultModelStatusOf(status.noDefaultModel?.() ?? null),
            defaultModel: status.defaultModel?.() ?? null,
            modelErrors: (await status.modelErrors?.()) ?? [],
        };
    },
});

const DAEMON_FIELDS = new Set([
    "phase",
    "startedAt",
    "versions",
    "instance",
    "workerThreads",
    "noDefaultModel",
    "defaultModel",
    "modelErrors",
]);

function componentFields(fields: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(fields).filter(([name]) => !DAEMON_FIELDS.has(name)));
}

function noDefaultModelStatusOf(missing: { piAgentDir: string; own: boolean } | null): NoDefaultModelStatus | null {
    if (!missing) return null;
    const { piAgentDir, own } = missing;
    const message = own
        ? `There is no default model in The Intern's pi agent folder ${piAgentDir}. Sign in to a model provider with ` +
          "`bob models signin <provider>` or on the Models page of the web interface, and choose a default model " +
          "there. Roles that have their own model still run."
        : `There is no default model in the pi agent folder ${piAgentDir}. The folder is external to The Intern and ` +
          `managed with pi: see pi's documentation at ${PI_DOCUMENTATION_URL}. Roles that have their own model still run.`;
    return { piAgentDir, own, message };
}

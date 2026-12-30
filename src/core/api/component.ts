/**
 * The component API (ADR-017 decision 1): the one shape of a component, and the core it reaches through its hooks and
 * operations. Each hook runs at its S-002 REQ-002 startup step. A component's tools become the pi-durable extension
 * `intern.<name>`, which roles and seating select by that name.
 */
import type { Accounts } from "../../accounts/accounts.ts";
import type { ConfigSection, LoadedConfig } from "../../config/config_file.ts";
import type { ConfigStore } from "../../config/config_writer.ts";
import type { Timings } from "../../daemon/constants.ts";
import type { Logger } from "../../daemon/logger.ts";
import type { InstanceDirs } from "../../daemon/state_layout.ts";
import type { SteerInput } from "../../host/steering.ts";
import type { ComponentSchema, JobStore } from "../../jobs/job_store.ts";
import type { JobTurnEndHook } from "../../jobs/turn_end_rule.ts";
import type { ModelErrors } from "../../models/model_errors.ts";
import type { LeadPromptPart } from "../../prompt/role_prompt.ts";
import type { RoleReferenceSource } from "../../roles/role_catalog.ts";
import type { Seat, SeatOverrides } from "../../roles/role_model.ts";
import type { CreateJobRequest, JobView } from "../../service/job_operations.ts";
import type { Caller, DaemonPhase, Operation } from "../../service/operations.ts";
import type { FileStore } from "../../skills/file_store.ts";
import type { WorkspaceReferenceSource } from "../../workspaces/workspace_registry.ts";
import type { InternTool } from "./tool.ts";

/**
 * Jobs: creating one, its lead, the job record reads and writes components make, a component's own transactions, the
 * status-change and read hooks (ADR-017 decision 2), and idempotent results.
 */
export type CoreJobs = Pick<
    JobStore,
    | "getJob"
    | "jobByKey"
    | "listJobs"
    | "listHistory"
    | "readAnswerFile"
    | "transaction"
    | "read"
    | "onStatusChange"
    | "onRead"
    | "onLeadMark"
> & {
    /** Creates a job and starts its lead, as `jobs.create` does for the caller (S-004 REQ-002). */
    create(request: CreateJobRequest, caller: Caller): Promise<JobView>;
    /**
     * Offers a hook the daemon asks at an In progress lead's turn end, and at startup, before the reminder rule; a
     * line it answers blocks the job held (CR-011). Returns the function that removes the hook.
     */
    onTurnEnd(hook: JobTurnEndHook): () => void;
    /** The role the job's lead was first seated with: the one its creation named, or the default lead role. */
    startingRole(jobId: string): Promise<string>;
    /** The job's lead conversation; undefined until the lead is seated. */
    leadConversation(jobId: string): Promise<string | undefined>;
    /**
     * Runs `create` once for the scope and key and records its result; a repeat returns the recorded result. A key
     * that is empty or too long is refused with `HostInvalidKeyError`.
     */
    resultOnce<T>(input: { scope: string; key: string }, create: () => Promise<T>): Promise<T>;
};

/** What a component reads of a conversation. */
export type ConversationFacts = {
    jobId: string | null;
    isLead: boolean;
    role: string;
    /** The names of the tools its seat is offered. */
    tools: readonly string[];
};

export type CoreConversations = {
    /** Steers the conversation, as `conversations.steer` does; a closed one refuses with `ConversationClosedError`. */
    steer(conversationId: string, input: SteerInput): Promise<{ held: boolean; submissionId?: string }>;
    /** The conversation's job, whether it is the lead, and its seat's role and tools; undefined for an unknown one. */
    read(conversationId: string): Promise<ConversationFacts | undefined>;
    /** The way in of the latest team member input the conversation took; undefined when it took none. */
    latestWayIn(conversationId: string): Promise<string | undefined>;
};

export type CoreRoles = {
    exists(role: string): boolean;
    /** The seat a job's agent of the role gets; a refused one throws `RoleRefusedError`. */
    seatFor(role: string, overrides?: SeatOverrides): Seat;
    /** Names what refers to a role, so `roles.remove` refuses to remove it. */
    addReferenceSource(source: RoleReferenceSource): void;
};

export type CoreAgents = {
    /**
     * Adds a part to the system prompt of every lead, as a section of its own after the role's instructions. Call it
     * at step 5; the part's `read` runs before each model request of a lead.
     */
    addLeadPromptPart(part: LeadPromptPart): void;
};

/** The pi agent errors (ADR-019): the hook a component is told one starts by. */
export type CoreModelErrors = Pick<ModelErrors, "onStarted">;

/**
 * The file store, the only writer of instruction files (ADR-009 decision 5): a write may carry the version token of a
 * read and is then refused `conflict` when the file changed since, and each write tells the feed with `announce`.
 */
export type CoreFiles = Pick<FileStore, "read" | "write" | "remove">;

export type CoreWorkspaces = {
    isRegistered(path: string): boolean;
    /** The default workspaces of the role. */
    defaultsOf(role: string): string[];
    /** Names what refers to a workspace, so `workspaces.remove` refuses to remove it. */
    addReferenceSource(source: WorkspaceReferenceSource): void;
};

/**
 * The deltas the components add to the instance feed, by their `type`. A component declares its own by augmenting this
 * interface from its own module, so the feed's delta type names each one without the core naming the component.
 */
// biome-ignore lint/suspicious/noEmptyInterface: components augment it with their deltas
export interface ComponentDeltas {}

export type ComponentDelta = ComponentDeltas[keyof ComponentDeltas];

/**
 * What a component's hooks and operations reach the core through. The daemon builds it once, the same object for every
 * component, and it is complete by step 5, the first hook that gets it.
 */
export type CoreApi = {
    jobs: CoreJobs;
    conversations: CoreConversations;
    roles: CoreRoles;
    agents: CoreAgents;
    modelErrors: CoreModelErrors;
    files: CoreFiles;
    workspaces: CoreWorkspaces;
    /** The accounts layer of ADR-010, the core's since ADR-017 decision 6. */
    accounts: Accounts;
    config: ConfigStore;
    /** Publishes a component's delta to every instance feed subscriber, in the feed's one sequence. */
    instanceFeed: { publish(delta: ComponentDelta): void };
    /** Whether the daemon is starting, ready or stopping. */
    phase(): DaemonPhase;
    dirs: InstanceDirs;
    /** The durations the daemon was started with. */
    timings: Timings;
    logger: Logger;
};

/**
 * The shape of a component as the daemon runs it, with the context `C` its hooks and operations get. A component
 * outside the core gets the `CoreApi`; the core's own components get the daemon's wider service context.
 */
export type ComponentShape<C> = {
    name: string;
    /** The configuration sections the component reads. */
    sections?: readonly ConfigSection<unknown>[];
    /**
     * The component's own tables, named `intern_<name>_*`: its migrations and schema version, which step 4 checks and
     * migrates after the core's, before anything uses the tables (ADR-017 decision 3).
     */
    schema?: ComponentSchema;
    /** The agent tools, installed as the extension `intern.<name>` and selected by default. */
    tools?: readonly InternTool[];
    /** The catalogue operations the component offers. */
    // biome-ignore lint/suspicious/noExplicitAny: the operations have differing input and output types
    operations?: readonly Operation<C, any, any>[];
    /** The component's fields of `daemon.status`, read at each call, in every phase. */
    status?(): Record<string, unknown>;
    /** The deltas that tell a new instance feed subscriber the component's current state, which the snapshot lacks. */
    currentDeltas?(): readonly ComponentDelta[];
    /**
     * Step 3, right after the ownership is taken: seeds or converts the component's files. A returned configuration
     * replaces the one step 4 builds the configuration store from.
     */
    prepareFiles?(input: {
        dirs: InstanceDirs;
        config: LoadedConfig;
        logger: Logger;
    }): Promise<LoadedConfig | undefined>;
    /** Step 5. */
    checkModels?(core: C): Promise<void>;
    /** Step 6. */
    ensureWorkspaces?(core: C): Promise<void>;
    /** Step 7, after admission is restored and before work resumes: brings the component's saved state in step. */
    repair?(core: C): Promise<void>;
    /** Step 7, after the host has resumed: waits for what the repair marked to end, before listeners open. */
    afterResume?(core: C): Promise<void>;
    /** Step 8. */
    start?(core: C): Promise<void>;
    /** Shutdown, in the reverse order of the start. */
    stop?(): Promise<void>;
};

export type ComponentDefinition = ComponentShape<CoreApi>;
export type { ModelFailureKind } from "../../host/model_failure.ts";
export { whatToDo } from "../../models/model_error_text.ts";
export type { ModelErrorHook, ModelErrorStart } from "../../models/model_errors.ts";
export type { LeadPromptInput } from "../../prompt/role_prompt.ts";
export type { ComponentSchema, LeadPromptPart };

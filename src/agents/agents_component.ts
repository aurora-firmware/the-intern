/**
 * S-001's parts as one daemon component: the roles and workspaces configuration sections, the role prompt and shipped
 * tools extensions, the startup checks of step 5 (each role's thinking level is one its model supports) and step 6 (the
 * workspaces are usable and every role has a registered default workspace), and the models the seats take up.
 */
import type { ConfigSection } from "../config/config_file.ts";
import { createCoordinationExtension } from "../coordination/coordination_extension.ts";
import type { DaemonComponent, ServiceContext } from "../daemon/daemon.ts";
import type { Logger } from "../daemon/logger.ts";
import type { HarnessHost } from "../host/harness_host.ts";
import { watchInstance } from "../host/host_observation.ts";
import { ConversationClosedError, inOpenConversation, isConversationClosed } from "../host/job_section.ts";
import { recoverWaiting, releaseWaiting, setUnknownModelLookup } from "../host/model_wait.ts";
import { startReportDelivery } from "../host/reports.ts";
import { changeSeat, readConversationMeta } from "../host/seating.ts";
import { readPartInstructions } from "../prompt/prompt_sources.ts";
import type { LeadPromptPart } from "../prompt/role_prompt.ts";
import { createRolePromptExtension } from "../prompt/role_prompt_extension.ts";
import { createRoleCatalog, type RoleCatalog } from "../roles/role_catalog.ts";
import { rolesSection, workspacesSection } from "../roles/roles_section.ts";
import { SHIPPED_ROLES } from "../roles/shipped_roles.ts";
import type { Operation } from "../service/operations.ts";
import { roleOperations } from "../service/role_operations.ts";
import { seatOperations } from "../service/seat_operations.ts";
import { workspaceOperations } from "../service/workspace_operations.ts";
import { roleInstructionPath } from "../skills/internal_folder.ts";
import { createDiagnosticLog } from "../skills/skill_discovery.ts";
import { createSkillsComponent, type SkillsComponent } from "../skills/skills_component.ts";
import { skillsSection } from "../skills/skills_section.ts";
import { createShippedToolsExtension } from "../tools/shipped_tools_extension.ts";
import { roleWorkspacePath } from "../workspaces/workspace_folder.ts";
import {
    createWorkspaceRegistry,
    WorkspaceRefusedError,
    type WorkspaceRegistry,
} from "../workspaces/workspace_registry.ts";

export type AgentsRuntime = { catalog: RoleCatalog; workspaces: WorkspaceRegistry };

export type AgentsComponent = {
    component: DaemonComponent;
    sections: readonly ConfigSection<unknown>[];
    // biome-ignore lint/suspicious/noExplicitAny: the operations have differing input and output types
    operations: Operation<ServiceContext, any, any>[];
    runtime(): AgentsRuntime;
    skills: SkillsComponent;
    /** Adds a component's part to every lead's system prompt (ADR-017 decision 1); called at startup step 5. */
    addLeadPromptPart(part: LeadPromptPart): void;
    /** The lead prompt parts added so far, in their order. */
    leadPromptParts(): readonly LeadPromptPart[];
    /**
     * Gives every open conversation with no model the model its role has now, by an ordinary seat write, then releases
     * the waiting ones one at a time in the order they began to wait (ADR-014 decisions 5 and 9), and reruns the jobs a
     * pi agent error blocked whose lead got a working model. It runs in the background and logs a failure; called after
     * a reading of the pi agent folder and after a change of a role.
     */
    takeUpModels(): void;
};

const DAEMON_ACTOR = { kind: "daemon" } as const;

export async function createAgentsComponent(options: {
    logger: Logger;
    skills?: SkillsComponent;
}): Promise<AgentsComponent> {
    const skills = options.skills ?? createSkillsComponent({ logger: options.logger });
    const diagnostics = createDiagnosticLog(options.logger);
    let searchPaths: () => readonly string[] = () => [];
    let runtime: AgentsRuntime | undefined;
    let host: HarnessHost | undefined;
    let reportDelivery: { stop(): void } | undefined;
    let service: ServiceContext | undefined;
    let removeReadingListener: (() => void) | undefined;
    let takeUps: Promise<void> = Promise.resolve();

    const requireRuntime = (): AgentsRuntime => {
        if (runtime === undefined) {
            throw new Error("The agents runtime exists only after startup step 5 (check models) has run");
        }
        return runtime;
    };

    const requireHost = (): HarnessHost => {
        if (host === undefined) throw new Error("The harness host exists only after startup step 4 (open the host)");
        return host;
    };

    const leadParts: LeadPromptPart[] = [];
    const rolePrompt = createRolePromptExtension({
        dataDir: skills.dataDir,
        searchPaths: () => searchPaths(),
        defaultsOf: (role) => new Set(requireRuntime().catalog.get(role)?.skills ?? []),
        diagnostics,
        shippedRoot: skills.shippedRoot,
    });

    const buildRuntime = (ctx: ServiceContext): AgentsRuntime => {
        const dataDir = ctx.dirs.dataDir;
        // The registry and the catalog refer to each other, so the registry asks the catalog once it exists.
        const catalogRef: { current?: RoleCatalog } = {};
        const workspaces = createWorkspaceRegistry({
            config: ctx.config,
            dataDir,
            account: { uid: process.getuid?.() ?? 0 },
            defaultWorkspaceUsers: (path) => catalogRef.current?.defaultWorkspaceUsers(path) ?? [],
        });
        const catalog = createRoleCatalog({
            config: ctx.config,
            shipped: SHIPPED_ROLES,
            workspaces,
            models: ctx.models,
            dataDir,
            instructionPath: (role) => roleInstructionPath(dataDir, role),
            fileStore: skills.fileStore,
            shippedRoot: skills.shippedRoot,
        });
        catalogRef.current = catalog;
        return { catalog, workspaces };
    };

    const checkRoleWorkspacesRegistered = ({ catalog, workspaces }: AgentsRuntime, dataDir: string): void => {
        for (const role of catalog.list()) {
            const path = role.workspace ?? roleWorkspacePath(dataDir, role.name);
            if (!workspaces.isRegistered(path)) {
                throw new WorkspaceRefusedError(path, `the workspace of the role ${role.name} is not registered`);
            }
        }
    };

    // Seats the model of its role in one open conversation that still has none; true when it did, and it waits for one.
    const seatModelOfRole = async (ctx: ServiceContext, conversationId: string): Promise<boolean> => {
        try {
            return await inOpenConversation(ctx.host, conversationId, async () => {
                const meta = await readConversationMeta(ctx.host, conversationId);
                if (meta === undefined || meta.seat.model !== null) return false;
                const { seat } = meta;
                const { choice } = requireRuntime().catalog.modelOf(seat.role);
                if (choice === undefined) return false;
                const { model } = choice;
                // The level was chosen with no model to check it against, so the new model may not take it.
                const isLevelKept = ctx.models.checkModelChoice({ model, thinkingLevel: seat.thinkingLevel }).ok;
                const thinkingLevel = (isLevelKept ? seat.thinkingLevel : undefined) ?? choice.thinkingLevel;
                const { thinkingLevel: _chosen, ...withoutLevel } = seat;
                // The enabled set resets to the role's defaults, as on any seat write (S-008 REQ-006).
                const skills = requireRuntime().catalog.get(seat.role)?.skills ?? [];
                await changeSeat(ctx.host, conversationId, {
                    seat: {
                        ...withoutLevel,
                        model,
                        ...(thinkingLevel !== undefined && { thinkingLevel }),
                        skills,
                    },
                    actor: DAEMON_ACTOR,
                });
                return meta.waitingForModel !== undefined;
            });
        } catch (error) {
            if (error instanceof ConversationClosedError) return false;
            throw error;
        }
    };

    // Resolves once the conversation's run is listed by the admission as active or waiting, or has ended.
    const startsRelease = async (ctx: ServiceContext, conversationId: string): Promise<() => Promise<void>> => {
        const started = Promise.withResolvers<void>();
        const isListed = (): boolean => {
            const { active, waiting } = ctx.admission.state();
            return active.includes(conversationId) || waiting.some((entry) => entry.conversationId === conversationId);
        };
        const removeChange = ctx.admission.onChange(() => isListed() && started.resolve());
        const watch = await watchInstance(ctx.host, (event) => {
            if (event.type === "run_finished" && event.conversationId === conversationId) started.resolve();
        });
        return async () => {
            try {
                await releaseWaiting(ctx.host, conversationId);
                const info = await ctx.host.conversationInfo(conversationId);
                if (isListed() || info?.busy === false) started.resolve();
                await started.promise;
            } finally {
                removeChange();
                watch.stop();
            }
        };
    };

    // The open conversations with no model: the waiting ones in `order` first, then the rest in listing order.
    const listWithNoModel = async (ctx: ServiceContext): Promise<string[]> => {
        const waiting: { id: string; order: number }[] = [];
        const others: string[] = [];
        for (const { id } of await ctx.host.listConversations()) {
            const meta = await readConversationMeta(ctx.host, id);
            if (meta?.seat.model !== null || (await isConversationClosed(ctx.host, id))) continue;
            if (meta.waitingForModel === undefined) others.push(id);
            else waiting.push({ id, order: Number(meta.waitingForModel.order) });
        }
        waiting.sort((a, b) => a.order - b.order);
        return [...waiting.map(({ id }) => id), ...others];
    };

    // Seats the model of its role in every open conversation with none; the ids of those that wait for one, in order.
    const seatAll = async (ctx: ServiceContext): Promise<string[]> => {
        const seatedAndWaiting: string[] = [];
        for (const id of await listWithNoModel(ctx)) {
            if (await seatModelOfRole(ctx, id)) seatedAndWaiting.push(id);
        }
        return seatedAndWaiting;
    };

    const takeUp = async (ctx: ServiceContext): Promise<void> => {
        for (const id of await seatAll(ctx)) await (await startsRelease(ctx, id))();
        // A Blocked job whose lead had no model has nothing to release: its note starts it (S-004 REQ-006).
        await ctx.modelErrors.rerun();
    };

    // Work that follows a model that came or went, one piece at a time; nothing runs once the component has stopped.
    const followModels = (work: (ctx: ServiceContext) => Promise<void>): void => {
        takeUps = takeUps
            .then(() => (service === undefined ? undefined : work(service)))
            .catch((error: unknown) =>
                options.logger.error("could not give the waiting conversations their model", {
                    cause: error instanceof Error ? error.message : String(error),
                }),
            );
    };

    // A seat change or a job's end can make the error of an unknown model outdated: while one exists, each reading looks.
    const followReading = async (ctx: ServiceContext, hasChanged: boolean): Promise<void> => {
        if (!hasChanged && !(await ctx.modelErrors.hasUnknown())) return;
        await ctx.modelErrors.reconcile();
        await takeUp(ctx);
    };

    // The conversations that have the waiting fact and a seat with a model, in `order`: a seat written before the stop
    // or the crash that the release did not follow.
    const listReleasable = async (ctx: ServiceContext): Promise<string[]> => {
        const waiting: { id: string; order: number }[] = [];
        for (const { id } of await ctx.host.listConversations()) {
            const meta = await readConversationMeta(ctx.host, id);
            if (meta?.waitingForModel === undefined || meta.seat.model === null) continue;
            if (await isConversationClosed(ctx.host, id)) continue;
            waiting.push({ id, order: Number(meta.waitingForModel.order) });
        }
        return waiting.sort((a, b) => a.order - b.order).map(({ id }) => id);
    };

    const component: DaemonComponent = {
        name: "agents",
        extensions: [
            ...(skills.component.extensions ?? []),
            rolePrompt.extension,
            createShippedToolsExtension({ runtimeDir: () => skills.runtimeDir() }),
            createCoordinationExtension({
                host: requireHost,
                runtime: requireRuntime,
                partInstructions: () => readPartInstructions({ dataDir: skills.dataDir(), diagnostics }),
            }),
        ],
        async prepareFiles(input) {
            return skills.component.prepareFiles?.(input);
        },
        async checkModels(ctx) {
            await skills.component.checkModels?.(ctx);
            host = ctx.host;
            searchPaths = () => ctx.config.current(skillsSection).paths;
            runtime = buildRuntime(ctx);
            runtime.catalog.checkConfigured();
            const { catalog } = runtime;
            setUnknownModelLookup(ctx.host, (role) => catalog.modelOf(role).unknownModel);
        },
        async ensureWorkspaces(ctx) {
            await skills.component.ensureWorkspaces?.(ctx);
            const { catalog, workspaces } = requireRuntime();
            await workspaces.checkConfigured();
            for (const role of catalog.list()) {
                if (role.workspace === undefined) await workspaces.ensureRoleDefault(role.name);
            }
            checkRoleWorkspacesRegistered({ catalog, workspaces }, ctx.dirs.dataDir);
        },
        async repair(ctx) {
            await skills.component.repair?.(ctx);
            // Work has not resumed: the fact and the seat's model are set here; the release follows in `afterResume`.
            await recoverWaiting(ctx.host);
            await seatAll(ctx);
            // The errors of unknown models are up to date before work resumes (ADR-019 decision 4).
            await ctx.modelErrors.reconcile();
        },
        async afterResume(ctx) {
            await skills.component.afterResume?.(ctx);
            for (const id of await listReleasable(ctx)) await (await startsRelease(ctx, id))();
        },
        async start(ctx) {
            await skills.component.start?.(ctx);
            reportDelivery = await startReportDelivery(ctx.host, { logger: options.logger });
            service = ctx;
            removeReadingListener = ctx.models.onReading(({ hasChanged }) =>
                followModels((current) => followReading(current, hasChanged)),
            );
        },
        async stop() {
            removeReadingListener?.();
            removeReadingListener = undefined;
            service = undefined;
            reportDelivery?.stop();
            reportDelivery = undefined;
            await skills.component.stop?.();
        },
    };

    const agents: AgentsComponent = {
        component,
        sections: [...skills.sections, rolesSection, workspacesSection],
        operations: [...skills.operations],
        runtime: requireRuntime,
        skills,
        addLeadPromptPart(part) {
            rolePrompt.addLeadPart(part);
            leadParts.push(part);
        },
        leadPromptParts: () => leadParts,
        takeUpModels: () => followModels(takeUp),
    };
    skills.connectAgents(requireRuntime, () => leadParts);
    agents.operations.push(...roleOperations(agents), ...workspaceOperations(agents), ...seatOperations(agents));
    return agents;
}

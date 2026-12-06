/**
 * The component API (ADR-017 decision 1): the one shape of a component, and the core it reaches through its hooks.
 * Each hook runs at its S-002 REQ-002 startup step. A component's tools become the pi-durable extension
 * `intern.<name>`, which roles and seating select by that name.
 */
import type { ConfigSection, LoadedConfig } from "../../config/config_file.ts";
import type { ServiceContext } from "../../daemon/daemon.ts";
import type { Logger } from "../../daemon/logger.ts";
import type { InstanceDirs } from "../../daemon/state_layout.ts";
import type { Operation } from "../../service/operations.ts";
import type { InternTool } from "./tool.ts";

/**
 * What a component's hooks reach the core through. For now it is the service context the daemon hands its components;
 * later steps of ADR-017 narrow it to jobs, conversations, accounts, configuration and the logger.
 */
export type CoreApi = ServiceContext;

export type ComponentDefinition = {
    name: string;
    /** The configuration sections the component reads. */
    sections?: readonly ConfigSection<unknown>[];
    /** The agent tools, installed as the extension `intern.<name>` and selected by default. */
    tools?: readonly InternTool[];
    /** The catalogue operations the component offers. */
    // biome-ignore lint/suspicious/noExplicitAny: the operations have differing input and output types
    operations?: readonly Operation<CoreApi, any, any>[];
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
    checkModels?(core: CoreApi): Promise<void>;
    /** Step 6. */
    ensureWorkspaces?(core: CoreApi): Promise<void>;
    /** Step 7, after admission is restored and before work resumes: brings the component's saved state in step. */
    repair?(core: CoreApi): Promise<void>;
    /** Step 7, after the host has resumed: waits for what the repair marked to end, before listeners open. */
    afterResume?(core: CoreApi): Promise<void>;
    /** Step 8. */
    start?(core: CoreApi): Promise<void>;
    /** Shutdown, in the reverse order of the start. */
    stop?(): Promise<void>;
};

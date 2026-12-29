import type { Context } from "@earendil-works/chord/context";
import { defineExtension, type Extension, type PromptInput, section } from "@earendil-works/pi-durable";
import { type ConversationMeta, conversationMetaDoc } from "../host/seating.ts";
import type { DiagnosticLog } from "../skills/skill_discovery.ts";
import { type PromptPartsOptions, readCommonPrompt, readPromptParts } from "./prompt_sources.ts";
import { type LeadPromptPart, type PromptSection, renderPromptSections } from "./role_prompt.ts";

export const ROLE_PROMPT_EXTENSION_NAME = "intern.role-prompt";

const SECTION_KEYS = ["intern-common", "intern-role", "intern-lead-duty", "intern-workspace-context", "intern-skills"];
const LEAD_DUTY_KEY = "intern-lead-duty";
// pi-durable's own rule for a section key.
const SECTION_KEY_PATTERN = /^[a-z][a-z0-9_-]*$/;

/** The role prompt extension, and the function that adds a component's lead prompt part to it. */
export type RolePrompt = {
    extension: Extension;
    /**
     * Adds the part's section after the role's and before the lead duty's. pi-durable reads an extension's sections
     * each time it resolves a conversation's agent, so a part added at startup step 5, before any work resumes, is in
     * every prompt; `test/service/mail_account_prompt.test.ts` fails if a release of pi-durable stops doing so.
     */
    addLeadPart(part: LeadPromptPart): void;
};

// The folders and settings are known only after startup, so each is read when a request is prepared.
export type RolePromptExtensionOptions = {
    dataDir: () => string;
    searchPaths: () => readonly string[];
    defaultsOf: PromptPartsOptions["defaultsOf"];
    diagnostics: DiagnosticLog;
    shippedRoot?: string;
};

// The seat comes from the conversation's own document, never from the catalog, so a seat change replaces every part of
// the previous seat.
async function readDocument(input: PromptInput, context: Context): Promise<ConversationMeta | undefined> {
    const meta = await input.read.snapshot(conversationMetaDoc, input.conversationId, context);
    return meta === undefined || meta.jobId === "" ? undefined : meta;
}

export function createRolePromptExtension(options: RolePromptExtensionOptions): RolePrompt {
    const { diagnostics } = options;
    const leadParts: LeadPromptPart[] = [];
    // pi-durable hands every section of one request preparation the same input, so the files are read and rendered once
    // per request and each section takes its part. All sections of one prompt then come from one state of the files,
    // the next request reads afresh, and nothing outlives the request that rendered it.
    const renderedByRequest = new WeakMap<PromptInput, Promise<PromptSection[]>>();
    const renderRequest = async (input: PromptInput, context: Context): Promise<PromptSection[]> => {
        const dataDir = options.dataDir();
        const meta = await readDocument(input, context);
        if (meta === undefined) {
            const common = await readCommonPrompt({ dataDir, diagnostics });
            return common === undefined ? [] : [{ key: "intern-common", text: common }];
        }
        const parts = await readPromptParts({
            meta,
            dataDir,
            searchPaths: options.searchPaths(),
            defaultsOf: options.defaultsOf,
            diagnostics,
            shippedRoot: options.shippedRoot,
            conversationId: String(input.conversationId),
            leadParts,
        });
        return renderPromptSections(parts);
    };
    const sectionOf = (key: string) =>
        section(key, async (input, context) => {
            let rendered = renderedByRequest.get(input);
            if (rendered === undefined) {
                rendered = renderRequest(input, context);
                renderedByRequest.set(input, rendered);
            }
            return (await rendered).find((part) => part.key === key)?.text;
        });
    const sections = SECTION_KEYS.map(sectionOf);
    return {
        extension: defineExtension({ name: ROLE_PROMPT_EXTENSION_NAME, sections }),
        addLeadPart(part) {
            if (!SECTION_KEY_PATTERN.test(part.key))
                throw new Error(`The lead prompt part key ${part.key} is not valid`);
            if (sections.some((existing) => existing.key === part.key)) {
                throw new Error(`The lead prompt part ${part.key} is already added`);
            }
            leadParts.push(part);
            sections.splice(
                sections.findIndex((existing) => existing.key === LEAD_DUTY_KEY),
                0,
                sectionOf(part.key),
            );
        },
    };
}

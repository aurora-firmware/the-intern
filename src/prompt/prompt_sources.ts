import { readFile } from "node:fs/promises";
import { loadProjectContextFiles } from "@earendil-works/pi-coding-agent";
import type { ConversationMeta } from "../host/seating.ts";
import {
    commonPromptPath,
    DEFAULT_SHIPPED_ROOT,
    jobLifecyclePath,
    roleInstructionPath,
} from "../skills/internal_folder.ts";
import { type DiagnosticLog, readCatalog } from "../skills/skill_discovery.ts";
import { enabledSkillsOf } from "../skills/skill_resolution.ts";
import type { LeadPromptPart, PromptParts, PromptSection } from "./role_prompt.ts";

// A path that does not exist holds no context file, so the service account's own pi agent folder is never read.
const EMPTY_AGENT_DIR = "/nonexistent/the-intern/pi-agent";

export type PromptPartsOptions = {
    meta: ConversationMeta;
    dataDir: string;
    searchPaths: readonly string[];
    /** The skill names a role enables by default, for a document written before the enabled set. */
    defaultsOf: (role: string) => ReadonlySet<string>;
    diagnostics: DiagnosticLog;
    /** Test-only: the folder the shipped text is read from. */
    shippedRoot?: string;
    /** The conversation the prompt is read for, which the lead prompt parts are asked with. */
    conversationId?: string;
    /** The parts the components add to a lead's prompt; none are read for a conversation that leads no job. */
    leadParts?: readonly LeadPromptPart[];
};

/** The text of a prompt file, or the problem that left it out. Nothing is cached between calls. */
async function readPromptFile(path: string): Promise<{ text?: string; problem?: string }> {
    let text: string;
    try {
        text = await readFile(path, "utf8");
    } catch (error) {
        return {
            problem: `${path}: ${(error as NodeJS.ErrnoException).code === "ENOENT" ? "file is missing" : String(error)}`,
        };
    }
    return text.trim() === "" ? { problem: `${path}: file is empty` } : { text };
}

function problemsOf(...files: { problem?: string }[]): string[] {
    return files.flatMap((file) => (file.problem === undefined ? [] : [file.problem]));
}

/** The common prompt alone, for a conversation that has no seat document. */
export async function readCommonPrompt(options: {
    dataDir: string;
    diagnostics: DiagnosticLog;
}): Promise<string | undefined> {
    const common = await readPromptFile(commonPromptPath(options.dataDir));
    options.diagnostics.report(problemsOf(common));
    return common.text;
}

/** The text of the job-lifecycle instructions' `part.md`, read at each call; a missing or empty file is reported. */
export async function readPartInstructions(options: {
    dataDir: string;
    diagnostics: DiagnosticLog;
}): Promise<string | undefined> {
    const part = await readPromptFile(jobLifecyclePath(options.dataDir, "part"));
    options.diagnostics.report(problemsOf(part));
    return part.text;
}

/** Asks each lead prompt part for its text, in parallel; a part that gives none, or only blanks, is left out. */
async function readLeadParts(options: PromptPartsOptions): Promise<PromptSection[]> {
    const { meta, conversationId, leadParts = [] } = options;
    if (!meta.isLead || meta.jobId === null || conversationId === undefined) return [];
    const input = { jobId: meta.jobId, conversationId, seatRole: meta.seat.role };
    const texts = await Promise.all(leadParts.map((part) => part.read(input)));
    return leadParts.flatMap(({ key }, index) => {
        const text = texts[index];
        return text === undefined || text.trim() === "" ? [] : [{ key, text }];
    });
}

/** Reads every part of a seated conversation's prompt, in parallel, and reports what it left out. */
export async function readPromptParts(options: PromptPartsOptions): Promise<PromptParts> {
    const { meta, dataDir, searchPaths, defaultsOf, diagnostics } = options;
    const { role, workspace } = meta.seat;
    const [common, roleText, leadParts, lead, contextFiles, catalog] = await Promise.all([
        readPromptFile(commonPromptPath(dataDir)),
        readPromptFile(roleInstructionPath(dataDir, role)),
        readLeadParts(options),
        meta.isLead
            ? readPromptFile(jobLifecyclePath(dataDir, "lead"))
            : Promise.resolve<{ text?: string; problem?: string }>({}),
        Promise.resolve().then(() => loadProjectContextFiles({ cwd: workspace, agentDir: EMPTY_AGENT_DIR })),
        readCatalog({ dataDir, shippedRoot: options.shippedRoot ?? DEFAULT_SHIPPED_ROOT, searchPaths, workspace }),
    ]);
    diagnostics.report([...problemsOf(common, roleText, lead), ...catalog.diagnostics]);
    const { enabled } = enabledSkillsOf(catalog, new Set(meta.enabledSkills ?? defaultsOf(role)));
    return {
        common: common.text,
        role: roleText.text,
        leadParts,
        isLead: meta.isLead,
        leadDuty: lead.text,
        workspace,
        contextFiles,
        skills: enabled,
    };
}

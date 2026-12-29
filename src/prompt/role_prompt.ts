import type { JOB_TOOL_NAMES } from "../jobs/job_model.ts";
import type { CatalogSkill } from "../skills/skill_resolution.ts";

export type PromptSection = { key: string; text: string };

type JobToolName = (typeof JOB_TOOL_NAMES)[number];
const READ_SCHEDULE_RUNS: JobToolName = "read_schedule_runs";

// What a scheduled run's lead is told about its origin (S-007 REQ-010). A pure function of the entry name, so the first
// input is the same each time it is built.
export function scheduledRunNotice(entry: string): string {
    return [
        `This job is a scheduled run of the schedule entry ${entry}.`,
        `Earlier scheduled runs of ${entry} can be read: call ${READ_SCHEDULE_RUNS} with the name ${entry}.`,
    ].join(" ");
}

function renderWorkspaceContext(workspace: string, contextFiles: { path: string; content: string }[]): string {
    const lines = [`Your workspace is ${workspace}.`];
    for (const file of contextFiles) {
        lines.push("", `Instructions from ${file.path}:`, "", file.content);
    }
    return lines.join("\n");
}

/** What a lead prompt part is asked with: the lead's job, its conversation and the role its seat has now. */
export type LeadPromptInput = { jobId: string; conversationId: string; seatRole: string };

/**
 * A part a component adds to a lead's system prompt, as a section of its own after the role's instructions (ADR-017
 * decision 1). `read` runs before each model request of a lead; a part that returns nothing leaves no section.
 */
export type LeadPromptPart = {
    /** The section's key: lowercase letters, digits, hyphens and underscores, starting with a letter. */
    key: string;
    read(input: LeadPromptInput): Promise<string | undefined>;
    /** The instruction file the part reads for this lead, which `instructions.list` names after the role's file. */
    file?(input: LeadPromptInput): Promise<{ kind: "account"; path: string } | undefined>;
};

export type PromptParts = {
    common?: string;
    role?: string;
    /** The text of each lead prompt part that gave one, in the order the parts were added. */
    leadParts?: PromptSection[];
    isLead: boolean;
    /** The text of the job-lifecycle instructions' `lead.md`, read for a lead; none when the file gave no text. */
    leadDuty?: string;
    workspace: string;
    contextFiles: { path: string; content: string }[];
    skills: CatalogSkill[];
};

// Escapes as pi agent's formatSkillsForPrompt does.
function escapeXml(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

const SKILL_LISTING_INTRO = [
    "The following skills provide specialized instructions for specific tasks.",
    "When the task matches a skill's description, load the skill with the `skill` tool and its `name`.",
    "To read a file the skill names, call the `skill` tool with the skill's `name` and `file`, relative to the skill's folder.",
].join("\n");

// Sorted by name in byte order (UTF-8), so equal skills render byte-identical text.
export function renderSkillListing(skills: CatalogSkill[]): string {
    const sorted = [...skills].sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
    const lines = [SKILL_LISTING_INTRO, "", "<available_skills>"];
    for (const skill of sorted) {
        lines.push(
            "  <skill>",
            `    <name>${escapeXml(skill.name)}</name>`,
            `    <description>${escapeXml(skill.description)}</description>`,
            `    <location>${escapeXml(skill.file)}</location>`,
            "  </skill>",
        );
    }
    lines.push("</available_skills>");
    return lines.join("\n");
}

// Pure: equal parts render byte-identical sections, and the skills are the only part that varies with the catalog.
export function renderPromptSections(parts: PromptParts): PromptSection[] {
    const candidates: PromptSection[] = [
        { key: "intern-common", text: parts.common ?? "" },
        { key: "intern-role", text: parts.role ?? "" },
        ...(parts.isLead ? (parts.leadParts ?? []) : []),
        { key: "intern-lead-duty", text: parts.isLead ? (parts.leadDuty ?? "") : "" },
        { key: "intern-workspace-context", text: renderWorkspaceContext(parts.workspace, parts.contextFiles) },
        { key: "intern-skills", text: parts.skills.length === 0 ? "" : renderSkillListing(parts.skills) },
    ];
    return candidates.filter((section) => section.text !== "");
}

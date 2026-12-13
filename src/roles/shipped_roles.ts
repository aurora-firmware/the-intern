import { MAIL_TOOL_SET_ENTRY, type RoleDefinition, SHIPPED_TOOL_NAMES } from "./role_model.ts";

export const SHIPPED_ROLE_NAMES = ["bob", "desk", "triage"] as const;
export const DEFAULT_LEAD_ROLE = "bob";

const SKILLS_BY_ROLE: Record<(typeof SHIPPED_ROLE_NAMES)[number], string[]> = {
    bob: ["about-the-intern", "bob-command-line", "carry-out-a-part"],
    desk: ["about-the-intern"],
    triage: ["about-the-intern"],
};

const TOOLS_BY_ROLE: Record<(typeof SHIPPED_ROLE_NAMES)[number], string[]> = {
    bob: [...SHIPPED_TOOL_NAMES],
    desk: [],
    triage: ["read", MAIL_TOOL_SET_ENTRY],
};

export const SHIPPED_ROLES: RoleDefinition[] = SHIPPED_ROLE_NAMES.map((name) => ({
    name,
    tools: TOOLS_BY_ROLE[name],
    skills: SKILLS_BY_ROLE[name],
}));

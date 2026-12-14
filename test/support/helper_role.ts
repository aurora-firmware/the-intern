/**
 * The team role `helper` that a test declares when it needs a second role with the shipped tools: a seat change, a
 * handoff, an invocation, or a role whose defaults differ from `bob`'s. It is defined in `config.toml` and has its own
 * instruction file in the data folder, as a team member's role has (S-001 REQ-002, S-008 REQ-001).
 */
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const HELPER_ROLE = "helper";
export const HELPER_TOOLS = ["read", "write", "edit", "bash"] as const;
/** `helper`'s default skills: one shipped skill, so a test sees a role's defaults replace a set (S-008 AC-006.2). */
export const HELPER_SKILLS = ["bob-command-line"] as const;
export const HELPER_INSTRUCTIONS = "You are `helper`. Carry out the part of the job you are given.\n";
export const HELPER_ROLE_TOML = `[roles.${HELPER_ROLE}]\ntools = ${JSON.stringify(HELPER_TOOLS)}\nskills = ${JSON.stringify(HELPER_SKILLS)}\n`;

const OWNER_ONLY_MODE = 0o700;

/** Writes `helper`'s instruction file; a fixture that writes `config.toml` itself adds `HELPER_ROLE_TOML` to it. */
export async function writeHelperInstructions(dataDir: string): Promise<void> {
    const folder = join(dataDir, "instructions", "roles");
    await mkdir(folder, { recursive: true, mode: OWNER_ONLY_MODE });
    await writeFile(join(folder, `${HELPER_ROLE}.md`), HELPER_INSTRUCTIONS);
}

/** Declares `helper`: appends its section to `config.toml` and writes its instruction file. */
export async function declareHelperRole(dirs: { configDir: string; dataDir: string }): Promise<void> {
    await appendFile(join(dirs.configDir, "config.toml"), `\n${HELPER_ROLE_TOML}`);
    await writeHelperInstructions(dirs.dataDir);
}

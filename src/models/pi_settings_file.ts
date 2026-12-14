/**
 * Reads and writes the pi agent folder's `settings.json`. The daemon writes into its own folder only the default
 * model and thinking level; an external folder is never written (S-002 REQ-018, ADR-018 decision 2). No pi-durable
 * import.
 */
import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ModelChoice, PiAgentFolder } from "./model_runtime.ts";

const DEFAULT_KEYS = ["defaultProvider", "defaultModel", "defaultThinkingLevel"] as const;

/**
 * Reads `settings.json`: `{}` when it is missing or holds no object; fails with the reason when it cannot be read or
 * parsed.
 */
export async function readPiSettings(settingsPath: string): Promise<Record<string, unknown>> {
    let text: string;
    try {
        text = await readFile(settingsPath, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
        throw new Error(`Cannot read pi agent settings at ${settingsPath}: ${(error as Error).message}`);
    }
    try {
        const parsed: unknown = JSON.parse(text);
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {};
    } catch (error) {
        throw new Error(`pi agent settings at ${settingsPath} are not valid JSON: ${(error as Error).message}`);
    }
}

/**
 * Sets the default model and thinking level in the own folder's `settings.json`, or removes them for `null`, and keeps
 * every other key. The file is written whole to a temporary file (owner-only, synced) and renamed over the old one.
 */
export async function writePiDefault(folder: PiAgentFolder, choice: ModelChoice | null): Promise<void> {
    if (!folder.isOwn) {
        throw new Error(
            `The pi agent folder ${folder.path} is external and read only: The Intern writes no default there.`,
        );
    }
    const settingsPath = join(folder.path, "settings.json");
    const settings = await readPiSettings(settingsPath);
    for (const key of DEFAULT_KEYS) delete settings[key];
    if (choice) {
        const separator = choice.model.indexOf("/");
        if (separator <= 0) throw new Error(`Model "${choice.model}" is not provider/id.`);
        settings.defaultProvider = choice.model.slice(0, separator);
        settings.defaultModel = choice.model.slice(separator + 1);
        if (choice.thinkingLevel !== undefined) settings.defaultThinkingLevel = choice.thinkingLevel;
    }
    const temporaryPath = `${settingsPath}.${randomUUID()}.tmp`;
    try {
        const handle = await open(temporaryPath, "wx", 0o600);
        try {
            await handle.writeFile(`${JSON.stringify(settings, null, 2)}\n`);
            await handle.sync();
        } finally {
            await handle.close();
        }
        await rename(temporaryPath, settingsPath);
    } catch (error) {
        await rm(temporaryPath, { force: true });
        throw error;
    }
}

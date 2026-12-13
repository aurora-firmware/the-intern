import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "@earendil-works/pi-coding-agent";

const REPOSITORY = join(import.meta.dirname, "..", "..");
const SHIPPED_SKILLS = join(REPOSITORY, "src", "shipped", "skills");

/**
 * The files under `folder` that the `skill` tool would cut, each with its size: the tool returns at most pi's
 * `DEFAULT_MAX_LINES` lines or `DEFAULT_MAX_BYTES` bytes of a file (`src/skills/skill_tool_extension.ts`), so an agent
 * never sees the rest of a longer one.
 */
async function filesTheSkillToolCuts(folder: string): Promise<string[]> {
    const entries = await readdir(folder, { recursive: true, withFileTypes: true });
    const cut: string[] = [];
    for (const entry of entries.filter((each) => each.isFile())) {
        const path = join(entry.parentPath, entry.name);
        const text = await readFile(path, "utf8");
        const result = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
        if (result.truncated) {
            cut.push(`${relative(folder, path)}: ${Buffer.byteLength(text)} bytes, ${result.totalLines} lines`);
        }
    }
    return cut.sort();
}

describe("the shipped skills", () => {
    it(`fit whole in one skill tool result (${DEFAULT_MAX_LINES} lines, ${DEFAULT_MAX_BYTES} bytes)`, async () => {
        assert.deepEqual(await filesTheSkillToolCuts(SHIPPED_SKILLS), []);
    });
});

describe("the check of a skill file's size", () => {
    let folder: string;

    beforeEach(async () => {
        folder = await mkdtemp(join(tmpdir(), "skill-size-"));
    });

    afterEach(async () => {
        await rm(folder, { recursive: true, force: true });
    });

    it("names a file over the byte limit and passes one at the limit", async () => {
        await writeFile(join(folder, "at-limit.md"), "a".repeat(DEFAULT_MAX_BYTES));
        await writeFile(join(folder, "over.md"), `${"b".repeat(DEFAULT_MAX_BYTES / 2)}\n`.repeat(3));
        const cut = await filesTheSkillToolCuts(folder);
        assert.deepEqual(
            cut.map((line) => line.split(":")[0]),
            ["over.md"],
        );
    });

    it("names a file over the line limit", async () => {
        await writeFile(join(folder, "long.md"), "x\n".repeat(DEFAULT_MAX_LINES + 1));
        const cut = await filesTheSkillToolCuts(folder);
        assert.deepEqual(
            cut.map((line) => line.split(":")[0]),
            ["long.md"],
        );
    });
});

import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_SHIPPED_ROOT } from "../../src/skills/internal_folder.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { type SkillsRig, startSkillsRig } from "../support/skills_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);

async function start(options?: Parameters<typeof startSkillsRig>[0]): Promise<SkillsRig> {
    const rig = await startSkillsRig(options);
    return rig;
}

async function untilPrompts(rig: SkillsRig, conversationId: string, count: number): Promise<string[]> {
    return until(
        "the conversation to make a model request",
        async () => {
            const prompts = await rig.systemPrompts(conversationId);
            return prompts.length >= count ? prompts : undefined;
        },
        { timeoutMs: WAIT_MS },
    );
}

async function seatBob(rig: SkillsRig): Promise<string> {
    const job = (await rig.invoke("jobs.create", { text: "Look around.", role: "bob" })) as {
        leadConversation: string;
    };
    return job.leadConversation;
}

describe("the skills rig", () => {
    it("answers operations as a team member and finds the system text of a seated bob agent", async () => {
        const rig = await start();

        const conversationId = await seatBob(rig);
        const [prompt] = await untilPrompts(rig, conversationId, 1);

        assert.ok(prompt && prompt.length > 0, "the request carried system text");
        assert.deepEqual(await rig.systemPrompts("0"), [], "another conversation has none");
    });

    it("records each request's system text under its own conversation", async () => {
        const rig = await start();

        const first = await seatBob(rig);
        const second = await seatBob(rig);
        await untilPrompts(rig, first, 1);
        await untilPrompts(rig, second, 1);

        assert.notEqual(first, second);
        assert.equal((await rig.systemPrompts(first)).length, 1);
        assert.equal((await rig.systemPrompts(second)).length, 1);
    });

    it("answers with the replies it is given", async () => {
        const rig = await start({ reply: () => "from the rig" });

        const conversationId = await seatBob(rig);
        await untilPrompts(rig, conversationId, 1);

        await until(
            "the reply to reach the conversation",
            async () =>
                JSON.stringify(await rig.invoke("conversations.entries", { conversationId })).includes("from the rig"),
            { timeoutMs: WAIT_MS },
        );
    });

    it("reads the shipped text from the shipped root it is given", async () => {
        const root = await mkdtemp(join(tmpdir(), "bob-shipped-"));
        deferCleanup(() => rm(root, { recursive: true, force: true }));
        await cp(DEFAULT_SHIPPED_ROOT, root, { recursive: true });
        await writeFile(join(root, "instructions", "roles", "bob.md"), "SHIPPED-ROOT-MARKER\n");
        const rig = await start({ shippedRoot: root });

        const conversationId = await seatBob(rig);
        const [prompt] = await untilPrompts(rig, conversationId, 1);

        assert.match(prompt ?? "", /SHIPPED-ROOT-MARKER/);
    });

    it("writes a skill and an owner-only folder for a test", async () => {
        const rig = await start();
        const folder = await rig.ownerOnlyFolder(join(rig.dirs.root, "research"));

        assert.equal((await stat(folder)).mode & 0o777, 0o700);
        const skillDir = await rig.writeSkill(folder, "scout", "Scouts ahead.");
        const text = await readFile(join(skillDir, "SKILL.md"), "utf8");
        assert.match(text, /^---\nname: scout\ndescription: Scouts ahead\.\n---\n/);
    });

    it("restarts on the same directories with the configuration it is given", async () => {
        const rig = await start({ configToml: "" });
        const conversationId = await seatBob(rig);
        await untilPrompts(rig, conversationId, 1);
        const { configDir, dataDir } = rig.dirs;

        const searchPath = await rig.ownerOnlyFolder(join(rig.dirs.root, "extra-skills"));
        await rig.restart(`[skills]\npaths = ["${searchPath}"]\n`);

        assert.deepEqual([rig.dirs.configDir, rig.dirs.dataDir], [configDir, dataDir]);
        assert.match(await readFile(join(configDir, "config.toml"), "utf8"), /extra-skills/);
        const listed = (await rig.invoke("conversations.list", {})) as { id?: string; conversationId?: string }[];
        assert.ok(listed.some((entry) => (entry.id ?? entry.conversationId) === conversationId));
    });
});

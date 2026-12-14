import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SHIPPED_ROLES } from "../../src/roles/shipped_roles.ts";
import { DEFAULT_SHIPPED_ROOT } from "../../src/skills/internal_folder.ts";
import { runBob } from "../support/bob_process.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { HELPER_ROLE } from "../support/helper_role.ts";
import type { HermeticEnv } from "../support/hermetic_env.ts";
import { type SkillsRig, startSkillsRig } from "../support/skills_rig.ts";
import { until } from "../support/wait.ts";

const OWNER_ONLY_MODE = 0o700;
const FIXTURE_SKILL = "bob-command-line";

/** `bob`'s default skills, as the shipped roles define them. */
const BOB_DEFAULTS: string[] = SHIPPED_ROLES.filter((role) => role.name === "bob").flatMap((role) => role.skills);

/** The `config.toml` text that lists the named owner-only folders under the hermetic root as search paths, lowest first. */
function searchPathsToml(...names: string[]): (dirs: HermeticEnv) => string {
    return (dirs) => {
        const paths = names.map((name) => join(dirs.root, name));
        for (const path of paths) {
            mkdirSync(path, { recursive: true });
            chmodSync(path, OWNER_ONLY_MODE);
        }
        return `[skills]\npaths = [${paths.map((path) => `"${path}"`).join(", ")}]\n`;
    };
}

type Listing = {
    skills: { name: string; path: string; source: { kind: string; path?: string }; shadowed: { path: string }[] }[];
    missing: string[];
    leftOut: unknown[];
    seat?: { role: string; workspace: string };
};

async function start(options: Parameters<typeof startSkillsRig>[0] = {}): Promise<SkillsRig> {
    const rig = await startSkillsRig(options);
    return rig;
}

const refusal = (code: string) => (error: unknown) =>
    error instanceof Error && (error as { code?: string }).code === code;

describe("skills.list", () => {
    it("uses the later search path's copy and shadows the earlier path's two", async () => {
        const rig = await start({ configToml: searchPathsToml("a", "b") });
        const first = join(rig.dirs.root, "a");
        const second = join(rig.dirs.root, "b");
        const nested = await rig.writeSkill(join(first, "x"), "lint", "Lint in x.");
        const other = await rig.writeSkill(join(first, "y"), "lint", "Lint in y.");
        const winner = await rig.writeSkill(second, "lint", "Lint in b.");

        const listing = (await rig.invoke("skills.list", { role: "bob" })) as Listing;

        const lint = listing.skills.filter((skill) => skill.name === "lint");
        assert.equal(lint.length, 1);
        assert.equal(lint[0]?.path, winner);
        assert.deepEqual(lint[0]?.shadowed.map(({ path }) => path).sort(), [nested, other].sort());
    });

    it("refuses a call that names both a role and a conversation", async () => {
        const rig = await start();
        const job = (await rig.invoke("jobs.create", { text: "Look around.", role: "bob" })) as {
            leadConversation: string;
        };

        await assert.rejects(
            rig.invoke("skills.list", { role: "bob", conversation: job.leadConversation }),
            refusal("invalid_input"),
        );
    });

    it("refuses a call that names neither", async () => {
        const rig = await start();

        await assert.rejects(rig.invoke("skills.list", {}), refusal("invalid_input"));
    });

    it("refuses an unknown role and an unknown conversation as not found", async () => {
        const rig = await start();

        await assert.rejects(rig.invoke("skills.list", { role: "nobody" }), refusal("not_found"));
        await assert.rejects(rig.invoke("skills.list", { conversation: "0" }), refusal("not_found"));
    });

    it("lists a seated agent's catalog from its seat workspace, with its seat", async () => {
        // `helper`, not the default lead role `bob`, so the seat listed is the agent's own.
        const rig = await start({ helperRole: true });
        const job = (await rig.invoke("jobs.create", { text: "Look around.", role: HELPER_ROLE })) as {
            leadConversation: string;
        };

        const listing = (await rig.invoke("skills.list", { conversation: job.leadConversation })) as Listing;

        assert.equal(listing.seat?.role, HELPER_ROLE);
        assert.equal(listing.seat?.workspace, join(rig.dirs.dataDir, "workspaces", HELPER_ROLE));
        assert.ok(listing.skills.some((skill) => skill.name === FIXTURE_SKILL));
    });
});

const configText = (rig: SkillsRig): string => readFileSync(join(rig.dirs.configDir, "config.toml"), "utf8");

async function seatBob(rig: SkillsRig): Promise<string> {
    const job = (await rig.invoke("jobs.create", { text: "Look around.", role: "bob" })) as {
        leadConversation: string;
    };
    return job.leadConversation;
}

async function firstPrompt(rig: SkillsRig, conversation: string): Promise<string> {
    return until(
        "the conversation to make a model request",
        async () => {
            const [prompt] = await rig.systemPrompts(conversation);
            if (prompt !== undefined) return prompt;
            return undefined;
        },
        { timeoutMs: 20_000 },
    );
}

const enabledOf = async (rig: SkillsRig, input: object): Promise<string[]> =>
    ((await rig.invoke("skills.list", input)) as { skills: { name: string; enabled: boolean }[] }).skills
        .filter((skill) => skill.enabled)
        .map((skill) => skill.name);

describe("skills.enable and skills.disable for a role", () => {
    it("lists an enabled skill for the role in config.toml and in the prompt of an agent seated afterwards", async () => {
        const rig = await start({ configToml: searchPathsToml("a") });
        await rig.writeSkill(join(rig.dirs.root, "a"), "code-review", "Review code.");

        const result = (await rig.invoke("skills.enable", { name: "code-review", role: "bob" })) as {
            enabledSkills: string[];
        };

        assert.deepEqual(result.enabledSkills, [...BOB_DEFAULTS, "code-review"]);
        assert.match(configText(rig), /\[roles\.bob\]\s+skills = \[[^\]]*"code-review"/);
        const prompt = await firstPrompt(rig, await seatBob(rig));
        assert.match(prompt, /code-review/);
    });

    it("refuses a name the role catalog doesn't hold as not found and leaves config.toml unchanged", async () => {
        const rig = await start();
        const before = configText(rig);

        await assert.rejects(rig.invoke("skills.enable", { name: "no-such-skill", role: "bob" }), refusal("not_found"));

        assert.equal(configText(rig), before);
    });

    it("refuses an unknown role as not found, for enable and for disable", async () => {
        const rig = await start();

        await assert.rejects(
            rig.invoke("skills.enable", { name: FIXTURE_SKILL, role: "nobody" }),
            refusal("not_found"),
        );
        await assert.rejects(
            rig.invoke("skills.disable", { name: FIXTURE_SKILL, role: "nobody" }),
            refusal("not_found"),
        );
    });

    it("writes a shipped role's full list of defaults with the change", async () => {
        const rig = await start();

        const result = (await rig.invoke("skills.disable", { name: FIXTURE_SKILL, role: "bob" })) as {
            enabledSkills: string[];
        };

        const expected = BOB_DEFAULTS.filter((name) => name !== FIXTURE_SKILL);
        assert.deepEqual(result.enabledSkills, expected);
        assert.ok(
            configText(rig).includes(`[roles.bob]\nskills = [ ${expected.map((name) => `"${name}"`).join(", ")} ]`),
        );
    });

    it("succeeds and changes nothing when the disabled name isn't in the list", async () => {
        const rig = await start();
        const before = configText(rig);

        const result = (await rig.invoke("skills.disable", { name: FIXTURE_SKILL, role: "triage" })) as {
            enabledSkills: string[];
        };

        assert.deepEqual(result.enabledSkills, ["about-the-intern"]);
        assert.equal(configText(rig), before);
    });

    it("lists a name once when it is enabled twice and writes nothing the second time", async () => {
        const rig = await start({ configToml: searchPathsToml("a") });
        await rig.writeSkill(join(rig.dirs.root, "a"), "code-review", "Review code.");
        await rig.invoke("skills.enable", { name: "code-review", role: "bob" });
        const before = configText(rig);

        const result = (await rig.invoke("skills.enable", { name: "code-review", role: "bob" })) as {
            enabledSkills: string[];
        };

        assert.deepEqual(result.enabledSkills, [...BOB_DEFAULTS, "code-review"]);
        assert.equal(configText(rig), before);
    });

    it("refuses with conflict when config.toml changed on disk", async () => {
        const rig = await start({ configToml: searchPathsToml("a") });
        await rig.writeSkill(join(rig.dirs.root, "a"), "code-review", "Review code.");
        writeFileSync(join(rig.dirs.configDir, "config.toml"), `${configText(rig)}\n# edited by hand\n`);

        await assert.rejects(rig.invoke("skills.enable", { name: "code-review", role: "bob" }), refusal("conflict"));
    });

    it("leaves the enabled set of an agent already seated unchanged", async () => {
        const rig = await start({ configToml: searchPathsToml("a") });
        await rig.writeSkill(join(rig.dirs.root, "a"), "code-review", "Review code.");
        const conversation = await seatBob(rig);
        const before = await enabledOf(rig, { conversation });

        await rig.invoke("skills.enable", { name: "code-review", role: "bob" });
        await rig.invoke("skills.disable", { name: FIXTURE_SKILL, role: "bob" });

        assert.deepEqual(await enabledOf(rig, { conversation }), before);
        const forRole = await enabledOf(rig, { role: "bob" });
        assert.ok(forRole.includes("code-review"));
        assert.ok(!forRole.includes(FIXTURE_SKILL));
    });
});

type PathEntry = { path: string; ok: boolean; reason?: string };

const pathsOf = (entries: unknown): string[] => (entries as PathEntry[]).map(({ path }) => path);

describe("skills.paths", () => {
    it("lists the search paths lowest first, each with whether it passes the check", async () => {
        const rig = await start({ configToml: searchPathsToml("a", "b") });
        const second = join(rig.dirs.root, "b");
        chmodSync(second, 0o755);

        const entries = (await rig.invoke("skills.paths.list")) as PathEntry[];

        assert.deepEqual(pathsOf(entries), [join(rig.dirs.root, "a"), second]);
        assert.equal(entries[0]?.ok, true);
        assert.equal(entries[1]?.ok, false);
        assert.match(entries[1]?.reason ?? "", /only to the service account/);
    });

    it("refuses a relative path, a missing folder and a folder other accounts can read, leaving config.toml unchanged", async () => {
        const rig = await start();
        const readable = join(rig.dirs.root, "readable");
        mkdirSync(readable);
        chmodSync(readable, 0o755);
        const before = configText(rig);

        for (const path of ["relative/skills", join(rig.dirs.root, "missing"), readable]) {
            await assert.rejects(rig.invoke("skills.paths.add", { path }), refusal("invalid_input"));
        }

        assert.equal(configText(rig), before);
    });

    it("lists an added path last and reads its skills in the next catalog read", async () => {
        const rig = await start({ configToml: searchPathsToml("a") });
        const added = await rig.ownerOnlyFolder(join(rig.dirs.root, "b"));
        await rig.writeSkill(added, "code-review", "Review code.");

        const entries = (await rig.invoke("skills.paths.add", { path: added })) as PathEntry[];

        assert.deepEqual(pathsOf(entries), [join(rig.dirs.root, "a"), added]);
        assert.deepEqual(pathsOf(await rig.invoke("skills.paths.list")), [join(rig.dirs.root, "a"), added]);
        const listing = (await rig.invoke("skills.list", { role: "bob" })) as Listing;
        assert.ok(listing.skills.some((skill) => skill.name === "code-review"));
    });

    it("succeeds and changes nothing when the path is already listed", async () => {
        const rig = await start({ configToml: searchPathsToml("a", "b") });
        const before = configText(rig);

        const entries = await rig.invoke("skills.paths.add", { path: join(rig.dirs.root, "a") });

        assert.deepEqual(pathsOf(entries), [join(rig.dirs.root, "a"), join(rig.dirs.root, "b")]);
        assert.equal(configText(rig), before);
    });

    it("removes a listed path", async () => {
        const rig = await start({ configToml: searchPathsToml("a", "b") });

        const entries = await rig.invoke("skills.paths.remove", { path: join(rig.dirs.root, "a") });

        assert.deepEqual(pathsOf(entries), [join(rig.dirs.root, "b")]);
        assert.doesNotMatch(configText(rig), /\/a"/);
    });

    it("refuses to remove a path that isn't listed as not found", async () => {
        const rig = await start({ configToml: searchPathsToml("a") });
        const before = configText(rig);

        await assert.rejects(
            rig.invoke("skills.paths.remove", { path: join(rig.dirs.root, "other") }),
            refusal("not_found"),
        );

        assert.equal(configText(rig), before);
    });

    it("refuses add and remove with conflict when config.toml changed on disk", async () => {
        const rig = await start({ configToml: searchPathsToml("a") });
        const added = await rig.ownerOnlyFolder(join(rig.dirs.root, "b"));
        writeFileSync(join(rig.dirs.configDir, "config.toml"), `${configText(rig)}\n# edited by hand\n`);

        await assert.rejects(rig.invoke("skills.paths.add", { path: added }), refusal("conflict"));
        await assert.rejects(
            rig.invoke("skills.paths.remove", { path: join(rig.dirs.root, "a") }),
            refusal("conflict"),
        );
    });
});

/** A copy of the installed shipped text that also holds the two shipped skills `bob` enables by default. */
function shippedRootWithSkills(): string {
    const root = mkdtempSync(join(tmpdir(), "intern-shipped-"));
    deferCleanup(() => rmSync(root, { recursive: true, force: true }));
    cpSync(DEFAULT_SHIPPED_ROOT, root, { recursive: true });
    for (const name of ["about-the-intern", "bob-command-line"]) {
        mkdirSync(join(root, "skills", name), { recursive: true });
        writeFileSync(
            join(root, "skills", name, "SKILL.md"),
            `---\nname: ${name}\ndescription: Shipped ${name}.\n---\n\nBody.\n`,
        );
    }
    return root;
}

type InstructionFile = { kind: string; path: string; shipped: boolean; edited: boolean; missing: boolean };

const instructionFilesOf = async (rig: SkillsRig, input: object): Promise<InstructionFile[]> =>
    ((await rig.invoke("instructions.list", input)) as { files: InstructionFile[] }).files;

describe("skills and instructions of an agent", () => {
    it("lists the enabled skills with their paths, then the common prompt, the role's file, lead.md and the workspace's AGENTS.md", async () => {
        const rig = await start({ configToml: searchPathsToml("a"), shippedRoot: shippedRootWithSkills() });
        const codeReview = await rig.writeSkill(join(rig.dirs.root, "a"), "code-review", "Review code.");
        const workspace = join(rig.dirs.dataDir, "workspaces", "bob");
        const job = (await rig.invoke("jobs.create", { text: "Look around.", role: "bob" })) as {
            leadConversation: string;
        };
        const conversation = job.leadConversation;
        await rig.invoke("skills.enable", { name: "code-review", conversation });
        writeFileSync(join(workspace, "AGENTS.md"), "Work carefully.\n");

        const listing = (await rig.invoke("skills.list", { conversation })) as {
            skills: { name: string; path: string; enabled: boolean }[];
        };
        const files = await instructionFilesOf(rig, { conversation });

        const enabled = listing.skills.filter((skill) => skill.enabled);
        assert.deepEqual(enabled.map(({ name }) => name).sort(), [...BOB_DEFAULTS, "code-review"].sort());
        assert.equal(enabled.find(({ name }) => name === "code-review")?.path, codeReview);
        const data = rig.dirs.dataDir;
        assert.deepEqual(
            files.map(({ kind, path }) => ({ kind, path })),
            [
                { kind: "common", path: join(data, "instructions", "common.md") },
                { kind: "role", path: join(data, "instructions", "roles", "bob.md") },
                { kind: "job-lifecycle", path: join(data, "instructions", "job-lifecycle", "lead.md") },
                { kind: "workspace", path: join(workspace, "AGENTS.md") },
            ],
        );
        assert.deepEqual(
            files.slice(0, 3).map(({ shipped, edited, missing }) => ({ shipped, edited, missing })),
            [
                { shipped: true, edited: false, missing: false },
                { shipped: true, edited: false, missing: false },
                { shipped: true, edited: false, missing: false },
            ],
        );
    });

    it("lists lead.md of a lead's conversation as edited, then as missing, once it is changed and deleted", async () => {
        const rig = await start();
        const job = (await rig.invoke("jobs.create", { text: "Look around.", role: "bob" })) as {
            leadConversation: string;
        };
        const conversation = job.leadConversation;
        const lead = join(rig.dirs.dataDir, "instructions", "job-lifecycle", "lead.md");
        const leadEntry = async () =>
            (await instructionFilesOf(rig, { conversation })).find(({ kind }) => kind === "job-lifecycle");

        writeFileSync(lead, "Edited by hand.");
        assert.deepEqual(
            { path: (await leadEntry())?.path, ...(await leadEntry()) },
            { path: lead, kind: "job-lifecycle", shipped: true, edited: true, missing: false },
        );

        rmSync(lead);
        assert.deepEqual(await leadEntry(), {
            kind: "job-lifecycle",
            path: lead,
            shipped: true,
            edited: true,
            missing: true,
        });
    });

    it("lists no job-lifecycle file for a conversation that does not lead a job", async () => {
        const rig = await start();
        const desk = (await rig.invoke("desk.get")) as { conversationId: string };

        const files = await instructionFilesOf(rig, { conversation: desk.conversationId });

        assert.deepEqual(
            files.map(({ kind }) => kind),
            ["common", "role"],
        );
    });

    it("lists a role's files from the role's default workspace", async () => {
        const rig = await start();
        writeFileSync(join(rig.dirs.dataDir, "workspaces", "bob", "AGENTS.md"), "Work carefully.\n");

        const files = await instructionFilesOf(rig, { role: "bob" });

        assert.deepEqual(
            files.map(({ kind }) => kind),
            ["common", "role", "workspace"],
        );
        assert.equal(
            files.some(({ path }) => path.includes("job-lifecycle")),
            false,
        );
    });

    it("lists a team role's missing file as missing and not shipped", async () => {
        const rig = await start();
        await rig.invoke("roles.create", { name: "scribe", instructions: "Write.", tools: ["read"], skills: [] });
        rmSync(join(rig.dirs.dataDir, "instructions", "roles", "scribe.md"), { force: true });

        const files = await instructionFilesOf(rig, { role: "scribe" });

        const role = files.find(({ kind }) => kind === "role");
        assert.equal(role?.path, join(rig.dirs.dataDir, "instructions", "roles", "scribe.md"));
        assert.deepEqual(
            { shipped: role?.shipped, edited: role?.edited, missing: role?.missing },
            {
                shipped: false,
                edited: false,
                missing: true,
            },
        );
    });

    it("refuses a call that names both a role and a conversation, or neither", async () => {
        const rig = await start();

        await assert.rejects(
            rig.invoke("instructions.list", { role: "bob", conversation: "1" }),
            refusal("invalid_input"),
        );
        await assert.rejects(rig.invoke("instructions.list", {}), refusal("invalid_input"));
    });

    it("refuses an unknown role and an unknown conversation as not found", async () => {
        const rig = await start();

        await assert.rejects(rig.invoke("instructions.list", { role: "nobody" }), refusal("not_found"));
        await assert.rejects(rig.invoke("instructions.list", { conversation: "0" }), refusal("not_found"));
    });
});

describe("instructions.restore", () => {
    it("refuses a team role's name as not found and leaves its file unchanged", async () => {
        const rig = await start();
        await rig.invoke("roles.create", { name: "reviewer", instructions: "Review.", tools: ["read"], skills: [] });
        const file = join(rig.dirs.dataDir, "instructions", "roles", "reviewer.md");
        writeFileSync(file, "Edited by hand.");

        await assert.rejects(rig.invoke("instructions.restore", { name: "reviewer" }), refusal("not_found"));

        assert.equal(readFileSync(file, "utf8"), "Edited by hand.");
    });

    it("restores a shipped role's file and the common prompt, returning each as one entry as instructions.list shows it (AC-003.5)", async () => {
        const rig = await start();
        const dir = join(rig.dirs.dataDir, "instructions");
        writeFileSync(join(dir, "roles", "desk.md"), "edited desk\n");
        writeFileSync(join(dir, "common.md"), "edited common\n");

        const role = (await rig.invoke("instructions.restore", { name: "desk" })) as { files: InstructionFile[] };
        const common = (await rig.invoke("instructions.restore", { name: "common" })) as { files: InstructionFile[] };

        const { files } = (await rig.invoke("instructions.list", { role: "desk" })) as { files: InstructionFile[] };
        assert.deepEqual(role.files, [files.find(({ kind }) => kind === "role")]);
        assert.deepEqual(common.files, [files.find(({ kind }) => kind === "common")]);
        assert.deepEqual(
            { shipped: role.files[0]?.shipped, edited: role.files[0]?.edited },
            { shipped: true, edited: false },
        );
        assert.equal(
            readFileSync(join(dir, "roles", "desk.md"), "utf8"),
            readFileSync(join(DEFAULT_SHIPPED_ROOT, "instructions/roles/desk.md"), "utf8"),
        );
    });

    describe("bob instructions restore", () => {
        const lifecycle = (rig: SkillsRig, name: "lead" | "part") =>
            join(rig.dirs.dataDir, "instructions", "job-lifecycle", `${name}.md`);
        const shipped = (name: "lead" | "part") =>
            readFileSync(join(DEFAULT_SHIPPED_ROOT, "instructions", "job-lifecycle", `${name}.md`), "utf8");
        const bob = (rig: SkillsRig, args: string[]) =>
            runBob(["instructions", "restore", ...args], { runtimeDir: rig.dirs.runtimeDir, env: rig.dirs.env });

        it("restores lead.md edited and part.md deleted at once, returning two job-lifecycle entries (AC-003.5)", async () => {
            const rig = await start();
            writeFileSync(lifecycle(rig, "lead"), "Edited by hand.\n");
            rmSync(lifecycle(rig, "part"));

            const result = await bob(rig, ["job-lifecycle", "--json"]);

            assert.equal(result.status, 0, result.stderr);
            assert.equal(readFileSync(lifecycle(rig, "lead"), "utf8"), shipped("lead"));
            assert.equal(readFileSync(lifecycle(rig, "part"), "utf8"), shipped("part"));
            assert.deepEqual(JSON.parse(result.stdout), {
                files: [
                    {
                        kind: "job-lifecycle",
                        path: lifecycle(rig, "lead"),
                        shipped: true,
                        edited: false,
                        missing: false,
                    },
                    {
                        kind: "job-lifecycle",
                        path: lifecycle(rig, "part"),
                        shipped: true,
                        edited: false,
                        missing: false,
                    },
                ],
            });
        });

        it("restores the common prompt as one entry (AC-003.5)", async () => {
            const rig = await start();
            const common = join(rig.dirs.dataDir, "instructions", "common.md");
            writeFileSync(common, "edited common\n");

            const result = await bob(rig, ["common", "--json"]);

            assert.equal(result.status, 0, result.stderr);
            assert.deepEqual(JSON.parse(result.stdout), {
                files: [{ kind: "common", path: common, shipped: true, edited: false, missing: false }],
            });
            assert.equal(
                readFileSync(common, "utf8"),
                readFileSync(join(DEFAULT_SHIPPED_ROOT, "instructions", "common.md"), "utf8"),
            );
        });

        it("prints one line per restored file with its kind, path and marks, and no file text (REQ-012)", async () => {
            const rig = await start();
            writeFileSync(lifecycle(rig, "lead"), "Edited by hand.\n");
            rmSync(lifecycle(rig, "part"));

            const result = await bob(rig, ["job-lifecycle"]);

            assert.equal(result.status, 0, result.stderr);
            assert.equal(
                result.stdout,
                `job-lifecycle  ${lifecycle(rig, "lead")}  shipped\njob-lifecycle  ${lifecycle(rig, "part")}  shipped\n`,
            );
            assert.ok(!result.stdout.includes(shipped("lead").slice(0, 40)), "no file text");
        });

        it("refuses a name that is no shipped name as not found, and changes no file (AC-003.3)", async () => {
            const rig = await start();
            writeFileSync(lifecycle(rig, "lead"), "Edited by hand.\n");

            const result = await bob(rig, ["lifecycle"]);

            assert.equal(result.status, 1);
            assert.match(result.stderr, /job-lifecycle/);
            assert.equal(readFileSync(lifecycle(rig, "lead"), "utf8"), "Edited by hand.\n");
        });
    });

    it("refuses a name that is neither common nor a role as not found", async () => {
        const rig = await start();

        for (const name of ["nobody", "../common", ""]) {
            await assert.rejects(rig.invoke("instructions.restore", { name }), (error: unknown) =>
                ["not_found", "invalid_input"].includes((error as { code?: string }).code ?? ""),
            );
        }
    });
});

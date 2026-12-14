import assert from "node:assert/strict";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { writePiDefault } from "../../src/models/pi_settings_file.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";

const OTHER_KEYS = { steeringMode: "all", retry: { maxRetries: 7 } };

async function openFolder(settings?: object | string) {
    const hermetic = await createHermeticEnv();
    const settingsPath = join(hermetic.piAgentDir, "settings.json");
    if (settings !== undefined) {
        await writeFile(settingsPath, typeof settings === "string" ? settings : JSON.stringify(settings));
    }
    return { folder: { path: hermetic.piAgentDir, isOwn: true }, settingsPath };
}

async function snapshot(dir: string): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    for (const name of (await readdir(dir)).sort()) files[name] = (await readFile(join(dir, name))).toString("base64");
    return files;
}

describe("writePiDefault", () => {
    let setup: Awaited<ReturnType<typeof openFolder>>;

    describe("on the own folder", () => {
        beforeEach(async () => {
            setup = await openFolder({ defaultProvider: "old", defaultModel: "old-model", ...OTHER_KEYS });
        });

        it("sets_the_three_keys_keeps_the_others_mode_0600_and_leaves_no_temporary_file_ac_1", async () => {
            await writePiDefault(setup.folder, { model: "fixture/thinking-model", thinkingLevel: "high" });
            assert.deepEqual(JSON.parse(await readFile(setup.settingsPath, "utf8")), {
                defaultProvider: "fixture",
                defaultModel: "thinking-model",
                defaultThinkingLevel: "high",
                ...OTHER_KEYS,
            });
            assert.equal((await stat(setup.settingsPath)).mode & 0o777, 0o600);
            assert.deepEqual(await readdir(setup.folder.path), ["settings.json"]);
        });

        it("splits_the_model_at_the_first_slash_ac_1", async () => {
            await writePiDefault(setup.folder, { model: "fixture/org/model" });
            const written = JSON.parse(await readFile(setup.settingsPath, "utf8"));
            assert.equal(written.defaultProvider, "fixture");
            assert.equal(written.defaultModel, "org/model");
        });

        it("removes_a_thinking_level_the_choice_does_not_carry_ac_1", async () => {
            await writePiDefault(setup.folder, { model: "fixture/thinking-model", thinkingLevel: "high" });
            await writePiDefault(setup.folder, { model: "fixture/plain-model" });
            const written = JSON.parse(await readFile(setup.settingsPath, "utf8"));
            assert.equal("defaultThinkingLevel" in written, false);
            assert.equal(written.defaultModel, "plain-model");
        });

        it("creates_settings_json_owner_only_when_it_is_missing_ac_1", async () => {
            const fresh = await openFolder();
            await writePiDefault(fresh.folder, { model: "fixture/plain-model" });
            assert.deepEqual(JSON.parse(await readFile(fresh.settingsPath, "utf8")), {
                defaultProvider: "fixture",
                defaultModel: "plain-model",
            });
            assert.equal((await stat(fresh.settingsPath)).mode & 0o777, 0o600);
        });

        it("removes_the_three_keys_and_keeps_the_others_when_the_choice_is_null_ac_2", async () => {
            await writePiDefault(setup.folder, { model: "fixture/thinking-model", thinkingLevel: "high" });
            await writePiDefault(setup.folder, null);
            assert.deepEqual(JSON.parse(await readFile(setup.settingsPath, "utf8")), OTHER_KEYS);
            assert.deepEqual(await readdir(setup.folder.path), ["settings.json"]);
        });
    });

    describe("refusals", () => {
        it("fails_for_an_external_folder_and_leaves_its_files_byte_identical_ac_3", async () => {
            setup = await openFolder({ ...OTHER_KEYS });
            const external = { ...setup.folder, isOwn: false };
            const before = await snapshot(external.path);
            await assert.rejects(writePiDefault(external, { model: "fixture/plain-model" }), /external|read only|own/i);
            await assert.rejects(writePiDefault(external, null), /external|read only|own/i);
            assert.deepEqual(await snapshot(external.path), before);
        });

        it("fails_with_the_parse_error_and_leaves_the_files_byte_identical_ac_3", async () => {
            setup = await openFolder("{ not json");
            const before = await snapshot(setup.folder.path);
            await assert.rejects(writePiDefault(setup.folder, { model: "fixture/plain-model" }), /JSON/);
            assert.deepEqual(await snapshot(setup.folder.path), before);
        });
    });
});

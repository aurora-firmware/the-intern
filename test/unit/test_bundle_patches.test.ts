import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SOURCE_JOB_SCHEMA_VERSION, VARIANTS, writeJobSchemaVersionFile } from "../install/build_test_bundles.ts";
import { JOB_SCHEMA_VERSION_FILE } from "../install/bundle_layout.ts";
import { deferCleanup } from "../support/cleanup.ts";

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function occurrences(text: string, find: string): number {
    return text.split(find).length - 1;
}

describe("the installation cycle's test bundle patches", () => {
    for (const variant of VARIANTS) {
        it(`${variant.name} patches text that its source file holds exactly once`, () => {
            for (const patch of variant.patches) {
                const source = readFileSync(join(REPO_ROOT, patch.file), "utf8");
                assert.equal(
                    occurrences(source, patch.find),
                    1,
                    `${patch.file} must hold the patch text ${JSON.stringify(patch.find)} once`,
                );
            }
        });
    }
});

describe("the job schema version file the test bundles' build leaves", () => {
    it("is written into an out dir that does not exist yet", () => {
        const root = mkdtempSync(join(tmpdir(), "bundle-version-"));
        deferCleanup(() => rmSync(root, { recursive: true, force: true }));
        const outDir = join(root, "not", "yet", "made");
        writeJobSchemaVersionFile(outDir);
        assert.equal(readFileSync(join(outDir, JOB_SCHEMA_VERSION_FILE), "utf8"), `${SOURCE_JOB_SCHEMA_VERSION}\n`);
    });
});

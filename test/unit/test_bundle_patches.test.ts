import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { VARIANTS } from "../install/build_test_bundles.ts";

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

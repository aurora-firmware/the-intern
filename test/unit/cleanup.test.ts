import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { deferCleanup, keepForFile } from "../support/cleanup.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { within } from "../support/wait.ts";

const CLEANUP_MODULE = pathToFileURL(join(import.meta.dirname, "..", "support", "cleanup.ts")).href;

const ran: string[] = [];
deferCleanup(() => ran.push("file, registered at the top"));

let afterEachSaw: string[] | undefined;
afterEach(() => {
    afterEachSaw ??= [...ran];
});

// node:test runs root `after` hooks in the order they were registered, and cleanup.ts registered its own first.
after(() => {
    assert.deepEqual(ran.slice(-2), ["file, kept from a test", "file, registered at the top"]);
});

function activeTimers(): number {
    return process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
}

function runTestFile(source: string): { status: number | null; output: string } {
    // Without the runner's variable the child runs its tests itself, as a test file run directly does.
    const { NODE_TEST_CONTEXT: _runner, ...env } = process.env;
    const result = spawnSync(process.execPath, ["--test-reporter=spec", source], { encoding: "utf8", env });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe("cleanup of test fixtures", () => {
    let root = "";

    it("registers three cleanups and one kept for the file", async () => {
        deferCleanup(() => ran.push("first"));
        deferCleanup(async () => {
            await Promise.resolve();
            ran.push("second");
        });
        deferCleanup(() => ran.push("third"));
        await keepForFile(async () => {
            await Promise.resolve();
            deferCleanup(() => ran.push("file, kept from a test"));
        });
        assert.deepEqual(ran, [], "nothing runs while the test runs");
    });

    it("ran them when that test ended, last registered first, after the file's afterEach", () => {
        assert.deepEqual(afterEachSaw, [], "the file's afterEach ran before the cleanups");
        assert.deepEqual(ran, ["third", "second", "first"]);
    });

    it("makes a directory that the test removes itself", async () => {
        const env = await createHermeticEnv();
        root = env.root;
        await env.dispose();
        assert.equal(existsSync(root), false);
    });

    it("finds the cleanup after the test's own removal harmless", () => {
        assert.equal(existsSync(root), false);
    });

    it("leaves no timer behind once a bounded wait ends", async () => {
        const before = activeTimers();
        assert.equal(await within(Promise.resolve("stopped"), 60_000, "a stop"), "stopped");
        assert.equal(activeTimers(), before);
        await assert.rejects(within(new Promise(() => {}), 1, "a stop that hangs"), /a stop that hangs took longer/);
        assert.equal(activeTimers(), before);
    });

    it("fails the test whose cleanup fails, and still runs the other cleanups", async () => {
        const folder = await mkdtemp(join(tmpdir(), "bob-cleanup-"));
        deferCleanup(() => rm(folder, { recursive: true, force: true }));
        const file = join(folder, "failing_cleanup.test.ts");
        await writeFile(
            file,
            `import { test } from "node:test";
import { deferCleanup } from ${JSON.stringify(CLEANUP_MODULE)};
test("a test with a failing cleanup", () => {
    deferCleanup(() => console.log("the earlier cleanup ran"));
    deferCleanup(() => {
        throw new Error("the cleanup failed");
    });
});
`,
        );
        const { status, output } = runTestFile(file);
        assert.notEqual(status, 0, output);
        assert.match(output, /the cleanup failed/);
        assert.match(output, /the earlier cleanup ran/);
    });
});

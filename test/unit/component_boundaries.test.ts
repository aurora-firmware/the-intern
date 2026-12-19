/**
 * The component boundary (ADR-017 decisions 5 and 7). A component reaches the core only through `src/core/api/` and
 * imports no other component's files. The core imports no component file, except the wiring that creates the
 * components (`src/cli/serve.ts`) and lists their schemas for the import step (`src/cli/component_schemas.ts`), and an
 * `import type` in `src/cli/`, which loads nothing at run time (ADR-005).
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { describe, it } from "node:test";

/** The component folders. A new component adds its folder here. */
const COMPONENT_FOLDERS = ["src/mail", "src/schedules", "src/reminders"] as const;

const CORE_API_FOLDER = "src/core/api";
/** The wiring, which imports the components it creates and lists. */
const WIRING_FILES = ["src/cli/serve.ts", "src/cli/component_schemas.ts"];
/** The folder whose files may import a component's types, which erase before the code runs. */
const TYPE_IMPORT_FOLDER = "src/cli";

const ROOT = join(import.meta.dirname, "..", "..");

type ImportSite = { file: string; line: number; specifier: string; target: string; typeOnly: boolean };

/** `import ... from`, `export ... from`, `import "x"`, `import("x")` and `declare module "x"`, with their position. */
const IMPORT_PATTERN =
    /\b(?:(import|export)\s+(type\s+)?(?:([\w*$\s{},]*?)\s*from\s*)?|import\s*\(\s*|declare\s+module\s+)["']([^"']+)["']/g;

function sourceFiles(folder: string): string[] {
    return readdirSync(join(ROOT, folder), { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".ts"))
        .map((name) => posix.join(folder, name.split("\\").join("/")));
}

function isTypeOnly(typeKeyword: string | undefined, clause: string | undefined): boolean {
    if (typeKeyword !== undefined) return true;
    const names = clause?.match(/^\{([^}]*)\}$/)?.[1];
    if (names === undefined) return false;
    const items = names
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item !== "");
    return items.length > 0 && items.every((item) => item.startsWith("type "));
}

/** The relative imports of a file, each with its target as a path from the repository root. */
function relativeImports(file: string): ImportSite[] {
    const text = readFileSync(join(ROOT, file), "utf8");
    const sites: ImportSite[] = [];
    for (const match of text.matchAll(IMPORT_PATTERN)) {
        const specifier = match[4] ?? "";
        if (!specifier.startsWith(".")) continue;
        const target = relative(ROOT, join(ROOT, dirname(file), specifier))
            .split("\\")
            .join("/");
        const line = text.slice(0, match.index).split("\n").length;
        sites.push({ file, line, specifier, target, typeOnly: isTypeOnly(match[2], match[3]?.trim()) });
    }
    return sites;
}

function isInside(path: string, folder: string): boolean {
    return path === folder || path.startsWith(`${folder}/`);
}

function componentOf(path: string): string | undefined {
    return COMPONENT_FOLDERS.find((folder) => isInside(path, folder));
}

function describeSite(site: ImportSite): string {
    return `${site.file}:${site.line} imports "${site.specifier}"`;
}

describe("the component boundary", () => {
    it("lets a component import only its own files and the component API", () => {
        const violations = COMPONENT_FOLDERS.flatMap((folder) =>
            sourceFiles(folder)
                .flatMap(relativeImports)
                .filter(
                    (site) =>
                        isInside(site.target, "src") &&
                        !isInside(site.target, folder) &&
                        !isInside(site.target, CORE_API_FOLDER),
                ),
        );

        assert.deepEqual(violations.map(describeSite), []);
    });

    it("lets the core import a component only in the wiring, or as a type in src/cli", () => {
        const coreFiles = sourceFiles("src").filter((file) => componentOf(file) === undefined);
        const violations = coreFiles
            .filter((file) => !WIRING_FILES.includes(file))
            .flatMap(relativeImports)
            .filter((site) => componentOf(site.target) !== undefined)
            .filter((site) => !(site.typeOnly && isInside(site.file, TYPE_IMPORT_FOLDER)));

        assert.deepEqual(violations.map(describeSite), []);
    });

    it("finds the imports it checks", () => {
        // A scanner that reads no import passes every file, so it must see the wiring's imports of the components.
        const wired = WIRING_FILES.flatMap(relativeImports).filter((site) => componentOf(site.target) !== undefined);
        const components = new Set(wired.map((site) => componentOf(site.target)));

        assert.deepEqual([...components].sort(), [...COMPONENT_FOLDERS].sort());
    });
});

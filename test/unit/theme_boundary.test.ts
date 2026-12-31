/**
 * The theme folder is the only place of the brand (S-006 AC-016.2): the style sheets and pages read colours and fonts
 * through the custom properties `web/ui/theme/theme.css` defines, and hold none of their own.
 */
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { describe, it } from "node:test";

const UI = join(import.meta.dirname, "..", "..", "web", "ui");
const THEME = join(UI, "theme");

/** Every file under `dir` whose name ends in one of `endings`, the theme folder left out. */
async function filesOutsideTheme(endings: readonly string[]): Promise<string[]> {
    const entries = await readdir(UI, { recursive: true, withFileTypes: true });
    return entries
        .filter((entry) => entry.isFile() && endings.some((ending) => entry.name.endsWith(ending)))
        .map((entry) => join(entry.parentPath, entry.name))
        .filter((path) => !path.startsWith(THEME))
        .sort();
}

const withoutComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

/** The custom properties a style sheet sets on its own elements, such as the Status page's `--lamp`. */
const definedIn = (css: string) => new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((match) => match[1]));

describe("the theme folder as the only place of the brand", () => {
    it("defines every custom property the style sheets and pages read", async () => {
        const themed = definedIn(withoutComments(await readFile(join(THEME, "theme.css"), "utf8")));
        const missing: string[] = [];
        for (const path of await filesOutsideTheme([".css", ".ts", ".html"])) {
            const text = await readFile(path, "utf8");
            const own = definedIn(withoutComments(text));
            for (const [, name] of text.matchAll(/var\((--[a-z0-9-]+)/g)) {
                if (name !== undefined && !themed.has(name) && !own.has(name)) {
                    missing.push(`${relative(UI, path)}: ${name}`);
                }
            }
        }
        assert.deepEqual(missing, []);
    });

    it("keeps colour values, font names and font files out of the style sheets", async () => {
        const found: string[] = [];
        for (const path of await filesOutsideTheme([".css"])) {
            const css = withoutComments(await readFile(path, "utf8"));
            for (const [index, line] of css.split("\n").entries()) {
                const colour = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/i.test(line);
                const font = /font-family\s*:(?!\s*(?:var\(--font-[a-z]+\)|inherit)\s*;)/.test(line);
                if (colour || font || line.includes("@font-face")) {
                    found.push(`${relative(UI, path)}:${index + 1}: ${line.trim()}`);
                }
            }
        }
        assert.deepEqual(found, []);
    });
});

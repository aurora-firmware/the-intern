/** The Markdown reader of the web pages: the blocks and inline parts the instruction, skill and answer texts use. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Block, excerptOf, parseInline, parseMarkdown } from "../../web/ui/model/markdown.ts";
import { scaled } from "../support/time_scale.ts";

describe("the Markdown reader", () => {
    it("keeps front matter apart, as it stands", () => {
        const blocks = parseMarkdown("---\nname: review\ndescription: Reviews a change\n---\n# Review\n");
        assert.deepEqual(blocks, [
            { type: "frontmatter", text: "name: review\ndescription: Reviews a change" },
            { type: "heading", level: 1, children: [{ type: "text", text: "Review" }] },
        ]);
    });

    it("reads headings, paragraphs, rules and quotes", () => {
        const blocks = parseMarkdown("## Rules\n\nFirst line\nsecond line\n\n---\n\n> quoted\n> more");
        assert.deepEqual(blocks, [
            { type: "heading", level: 2, children: [{ type: "text", text: "Rules" }] },
            { type: "paragraph", children: [{ type: "text", text: "First line second line" }] },
            { type: "rule" },
            { type: "quote", blocks: [{ type: "paragraph", children: [{ type: "text", text: "quoted more" }] }] },
        ]);
    });

    it("keeps a fenced code block's text whole, Markdown and all", () => {
        assert.deepEqual(parseMarkdown("```ts\nconst a = **b**;\n\n# not a heading\n```\nafter"), [
            { type: "code", lang: "ts", text: "const a = **b**;\n\n# not a heading" },
            { type: "paragraph", children: [{ type: "text", text: "after" }] },
        ]);
    });

    it("reads bulleted and numbered lists with nested items", () => {
        const [list] = parseMarkdown("- one\n- two\n  - two a\n- three");
        assert.equal(list?.type, "list");
        if (list?.type !== "list") return;
        assert.equal(list.ordered, false);
        assert.equal(list.items.length, 3);
        assert.equal(list.items[1]?.[1]?.type, "list");

        const [numbered] = parseMarkdown("3. third\n4. fourth");
        assert.deepEqual(numbered?.type === "list" && [numbered.ordered, numbered.start, numbered.items.length], [
            true,
            3,
            2,
        ]);
    });

    it("ends a paragraph where a list starts", () => {
        const blocks = parseMarkdown("You can:\n- read\n- write");
        assert.deepEqual(
            blocks.map((each) => each.type),
            ["paragraph", "list"],
        );
    });

    it("reads a table with its header and rows", () => {
        const [table] = parseMarkdown("| Tool | Use |\n|---|:--|\n| `read` | files |\n| bash | a \\| b |");
        assert.deepEqual(table, {
            type: "table",
            head: [[{ type: "text", text: "Tool" }], [{ type: "text", text: "Use" }]],
            rows: [
                [[{ type: "code", text: "read" }], [{ type: "text", text: "files" }]],
                [[{ type: "text", text: "bash" }], [{ type: "text", text: "a | b" }]],
            ],
        });
    });

    it("reads emphasis, inline code and links", () => {
        assert.deepEqual(parseInline("**bold** and *it* with `x*y` and [docs](https://example.com)"), [
            { type: "strong", children: [{ type: "text", text: "bold" }] },
            { type: "text", text: " and " },
            { type: "em", children: [{ type: "text", text: "it" }] },
            { type: "text", text: " with " },
            { type: "code", text: "x*y" },
            { type: "text", text: " and " },
            { type: "link", href: "https://example.com", children: [{ type: "text", text: "docs" }] },
        ]);
    });

    it("leaves underscores inside words and lone stars as text", () => {
        assert.deepEqual(parseInline("snake_case_name and 2 * 3"), [
            { type: "text", text: "snake_case_name and 2 * 3" },
        ]);
    });

    it("shows a link to anything but the web or mail as its text only", () => {
        assert.deepEqual(parseInline("[click](javascript:alert(1))"), [{ type: "text", text: "click" }]);
    });

    it("keeps markup as text", () => {
        assert.deepEqual(parseMarkdown("<script>alert(1)</script>"), [
            { type: "paragraph", children: [{ type: "text", text: "<script>alert(1)</script>" }] },
        ]);
    });

    it("gives the first paragraph as plain text for an excerpt, cut with an ellipsis", () => {
        assert.equal(
            excerptOf("---\nname: x\n---\n# Role\n\nYou **review** `code` carefully.", 100),
            "You review code carefully.",
        );
        assert.equal(excerptOf("# Only\n\n- first item\n- second", 100), "first item");
        assert.equal(excerptOf("abcdefghij klmnop", 10), "abcdefghi…");
        assert.equal(excerptOf("# Heading only", 10), "");
    });

    it("keeps each line end of a chat message with breaks, and joins wrapped lines without", () => {
        assert.deepEqual(parseInline("Hello desk,\nplease order *toner*.", true), [
            { type: "text", text: "Hello desk," },
            { type: "break" },
            { type: "text", text: "please order " },
            { type: "em", children: [{ type: "text", text: "toner" }] },
            { type: "text", text: "." },
        ]);
        assert.deepEqual(parseMarkdown("one\ntwo"), [
            { type: "paragraph", children: [{ type: "text", text: "one two" }] },
        ]);
    });

    it("keeps a heading's own trailing # and drops only a closing run after a space", () => {
        assert.deepEqual(parseMarkdown("# Using C#"), [
            { type: "heading", level: 1, children: [{ type: "text", text: "Using C#" }] },
        ]);
        assert.deepEqual(parseMarkdown("## Title ##"), [
            { type: "heading", level: 2, children: [{ type: "text", text: "Title" }] },
        ]);
    });

    it("breaks a line after two spaces or a backslash, also without breaks", () => {
        for (const text of ["line one  \nline two", "line one\\\nline two"]) {
            assert.deepEqual(parseMarkdown(text), [
                {
                    type: "paragraph",
                    children: [
                        { type: "text", text: "line one" },
                        { type: "break" },
                        { type: "text", text: "line two" },
                    ],
                },
            ]);
        }
    });

    // Before the reader was made linear the first cases ran for minutes, and the quotes overflowed the stack. The
    // test's timeout is a safety net against that hang, not a measurement.
    it("reads hostile text without hanging, and stops nesting at a fixed depth", { timeout: scaled(60_000) }, () => {
        const cases = [
            `# a${" ".repeat(50_000)}x`,
            `${">".repeat(50_000)} x`,
            "*a ".repeat(20_000),
            "_a ".repeat(20_000),
            "[".repeat(20_000),
            "<http:".repeat(20_000),
            `a | b\n${" ".repeat(50_000)}x`,
            Array.from({ length: 300 }, (_, depth) => `${"  ".repeat(depth)}- x`).join("\n"),
        ];
        for (const text of cases) {
            assert.doesNotThrow(() => parseMarkdown(text), text.slice(0, 20));
            assert.doesNotThrow(() => parseMarkdown(text, true), text.slice(0, 20));
        }
        const depthOf = (blocks: readonly Block[]): number =>
            Math.max(
                0,
                ...blocks.map((block) =>
                    block.type === "quote"
                        ? 1 + depthOf(block.blocks)
                        : block.type === "list"
                          ? 1 + Math.max(0, ...block.items.map(depthOf))
                          : 0,
                ),
            );
        assert.equal(depthOf(parseMarkdown(`${">".repeat(500)} x`)) <= 17, true);
    });

    it("makes a link only of a web or mail address, whatever the case or spacing of the scheme", () => {
        for (const href of [
            "javascript:alert(1)",
            "JaVaScRiPt:alert(1)",
            " javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
            "file:///etc/passwd",
        ]) {
            const parts = parseInline(`[x](${href})`);
            assert.equal(
                parts.some((part) => part.type === "link"),
                false,
                href,
            );
        }
        assert.deepEqual(parseInline("<javascript:alert(1)>"), [{ type: "text", text: "<javascript:alert(1)>" }]);
        for (const href of ["HTTPS://example.com", "MAILTO:a@example.com", "http://example.com"]) {
            assert.equal(parseInline(`[x](${href})`)[0]?.type, "link", href);
        }
        assert.equal(parseInline("<HTTPS://example.com>")[0]?.type, "link");
    });
});

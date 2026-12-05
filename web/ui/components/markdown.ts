/**
 * Draws a Markdown text as elements from the blocks `model/markdown.ts` reads. Every text becomes a text node, never
 * HTML, and a link opens only a web or mail address, so an instruction file or an agent's answer can't put markup or
 * script on the page.
 */
import { type ComponentChild, h } from "preact";
import { type Block, type Inline, parseMarkdown } from "../model/markdown.ts";

const inline = (part: Inline): ComponentChild => {
    switch (part.type) {
        case "text":
            return part.text;
        case "code":
            return h("code", null, part.text);
        case "strong":
            return h("strong", null, ...inlines(part.children));
        case "em":
            return h("em", null, ...inlines(part.children));
        case "strike":
            return h("s", null, ...inlines(part.children));
        case "link":
            return h("a", { href: part.href, target: "_blank", rel: "noopener noreferrer" }, ...inlines(part.children));
        case "break":
            return h("br", null);
    }
};

const inlines = (parts: readonly Inline[]): ComponentChild[] => parts.map(inline);

/** A list item of one paragraph draws its text without the paragraph's margins, as a tight list reads. */
const itemContent = (blocks: readonly Block[]): ComponentChild[] => {
    const [first, ...rest] = blocks;
    if (first?.type === "paragraph") return [...inlines(first.children), ...rest.map(block)];
    return blocks.map(block);
};

/** A file's `#` to `######` drawn as `h3` to `h6`. */
const HEADINGS = ["h3", "h4", "h5", "h6"] as const;

const block = (each: Block): ComponentChild => {
    switch (each.type) {
        case "frontmatter":
            return h("pre", { class: "md-frontmatter" }, each.text);
        case "heading":
            return h(
                HEADINGS[Math.min(each.level + 2, 6) - 3] ?? "h6",
                { class: "md-heading" },
                ...inlines(each.children),
            );
        case "paragraph":
            return h("p", null, ...inlines(each.children));
        case "code":
            return h("pre", { class: "md-code" }, h("code", null, each.text));
        case "list":
            return h(
                each.ordered ? "ol" : "ul",
                each.ordered && each.start !== 1 ? { start: each.start } : null,
                ...each.items.map((item) => h("li", null, ...itemContent(item))),
            );
        case "quote":
            return h("blockquote", null, ...each.blocks.map(block));
        case "table":
            return h(
                "div",
                { class: "md-table" },
                h(
                    "table",
                    null,
                    h("thead", null, h("tr", null, ...each.head.map((cell) => h("th", null, ...inlines(cell))))),
                    h(
                        "tbody",
                        null,
                        ...each.rows.map((row) => h("tr", null, ...row.map((cell) => h("td", null, ...inlines(cell))))),
                    ),
                ),
            );
        case "rule":
            return h("hr", null);
    }
};

/**
 * The text drawn as Markdown. Headings start below the page's own (a `#` draws as `h3`), so a file's headings never
 * compete with the page's. `breaks` keeps each line end a chat message was written with. The text as written is what is shown: `data-verbatim` keeps it out of the vocabulary check.
 */
export const Markdown = ({ text, className, breaks = false }: { text: string; className?: string; breaks?: boolean }) =>
    h(
        "div",
        { class: className === undefined ? "markdown" : `markdown ${className}`, "data-verbatim": "" },
        ...parseMarkdown(text, breaks).map(block),
    );

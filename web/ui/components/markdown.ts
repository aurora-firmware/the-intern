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
const itemContent = (blocks: readonly Block[], under: number): ComponentChild[] => {
    const [first, ...rest] = blocks;
    if (first?.type === "paragraph") return [...inlines(first.children), ...rest.map((each) => block(each, under))];
    return blocks.map((each) => block(each, under));
};

const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;
/** The page's own heading is an `h2`, so by default a text's `#` draws as `h3`. */
const PAGE_HEADING_LEVEL = 2;

/** A text's heading of `level` drawn one level below `under`, the heading it sits under, and never past `h6`. */
const headingTag = (level: number, under: number) => HEADINGS[Math.min(under + level, HEADINGS.length) - 1] ?? "h6";

const block = (each: Block, under: number): ComponentChild => {
    switch (each.type) {
        case "frontmatter":
            return h("pre", { class: "md-frontmatter" }, each.text);
        case "heading":
            return h(headingTag(each.level, under), { class: "md-heading" }, ...inlines(each.children));
        case "paragraph":
            return h("p", null, ...inlines(each.children));
        case "code":
            return h("pre", { class: "md-code" }, h("code", null, each.text));
        case "list":
            return h(
                each.ordered ? "ol" : "ul",
                each.ordered && each.start !== 1 ? { start: each.start } : null,
                ...each.items.map((item) => h("li", null, ...itemContent(item, under))),
            );
        case "quote":
            return h("blockquote", null, ...each.blocks.map((inner) => block(inner, under)));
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
 * The text drawn as Markdown. Its headings start one level below `headingLevel`, the heading it sits under (the page's
 * `h2` by default), so the text's headings never rank above the section that holds them. `breaks` keeps each line end
 * a chat message was written with. The text as written is what is shown: `data-verbatim` keeps it out of the
 * vocabulary check.
 */
export const Markdown = ({
    text,
    className,
    breaks = false,
    headingLevel = PAGE_HEADING_LEVEL,
}: {
    text: string;
    className?: string;
    breaks?: boolean;
    headingLevel?: number;
}) =>
    h(
        "div",
        { class: className === undefined ? "markdown" : `markdown ${className}`, "data-verbatim": "" },
        ...parseMarkdown(text, breaks).map((each) => block(each, headingLevel)),
    );

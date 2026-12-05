/**
 * A small Markdown reader for the instruction, skill and answer texts the pages show. It turns text into a tree of
 * blocks and inline parts, which `components/markdown.ts` draws as elements, so no text ever reaches the page as HTML.
 * It reads what these files use: front matter, headings, paragraphs, lists, block quotes, fenced and indented code,
 * tables, rules, emphasis, inline code and links. Anything else stays as text. It imports nothing, so Node tests it.
 */

export type Inline =
    | { type: "text"; text: string }
    | { type: "code"; text: string }
    | { type: "strong"; children: Inline[] }
    | { type: "em"; children: Inline[] }
    | { type: "strike"; children: Inline[] }
    | { type: "link"; href: string; children: Inline[] }
    | { type: "break" };

export type Block =
    | { type: "frontmatter"; text: string }
    | { type: "heading"; level: number; children: Inline[] }
    | { type: "paragraph"; children: Inline[] }
    | { type: "code"; lang: string; text: string }
    | { type: "list"; ordered: boolean; start: number; items: Block[][] }
    | { type: "quote"; blocks: Block[] }
    | { type: "table"; head: Inline[][]; rows: Inline[][][] }
    | { type: "rule" };

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?: +(.*)|$)/;
const TABLE_DIVIDER = /^ *\|? *:?-+:? *(\| *:?-+:? *)*\|? *$/;
const INDENTED_CODE = /^( {4}|\t)/;
const SAFE_LINK = /^(https?:|mailto:)/i;
const TAB_WIDTH = 4;

const isBlank = (line: string): boolean => line.trim() === "";

const indentOf = (line: string): number => {
    let width = 0;
    for (const character of line) {
        if (character === " ") width += 1;
        else if (character === "\t") width += TAB_WIDTH - (width % TAB_WIDTH);
        else break;
    }
    return width;
};

/** The line with up to `width` columns of its indentation taken away. */
const dedent = (line: string, width: number): string => {
    let taken = 0;
    let index = 0;
    while (index < line.length && taken < width) {
        const character = line[index];
        if (character === " ") taken += 1;
        else if (character === "\t") taken += TAB_WIDTH - (taken % TAB_WIDTH);
        else break;
        index += 1;
    }
    return line.slice(index);
};

const splitRow = (line: string): string[] => {
    let row = line.trim();
    if (row.startsWith("|")) row = row.slice(1);
    if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
    const cells: string[] = [];
    let cell = "";
    for (let index = 0; index < row.length; index += 1) {
        const character = row[index];
        if (character === "\\" && row[index + 1] === "|") {
            cell += "|";
            index += 1;
        } else if (character === "|") {
            cells.push(cell.trim());
            cell = "";
        } else {
            cell += character;
        }
    }
    cells.push(cell.trim());
    return cells;
};

/** Whether a line starts a block other than a paragraph, so a paragraph ends before it. */
const startsBlock = (line: string): boolean =>
    FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line);

const parseList = (lines: readonly string[], start: number, breaks: boolean): { block: Block; next: number } => {
    const first = ITEM.exec(lines[start] ?? "");
    const baseIndent = first?.[1]?.length ?? 0;
    const ordered = /\d/.test(first?.[2] ?? "");
    const items: string[][] = [];
    let index = start;
    while (index < lines.length) {
        const line = lines[index] ?? "";
        const marker = ITEM.exec(line);
        if (marker !== null && (marker[1]?.length ?? 0) === baseIndent && /\d/.test(marker[2] ?? "") === ordered) {
            const contentIndent = baseIndent + (marker[2]?.length ?? 1) + 1;
            const item = [marker[3] ?? ""];
            index += 1;
            while (index < lines.length) {
                const next = lines[index] ?? "";
                if (isBlank(next)) {
                    const following = lines[index + 1];
                    if (following !== undefined && !isBlank(following) && indentOf(following) >= contentIndent) {
                        item.push("");
                        index += 1;
                        continue;
                    }
                    break;
                }
                if (indentOf(next) >= contentIndent) {
                    item.push(dedent(next, contentIndent));
                } else if (indentOf(next) > baseIndent && ITEM.test(next)) {
                    item.push(dedent(next, baseIndent + 1));
                } else if (!startsBlock(next) && indentOf(next) > baseIndent) {
                    item.push(next.trim());
                } else if (!startsBlock(next) && indentOf(next) <= baseIndent && item.length > 0) {
                    // A lazy continuation line of the item's paragraph.
                    item.push(next.trim());
                } else {
                    break;
                }
                index += 1;
            }
            items.push(item);
            // A blank line between items keeps the list going.
            if (isBlank(lines[index] ?? "x")) {
                const following = ITEM.exec(lines[index + 1] ?? "");
                if (following !== null && (following[1]?.length ?? 0) === baseIndent) index += 1;
            }
        } else {
            break;
        }
    }
    const startNumber = ordered ? Number.parseInt(first?.[2] ?? "1", 10) : 1;
    return {
        block: { type: "list", ordered, start: startNumber, items: items.map((item) => parseLines(item, breaks)) },
        next: index,
    };
};

const parseLines = (lines: readonly string[], breaks: boolean): Block[] => {
    const blocks: Block[] = [];
    let index = 0;
    while (index < lines.length) {
        const line = lines[index] ?? "";
        if (isBlank(line)) {
            index += 1;
            continue;
        }
        const fence = FENCE.exec(line);
        if (fence !== null) {
            const marker = fence[1] ?? "```";
            const body: string[] = [];
            index += 1;
            while (index < lines.length && !(lines[index] ?? "").trim().startsWith(marker)) {
                body.push(lines[index] ?? "");
                index += 1;
            }
            index += 1;
            blocks.push({ type: "code", lang: fence[2] ?? "", text: body.join("\n") });
            continue;
        }
        if (INDENTED_CODE.test(line)) {
            const body: string[] = [];
            while (index < lines.length) {
                const next = lines[index] ?? "";
                if (INDENTED_CODE.test(next)) body.push(dedent(next, TAB_WIDTH));
                else if (isBlank(next) && INDENTED_CODE.test(lines[index + 1] ?? "")) body.push("");
                else break;
                index += 1;
            }
            blocks.push({ type: "code", lang: "", text: body.join("\n") });
            continue;
        }
        const heading = HEADING.exec(line);
        if (heading !== null) {
            blocks.push({
                type: "heading",
                level: heading[1]?.length ?? 1,
                children: parseInline(heading[2] ?? "", breaks),
            });
            index += 1;
            continue;
        }
        if (RULE.test(line)) {
            blocks.push({ type: "rule" });
            index += 1;
            continue;
        }
        if (QUOTE.test(line)) {
            const body: string[] = [];
            while (index < lines.length && QUOTE.test(lines[index] ?? "")) {
                body.push(QUOTE.exec(lines[index] ?? "")?.[1] ?? "");
                index += 1;
            }
            blocks.push({ type: "quote", blocks: parseLines(body, breaks) });
            continue;
        }
        if (ITEM.test(line)) {
            const { block, next } = parseList(lines, index, breaks);
            blocks.push(block);
            index = next;
            continue;
        }
        if (line.includes("|") && TABLE_DIVIDER.test(lines[index + 1] ?? "")) {
            const head = splitRow(line).map((cell) => parseInline(cell, breaks));
            const rows: Inline[][][] = [];
            index += 2;
            while (index < lines.length && !isBlank(lines[index] ?? "") && (lines[index] ?? "").includes("|")) {
                rows.push(splitRow(lines[index] ?? "").map((cell) => parseInline(cell, breaks)));
                index += 1;
            }
            blocks.push({ type: "table", head, rows });
            continue;
        }
        const body: string[] = [line];
        index += 1;
        while (index < lines.length && !isBlank(lines[index] ?? "") && !startsBlock(lines[index] ?? "")) {
            body.push(lines[index] ?? "");
            index += 1;
        }
        blocks.push({ type: "paragraph", children: parseInline(body.map((each) => each.trim()).join("\n"), breaks) });
    }
    return blocks;
};

/**
 * Reads a Markdown text into blocks; a leading `---` front matter block is kept apart, as it stands. With `breaks`
 * every line end inside a paragraph breaks the line, as a chat message is written; without it a line end is a space,
 * as in a file wrapped at a fixed width.
 */
export const parseMarkdown = (text: string, breaks = false): Block[] => {
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    if (lines[0]?.trim() === "---") {
        const end = lines.findIndex((line, index) => index > 0 && (line.trim() === "---" || line.trim() === "..."));
        if (end > 0) {
            const frontmatter: Block = { type: "frontmatter", text: lines.slice(1, end).join("\n") };
            return [frontmatter, ...parseLines(lines.slice(end + 1), breaks)];
        }
    }
    return parseLines(lines, breaks);
};

/** The parts of one line or paragraph: emphasis, inline code, links, and the rest as text. */
export const parseInline = (text: string, breaks = false): Inline[] => {
    const parts: Inline[] = [];
    let plain = "";
    const flush = () => {
        if (plain !== "") parts.push({ type: "text", text: plain });
        plain = "";
    };
    let index = 0;
    while (index < text.length) {
        const rest = text.slice(index);
        const character = text[index] ?? "";
        if (character === "\\" && /^[\\`*_{}[\]()#+\-.!|~<>]/.test(text[index + 1] ?? "")) {
            plain += text[index + 1];
            index += 2;
            continue;
        }
        if (character === "\n") {
            // Two spaces or a backslash before a line end break the line; any other line end is a space.
            if (breaks || plain.endsWith("  ")) {
                plain = plain.trimEnd();
                flush();
                parts.push({ type: "break" });
            } else {
                plain = `${plain.trimEnd()} `;
            }
            index += 1;
            continue;
        }
        if (character === "`") {
            const ticks = /^`+/.exec(rest)?.[0] ?? "`";
            const close = text.indexOf(ticks, index + ticks.length);
            if (close !== -1) {
                flush();
                const code = text.slice(index + ticks.length, close);
                parts.push({ type: "code", text: code.length > 2 && /^ .* $/.test(code) ? code.slice(1, -1) : code });
                index = close + ticks.length;
                continue;
            }
        }
        if (character === "[") {
            const link = /^\[((?:[^\]\\]|\\.)*)\]\(\s*<?((?:[^()\s>]|\([^()\s]*\))*)>?(?:\s+"[^"]*")?\s*\)/.exec(rest);
            if (link !== null) {
                flush();
                const href = link[2] ?? "";
                const children = parseInline(link[1] ?? "", breaks);
                // A link to anything but the web or mail, `javascript:` among them, shows as its text only.
                if (SAFE_LINK.test(href)) parts.push({ type: "link", href, children });
                else parts.push(...children);
                index += link[0].length;
                continue;
            }
        }
        if (character === "<") {
            const autolink = /^<((?:https?:|mailto:)[^>\s]+)>/i.exec(rest);
            if (autolink !== null) {
                flush();
                const href = autolink[1] ?? "";
                parts.push({ type: "link", href, children: [{ type: "text", text: href }] });
                index += autolink[0].length;
                continue;
            }
        }
        if (character === "~" && rest.startsWith("~~")) {
            const close = text.indexOf("~~", index + 2);
            if (close > index + 2) {
                flush();
                parts.push({ type: "strike", children: parseInline(text.slice(index + 2, close), breaks) });
                index = close + 2;
                continue;
            }
        }
        if (character === "*" || character === "_") {
            const isDouble = text[index + 1] === character;
            const marker = isDouble ? character.repeat(2) : character;
            const opensWord = !/\s/.test(text[index + marker.length] ?? " ");
            // An underscore inside a word, as in snake_case, is text.
            const isInWord = character === "_" && /\w/.test(text[index - 1] ?? "");
            if (opensWord && !isInWord) {
                const close = findClose(text, index + marker.length, marker);
                if (close !== -1) {
                    flush();
                    const children = parseInline(text.slice(index + marker.length, close), breaks);
                    parts.push(isDouble ? { type: "strong", children } : { type: "em", children });
                    index = close + marker.length;
                    continue;
                }
            }
        }
        plain += character;
        index += 1;
    }
    flush();
    return parts;
};

/** Where an emphasis marker closes: after a non-space character and, for `_`, not inside a word. */
const findClose = (text: string, from: number, marker: string): number => {
    let index = text.indexOf(marker, from);
    while (index !== -1) {
        const before = text[index - 1] ?? " ";
        const after = text[index + marker.length] ?? " ";
        const isSingleStar = marker === "*" && after === "*";
        const isWordUnderscore = marker.startsWith("_") && /\w/.test(after);
        if (index > from && !/\s/.test(before) && !isSingleStar && !isWordUnderscore) return index;
        index = text.indexOf(marker, index + marker.length + (isSingleStar ? 1 : 0));
    }
    return -1;
};

const plainOf = (parts: readonly Inline[]): string =>
    parts
        .map((part) =>
            part.type === "text" || part.type === "code"
                ? part.text
                : part.type === "break"
                  ? " "
                  : plainOf(part.children),
        )
        .join("");

/** The text of the first paragraph or list item, without its Markdown, cut to `limit` characters with an ellipsis. */
export const excerptOf = (text: string, limit: number): string => {
    const first = (blocks: readonly Block[]): string | undefined => {
        for (const each of blocks) {
            if (each.type === "paragraph") return plainOf(each.children);
            if (each.type === "list") {
                const found = first(each.items[0] ?? []);
                if (found !== undefined) return found;
            }
            if (each.type === "quote") {
                const found = first(each.blocks);
                if (found !== undefined) return found;
            }
        }
        return undefined;
    };
    const plain = (first(parseMarkdown(text)) ?? "").replace(/\s+/g, " ").trim();
    return plain.length <= limit ? plain : `${plain.slice(0, limit - 1).trimEnd()}…`;
};

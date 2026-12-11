import { h } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { isConnected } from "./connection_banner.ts";
import { FrameDownload, refusalMessageOf } from "./frame_download.ts";
import { RefusalMessage } from "./refusal.ts";

export type JobAnswerFile = { path: string; size: number };
export type JobAnswerData = { text: string; files: JobAnswerFile[] };

const GENERAL_ERROR = "The file could not be downloaded. Check the daemon's log, then try again.";
const TEXT_STYLE = "margin: 0; overflow-wrap: anywhere; white-space: pre-wrap;";
// Off screen, not `hidden`: a field with no box has no selection to copy.
const OFF_SCREEN_STYLE = "position: fixed; top: -100px; left: 0; opacity: 0;";

const copyShortcut = (): string => (/Mac/i.test(navigator.platform) ? "Cmd+C" : "Ctrl+C");

/**
 * Puts `text` on the clipboard with the copy command, which needs no secure context (ADR-007 decision 8): a hidden
 * read-only text area is added to the page, selected and removed within the click that called this. False when the
 * command fails or throws.
 */
const copyText = (text: string): boolean => {
    const area = document.createElement("textarea");
    const previous = document.activeElement;
    area.value = text;
    area.readOnly = true;
    area.tabIndex = -1;
    area.setAttribute("aria-hidden", "true");
    area.style.cssText = OFF_SCREEN_STYLE;
    document.body.append(area);
    try {
        area.select();
        return document.execCommand("copy");
    } catch {
        return false;
    } finally {
        area.remove();
        if (previous instanceof HTMLElement) previous.focus();
    }
};

/** The path in a read-only field, selected, with the shortcut to copy it. It stays until the field loses focus. */
const PathField = ({ path, onLeave }: { path: string; onLeave: () => void }) => {
    const field = useRef<HTMLInputElement>(null);
    useEffect(() => {
        field.current?.focus();
        field.current?.select();
    }, []);
    return h(
        "div",
        { class: "job-answer-path" },
        h("input", {
            ref: field,
            type: "text",
            readOnly: true,
            value: path,
            "aria-label": "Path to copy",
            onBlur: onLeave,
        }),
        h("span", { class: "caption" }, ` Press ${copyShortcut()} to copy it.`),
    );
};

const AnswerFile = ({ number, position, file }: { number: string; position: number; file: JobAnswerFile }) => {
    const connected = useContext(isConnected);
    const [attempt, setAttempt] = useState(0);
    const [failure, setFailure] = useState<string | undefined>(undefined);
    const [isPathShown, setIsPathShown] = useState(false);

    const download = () => {
        setFailure(undefined);
        setAttempt(attempt + 1);
    };
    const copyPath = () => setIsPathShown(!copyText(file.path));
    return h(
        "li",
        { class: "job-answer-file" },
        h("span", { class: "job-answer-path-text", "data-verbatim": "", style: TEXT_STYLE }, file.path),
        h("span", { class: "job-answer-size" }, ` ${file.size} bytes `),
        h(
            "button",
            { type: "button", class: "button button-outline", disabled: !connected, onClick: download },
            "Download",
        ),
        h("button", { type: "button", class: "button button-secondary", onClick: copyPath }, "Copy path"),
        isPathShown ? h(PathField, { path: file.path, onLeave: () => setIsPathShown(false) }) : null,
        failure !== undefined ? h(RefusalMessage, { error: new Error(failure) }) : null,
        h(FrameDownload, {
            path: `/jobs/${encodeURIComponent(number)}/answer/${position}`,
            attempt,
            onRefusal: (text) => setFailure(refusalMessageOf(text, GENERAL_ERROR)),
        }),
    );
};

/**
 * A job's answer (S-006 REQ-003): its text, then each attached file with its original path, size, Download and Copy
 * path. `label` replaces the heading "Answer" with a caption, as the Job page's Resolution box does.
 */
export const JobAnswer = ({ number, answer, label }: { number: string; answer: JobAnswerData; label?: string }) =>
    h(
        "section",
        { class: "job-answer", "data-section": "answer" },
        label === undefined ? h("h3", null, "Answer") : h("p", { class: "job-answer-label" }, label),
        h("p", { class: "job-value job-answer-text", style: TEXT_STYLE, "data-verbatim": "" }, answer.text),
        answer.files.length === 0
            ? null
            : h(
                  "ul",
                  { class: "job-answer-files" },
                  ...answer.files.map((file, index) =>
                      h(AnswerFile, { key: index, number, position: index + 1, file }),
                  ),
              ),
    );

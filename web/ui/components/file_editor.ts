/**
 * The editor of one instruction file, skill file or workspace file (S-008 REQ-013). It reads the file with
 * `files.read`, keeps the version token and saves with `files.write`. The file opens to be read, drawn as Markdown;
 * Edit turns it into a text box, so nothing is typed into it by mistake, and a successful Save or a Cancel turns it
 * back. A refused save shows the reason and keeps what the team member typed; after a `conflict` it also offers the
 * text now on disk. It never creates or deletes a file.
 */
import { h } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { ClientError } from "../client/client.ts";
import { pageClient } from "../feed_connection.ts";
import { isConnected } from "./connection_banner.ts";
import { useEditFocus } from "./edit_focus.ts";
import { Markdown } from "./markdown.ts";
import { RefusalMessage } from "./refusal.ts";

type FileText = { text: string; version: string };

type EditorState = {
    isReading: boolean;
    /** The text as last read or saved; Cancel goes back to it. */
    stored: string;
    text: string;
    version: string | undefined;
    failure: { error: unknown } | undefined;
};

const readFile = async (path: string): Promise<FileText> =>
    (await pageClient().invoke("files.read", { path })) as FileText;

const isMarkdown = (path: string): boolean => /\.(md|markdown)$/i.test(path);

const isConflict = (failure: { error: unknown } | undefined): boolean =>
    failure !== undefined && failure.error instanceof ClientError && failure.error.code === "conflict";

/** The editor for the file at `path`; `onClose` is called when the team member closes it. */
export const FileEditor = ({ path, onClose }: { path: string; onClose: () => void }) => {
    const connected = useContext(isConnected);
    const [state, setState] = useState<EditorState>({
        isReading: true,
        stored: "",
        text: "",
        version: undefined,
        failure: undefined,
    });
    const [isSending, setSending] = useState(false);
    const [isEditing, setEditing] = useState(false);
    const container = useRef<HTMLDivElement>(null);
    useEditFocus(isEditing, container, "textarea", ".file-edit");

    useEffect(() => {
        let isCurrent = true;
        setEditing(false);
        setState({ isReading: true, stored: "", text: "", version: undefined, failure: undefined });
        readFile(path).then(
            ({ text, version }) =>
                isCurrent && setState({ isReading: false, stored: text, text, version, failure: undefined }),
            (error) =>
                isCurrent &&
                setState({ isReading: false, stored: "", text: "", version: undefined, failure: { error } }),
        );
        return () => {
            isCurrent = false;
        };
    }, [path]);

    const save = async () => {
        if (state.version === undefined) return;
        setSending(true);
        try {
            const written = (await pageClient().invoke("files.write", {
                path,
                text: state.text,
                version: state.version,
            })) as { version: string };
            setState((held) => ({ ...held, stored: held.text, version: written.version, failure: undefined }));
            setEditing(false);
        } catch (error) {
            setState((held) => ({ ...held, failure: { error } }));
        } finally {
            setSending(false);
        }
    };

    const useDiskText = async () => {
        try {
            const { text, version } = await readFile(path);
            setState({ isReading: false, stored: text, text, version, failure: undefined });
        } catch (error) {
            setState((held) => ({ ...held, failure: { error } }));
        }
    };

    const cancel = () => {
        setState((held) => ({ ...held, text: held.stored, failure: undefined }));
        setEditing(false);
    };
    const button = (label: string, className: string, onClick: () => void, isDisabled = false) =>
        h("button", { type: "button", class: `button ${className}`, disabled: isDisabled, onClick }, label);
    const isLoaded = state.version !== undefined;

    return h(
        "div",
        { class: "file-editor", "data-path": path, "data-editing": String(isEditing), ref: container },
        h("div", { class: "file-path", "data-verbatim": "" }, path),
        isLoaded && isEditing
            ? h("textarea", {
                  value: state.text,
                  onInput: (event: Event) => {
                      const typed = (event.target as HTMLTextAreaElement).value;
                      setState((held) => ({ ...held, text: typed }));
                  },
              })
            : null,
        isLoaded && !isEditing
            ? isMarkdown(path)
                ? // The editor sits under a section's h4 at most, so the file's `#` draws as h5.
                  h(Markdown, { text: state.text, className: "file-view", headingLevel: 4 })
                : h("pre", { class: "file-view output", "data-verbatim": "" }, state.text)
            : null,
        state.failure !== undefined ? h(RefusalMessage, { error: state.failure.error }) : null,
        h(
            "div",
            { class: "actions" },
            isEditing
                ? [
                      button("Save", "file-save", () => void save(), !connected || isSending || !isLoaded),
                      isConflict(state.failure)
                          ? button(
                                "Use the text from disk",
                                "button-secondary file-use-disk",
                                () => void useDiskText(),
                                !connected,
                            )
                          : null,
                      button("Cancel", "button-secondary file-cancel", cancel, isSending),
                  ]
                : button("Edit", "file-edit", () => setEditing(true), !connected || !isLoaded),
            button("Close", "button-secondary file-close", onClose),
        ),
    );
};

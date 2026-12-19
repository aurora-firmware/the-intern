/**
 * The folder field of a mail category (S-009 REQ-018, REQ-029): a text box that suggests the mailbox's folders and
 * says whether the name typed is a folder of the mailbox or a new one, which the daemon creates when the categories are
 * saved. The suggestions are a list in the page, so the arrow keys and Enter pick one (S-006 REQ-020); Escape closes
 * the list. Without the mailbox's folders, which only a `ready` account gives, the field takes text and suggests
 * nothing.
 */
import { h } from "preact";
import { useState } from "preact/hooks";
import { folderHint, folderSuggestions } from "../model/mail.ts";

const HINTS = {
    empty: "Leave it empty to keep the email in the inbox, pick a folder of the mailbox, or type a new name.",
    unknown: "The folders of the mailbox show here once the account is ready.",
    exists: "This folder exists in the mailbox.",
} as const;

export const FolderBox = ({
    id,
    value,
    folders,
    onChange,
}: {
    /** Distinguishes the field's parts from those of another category's field. */
    id: string;
    value: string;
    /** The mailbox's folders, or `undefined` while the page has none. */
    folders: readonly string[] | undefined;
    onChange: (value: string) => void;
}) => {
    const [isOpen, setOpen] = useState(false);
    const [active, setActive] = useState(-1);
    const suggestions = folders === undefined ? [] : folderSuggestions(value, folders);
    const isListShown = isOpen && suggestions.length > 0;
    const hint = folderHint(value, folders);
    const listId = `${id}-folders`;
    const optionId = (index: number) => `${id}-folder-${index}`;
    const pick = (folder: string) => {
        onChange(folder);
        setOpen(false);
        setActive(-1);
    };
    const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            if (suggestions.length === 0) return;
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            const from = isListShown ? active : step === 1 ? -1 : 0;
            setOpen(true);
            setActive((from + step + suggestions.length) % suggestions.length);
        } else if (event.key === "Enter" && isListShown && suggestions[active] !== undefined) {
            event.preventDefault();
            pick(suggestions[active]);
        } else if (event.key === "Escape" && isListShown) {
            event.preventDefault();
            setOpen(false);
            setActive(-1);
        }
    };
    return h(
        "div",
        { class: "mail-folder" },
        h(
            "label",
            null,
            "Move the email to this folder",
            h("input", {
                type: "text",
                name: "folder",
                value,
                autocomplete: "off",
                role: "combobox",
                "aria-autocomplete": "list",
                "aria-expanded": isListShown ? "true" : "false",
                "aria-controls": listId,
                "aria-activedescendant": isListShown && active >= 0 ? optionId(active) : undefined,
                "aria-describedby": `${id}-folder-hint`,
                onInput: (event: Event) => {
                    onChange((event.target as HTMLInputElement).value);
                    setOpen(true);
                    setActive(-1);
                },
                onFocus: () => setOpen(true),
                onBlur: () => setOpen(false),
                onKeyDown,
            }),
        ),
        h(
            "ul",
            { class: "mail-folder-list", role: "listbox", id: listId, "aria-label": "Folders", hidden: !isListShown },
            ...suggestions.map((folder, index) =>
                h(
                    "li",
                    {
                        role: "option",
                        id: optionId(index),
                        key: folder,
                        "aria-selected": index === active ? "true" : "false",
                        "data-verbatim": "",
                        // The box loses the focus on a press, which would close the list before the click arrives.
                        onMouseDown: (event: MouseEvent) => {
                            event.preventDefault();
                            pick(folder);
                        },
                    },
                    folder,
                ),
            ),
        ),
        h(
            "p",
            { class: "mail-folder-hint secondary", id: `${id}-folder-hint`, "data-hint": hint },
            hint === "new"
                ? [h("span", { "data-verbatim": "" }, value.trim()), " is a new folder, created when you save."]
                : HINTS[hint],
        ),
    );
};

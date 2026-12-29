/**
 * The editor of one list of an account's page (S-009 REQ-018): the blocked senders, the trusted senders or the
 * allowlist. One sentence says what the list does, each entry shows with a button that removes it, and one box adds an
 * address or an `@domain`. Add and Remove save the whole list at once and say what they saved. The service owns the
 * rules: a refused entry stays in the box, with the refusal next to it, and the list stays as it was.
 */
import { type ComponentChildren, h } from "preact";
import { useContext, useRef, useState } from "preact/hooks";
import { isConnected } from "../components/connection_banner.ts";
import { actionButton, useCall } from "../components/mail_fields.ts";
import { RefusalMessage } from "../components/refusal.ts";

export type EntryListProps = {
    /** The setting the list is saved under: `blocked`, `trusted` or `allow`. */
    name: string;
    title: string;
    /** The list as a sentence names it, such as "blocked senders". */
    listName: string;
    /** What the list does, in one sentence. */
    sentence: string;
    /** The word on the box that adds an entry, such as "Block". */
    verb: string;
    entries: readonly string[];
    /** What shows when the list is empty. */
    emptyText: string;
    /** Saves the whole list; a refusal rejects. */
    save: (entries: string[]) => Promise<void>;
    /** Says what a save did. */
    report: (text: string) => void;
    /** What the heading row shows after the title, such as the blocked senders' skip count. */
    aside?: ComponentChildren;
};

export const EntryList = ({
    name,
    title,
    listName,
    sentence,
    verb,
    entries,
    emptyText,
    save,
    report,
    aside,
}: EntryListProps) => {
    const connected = useContext(isConnected);
    const [typed, setTyped] = useState("");
    const { isCalling, failure, call } = useCall();
    const box = useRef<HTMLInputElement>(null);
    const isDisabled = !connected || isCalling;
    const add = async () => {
        const entry = typed.trim();
        if (entry === "" || isDisabled) return;
        const isSaved = await call(async () => {
            await save([...entries, entry]);
            report(`Added ${entry} to the ${listName}.`);
        });
        if (isSaved) setTyped("");
        box.current?.focus();
    };
    const remove = async (entry: string) => {
        await call(async () => {
            await save(entries.filter((held) => held !== entry));
            report(`Removed ${entry} from the ${listName}.`);
        });
        // The entry's button is gone with it, so the focus goes to the box the list is edited from.
        box.current?.focus();
    };
    return h(
        "section",
        { class: "card mail-entries", "data-list": name, "aria-labelledby": `mail-${name}-heading` },
        h("div", { class: "mail-entries-heading" }, h("h3", { id: `mail-${name}-heading` }, title), aside),
        h("p", { class: "mail-entries-sentence" }, sentence),
        entries.length === 0
            ? h("p", { class: "mail-entries-empty secondary" }, emptyText)
            : h(
                  "ul",
                  { class: "mail-entry-list", "aria-labelledby": `mail-${name}-heading` },
                  ...entries.map((entry) =>
                      h(
                          "li",
                          { class: "chip mail-entry", key: entry },
                          h("span", { class: "mail-entry-text", "data-verbatim": "" }, entry),
                          h(
                              "button",
                              {
                                  type: "button",
                                  class: "mail-entry-remove",
                                  "aria-label": `Remove ${entry}`,
                                  disabled: isDisabled,
                                  onClick: () => void remove(entry),
                              },
                              h("span", { "aria-hidden": "true" }, "✕"),
                          ),
                      ),
                  ),
              ),
        h(
            "div",
            { class: "mail-entry-add" },
            h(
                "label",
                null,
                `${verb} an address or a domain`,
                h("input", {
                    type: "text",
                    name,
                    value: typed,
                    ref: box,
                    autocomplete: "off",
                    placeholder: "name@example.com or @example.com",
                    onInput: (event: Event) => setTyped((event.target as HTMLInputElement).value),
                    onKeyDown: (event: KeyboardEvent) => {
                        if (event.key !== "Enter" || event.isComposing) return;
                        event.preventDefault();
                        void add();
                    },
                }),
            ),
            actionButton("Add", "mail-entry-submit", isDisabled, () => void add()),
        ),
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
    );
};

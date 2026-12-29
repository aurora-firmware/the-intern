/**
 * The Triage tab of an account's page (S-009 REQ-018, REQ-026, REQ-028, REQ-029), in three parts that each save on
 * their own: the triage switch of a monitored account with the triage role; the account's instructions; and the
 * categories, an ordered list a team member adds to, edits, reorders and removes from with buttons. A save sends one
 * `mail.accounts.change` with the part's own fields, and its refusal shows next to the box it names. The instructions
 * keep the typed text when the file changed on disk, and offer the text on disk (S-008 REQ-013).
 */
import { type ComponentChildren, h } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { isConnected } from "../components/connection_banner.ts";
import { FolderBox } from "../components/folder_box.ts";
import {
    actionButton,
    type Failure,
    isConflict,
    keyOf,
    RefusalAt,
    selectBox,
    useCall,
} from "../components/mail_fields.ts";
import { RefusalMessage, refusalText } from "../components/refusal.ts";
import { pageClient } from "../feed_connection.ts";
import {
    ACTION_TEXT,
    CATEGORY_ACTIONS,
    categoriesInput,
    categoryActionText,
    type FolderOutcome,
    type MailAccountDetail,
    type MailCategory,
    type MailCategoryAction,
    moveCategory,
    refusedCategory,
} from "../model/mail.ts";

/** What `mail.accounts.change` returns. */
export type Written = { account: MailAccountDetail; folders?: FolderOutcome[] };

export type TriageProps = {
    detail: MailAccountDetail;
    roles: readonly string[];
    /** The mailbox's folders, or `undefined` while the page has none. */
    folders: readonly string[] | undefined;
    /** Sends one `mail.accounts.change` of the account with these fields. */
    change: (input: Record<string, unknown>) => Promise<Written>;
    report: (text: ComponentChildren) => void;
};

const useDisabled = (isCalling: boolean) => !useContext(isConnected) || isCalling;

/* The switch and the triage role */

const Settings = ({ detail, roles, change, report }: TriageProps) => {
    const stored = { isOn: detail.triage === true, role: detail.triageRole };
    const [draft, setDraft] = useState(stored);
    const { isCalling, failure, call } = useCall();
    const isDisabled = useDisabled(isCalling);
    const storedText = JSON.stringify(stored);
    const held = useRef(storedText);
    // A reread that brought other settings replaces the draft; the team member's own edits stay otherwise.
    useEffect(() => {
        if (held.current === storedText) return;
        held.current = storedText;
        setDraft(JSON.parse(storedText));
    }, [storedText]);

    const isMonitored = detail.kind === "monitored";
    const isChanged = draft.isOn !== stored.isOn || draft.role !== stored.role;
    const save = () =>
        call(async () => {
            const { account } = await change({
                ...(isMonitored && draft.isOn !== stored.isOn && { triage: draft.isOn }),
                ...(draft.role !== stored.role && { triage_role: draft.role }),
            });
            const turnedOn = isMonitored && draft.isOn && !stored.isOn;
            report([
                `Saved the triage of ${account.name}: `,
                isMonitored ? `triage ${account.triage === true ? "on" : "off"}, ` : "",
                "triage role ",
                h("span", { "data-verbatim": "" }, account.triageRole),
                turnedOn ? ". Mail already in the inbox starts no job." : ".",
            ]);
        });
    const key = keyOf(failure);
    return h(
        "section",
        { class: "card mail-triage-settings", "aria-labelledby": "mail-triage-heading" },
        h("h3", { id: "mail-triage-heading" }, "Triage"),
        isMonitored
            ? [
                  h(
                      "label",
                      { class: "mail-switch" },
                      h("input", {
                          type: "checkbox",
                          name: "triage",
                          checked: draft.isOn,
                          onChange: (event: Event) =>
                              setDraft((now) => ({ ...now, isOn: (event.target as HTMLInputElement).checked })),
                      }),
                      h(
                          "span",
                          null,
                          h("strong", null, "Triage new mail in this mailbox"),
                          h(
                              "span",
                              { class: "mail-switch-text" },
                              "Each new email starts a triage job, which sorts it, records a summary and drafts a " +
                                  "reply when the category says so. Nothing is sent from this mailbox.",
                          ),
                      ),
                  ),
                  h(RefusalAt, { failure, isHere: key === "triage" }),
              ]
            : h("p", { class: "mail-triage-always" }, "Every new email in this mailbox starts a triage job."),
        selectBox(
            "Triage role",
            "triageRole",
            draft.role,
            roles,
            (role) => setDraft((now) => ({ ...now, role })),
            null,
            h(
                "span",
                { class: "mail-field-hint" },
                "The role says how to triage. The instructions say what this mailbox is for.",
            ),
        ),
        h(RefusalAt, { failure, isHere: key !== "triage" }),
        h("div", { class: "actions" }, actionButton("Save", "mail-triage-save", isDisabled || !isChanged, save)),
    );
};

/* The instructions */

const Instructions = ({ detail, change, report }: TriageProps) => {
    const [stored, setStored] = useState({ text: detail.instructions ?? "", version: detail.instructionsVersion });
    const [text, setText] = useState(stored.text);
    const { isCalling, failure, call, clear } = useCall();
    const isDisabled = useDisabled(isCalling);
    const onDisk = JSON.stringify([detail.instructions ?? "", detail.instructionsVersion]);
    const seen = useRef(onDisk);
    // A reread that brought another text replaces a text the team member left as it was. A text being typed stays,
    // with the version it started from, so saving it is refused and the text on disk is offered.
    useEffect(() => {
        if (seen.current === onDisk) return;
        seen.current = onDisk;
        if (text !== stored.text) return;
        setStored({ text: detail.instructions ?? "", version: detail.instructionsVersion });
        setText(detail.instructions ?? "");
    }, [onDisk, detail, text, stored.text]);

    const adopt = (account: MailAccountDetail) => {
        setStored({ text: account.instructions ?? "", version: account.instructionsVersion });
        setText(account.instructions ?? "");
    };
    const save = () =>
        call(async () => {
            const { account } = await change({
                instructions: text,
                ...(stored.version !== undefined && { instructionsVersion: stored.version }),
            });
            setStored({ text, version: account.instructionsVersion });
            report(`Saved the instructions of ${account.name}.`);
        });
    const useDiskText = async () => {
        const read = (await pageClient().invoke("mail.accounts.get", { name: detail.name })) as {
            account: MailAccountDetail;
        };
        adopt(read.account);
        clear();
    };
    // A file written by hand for an account that had none is refused for its missing version: the same case.
    const isChangedOnDisk = isConflict(failure) || keyOf(failure) === "instructionsVersion";
    return h(
        "section",
        { class: "card mail-instructions", "aria-labelledby": "mail-instructions-heading" },
        h("h3", { id: "mail-instructions-heading" }, "Instructions"),
        h(
            "label",
            null,
            "Instructions for this mailbox",
            h("textarea", {
                name: "instructions",
                rows: 8,
                value: text,
                onInput: (event: Event) => setText((event.target as HTMLTextAreaElement).value),
            }),
            h(
                "span",
                { class: "mail-field-hint" },
                "They say what this mailbox is for. Where they differ from the triage role's instructions, these win.",
            ),
        ),
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        h(
            "div",
            { class: "actions" },
            actionButton("Save instructions", "mail-instructions-save", isDisabled || text === stored.text, save),
            isChangedOnDisk
                ? actionButton(
                      "Use the text from disk",
                      "button-secondary mail-instructions-use-disk",
                      isDisabled,
                      () => void call(useDiskText),
                  )
                : null,
        ),
    );
};

/* The categories */

/** A category being edited: its fields as typed, and an id that stays with it while the list is reordered. */
type Draft = {
    id: number;
    name: string;
    description: string;
    action: MailCategoryAction;
    role: string;
    folder: string;
};

let nextDraftId = 1;

const draftOf = (category: MailCategory): Draft => ({
    id: nextDraftId++,
    name: category.name,
    description: category.description,
    action: category.action,
    role: category.role ?? "",
    folder: category.folder ?? "",
});

const NO_ROLE = "The lead chooses the role";

const foldersText = (folders: readonly FolderOutcome[]): string =>
    folders
        .map(({ folder, result, message }) =>
            result === "created"
                ? ` Created the folder ${folder}.`
                : ` The mail server refused the folder ${folder}${message === undefined ? "." : `: ${message}`}`,
        )
        .join("");

/** The draft a refusal of the `categories` key is about, when it names one of them. */
const refusedDraft = (failure: Failure | undefined, drafts: readonly Draft[]): Draft | undefined => {
    const text = failure === undefined ? undefined : refusalText(failure.error);
    const name = text === undefined ? undefined : refusedCategory(text);
    return name === undefined ? undefined : drafts.find((draft) => draft.name.trim() === name);
};

type RowProps = {
    draft: Draft;
    index: number;
    count: number;
    isEditing: boolean;
    isDisabled: boolean;
    detail: MailAccountDetail;
    roles: readonly string[];
    folders: readonly string[] | undefined;
    failure: Failure | undefined;
    set: (change: Partial<Draft>) => void;
    move: (by: -1 | 1) => void;
    edit: (isEditing: boolean) => void;
    remove: () => void;
};

const CategoryRow = ({
    draft,
    index,
    count,
    isEditing,
    isDisabled,
    detail,
    roles,
    folders,
    failure,
    set,
    move,
    edit,
    remove,
}: RowProps) => {
    const nameId = `mail-category-${draft.id}-name`;
    const button = (label: string, className: string, isOff: boolean, onClick: () => void, extra = {}) =>
        h(
            "button",
            {
                type: "button",
                class: `button button-secondary ${className}`,
                disabled: isOff,
                "aria-describedby": nameId,
                onClick,
                ...extra,
            },
            label,
        );
    const text = (label: string, name: "name" | "description") =>
        h(
            "label",
            null,
            label,
            h("input", {
                type: "text",
                name,
                value: draft[name],
                autocomplete: "off",
                onInput: (event: Event) => set({ [name]: (event.target as HTMLInputElement).value }),
            }),
        );
    return h(
        "li",
        {
            class: "mail-category",
            "data-category": draft.name,
            "data-draft": draft.id,
            "data-editing": String(isEditing),
        },
        h(
            "div",
            { class: "mail-category-row" },
            h(
                "div",
                { class: "mail-category-text" },
                h("strong", { class: "mail-category-name", id: nameId, "data-verbatim": "" }, draft.name),
                h("p", { class: "mail-category-description", "data-verbatim": "" }, draft.description),
            ),
            h("span", { class: "chip mail-category-action", "data-verbatim": "" }, categoryActionText({ ...draft })),
            h(
                "div",
                { class: "actions mail-category-buttons" },
                button("Move up", "mail-category-up", isDisabled || index === 0, () => move(-1)),
                button("Move down", "mail-category-down", isDisabled || index === count - 1, () => move(1)),
                button(isEditing ? "Done" : "Edit", "mail-category-edit", false, () => edit(!isEditing), {
                    "aria-expanded": isEditing ? "true" : "false",
                }),
                button("Remove", "mail-category-remove", isDisabled, remove),
            ),
        ),
        isEditing
            ? h(
                  "div",
                  { class: "mail-category-form" },
                  text("Name", "name"),
                  h(
                      "label",
                      null,
                      "What to do",
                      h(
                          "select",
                          {
                              name: "action",
                              value: draft.action,
                              onChange: (event: Event) =>
                                  set({ action: (event.target as HTMLSelectElement).value as MailCategoryAction }),
                          },
                          ...CATEGORY_ACTIONS[detail.kind].map((action) =>
                              h("option", { value: action, key: action }, ACTION_TEXT[action]),
                          ),
                      ),
                  ),
                  text("Mail that belongs here", "description"),
                  draft.action === "hand_off"
                      ? selectBox("Role to hand off to", "role", draft.role, roles, (role) => set({ role }), NO_ROLE)
                      : null,
                  h(FolderBox, {
                      id: `mail-category-${draft.id}`,
                      value: draft.folder,
                      folders,
                      onChange: (folder) => set({ folder }),
                  }),
              )
            : null,
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
    );
};

const Categories = ({ detail, roles, folders, change, report }: TriageProps) => {
    const [drafts, setDrafts] = useState(() => detail.categories.map(draftOf));
    const [editing, setEditing] = useState<number | undefined>(undefined);
    const { isCalling, failure, call } = useCall();
    const isDisabled = useDisabled(isCalling);
    const container = useRef<HTMLElement>(null);
    // What to focus once the list is drawn again: a button of a row that moved, or the box of a row that opened.
    const focusNext = useRef<string | undefined>(undefined);
    const storedText = JSON.stringify(detail.categories);
    const held = useRef(storedText);
    // A reread that brought other categories replaces the drafts; the team member's own edits stay otherwise.
    useEffect(() => {
        if (held.current === storedText) return;
        held.current = storedText;
        setDrafts((JSON.parse(storedText) as MailCategory[]).map(draftOf));
        setEditing(undefined);
    }, [storedText]);
    useEffect(() => {
        const selector = focusNext.current;
        if (selector === undefined) return;
        // An effect of the drawing before the change can run first: the row is not there yet, and the wish stays.
        const target = container.current?.querySelector(selector);
        if (!(target instanceof HTMLElement)) return;
        focusNext.current = undefined;
        target.focus();
    });

    const row = (id: number) => `[data-draft="${id}"]`;
    const isChanged = JSON.stringify(categoriesInput(drafts)) !== JSON.stringify(categoriesInput(detail.categories));
    const set = (id: number) => (changed: Partial<Draft>) =>
        setDrafts((now) => now.map((draft) => (draft.id === id ? { ...draft, ...changed } : draft)));
    const move = (index: number, id: number) => (by: -1 | 1) => {
        const target = index + by;
        // A row that reaches an end has its button towards that end off, so the focus goes to the other one.
        const isAtEnd = target === 0 || target === drafts.length - 1;
        const stays = by === -1 ? "up" : "down";
        const other = by === -1 ? "down" : "up";
        focusNext.current = `${row(id)} .mail-category-${isAtEnd ? other : stays}`;
        setDrafts((now) => moveCategory(now, index, by));
    };
    const edit = (id: number) => (isEditing: boolean) => {
        focusNext.current = isEditing ? `${row(id)} input[name="name"]` : `${row(id)} .mail-category-edit`;
        setEditing(isEditing ? id : undefined);
    };
    const remove = (id: number) => () => {
        focusNext.current = ".mail-category-add";
        setDrafts((now) => now.filter((draft) => draft.id !== id));
    };
    const add = () => {
        const added = draftOf({ name: "", description: "", action: "record" });
        setDrafts((now) => [...now, added]);
        edit(added.id)(true);
    };
    const send = (categories: MailCategory[] | null, saved: (account: MailAccountDetail) => string) =>
        call(async () => {
            const written = await change({ categories });
            held.current = JSON.stringify(written.account.categories);
            setDrafts(written.account.categories.map(draftOf));
            setEditing(undefined);
            report(`${saved(written.account)}${foldersText(written.folders ?? [])}`);
        });
    const save = () =>
        send(
            categoriesInput(drafts),
            (account) =>
                `Saved the categories of ${account.name}: ${account.categories.length === 1 ? "1 category" : `${account.categories.length} categories`}.`,
        );
    const useDefaults = () => send(null, (account) => `${account.name} uses the default categories again.`);
    const refused = refusedDraft(failure, drafts);
    return h(
        "section",
        { class: "card mail-categories", "aria-labelledby": "mail-categories-heading", ref: container },
        h(
            "div",
            { class: "mail-categories-heading" },
            h(
                "div",
                null,
                h("h3", { id: "mail-categories-heading" }, "Categories"),
                h(
                    "p",
                    { class: "secondary" },
                    "The triage agent puts each email in one category, the first that fits. ",
                    detail.categoriesDefault
                        ? "These are the default categories."
                        : "These are this account's own categories.",
                ),
            ),
        ),
        drafts.length === 0
            ? h(
                  "p",
                  { class: "mail-categories-empty secondary" },
                  "No categories. The triage agent goes by the instructions alone.",
              )
            : h(
                  "ol",
                  { class: "mail-category-list", "aria-labelledby": "mail-categories-heading" },
                  ...drafts.map((draft, index) =>
                      h(CategoryRow, {
                          key: draft.id,
                          draft,
                          index,
                          count: drafts.length,
                          isEditing: editing === draft.id,
                          isDisabled,
                          detail,
                          roles,
                          folders,
                          failure: refused?.id === draft.id ? failure : undefined,
                          set: set(draft.id),
                          move: move(index, draft.id),
                          edit: edit(draft.id),
                          remove: remove(draft.id),
                      }),
                  ),
              ),
        h(RefusalAt, { failure, isHere: refused === undefined }),
        h(
            "div",
            { class: "actions" },
            actionButton("Add a category", "button-secondary mail-category-add", isDisabled, add),
            actionButton("Save categories", "mail-categories-save", isDisabled || !isChanged, save),
            detail.categoriesDefault
                ? null
                : actionButton(
                      "Use the default categories",
                      "button-secondary mail-categories-default",
                      isDisabled,
                      useDefaults,
                  ),
        ),
    );
};

export const TriageTab = (props: TriageProps) =>
    h("div", { class: "mail-tab" }, h(Settings, props), h(Instructions, props), h(Categories, props));

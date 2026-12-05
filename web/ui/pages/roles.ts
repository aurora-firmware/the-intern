/**
 * The Roles page (S-006 REQ-009): a card for every role with its settings at a glance, a form that creates a role, and
 * a page for each role (`#/roles/<name>`) that shows its instructions drawn as Markdown and its settings, with Edit,
 * Restore and Remove. Edit turns the role into a form with Save and Cancel, so nothing is changed by mistake. The
 * service decides what is allowed (S-001 REQ-003) and a refusal shows next to the role it concerns. Each role opens its
 * Skills panel. The "Skills and instructions" section edits the common prompt, lists the skill search paths with add
 * and remove, and restores each shipped file. The list is read again after a `settings_changed` or `files_changed`
 * delta and on each new instance snapshot. Models and workspaces are native choices from `models.list` and
 * `workspaces.list`.
 */
import { h } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { listen } from "../components/activity.ts";
import { isConnected } from "../components/connection_banner.ts";
import { useEditFocus } from "../components/edit_focus.ts";
import { Markdown } from "../components/markdown.ts";
import { RefusalMessage } from "../components/refusal.ts";
import { type FeedConnection, pageClient } from "../feed_connection.ts";
import { excerptOf } from "../model/markdown.ts";
import { routeHash } from "../model/routes.ts";
import { RoleSkills, readSkillsData, SkillsAndInstructions, type SkillsData } from "./roles_skills.ts";

type Role = {
    name: string;
    instructions?: string;
    instructionsVersion?: string;
    instructionsMissing?: true;
    tools: string[];
    skills: string[];
    model?: string;
    thinkingLevel?: string;
    workspace?: string;
    shipped: boolean;
    changed: boolean;
};
type Model = { model: string; thinkingLevels: string[] };
type Workspace = { path: string };
type Data = {
    roles: Role[];
    models: Model[];
    workspaces: Workspace[];
    skills: SkillsData;
};
type Fields = {
    instructions: string;
    tools: string;
    skills: string;
    model: string;
    thinkingLevel: string;
    workspace: string;
};
type Reload = () => Promise<void>;

const NOT_SET = "";
const EXCERPT_CHARACTERS = 180;
const INSTRUCTIONS_ROWS = 16;
const LIST_ROWS = 3;

// A feed connection has no way to remove a listener, so it gets one that speaks to the mounted page.
let mountedReload: Reload | undefined;
const attachedFeeds = new WeakSet<FeedConnection>();

const attachFeed = (feed: FeedConnection) => {
    if (attachedFeeds.has(feed)) return;
    attachedFeeds.add(feed);
    feed.onInstanceSnapshot(() => void mountedReload?.());
    listen(feed, (event) => {
        const deltaType = event.type === "instance-delta" ? (event.delta as { type?: string }).type : undefined;
        if (deltaType === "settings_changed" || deltaType === "files_changed") void mountedReload?.();
    });
};

const readData = async (): Promise<Data> => {
    const client = pageClient();
    const { roles } = (await client.invoke("roles.list")) as { roles: Role[] };
    const models = (await client.invoke("models.list")) as Model[];
    const { workspaces } = (await client.invoke("workspaces.list")) as { workspaces: Workspace[] };
    const reader = roles.find((role) => role.shipped)?.name ?? roles[0]?.name;
    return { roles, models, workspaces, skills: await readSkillsData(reader) };
};

const linesOf = (text: string): string[] =>
    text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");

const fieldsOf = (role: Role | undefined): Fields => ({
    instructions: role?.instructions ?? "",
    tools: (role?.tools ?? []).join("\n"),
    skills: (role?.skills ?? []).join("\n"),
    model: role?.model ?? NOT_SET,
    thinkingLevel: role?.thinkingLevel ?? NOT_SET,
    workspace: role?.workspace ?? NOT_SET,
});

/** The role fields the form names; a choice left unset is left out, so the service keeps its value. */
const inputOf = (fields: Fields): Record<string, unknown> => ({
    instructions: fields.instructions,
    ...settingsOf(fields),
});

/** A change sends the instructions only when they differ, with the token of the file as the page read it. */
const changeOf = (fields: Fields, role: Role): Record<string, unknown> => {
    const { instructions, ...rest } = inputOf(fields);
    if (role.instructionsMissing === true || instructions === (role.instructions ?? "")) return rest;
    return {
        instructions,
        ...(role.instructionsVersion === undefined ? {} : { instructionsVersion: role.instructionsVersion }),
        ...rest,
    };
};

const settingsOf = (fields: Fields): Record<string, unknown> => ({
    tools: linesOf(fields.tools),
    skills: linesOf(fields.skills),
    ...(fields.model === NOT_SET ? {} : { model: fields.model }),
    ...(fields.thinkingLevel === NOT_SET ? {} : { thinkingLevel: fields.thinkingLevel }),
    ...(fields.workspace === NOT_SET ? {} : { workspace: fields.workspace }),
});

const choice = (
    label: string,
    name: string,
    value: string,
    options: readonly string[],
    onChange: (value: string) => void,
) =>
    h(
        "label",
        null,
        label,
        h(
            "select",
            { name, value, onChange: (event: Event) => onChange((event.target as HTMLSelectElement).value) },
            h("option", { value: NOT_SET }, "Default"),
            ...[...new Set(value === NOT_SET || options.includes(value) ? options : [...options, value])].map((each) =>
                h("option", { value: each }, each),
            ),
        ),
    );

const text = (
    label: string,
    name: string,
    value: string,
    onChange: (value: string) => void,
    isInput = false,
    isDisabled = false,
) =>
    h(
        "label",
        null,
        label,
        h(isInput ? "input" : "textarea", {
            name,
            value,
            disabled: isDisabled,
            ...(isInput ? { type: "text" } : { rows: name === "instructions" ? INSTRUCTIONS_ROWS : LIST_ROWS }),
            onInput: (event: Event) => onChange((event.target as HTMLInputElement).value),
        }),
    );

const useFields = (initial: Fields) => {
    const [fields, setFields] = useState(initial);
    const set = (name: keyof Fields) => (value: string) => setFields((held) => ({ ...held, [name]: value }));
    return { fields, setFields, set };
};

const levelsFor = (data: Data, model: string): string[] => {
    const named = data.models.find((each) => each.model === model);
    return named !== undefined
        ? named.thinkingLevels
        : [...new Set(data.models.flatMap((each) => each.thinkingLevels))];
};

const settingsFields = (
    data: Data,
    fields: Fields,
    set: (name: keyof Fields) => (value: string) => void,
    isInstructionsDisabled = false,
) => [
    text("Instructions", "instructions", fields.instructions, set("instructions"), false, isInstructionsDisabled),
    text("Tools (one per line)", "tools", fields.tools, set("tools")),
    text("Skills (names, one per line)", "skills", fields.skills, set("skills")),
    choice(
        "Default model",
        "model",
        fields.model,
        data.models.map((each) => each.model),
        set("model"),
    ),
    choice(
        "Thinking level",
        "thinkingLevel",
        fields.thinkingLevel,
        levelsFor(data, fields.model),
        set("thinkingLevel"),
    ),
    choice(
        "Workspace",
        "workspace",
        fields.workspace,
        data.workspaces.map((each) => each.path),
        set("workspace"),
    ),
];

/** Names the missing file and the way to get it back; a hand change is respected, so nothing here writes it. */
const missingNotice = (role: Role): string => {
    const file = `instructions/roles/${role.name}.md`;
    const remedy = role.shipped
        ? `Restore it with Restore under "Shipped role instructions" in the Skills and instructions section, or with bob instructions restore ${role.name}.`
        : "To fix this, create the file again by hand, or remove the role and create it again.";
    return `This role's instruction file ${file} is missing. ${remedy}`;
};

type Calling = (action: () => Promise<void>) => Promise<void>;

const originOf = (role: Role): string => (role.shipped ? (role.changed ? "shipped, changed" : "shipped") : "team");

const roleHref = (name: string): string => routeHash({ page: "role", name });

/** Names as chips, or a word saying there are none. */
const chips = (names: readonly string[], none: string) =>
    names.length === 0
        ? h("span", { class: "secondary" }, none)
        : h("ul", { class: "chips" }, ...names.map((name) => h("li", { class: "chip", "data-verbatim": "" }, name)));

/**
 * One role on the Roles page: its name, where it comes from, the start of its instructions and every setting, so the
 * page lists each role with its settings (REQ-009) and the role's own page adds only the full instructions.
 */
const RoleTile = ({ role }: { role: Role }) => {
    const excerpt = role.instructionsMissing === true ? "" : excerptOf(role.instructions ?? "", EXCERPT_CHARACTERS);
    const names = (each: readonly string[]) => (each.length === 0 ? "none" : each.join(", "));
    const facts: [string, string][] = [
        ["Tools", names(role.tools)],
        ["Default skills", names(role.skills)],
        ["Default model", role.model ?? "default"],
        ["Thinking level", role.thinkingLevel ?? "default"],
        ["Workspace", role.workspace ?? "default"],
    ];
    return h(
        "a",
        {
            class: "card role-card",
            href: roleHref(role.name),
            "data-role": role.name,
            "data-changed": String(role.changed),
        },
        h(
            "div",
            { class: "role-card-heading" },
            h("span", { class: "role-card-name", "data-verbatim": "" }, role.name),
            h("span", { class: `badge badge-origin badge-${role.shipped ? "shipped" : "team"}` }, originOf(role)),
        ),
        role.instructionsMissing === true
            ? h("p", { class: "role-card-excerpt instructions-missing-mark" }, "Instruction file missing")
            : excerpt === ""
              ? null
              : h("p", { class: "role-card-excerpt", "data-verbatim": "" }, excerpt),
        h(
            "dl",
            { class: "role-card-meta" },
            ...facts.map(([label, value]) =>
                h("div", null, h("dt", null, label), h("dd", { "data-verbatim": "" }, value)),
            ),
        ),
    );
};

/** A setting as read, with "Default" for one left unset. */
const fact = (label: string, value: string | undefined) =>
    h(
        "div",
        { class: "role-fact" },
        h("dt", null, label),
        h("dd", value === undefined ? null : { "data-verbatim": "" }, value ?? "Default"),
    );

/** A role's own page: its instructions and settings to read, and Edit to change them. */
const RoleDetail = ({
    role,
    data,
    reload,
    feed,
}: {
    role: Role;
    data: Data;
    reload: Reload;
    feed: FeedConnection | null | undefined;
}) => {
    const connected = useContext(isConnected);
    const { fields, setFields, set } = useFields(fieldsOf(role));
    const [isEditing, setEditing] = useState(false);
    const container = useRef<HTMLElement>(null);
    useEditFocus(isEditing, container, ".role-form textarea:not([disabled]), .role-form select", ".role-edit");
    const [isCalling, setCalling] = useState(false);
    const [failure, setFailure] = useState<{ error: unknown } | undefined>(undefined);
    const stored = useRef(role);

    // A reread that brought different values replaces the form; the team member's own edits stay otherwise.
    useEffect(() => {
        if (JSON.stringify(stored.current) === JSON.stringify(role)) return;
        stored.current = role;
        setFields(fieldsOf(role));
    }, [role, setFields]);

    const call: Calling = async (action) => {
        setCalling(true);
        setFailure(undefined);
        try {
            await action();
            await reload();
        } catch (error) {
            setFailure({ error });
        } finally {
            setCalling(false);
        }
    };
    const invoke = (operation: string, input: Record<string, unknown>, after?: () => void) => () =>
        call(async () => {
            await pageClient().invoke(operation, { name: role.name, ...input });
            after?.();
        });
    const button = (label: string, className: string, onClick: () => unknown, isDisabled = !connected || isCalling) =>
        h("button", { type: "button", class: `button ${className}`, disabled: isDisabled, onClick }, label);
    const cancel = () => {
        setFields(fieldsOf(role));
        setFailure(undefined);
        setEditing(false);
    };

    const isMissing = role.instructionsMissing === true;
    return h(
        "section",
        {
            class: "role",
            "data-role": role.name,
            "data-changed": String(role.changed),
            "data-editing": String(isEditing),
            ref: container,
        },
        h("a", { class: "role-back", href: routeHash({ page: "roles" }) }, "← All roles"),
        h(
            "div",
            { class: "role-heading" },
            h("h3", null, h("span", { "data-verbatim": "" }, role.name)),
            h("span", { class: `badge badge-origin badge-${role.shipped ? "shipped" : "team"}` }, originOf(role)),
            h(
                "div",
                { class: "role-actions" },
                isEditing
                    ? [
                          button(
                              "Save",
                              "role-save",
                              invoke("roles.change", changeOf(fields, role), () => setEditing(false)),
                          ),
                          button("Cancel", "button-secondary role-cancel", cancel, isCalling),
                      ]
                    : button("Edit", "role-edit", () => setEditing(true), !connected),
                button("Restore", "button-secondary role-restore", invoke("roles.restore", {})),
                button(
                    "Remove",
                    "button-destructive role-remove",
                    invoke("roles.remove", {}, () => {
                        window.location.hash = routeHash({ page: "roles" });
                    }),
                ),
            ),
        ),
        isMissing ? h("p", { class: "instructions-missing" }, missingNotice(role)) : null,
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        isEditing
            ? h("div", { class: "card role-form" }, ...settingsFields(data, fields, set, isMissing))
            : [
                  isMissing
                      ? null
                      : h(
                            "div",
                            { class: "card role-instructions" },
                            h("h4", null, "Instructions"),
                            (role.instructions ?? "").trim() === ""
                                ? h("p", { class: "secondary" }, "No instructions.")
                                : // The instructions sit under the h4 "Instructions", so their `#` draws as h5.
                                  h(Markdown, { text: role.instructions ?? "", headingLevel: 4 }),
                        ),
                  h(
                      "dl",
                      { class: "card role-facts" },
                      h(
                          "div",
                          { class: "role-fact" },
                          h("dt", null, "Tools"),
                          h("dd", null, chips(role.tools, "None")),
                      ),
                      h(
                          "div",
                          { class: "role-fact" },
                          h("dt", null, "Default skills"),
                          h("dd", null, chips(role.skills, "None")),
                      ),
                      fact("Default model", role.model),
                      fact("Thinking level", role.thinkingLevel),
                      fact("Workspace", role.workspace),
                  ),
              ],
        h(RoleSkills, { role: role.name, feed }),
    );
};

const CreateRole = ({ data, reload, onClose }: { data: Data; reload: Reload; onClose: () => void }) => {
    const connected = useContext(isConnected);
    const [name, setName] = useState("");
    const { fields, setFields, set } = useFields(fieldsOf(undefined));
    const [isCalling, setCalling] = useState(false);
    const [failure, setFailure] = useState<{ error: unknown } | undefined>(undefined);

    const create = async () => {
        setCalling(true);
        setFailure(undefined);
        try {
            await pageClient().invoke("roles.create", { name, ...inputOf(fields) });
            setName("");
            setFields(fieldsOf(undefined));
            await reload();
            onClose();
        } catch (error) {
            setFailure({ error });
        } finally {
            setCalling(false);
        }
    };

    return h(
        "section",
        { class: "card role-create" },
        h("h3", null, "Create a role"),
        text("Name", "name", name, setName, true),
        ...settingsFields(data, fields, set),
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        h(
            "div",
            { class: "actions" },
            h(
                "button",
                {
                    type: "button",
                    class: "button role-create-submit",
                    disabled: !connected || isCalling,
                    onClick: create,
                },
                "Create",
            ),
            h(
                "button",
                { type: "button", class: "button button-secondary role-create-cancel", onClick: onClose },
                "Cancel",
            ),
        ),
    );
};

/** Every role as a card, the button that opens the form creating one, and the Skills and instructions section. */
const RoleList = ({ data, reload }: { data: Data; reload: Reload }) => {
    const [isCreating, setCreating] = useState(false);
    return [
        h(
            "div",
            { class: "role-grid" },
            ...data.roles.map((role) => h(RoleTile, { role, key: role.name })),
            isCreating
                ? null
                : h(
                      "button",
                      { type: "button", class: "card role-card role-new", onClick: () => setCreating(true) },
                      "+ New role",
                  ),
        ),
        isCreating ? h(CreateRole, { data, reload, onClose: () => setCreating(false) }) : null,
        h(SkillsAndInstructions, { roles: data.roles, data: data.skills, reload }),
    ];
};

/**
 * The Roles page, or with `role` that role's own page, and the note that a change reaches only agents seated
 * afterwards. Both read the same data, so moving between them reads nothing again.
 */
export const RolesPage = ({ feed, role }: { feed: FeedConnection | null | undefined; role?: string }) => {
    const [data, setData] = useState<Data | undefined>(undefined);
    const [failure, setFailure] = useState<{ error: unknown } | undefined>(undefined);

    useEffect(() => {
        // `undefined` means the tab is still connecting: the first read waits for the feed.
        if (feed === undefined) return;
        let isClosed = false;
        // Reads overlap and finish in any order: only the one that started last may show what it read.
        let latestRead = 0;
        const reload: Reload = async () => {
            const thisRead = ++latestRead;
            try {
                const read = await readData();
                if (isClosed || thisRead !== latestRead) return;
                setData(read);
                setFailure(undefined);
            } catch (error) {
                if (!isClosed && thisRead === latestRead) setFailure({ error });
            }
        };
        mountedReload = reload;
        if (feed !== null) attachFeed(feed);
        void reload();
        return () => {
            isClosed = true;
            if (mountedReload === reload) mountedReload = undefined;
        };
    }, [feed]);

    const reload: Reload = async () => void (await mountedReload?.());
    const shown = role === undefined ? undefined : data?.roles.find((each) => each.name === role);
    return h(
        "div",
        { class: "roles" },
        h(
            "p",
            { class: "roles-note" },
            "A change to a role's tools, default skills, default model, thinking level or workspace affects only agents seated afterwards. A change to its instructions reaches running agents from their next model request.",
        ),
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        data === undefined
            ? null
            : role === undefined
              ? h(RoleList, { data, reload })
              : shown === undefined
                ? h(
                      "p",
                      { class: "role-unknown" },
                      "There is no role named ",
                      h("span", { "data-verbatim": "" }, role),
                      ". ",
                      h("a", { href: routeHash({ page: "roles" }) }, "All roles"),
                  )
                : h(RoleDetail, { role: shown, data, reload, feed, key: shown.name }),
    );
};

/**
 * The schedule entry cards and forms of the Schedules page (S-007 REQ-012). Each card reads its cron as a sentence when
 * one fits, with the cron under it, shows the next due time the service gives and how long until it, and draws the
 * recent run history as dots linked to the Job pages, each dot's status and time also in text. Edit opens the entry's
 * form, Run now starts a run, and Remove asks once. The service owns the rules; its refusal shows in the card or form
 * it concerns. While the service can't be reached every action is disabled and typed text stays (S-006 REQ-013,
 * REQ-014).
 */
import { type ComponentChildren, h } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { pageClient } from "../feed_connection.ts";
import { STATUS_LABELS } from "../model/job_history.ts";
import { requestId } from "../model/request_id.ts";
import { cronSentence, isServiceClockElsewhere, PRESETS, presetCron } from "../model/schedule_sentence.ts";
import type { ScheduleCard, ScheduleHistoryItem } from "../model/schedules.ts";
import { timeText, untilText } from "../model/time_text.ts";
import { isConnected } from "./connection_banner.ts";
import { useEditFocus } from "./edit_focus.ts";
import { RefusalMessage } from "./refusal.ts";
import { SkillsPanel } from "./skills_panel.ts";

export type Entry = {
    name: string;
    cron: string;
    request: string;
    role?: string;
    model?: string;
    thinkingLevel?: string;
    workspace?: string;
    nextDueTime: string;
};
type Model = { model: string; thinkingLevels: string[] };
export type Choices = { roles: string[]; models: Model[]; workspaces: string[] };
type Fields = {
    cron: string;
    request: string;
    role: string;
    model: string;
    thinkingLevel: string;
    workspace: string;
};
type Reload = () => Promise<void>;
type SetField = (name: keyof Fields) => (value: string) => void;

const NOT_SET = "";
const OPTIONAL_KEYS = ["role", "model", "thinkingLevel", "workspace"] as const;
const OPTIONAL_LABELS: Record<(typeof OPTIONAL_KEYS)[number], string> = {
    role: "Role",
    model: "Model",
    thinkingLevel: "Thinking level",
    workspace: "Workspace",
};

const fieldsOf = (entry: Entry | undefined): Fields => ({
    cron: entry?.cron ?? "",
    request: entry?.request ?? "",
    role: entry?.role ?? NOT_SET,
    model: entry?.model ?? NOT_SET,
    thinkingLevel: entry?.thinkingLevel ?? NOT_SET,
    workspace: entry?.workspace ?? NOT_SET,
});

/** The values the form names. A value left unset is left out of a new entry and clears the entry's value in a change. */
const inputOf = (fields: Fields, unset: null | undefined): Record<string, unknown> => ({
    cron: fields.cron,
    request: fields.request,
    ...Object.fromEntries(OPTIONAL_KEYS.map((key) => [key, fields[key] === NOT_SET ? unset : fields[key]])),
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

const text = (label: string, name: string, value: string, onChange: (value: string) => void, isInput: boolean) =>
    h(
        "label",
        { class: `schedule-field-${name}` },
        label,
        h(isInput ? "input" : "textarea", {
            name,
            value,
            ...(isInput ? { type: "text" } : { rows: 3 }),
            onInput: (event: Event) => onChange((event.target as HTMLInputElement).value),
        }),
    );

const levelsFor = (choices: Choices, model: string): string[] => {
    const named = choices.models.find((each) => each.model === model);
    return named !== undefined
        ? named.thinkingLevels
        : [...new Set(choices.models.flatMap((each) => each.thinkingLevels))];
};

const useFields = (initial: Fields) => {
    const [fields, setFields] = useState(initial);
    const set: SetField = (name) => (value) => setFields((held) => ({ ...held, [name]: value }));
    return { fields, setFields, set };
};

const sameCron = (one: string, other: string): boolean => one.trim().split(/ +/).join(" ") === other;

/** The buttons that write a cron for a common pattern, keeping the cron's time; the one the cron matches is pressed. */
const presetButtons = (cron: string, onPick: (cron: string) => void) =>
    h(
        "div",
        { class: "schedule-presets", role: "group", "aria-label": "Presets" },
        ...PRESETS.map((preset) => {
            const written = presetCron(preset, cron);
            return h(
                "button",
                {
                    type: "button",
                    class: "schedule-preset",
                    "aria-pressed": sameCron(cron, written),
                    onClick: () => onPick(written),
                },
                preset,
            );
        }),
    );

const entryFields = (choices: Choices, fields: Fields, set: SetField) => [
    presetButtons(fields.cron, set("cron")),
    text("Cron", "cron", fields.cron, set("cron"), true),
    text("Request", "request", fields.request, set("request"), false),
    choice("Role", "role", fields.role, choices.roles, set("role")),
    choice(
        "Model",
        "model",
        fields.model,
        choices.models.map((each) => each.model),
        set("model"),
    ),
    choice(
        "Thinking level",
        "thinkingLevel",
        fields.thinkingLevel,
        levelsFor(choices, fields.model),
        set("thinkingLevel"),
    ),
    choice("Workspace", "workspace", fields.workspace, choices.workspaces, set("workspace")),
];

/** One action at a time: whether it is going, and what the service said when it refused. */
const useCall = () => {
    const [isCalling, setCalling] = useState(false);
    const [failure, setFailure] = useState<{ error: unknown } | undefined>(undefined);
    const call = async (action: () => Promise<void>) => {
        setCalling(true);
        setFailure(undefined);
        try {
            await action();
        } catch (error) {
            setFailure({ error });
        } finally {
            setCalling(false);
        }
    };
    return { isCalling, failure, call, clear: () => setFailure(undefined) };
};

const actionButton = (label: string, className: string, isDisabled: boolean, onClick: () => unknown) =>
    h("button", { type: "button", class: `button ${className}`, disabled: isDisabled, onClick }, label);

/** A dot of the run history: its colour shows the status, and its text, read out and shown on hover, says it too. */
const dot = (className: string, href: string | null, label: string, content: ComponentChildren) => {
    const hidden = h("span", { class: "visually-hidden" }, content);
    const props = { class: `schedule-dot ${className}`, title: label };
    return href === null ? h("span", props, hidden) : h("a", { ...props, href }, hidden);
};

const jobAddress = (number: string) => `#/jobs/${number}`;

const historyDot = (item: ScheduleHistoryItem, now: Date) => {
    if (item.kind === "run") {
        const label = `${timeText(item.firedAt, now)} ${STATUS_LABELS[item.status]}, job ${item.jobNumber}`;
        return h(
            "li",
            { class: "schedule-run", key: `run-${item.jobNumber}` },
            dot(`dot-${item.status}`, jobAddress(item.jobNumber), label, label),
        );
    }
    const { skip } = item;
    const when = `${timeText(skip.dueTime, now)} skipped: `;
    return h(
        "li",
        { class: "schedule-skip", key: `skip-${skip.dueTime}` },
        dot("dot-skipped", skip.openRun === null ? null : jobAddress(skip.openRun), `${when}${skip.reason}`, [
            when,
            h("span", { class: "schedule-skip-reason", "data-verbatim": "" }, skip.reason),
        ]),
    );
};

const latestSkipNote = (history: readonly ScheduleHistoryItem[], now: Date) => {
    const latest = history.find((item) => item.kind === "skip");
    if (latest?.kind !== "skip") return null;
    return h(
        "p",
        { class: "caption schedule-skip-note" },
        `Last skipped ${timeText(latest.skip.dueTime, now)}: `,
        h("span", { "data-verbatim": "" }, latest.skip.reason),
    );
};

const RunHistory = ({ history, now }: { history: readonly ScheduleHistoryItem[]; now: Date }) =>
    h(
        "div",
        { class: "schedule-runs" },
        h("span", { class: "caption" }, history.length === 0 ? "No runs yet" : "Recent runs"),
        h("ul", { class: "schedule-history" }, ...history.map((item) => historyDot(item, now))),
        latestSkipNote(history, now),
    );

/** What the dot colours mean, in the order a run passes through them. */
export const RunLegend = () =>
    h(
        "ul",
        { class: "schedule-legend", "aria-label": "Run colours" },
        ...[
            ["dot-done", STATUS_LABELS.done],
            ["dot-in_progress", STATUS_LABELS.in_progress],
            ["dot-blocked", STATUS_LABELS.blocked],
            ["dot-to_do", STATUS_LABELS.to_do],
            ["dot-skipped", "Skipped"],
        ].map(([className, label]) =>
            h("li", null, h("span", { class: `schedule-dot ${className}`, "aria-hidden": "true" }), label),
        ),
    );

/** The entry read out: its cron as a sentence when one fits, its name and cron, its request and the values it sets. */
const EntrySummary = ({ entry }: { entry: Entry }) => {
    const sentence = cronSentence(entry.cron);
    const browserOffset = -new Date(entry.nextDueTime).getTimezoneOffset();
    const cron = h("code", { "data-verbatim": "" }, entry.cron);
    return h(
        "div",
        { class: "schedule-what" },
        h(
            "h3",
            { class: "schedule-when" },
            sentence ?? cron,
            sentence !== undefined && isServiceClockElsewhere(entry.nextDueTime, browserOffset)
                ? h("span", { class: "caption schedule-clock" }, " (service machine time)")
                : null,
        ),
        h(
            "p",
            { class: "caption schedule-name" },
            h("code", { "data-verbatim": "" }, entry.name),
            sentence === undefined ? null : [" · cron ", cron],
        ),
        h("p", { class: "schedule-request", "data-verbatim": "" }, entry.request),
        h(
            "div",
            { class: "schedule-values" },
            ...OPTIONAL_KEYS.flatMap((key) => {
                const value = entry[key];
                return value === undefined
                    ? []
                    : [
                          h(
                              "span",
                              { class: "schedule-value" },
                              `${OPTIONAL_LABELS[key]} `,
                              h("span", { "data-verbatim": "" }, value),
                          ),
                      ];
            }),
        ),
    );
};

/** The control that opens the Skills panel of the role the entry names, or `bob`'s when it names none, collapsed. */
const EntrySkills = ({ role }: { role: string }) => {
    const [isOpen, setOpen] = useState(false);
    return h(
        "details",
        {
            class: "entry-skills",
            onToggle: (event: Event) => setOpen((event.currentTarget as HTMLDetailsElement).open),
        },
        h("summary", null, "Skills"),
        isOpen ? h(SkillsPanel, { target: { role } }) : null,
    );
};

/** An entry read out, with its next due time, its actions and its history; Edit opens its form. */
export const EntryCard = ({
    entry,
    card,
    choices,
    reload,
    now,
}: {
    entry: Entry;
    card: ScheduleCard | undefined;
    choices: Choices;
    reload: Reload;
    now: Date;
}) => {
    const connected = useContext(isConnected);
    const { fields, setFields, set } = useFields(fieldsOf(entry));
    const { isCalling, failure, call, clear } = useCall();
    const [isEditing, setEditing] = useState(false);
    const stored = useRef(entry);
    const container = useRef<HTMLElement>(null);
    const removeQuestion = useRef<HTMLDialogElement>(null);
    useEditFocus(isEditing, container, ".schedule-form input", ".schedule-edit");

    // A reread that brought different form values replaces the form; the team member's own edits stay otherwise,
    // also when only the entry's next due time or latest run changed.
    useEffect(() => {
        if (JSON.stringify(fieldsOf(stored.current)) === JSON.stringify(fieldsOf(entry))) return;
        stored.current = entry;
        setFields(fieldsOf(entry));
    }, [entry, setFields]);

    const act = (operation: string, input: Record<string, unknown>, onDone?: () => void) =>
        call(async () => {
            await pageClient().invoke(operation, { name: entry.name, ...input });
            onDone?.();
            await reload();
        });
    const edit = () => {
        setFields(fieldsOf(entry));
        clear();
        setEditing(true);
    };
    const cancel = () => {
        setFields(fieldsOf(entry));
        clear();
        setEditing(false);
    };
    const remove = () => {
        removeQuestion.current?.close();
        void act("schedules.remove", {});
    };
    const isDisabled = !connected || isCalling;
    const until = untilText(entry.nextDueTime, now);
    return h(
        "section",
        { class: "card schedule", "data-entry": entry.name, "data-editing": String(isEditing), ref: container },
        h(
            "div",
            { class: "schedule-summary" },
            h(EntrySummary, { entry }),
            h(
                "div",
                { class: "schedule-side" },
                h(
                    "div",
                    { class: "schedule-due" },
                    h("span", { class: "caption" }, "Next due"),
                    h("strong", { class: "schedule-next" }, timeText(entry.nextDueTime, now)),
                    until === undefined ? null : h("span", { class: "caption schedule-until" }, until),
                ),
                h(
                    "div",
                    { class: "actions schedule-actions" },
                    actionButton("Run now", "schedule-run-now", isDisabled, () =>
                        act("schedules.run", { idempotencyKey: requestId() }),
                    ),
                    isEditing ? null : actionButton("Edit", "button-secondary schedule-edit", !connected, edit),
                    actionButton("Remove", "button-destructive schedule-remove", isDisabled, () =>
                        removeQuestion.current?.showModal(),
                    ),
                ),
            ),
        ),
        h(RunHistory, { history: card?.history ?? [], now }),
        h(EntrySkills, { role: entry.role ?? "bob" }),
        isEditing
            ? h(
                  "div",
                  { class: "schedule-form" },
                  ...entryFields(choices, fields, set),
                  h(
                      "div",
                      { class: "actions schedule-form-actions" },
                      actionButton("Save", "schedule-save", isDisabled, () =>
                          act("schedules.change", inputOf(fields, null), () => setEditing(false)),
                      ),
                      actionButton("Cancel", "button-secondary schedule-cancel", isCalling, cancel),
                  ),
              )
            : null,
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        h(
            "dialog",
            { ref: removeQuestion, class: "schedule-remove-dialog" },
            h(
                "p",
                null,
                "Remove the entry ",
                h("code", { "data-verbatim": "" }, entry.name),
                "? No more runs start from it. Its past runs stay.",
            ),
            h(
                "div",
                { class: "actions" },
                actionButton("Keep it", "button-secondary schedule-remove-keep", false, () =>
                    removeQuestion.current?.close(),
                ),
                actionButton("Remove", "button-destructive schedule-remove-confirm", !connected, remove),
            ),
        ),
    );
};

/** The form that adds an entry, open from New schedule until it adds one or Cancel closes it. */
export const CreateEntry = ({
    choices,
    reload,
    onClose,
}: {
    choices: Choices;
    reload: Reload;
    onClose: () => void;
}) => {
    const connected = useContext(isConnected);
    const [name, setName] = useState("");
    const { fields, set } = useFields(fieldsOf(undefined));
    const { isCalling, failure, call } = useCall();

    const create = () =>
        call(async () => {
            await pageClient().invoke("schedules.create", {
                name,
                ...inputOf(fields, undefined),
                idempotencyKey: requestId(),
            });
            onClose();
            await reload();
        });

    return h(
        "section",
        { class: "card schedule-create" },
        h("h3", null, "New schedule"),
        h(
            "div",
            { class: "schedule-form" },
            text("Name", "name", name, setName, true),
            ...entryFields(choices, fields, set),
            h(
                "div",
                { class: "actions schedule-form-actions" },
                actionButton("Add schedule", "schedule-create-submit", !connected || isCalling, create),
                actionButton("Cancel", "button-secondary schedule-create-cancel", isCalling, onClose),
            ),
        ),
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
    );
};

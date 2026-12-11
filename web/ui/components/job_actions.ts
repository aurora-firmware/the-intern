import { h } from "preact";
import { useContext, useRef, useState } from "preact/hooks";
import { pageClient } from "../feed_connection.ts";
import { isConnected } from "./connection_banner.ts";
import type { JobRecord } from "./job_record.ts";
import { RefusalMessage } from "./refusal.ts";

type EditableField = "title" | "description" | "definitionOfDone";

const EDIT_FIELDS: readonly { name: EditableField; label: string; isLong: boolean }[] = [
    { name: "title", label: "Title", isLong: false },
    { name: "description", label: "Description", isLong: true },
    { name: "definitionOfDone", label: "Definition of done", isLong: true },
];

/** One call at a time for a part of the page: whether it is going, and what the service said when it refused. */
const useCall = () => {
    const [sending, setSending] = useState(false);
    const [failure, setFailure] = useState<{ error: unknown } | undefined>(undefined);
    const run = async (call: () => Promise<unknown>): Promise<boolean> => {
        setSending(true);
        setFailure(undefined);
        try {
            await call();
            return true;
        } catch (error) {
            setFailure({ error });
            return false;
        } finally {
            setSending(false);
        }
    };
    return { sending, failure, run };
};

const textOf = (event: Event) => (event.target as HTMLInputElement | HTMLTextAreaElement).value;

/**
 * The title, description and definition of done as inputs; Save sends the ones the team member changed, and `onDone`
 * runs once the service accepts them or the team member discards the changes.
 */
export const EditForm = ({ record, onDone }: { record: JobRecord; onDone: () => void }) => {
    const connected = useContext(isConnected);
    const [typed, setTyped] = useState<Partial<Record<EditableField, string>>>({});
    const { sending, failure, run } = useCall();
    const changed = EDIT_FIELDS.filter(({ name }) => typed[name] !== undefined && typed[name] !== record[name]);

    const save = async () => {
        const fields = Object.fromEntries(changed.map(({ name }) => [name, typed[name]]));
        if (await run(() => pageClient().invoke("jobs.update", { job: record.number, ...fields }))) {
            setTyped({});
            onDone();
        }
    };

    return h(
        "div",
        { class: "job-edit" },
        ...EDIT_FIELDS.map(({ name, label, isLong }) =>
            h(
                "label",
                { key: name },
                label,
                h(isLong ? "textarea" : "input", {
                    name,
                    value: typed[name] ?? record[name],
                    onInput: (event: Event) => setTyped({ ...typed, [name]: textOf(event) }),
                }),
            ),
        ),
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        h(
            "div",
            { class: "actions" },
            h(
                "button",
                {
                    type: "button",
                    class: "button job-save",
                    disabled: !connected || sending || changed.length === 0,
                    onClick: save,
                },
                "Save",
            ),
            h(
                "button",
                { type: "button", class: "button button-secondary job-edit-discard", onClick: onDone },
                "Discard",
            ),
        ),
    );
};

type FinishOperation = "jobs.complete" | "jobs.cancel";

const FINISH_WORDS: Record<FinishOperation, { question: string; confirm: string }> = {
    "jobs.complete": { question: "Complete this job? It moves to Done as completed.", confirm: "Complete job" },
    "jobs.cancel": { question: "Cancel this job? It moves to Done as cancelled.", confirm: "Cancel job" },
};

/**
 * Complete or cancel with a justification, after one confirmation in a native dialog. Nothing is checked before
 * sending: an empty justification is sent as it is and the service refuses it (S-006 REQ-013, REQ-004).
 * Complete alone sends the answer, and only when it is filled.
 */
export const FinishForm = ({ number }: { number: string }) => {
    const connected = useContext(isConnected);
    const dialog = useRef<HTMLDialogElement>(null);
    const [justification, setJustification] = useState("");
    const [answer, setAnswer] = useState("");
    const [asked, setAsked] = useState<FinishOperation>("jobs.complete");
    const { sending, failure, run } = useCall();
    const ask = (operation: FinishOperation) => () => {
        setAsked(operation);
        dialog.current?.showModal();
    };
    const confirm = async () => {
        dialog.current?.close();
        const sendsAnswer = asked === "jobs.complete" && answer !== "";
        const input = { job: number, justification, ...(sendsAnswer ? { answer } : {}) };
        if (await run(() => pageClient().invoke(asked, input))) {
            setJustification("");
            setAnswer("");
        }
    };
    const button = (cls: string, label: string, operation: FinishOperation) =>
        h(
            "button",
            { type: "button", class: `button ${cls}`, disabled: !connected || sending, onClick: ask(operation) },
            label,
        );

    return h(
        "div",
        { class: "job-finish" },
        h(
            "label",
            null,
            "Answer for the person who asked (Complete only)",
            h("textarea", { name: "answer", value: answer, onInput: (event: Event) => setAnswer(textOf(event)) }),
        ),
        h(
            "label",
            null,
            "Justification",
            h("textarea", {
                name: "justification",
                value: justification,
                onInput: (event: Event) => setJustification(textOf(event)),
            }),
        ),
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        h(
            "div",
            { class: "actions" },
            button("job-complete", "Complete", "jobs.complete"),
            button("job-cancel button-stop", "Cancel job", "jobs.cancel"),
        ),
        h(
            "dialog",
            { ref: dialog, class: "finish-dialog" },
            h("p", null, FINISH_WORDS[asked].question),
            h(
                "div",
                { class: "actions" },
                h(
                    "button",
                    { type: "button", class: "button button-secondary", onClick: () => dialog.current?.close() },
                    "Keep job open",
                ),
                h(
                    "button",
                    { type: "button", class: "button button-destructive", disabled: !connected, onClick: confirm },
                    FINISH_WORDS[asked].confirm,
                ),
            ),
        ),
    );
};

/** Relates this job to another, given by its number. */
export const RelateForm = ({ number }: { number: string }) => {
    const connected = useContext(isConnected);
    const [other, setOther] = useState("");
    const { sending, failure, run } = useCall();
    const relate = async () => {
        if (await run(() => pageClient().invoke("jobs.relate", { job: number, other }))) setOther("");
    };
    return h(
        "div",
        { class: "job-relate" },
        h(
            "label",
            null,
            "Relate to job",
            h("input", { value: other, placeholder: "W-12", onInput: (event: Event) => setOther(textOf(event)) }),
        ),
        h(
            "button",
            { type: "button", class: "button button-outline", disabled: !connected || sending, onClick: relate },
            "Relate",
        ),
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
    );
};

/** Removes the relation between two jobs; it sits next to the related job it removes. */
export const UnrelateButton = ({ number, other }: { number: string; other: string }) => {
    const connected = useContext(isConnected);
    const { sending, failure, run } = useCall();
    return h(
        "span",
        null,
        h(
            "button",
            {
                type: "button",
                class: "button button-secondary job-unrelate",
                disabled: !connected || sending,
                onClick: () => run(() => pageClient().invoke("jobs.unrelate", { job: number, other })),
            },
            "Remove",
        ),
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
    );
};

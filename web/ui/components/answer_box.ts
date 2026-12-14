import { h } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { pageClient } from "../feed_connection.ts";
import { createDraftStore, loadDraft } from "../model/drafts.ts";
import type { MailAccountView } from "../model/mail.ts";
import { isConnected } from "./connection_banner.ts";
import { RefusalMessage } from "./refusal.ts";
import { DraftTextBox } from "./text_box.ts";

const BOX = "answer";
const answers = createDraftStore(window.sessionStorage);

/**
 * The form that answers a Blocked job through `jobs.resume` (S-006 REQ-004). The draft is keyed by the job's address.
 * It clears after the service accepts the answer. When the service refuses, the text stays and so does the form, even
 * if the job has stopped being Blocked meanwhile: the service decides what is allowed, and the typed text isn't lost.
 */
const PlainAnswerBox = ({ number, isBlocked }: { number: string; isBlocked: boolean }) => {
    const connected = useContext(isConnected);
    const clearRef = useRef<(() => void) | null>(null);
    const [sending, setSending] = useState(false);
    const [failure, setFailure] = useState<{ number: string; error: unknown } | undefined>(undefined);
    const [, typedAgain] = useState(0);
    const page = `job/${number}`;
    const hasText = (loadDraft(answers, page, BOX) ?? "") !== "";
    if (!isBlocked && !hasText) return null;

    const send = async () => {
        const text = loadDraft(answers, page, BOX) ?? "";
        setSending(true);
        setFailure(undefined);
        try {
            await pageClient().invoke("jobs.resume", { job: number, text });
            clearRef.current?.();
        } catch (error) {
            setFailure({ number, error });
        } finally {
            setSending(false);
        }
    };

    return h(
        "section",
        { class: "answer", onInput: () => typedAgain((count) => count + 1) },
        h("label", null, "Your answer", h(DraftTextBox, { page, box: BOX, clearRef, store: answers })),
        failure?.number === number ? h(RefusalMessage, { error: failure.error }) : null,
        h(
            "button",
            { type: "button", class: "button", disabled: !connected || sending, onClick: send },
            "Send answer and resume",
        ),
    );
};

/** What `jobs.get` holds of a job held on mail: the line shown as its Blocked reason, and what a release does next. */
export type JobHold = { line: string; then: "complete" | "block" | "resume" };

/** The accounts a held job's mail can go out through: owned, with an SMTP host. */
const sendingAccounts = (accounts: readonly MailAccountView[]) =>
    accounts.filter((account) => account.kind === "owned" && account.smtpHost !== undefined);

/**
 * The form that answers a held job (S-006 REQ-004, AC-004.5): the team member chooses an owned account that can send,
 * and Send stays unavailable until one is chosen. The text box shows only when the hold's `then` is `resume`, because
 * only then does the lead continue and read the text. The answer calls `jobs.resume` with `mailAccount`.
 */
const HeldAnswerBox = ({ number, hold }: { number: string; hold: JobHold }) => {
    const connected = useContext(isConnected);
    const clearRef = useRef<(() => void) | null>(null);
    const [sending, setSending] = useState(false);
    const [accounts, setAccounts] = useState<MailAccountView[]>([]);
    const [chosen, setChosen] = useState<{ number: string; name: string }>({ number, name: "" });
    const [failure, setFailure] = useState<{ number: string; error: unknown } | undefined>(undefined);
    const page = `job/${number}`;
    const account = chosen.number === number ? chosen.name : "";
    const hasText = hold.then === "resume";

    useEffect(() => {
        let isCurrent = true;
        pageClient()
            .invoke("mail.accounts.list")
            .then((result) => {
                if (isCurrent) setAccounts(sendingAccounts((result as { accounts: MailAccountView[] }).accounts));
            })
            .catch((error: unknown) => {
                if (isCurrent) setFailure({ number, error });
            });
        return () => {
            isCurrent = false;
        };
    }, [number]);

    const send = async () => {
        setSending(true);
        setFailure(undefined);
        try {
            await pageClient().invoke("jobs.resume", {
                job: number,
                mailAccount: account,
                ...(hasText && { text: loadDraft(answers, page, BOX) ?? "" }),
            });
            clearRef.current?.();
        } catch (error) {
            setFailure({ number, error });
        } finally {
            setSending(false);
        }
    };

    return h(
        "section",
        { class: "answer answer-held" },
        h(
            "label",
            null,
            "Mail account",
            h(
                "select",
                {
                    name: "mail-account",
                    value: account,
                    onChange: (event: Event) => setChosen({ number, name: (event.target as HTMLSelectElement).value }),
                },
                h("option", { value: "" }, "Choose an account"),
                accounts.map((entry) => h("option", { value: entry.name, key: entry.name }, entry.name)),
            ),
        ),
        hasText ? h("label", null, "Your answer", h(DraftTextBox, { page, box: BOX, clearRef, store: answers })) : null,
        failure?.number === number ? h(RefusalMessage, { error: failure.error }) : null,
        h(
            "button",
            { type: "button", class: "button", disabled: !connected || sending || account === "", onClick: send },
            hasText ? "Send answer and resume" : "Send",
        ),
    );
};

/** The answer form of a Blocked job: the held job's account choice when it has a hold, today's form otherwise. */
export const AnswerBox = ({ number, isBlocked, hold }: { number: string; isBlocked: boolean; hold?: JobHold }) =>
    hold === undefined ? h(PlainAnswerBox, { number, isBlocked }) : h(HeldAnswerBox, { number, hold });

/**
 * The sign-in panel of the Models page (S-006 REQ-028): it starts a sign-in of one provider, follows its steps with
 * `models.signin.wait` and shows each one. Its first line is the warning that what is entered goes over the network
 * to the daemon, so it shows before any prompt of every method. The value of a secret prompt goes to the service and
 * is cleared at once: it is never rendered back. Closing the panel cancels a sign-in that is still running.
 */
import { type ComponentChild, h } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { pageClient } from "../feed_connection.ts";
import { RefusalMessage } from "./refusal.ts";

export type SignInMethodChoice = { method: "oauth"; name: string } | { method: "api_key" };

type Option = { id: string; label: string };
type Step = { step: number } & (
    | { kind: "auth_url"; url: string; message?: string }
    | { kind: "device_code"; code: string; url: string }
    | { kind: "info"; message: string; links?: { url: string; label?: string }[] }
    | { kind: "progress"; message: string }
    | { kind: "text" | "secret" | "manual_code"; message: string; placeholder?: string; open: boolean }
    | { kind: "select"; message: string; options: Option[]; open: boolean }
);
type Session = {
    session: string;
    state: "running" | "signed_in" | "failed" | "cancelled";
    error: string | null;
    steps: Step[];
};

/** Longest a `models.signin.wait` call holds; the loop asks again when it times out. */
const WAIT_MS = 60_000;

const methodLabel = (choice: SignInMethodChoice) => (choice.method === "oauth" ? choice.name : "API key");

const Link = ({ url, label }: { url: string; label?: string }) =>
    h("a", { href: url, target: "_blank", rel: "noreferrer noopener" }, label ?? url);

const EventStep = ({ step }: { step: Step }) => {
    if (step.kind === "auth_url")
        return h(
            "p",
            { "data-step": "auth_url" },
            step.message === undefined ? null : `${step.message} `,
            h(Link, { url: step.url }),
        );
    if (step.kind === "device_code")
        return h(
            "p",
            { "data-step": "device_code" },
            "Enter the code ",
            h("code", null, step.code),
            " at ",
            h(Link, { url: step.url }),
        );
    if (step.kind === "info")
        return h(
            "p",
            { "data-step": "info" },
            step.message,
            (step.links ?? []).map((link) => h("span", { key: link.url }, " ", h(Link, link))),
        );
    if (step.kind === "progress") return h("p", { "data-step": "progress", class: "caption" }, step.message);
    return null;
};

const Prompt = ({ step, onAnswer }: { step: Step; onAnswer: (value: string) => void }) => {
    const [value, setValue] = useState("");
    if (step.kind === "select")
        return h(
            "div",
            { "data-step": "select" },
            h("p", null, step.message),
            step.options.map((option) =>
                h(
                    "button",
                    {
                        key: option.id,
                        type: "button",
                        class: "button button-outline signin-option",
                        onClick: () => onAnswer(option.id),
                    },
                    option.label,
                ),
            ),
        );
    if (step.kind !== "text" && step.kind !== "secret" && step.kind !== "manual_code") return null;
    const isSecret = step.kind === "secret";
    return h(
        "form",
        {
            "data-step": step.kind,
            onSubmit: (event: Event) => {
                event.preventDefault();
                const answer = value;
                setValue("");
                onAnswer(answer);
            },
        },
        h(
            "label",
            null,
            step.message,
            " ",
            h("input", {
                ...(isSecret ? { type: "password", autoComplete: "off" } : { type: "text" }),
                placeholder: step.placeholder ?? "",
                value,
                onInput: (event: Event) => setValue((event.target as HTMLInputElement).value),
            }),
        ),
        h("button", { type: "submit", class: "button" }, "Send"),
    );
};

/** Starts the sign-in of `method`, follows it until it ends, and cancels it when the panel goes away still running. */
const useSession = (provider: string, method: string | undefined, onEnded: () => void) => {
    const [session, setSession] = useState<Session | undefined>();
    const [failure, setFailure] = useState<{ error: unknown } | undefined>();
    const ended = useRef(onEnded);
    ended.current = onEnded;
    useEffect(() => {
        if (method === undefined) return;
        let isClosed = false;
        let id: string | undefined;
        let isRunning = false;
        const client = pageClient();
        const cancel = (session: string) =>
            void client.invoke("models.signin.cancel", { session }).catch(() => undefined);
        void (async () => {
            try {
                let state = (await client.invoke("models.signin.start", { provider, method })) as Session;
                id = state.session;
                if (isClosed) {
                    // The panel closed while the start was in flight, so the cleanup had no session to cancel.
                    if (state.state === "running") cancel(id);
                    return;
                }
                for (;;) {
                    isRunning = state.state === "running";
                    if (isClosed) return;
                    setSession(state);
                    if (!isRunning) break;
                    const after = state.steps.at(-1)?.step ?? 0;
                    state = (await client.invoke("models.signin.wait", {
                        session: id,
                        after,
                        timeoutMs: WAIT_MS,
                    })) as Session;
                }
                ended.current();
            } catch (error) {
                if (!isClosed) setFailure({ error });
            }
        })();
        return () => {
            isClosed = true;
            if (id !== undefined && isRunning) cancel(id);
        };
    }, [provider, method]);
    return { session, failure, setFailure };
};

export const SignInPanel = ({
    provider,
    name,
    methods,
    onEnded,
    onClose,
}: {
    provider: string;
    name: string;
    methods: SignInMethodChoice[];
    onEnded: () => void;
    onClose: () => void;
}) => {
    const [chosen, setChosen] = useState<string | undefined>(methods.length === 1 ? methods[0]?.method : undefined);
    const [answered, setAnswered] = useState<ReadonlySet<number>>(new Set());
    const { session, failure, setFailure } = useSession(provider, chosen, onEnded);

    const answer = async (prompt: number, value: string) => {
        if (session === undefined) return;
        setAnswered((previous) => new Set(previous).add(prompt));
        try {
            await pageClient().invoke("models.signin.answer", { session: session.session, prompt, value });
        } catch (error) {
            setFailure({ error });
        }
    };

    const body: ComponentChild[] = [];
    if (chosen === undefined)
        body.push(
            h(
                "div",
                { key: "methods", class: "signin-methods" },
                methods.map((choice) =>
                    h(
                        "button",
                        {
                            key: choice.method,
                            type: "button",
                            class: "button",
                            onClick: () => setChosen(choice.method),
                        },
                        methodLabel(choice),
                    ),
                ),
            ),
        );
    for (const step of session?.steps ?? []) {
        const isOpenPrompt = "open" in step && step.open && !answered.has(step.step);
        body.push(
            "open" in step
                ? isOpenPrompt
                    ? h(Prompt, { key: step.step, step, onAnswer: (value: string) => void answer(step.step, value) })
                    : null
                : h(EventStep, { key: step.step, step }),
        );
    }
    if (session?.state === "signed_in") body.push(h("p", { key: "end", role: "status" }, `Signed in to ${name}.`));
    if (session?.state === "failed")
        body.push(h("p", { key: "end", class: "error", role: "alert" }, session.error ?? "The sign-in failed."));
    if (session?.state === "cancelled") body.push(h("p", { key: "end", role: "status" }, "The sign-in was cancelled."));

    return h(
        "div",
        { class: "signin-panel card", "data-session": session?.session },
        h(
            "p",
            { class: "caption", "data-field": "signin-warning" },
            "The credentials you enter here are sent over the network to the daemon.",
        ),
        failure === undefined ? null : h(RefusalMessage, { error: failure.error }),
        body,
        h("button", { type: "button", class: "button button-secondary signin-close", onClick: onClose }, "Close"),
    );
};

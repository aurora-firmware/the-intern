/**
 * The pieces the parts of the Mail page share (S-009 REQ-018): the text and choice fields, the fields each `auth`
 * needs, the action buttons, the hook that holds one call at a time, a refusal shown next to the box its key names
 * (S-006 REQ-013), an account's status, and the answers of a connection test and of a sign-in's start. A secret field
 * is a password field.
 */
import { type ComponentChildren, h } from "preact";
import { useState } from "preact/hooks";
import { ClientError } from "../client/client.ts";
import { fieldsFor, type MailAccountView, type MailForm, refusalKey } from "../model/mail.ts";
import { RefusalMessage, refusalText } from "./refusal.ts";

export type Reload = () => Promise<void>;
export type Report = (result: ComponentChildren) => void;
export type Setter = (name: keyof MailForm) => (value: string) => void;
export type Failure = { error: unknown };

export type ServerCheck = { ok: boolean; message?: string };
export type TestResult = { imap: ServerCheck; smtp?: ServerCheck };
export type SignInStart =
    | { kind: "device_code"; code: string; address: string }
    | { kind: "browser"; address: string; port: number };

export const AUTHS = ["password", "password_command", "google", "microsoft", "microsoft_app"];
export const SECURITIES = ["tls", "starttls", "none"];
export const NOT_SET = "Not set";
const DEFAULT = "";
const SECRET_LABELS: Record<string, string> = { password: "Password", clientSecret: "Client secret" };
const FIELD_LABELS: Record<string, string> = {
    ...SECRET_LABELS,
    passwordCommand: "Password command (one part per line)",
    clientId: "Client ID",
    tenant: "Tenant",
};

/** One action at a time: whether it is going, and what the service said when it refused. */
export const useCall = () => {
    const [isCalling, setCalling] = useState(false);
    const [failure, setFailure] = useState<Failure | undefined>(undefined);
    /** Forgets the last refusal, as when the team member cancels what it concerned. */
    const clear = () => setFailure(undefined);
    /** Settles with whether the action went through. */
    const call = async (action: () => Promise<void>): Promise<boolean> => {
        setCalling(true);
        setFailure(undefined);
        try {
            await action();
            return true;
        } catch (error) {
            setFailure({ error });
            return false;
        } finally {
            setCalling(false);
        }
    };
    return { isCalling, failure, call, clear };
};

export const useForm = (initial: MailForm) => {
    const [form, setForm] = useState(initial);
    const set: Setter = (name) => (value) => setForm((held) => ({ ...held, [name]: value }));
    return { form, setForm, set };
};

/** The settings key a failed call's refusal names, or nothing for a failure that names none. */
export const keyOf = (failure: Failure | undefined): string | undefined => {
    const text = failure === undefined ? undefined : refusalText(failure.error);
    return text === undefined ? undefined : refusalKey(text);
};

export const isConflict = (failure: Failure | undefined): boolean =>
    failure !== undefined && failure.error instanceof ClientError && failure.error.code === "conflict";

/** The refusal, drawn only when `isHere` says this is the box it belongs to. */
export const RefusalAt = ({ failure, isHere }: { failure: Failure | undefined; isHere: boolean }) =>
    failure !== undefined && isHere ? h(RefusalMessage, { error: failure.error }) : null;

export const textBox = (
    label: string,
    name: string,
    value: string,
    onChange: (value: string) => void,
    type = "text",
    after: ComponentChildren = null,
) =>
    h(
        "label",
        { key: name },
        label,
        h(type === "area" ? "textarea" : "input", {
            name,
            value,
            ...(type === "area" ? { rows: 3 } : { type, autocomplete: "off" }),
            onInput: (event: Event) => onChange((event.target as HTMLInputElement).value),
        }),
        after,
    );

export const selectBox = (
    label: string,
    name: string,
    value: string,
    options: readonly string[],
    onChange: (value: string) => void,
    emptyLabel: string | null = "Default",
    after: ComponentChildren = null,
) =>
    h(
        "label",
        { key: name },
        label,
        h(
            "select",
            { name, value, onChange: (event: Event) => onChange((event.target as HTMLSelectElement).value) },
            emptyLabel === null ? null : h("option", { value: DEFAULT }, emptyLabel),
            ...[...new Set(value === DEFAULT || options.includes(value) ? options : [...options, value])].map((each) =>
                h("option", { value: each }, each),
            ),
        ),
        after,
    );

export const actionButton = (label: string, className: string, isDisabled: boolean, onClick: () => unknown) =>
    h("button", { type: "button", class: `button ${className}`, disabled: isDisabled, onClick }, label);

/** A form's field for `name`, with the refusal under it when the refusal names the field's setting. */
type FieldOf = (name: keyof MailForm) => ComponentChildren;

/** The fields the form's `auth` needs: a secret as a password field, the password command as a text area. */
export const authFields = (form: MailForm, set: Setter, refusalOf: FieldOf) =>
    fieldsFor(form.auth).map((name) => {
        const type = name in SECRET_LABELS ? "password" : name === "passwordCommand" ? "area" : "text";
        return textBox(FIELD_LABELS[name] as string, name, form[name], set(name), type, refusalOf(name));
    });

/** The server fields: IMAP, and SMTP for an owned account, with the login. */
export const serverFields = (form: MailForm, set: Setter, refusalOf: FieldOf) => [
    textBox("IMAP host", "imapHost", form.imapHost, set("imapHost"), "text", refusalOf("imapHost")),
    textBox("IMAP port", "imapPort", form.imapPort, set("imapPort"), "text", refusalOf("imapPort")),
    selectBox(
        "IMAP security",
        "imapSecurity",
        form.imapSecurity,
        SECURITIES,
        set("imapSecurity"),
        "Default",
        refusalOf("imapSecurity"),
    ),
    ...(form.kind === "owned"
        ? [
              textBox("SMTP host", "smtpHost", form.smtpHost, set("smtpHost"), "text", refusalOf("smtpHost")),
              textBox("SMTP port", "smtpPort", form.smtpPort, set("smtpPort"), "text", refusalOf("smtpPort")),
              selectBox(
                  "SMTP security",
                  "smtpSecurity",
                  form.smtpSecurity,
                  SECURITIES,
                  set("smtpSecurity"),
                  "Default",
                  refusalOf("smtpSecurity"),
              ),
          ]
        : []),
    textBox("Login (the address when empty)", "login", form.login, set("login"), "text", refusalOf("login")),
];

export const fact = (className: string, label: string, value: ComponentChildren) =>
    h("div", null, h("dt", null, label), h("dd", { class: className }, value));

export const StatusBadge = ({ account }: { account: Pick<MailAccountView, "status"> }) =>
    h("span", { class: `badge badge-mail-${account.status} mail-status` }, account.status);

const checkText = (label: string, check: ServerCheck) =>
    check.ok ? `${label}: logged in` : `${label}: failed${check.message === undefined ? "" : ` - ${check.message}`}`;

/** What a connection test found: the IMAP login, and the SMTP login of an account that has an SMTP server. */
export const TestOutcome = ({ result }: { result: TestResult }) =>
    h(
        "div",
        { class: "mail-test-result", role: "status" },
        h("p", { class: "mail-test-imap" }, checkText("IMAP", result.imap)),
        result.smtp === undefined ? null : h("p", { class: "mail-test-smtp" }, checkText("SMTP", result.smtp)),
    );

/** How to finish a sign-in: Microsoft's address and code, or the link to Google and the port its answer returns to. */
export const SignInOutcome = ({ start }: { start: SignInStart }) =>
    h(
        "p",
        { class: "mail-signin-start" },
        "Open ",
        h(
            "a",
            {
                class: "mail-signin-address",
                href: start.address,
                target: "_blank",
                rel: "noopener",
                "data-verbatim": "",
            },
            start.address,
        ),
        start.kind === "device_code"
            ? [" and enter the code ", h("span", { class: "mail-signin-code", "data-verbatim": "" }, start.code)]
            : [
                  ". On another machine, forward port ",
                  h("span", { class: "mail-signin-port", "data-verbatim": "" }, String(start.port)),
                  " to this one first.",
              ],
    );

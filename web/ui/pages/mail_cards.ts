/**
 * The Mail page's account cards and forms (S-009 REQ-018): each account with its settings to read, Edit that opens its
 * change form, Test, Sign in and Remove, the form that adds an account, and the notice settings. The service owns the
 * rules; its refusal shows next to the form or card it concerns. A secret field is emptied right after each call,
 * before the result shows.
 */
import { h } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { isConnected } from "../components/connection_banner.ts";
import { useEditFocus } from "../components/edit_focus.ts";
import { RefusalMessage } from "../components/refusal.ts";
import { pageClient } from "../feed_connection.ts";
import {
    changeInput,
    clearSecret,
    createInput,
    emptyForm,
    formFor,
    type MailAccountView,
    type MailNoticeView,
} from "../model/mail.ts";
import { timeText } from "../model/time_text.ts";
import {
    actionButton,
    authFields,
    createFields,
    field,
    isSecretField,
    NOT_SET,
    type Reload,
    type Report,
    selectBox,
    settingFields,
    textBox,
    useCall,
    useForm,
} from "./mail_form.ts";

type ServerCheck = { ok: boolean; message?: string };
type TestResult = { imap: ServerCheck; smtp?: ServerCheck };
type SignInStart =
    | { kind: "device_code"; code: string; address: string }
    | { kind: "browser"; address: string; port: number };

const checkText = (label: string, check: ServerCheck) =>
    check.ok ? `${label}: ok` : `${label}: failed${check.message === undefined ? "" : ` - ${check.message}`}`;

/** The removal's report: each job whose result reply it held links to its Job page. */
const removedText = (name: string, heldResultReplies: string[]) => [
    `${name} removed`,
    ...heldResultReplies.map((number) =>
        h(
            "span",
            { class: "mail-held-reply", key: number },
            " ",
            h("a", { href: `#/jobs/${number}` }, number),
            ": its result reply was held and won't be sent",
        ),
    ),
];

const TestOutcome = ({ result }: { result: TestResult }) =>
    h(
        "div",
        { class: "mail-test-result" },
        h("p", { class: "mail-test-imap" }, checkText("IMAP", result.imap)),
        result.smtp === undefined ? null : h("p", { class: "mail-test-smtp" }, checkText("SMTP", result.smtp)),
    );

const SignInOutcome = ({ start }: { start: SignInStart }) =>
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

export const AccountCard = ({
    account,
    roles,
    reload,
    report,
}: {
    account: MailAccountView;
    roles: string[];
    reload: Reload;
    report: Report;
}) => {
    const connected = useContext(isConnected);
    const { form, setForm, set } = useForm(formFor(account));
    const { isCalling, failure, call, clear } = useCall();
    const [test, setTest] = useState<TestResult | undefined>(undefined);
    const [signIn, setSignIn] = useState<SignInStart | undefined>(undefined);
    const [isEditing, setEditing] = useState(false);
    const container = useRef<HTMLElement>(null);
    useEditFocus(isEditing, container, ".mail-account-form input, .mail-account-form textarea", ".mail-edit");
    const settings = JSON.stringify(formFor(account));
    const stored = useRef(settings);

    // A reread that brought different settings replaces the form; the team member's own edits stay otherwise.
    useEffect(() => {
        if (stored.current === settings) return;
        stored.current = settings;
        setForm(formFor(account));
    }, [settings, account, setForm]);
    // The sign-in's instructions are done with once the account is ready.
    useEffect(() => {
        if (account.status === "ready") setSignIn(undefined);
    }, [account.status]);

    const invoke = (operation: string, input: Record<string, unknown> = {}) =>
        pageClient().invoke(operation, { name: account.name, ...input });
    const save = () =>
        call(async () => {
            try {
                await invoke("mail.accounts.change", changeInput(account, form));
            } finally {
                setForm(clearSecret);
            }
            report(`${account.name} saved`);
            setEditing(false);
            await reload();
        });
    const runTest = () => call(async () => setTest((await invoke("mail.accounts.test")) as TestResult));
    const startSignIn = () => call(async () => setSignIn((await invoke("mail.accounts.signin")) as SignInStart));
    const remove = () =>
        call(async () => {
            const { heldResultReplies } = (await invoke("mail.accounts.remove")) as { heldResultReplies: string[] };
            report(removedText(account.name, heldResultReplies));
            await reload();
        });
    const cancel = () => {
        setForm(formFor(account));
        clear();
        setEditing(false);
    };
    const isDisabled = !connected || isCalling;
    const server = (host: string | undefined, port: number | undefined, security: string) =>
        host === undefined ? "None" : `${host}:${port ?? "default"} (${security === "" ? "default" : security})`;
    return h(
        "section",
        {
            class: "card mail-account",
            "data-account": account.name,
            "data-editing": String(isEditing),
            ref: container,
        },
        h(
            "div",
            { class: "mail-account-heading" },
            h("h3", { "data-verbatim": "" }, account.name),
            h("span", { class: "badge badge-origin" }, account.kind),
            h(
                "div",
                { class: "mail-account-actions" },
                isEditing
                    ? [
                          actionButton("Save", "mail-save", isDisabled, save),
                          actionButton("Cancel", "button-secondary mail-cancel", isCalling, cancel),
                      ]
                    : actionButton("Edit", "mail-edit", !connected, () => setEditing(true)),
                actionButton("Test", "button-secondary mail-test", isDisabled, runTest),
                actionButton("Sign in", "button-secondary mail-signin", isDisabled, startSignIn),
                actionButton("Remove", "button-destructive mail-remove", isDisabled, remove),
            ),
        ),
        h(
            "dl",
            { class: "mail-facts" },
            field("mail-address", "Address", account.address),
            field("mail-kind", "Kind", account.kind),
            h(
                "div",
                null,
                h("dt", null, "Status"),
                h(
                    "dd",
                    { class: "mail-status" },
                    h("span", { class: `badge badge-mail-${account.status}` }, account.status),
                ),
            ),
            field("mail-error", "Last error", account.lastError?.message ?? ""),
            field(
                "mail-checked",
                "Last check",
                account.lastCheck === undefined ? "" : timeText(account.lastCheck, new Date()),
            ),
            field("mail-imap", "IMAP", server(account.imapHost, account.imapPort, account.imapSecurity)),
            account.kind === "owned"
                ? field("mail-smtp", "SMTP", server(account.smtpHost, account.smtpPort, account.smtpSecurity))
                : null,
            field("mail-login", "Login", account.login),
            field("mail-auth", "Authentication", account.auth),
            field("mail-interval", "Check interval", `${account.checkIntervalSeconds} s`),
            account.kind === "owned" ? field("mail-triage", "Triage role", account.triageRole ?? "triage") : null,
            account.kind === "owned"
                ? field("mail-allow", "Allowlist", account.allow.length === 0 ? "None" : account.allow.join(", "))
                : null,
        ),
        isEditing
            ? h(
                  "div",
                  { class: "mail-account-form" },
                  ...authFields(form, set, isSecretField),
                  ...settingFields(form, set, roles),
              )
            : null,
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        test === undefined ? null : h(TestOutcome, { result: test }),
        signIn === undefined ? null : h(SignInOutcome, { start: signIn }),
    );
};

export const CreateAccount = ({
    roles,
    reload,
    report,
    onClose,
}: {
    roles: string[];
    reload: Reload;
    report: Report;
    onClose: () => void;
}) => {
    const connected = useContext(isConnected);
    const { form, setForm, set } = useForm(emptyForm());
    const { isCalling, failure, call } = useCall();
    const create = () =>
        call(async () => {
            try {
                await pageClient().invoke("mail.accounts.create", createInput(form));
            } finally {
                setForm(clearSecret);
            }
            report(`${form.name.trim()} created`);
            setForm(emptyForm());
            await reload();
            onClose();
        });
    return h(
        "section",
        { class: "card mail-create" },
        h("h3", null, "Add an email account"),
        ...createFields(form, set, roles),
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        h(
            "div",
            { class: "actions" },
            actionButton("Add", "mail-create-submit", !connected || isCalling, create),
            actionButton("Cancel", "button-secondary mail-create-cancel", isCalling, onClose),
        ),
    );
};

const noticeText = (notice: MailNoticeView) =>
    notice.to === undefined ? "Notice cleared" : `Notice set: to ${notice.to}, from ${notice.from}`;

export const NoticeSettings = ({
    notice,
    accounts,
    reload,
    report,
}: {
    notice: MailNoticeView;
    accounts: MailAccountView[];
    reload: Reload;
    report: Report;
}) => {
    const connected = useContext(isConnected);
    const [to, setTo] = useState(notice.to ?? "");
    const [from, setFrom] = useState(notice.from ?? "");
    const { isCalling, failure, call } = useCall();
    const stored = `${notice.to ?? ""}\n${notice.from ?? ""}`;

    // A reread that brought a different notice replaces the form.
    useEffect(() => {
        const [heldTo, heldFrom] = stored.split("\n");
        setTo(heldTo);
        setFrom(heldFrom);
    }, [stored]);

    const send = (input: Record<string, string>) =>
        call(async () => {
            const answer = (await pageClient().invoke("mail.notices.set", input)) as { notice: MailNoticeView };
            report(noticeText(answer.notice));
            await reload();
        });
    const isDisabled = !connected || isCalling;
    return h(
        "section",
        { class: "card mail-notice" },
        h("h3", null, "Notice mail"),
        h(
            "dl",
            { class: "mail-facts" },
            field("mail-notice-to", "Notice address", notice.to ?? NOT_SET),
            field("mail-notice-from", "Sending account", notice.from ?? NOT_SET),
        ),
        textBox("Notice address", "to", to, setTo),
        selectBox(
            "Sending account",
            "from",
            from,
            accounts.map((account) => account.name),
            setFrom,
            NOT_SET,
        ),
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        h(
            "div",
            { class: "actions" },
            actionButton("Save", "mail-notice-save", isDisabled, () => send({ to, from })),
            actionButton("Clear", "button-secondary mail-notice-clear", isDisabled, () => send({})),
        ),
    );
};

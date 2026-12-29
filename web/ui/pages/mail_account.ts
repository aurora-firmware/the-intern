/**
 * A mail account's page (S-009 REQ-018), at `#/mail/<name>/<tab>`: the account's name, kind, address and live status,
 * and its tabs. Triage is in `mail_triage.ts`. Senders holds the blocked senders with the skip count and the trusted
 * senders of an owned account; Sending, for an owned account, the allowlist and whether the account can send;
 * Connection the servers, the sign-in, the check interval, the test and the removal. Each tab saves on its own with
 * one `mail.accounts.change` of its own fields and says what it saved; a refusal shows next to the box it names. A
 * secret field starts empty, is never filled from the service and is emptied after each call.
 */
import { type ComponentChildren, h } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { isConnected } from "../components/connection_banner.ts";
import { useEditFocus } from "../components/edit_focus.ts";
import {
    AUTHS,
    actionButton,
    authFields,
    fact,
    keyOf,
    RefusalAt,
    type Reload,
    type Report,
    SignInOutcome,
    type SignInStart,
    StatusBadge,
    selectBox,
    serverFields,
    TestOutcome,
    type TestResult,
    textBox,
    useCall,
    useForm,
} from "../components/mail_fields.ts";
import { RefusalMessage, refusalText } from "../components/refusal.ts";
import { type Tab, Tabs } from "../components/tabs.ts";
import { pageClient } from "../feed_connection.ts";
import {
    changeInput,
    clearSecret,
    fieldOfKey,
    formFor,
    hasSignIn,
    type MailAccountDetail,
    type MailAccountView,
    type MailForm,
    type MailNoticeView,
    skippedText,
} from "../model/mail.ts";
import { type MailTab, routeHash } from "../model/routes.ts";
import { timeText } from "../model/time_text.ts";
import { EntryList } from "./mail_entries.ts";
import { TriageTab, type Written } from "./mail_triage.ts";

type Change = (input: Record<string, unknown>) => Promise<Written>;
type TabProps = { account: MailAccountView; change: Change; report: Report };

const NOBODY = "Nobody yet.";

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

/* Senders */

const SendersTab = ({ account, change, report }: TabProps) => {
    const { skipped } = account;
    const save = (key: string) => async (entries: string[]) => void (await change({ [key]: entries }));
    return h(
        "div",
        { class: "mail-tab" },
        h(EntryList, {
            name: "blocked",
            title: "Blocked senders",
            listName: "blocked senders",
            sentence:
                "Mail from these senders starts no job and no agent is given it. It stays in the mailbox as it arrived.",
            verb: "Block",
            entries: account.blocked,
            emptyText: NOBODY,
            save: save("blocked"),
            report,
            aside: h(
                "p",
                { class: "mail-skipped secondary", role: "status" },
                h("span", { class: "mail-skipped-count" }, skippedText(skipped)),
                skipped.lastAt === undefined
                    ? null
                    : [
                          ", the last one ",
                          h("span", { class: "mail-skipped-at" }, timeText(skipped.lastAt, new Date())),
                      ],
            ),
        }),
        h(EntryList, {
            name: "trusted",
            title: "Trusted senders",
            listName: "trusted senders",
            sentence:
                account.kind === "owned"
                    ? "Only these senders can ask The Intern for work. Mail from anyone else is still triaged, but " +
                      "starts no work. With an empty list, anyone can ask."
                    : "This list has no effect on a monitored account: its mail never asks The Intern for work, and " +
                      "every reply starts a new job.",
            verb: "Trust",
            entries: account.trusted,
            emptyText: account.kind === "owned" ? "Nobody yet, so anyone can ask." : NOBODY,
            save: save("trusted"),
            report,
        }),
        h(
            "p",
            { class: "mail-tab-note secondary" },
            "Both lists go by the address in the email's From line, which a sender can fake. A sender on both lists is blocked.",
        ),
    );
};

/* Sending */

const canSendText = (account: MailAccountView): ComponentChildren => {
    if (account.smtpHost === undefined) {
        return `${account.name} has no SMTP server, so The Intern can't send from it. Add one on the Connection tab.`;
    }
    const through = [`${account.name} sends through `, h("span", { "data-verbatim": "" }, account.smtpHost)];
    return account.status === "ready"
        ? [...through, "."]
        : [...through, `, but the account is ${account.status} now, so its mail waits.`];
};

const SendingTab = ({ account, notice, change, report }: TabProps & { notice: MailNoticeView }) =>
    h(
        "div",
        { class: "mail-tab" },
        h(
            "p",
            { class: "card mail-can-send", "data-can-send": String(account.smtpHost !== undefined) },
            canSendText(account),
        ),
        h(EntryList, {
            name: "allow",
            title: "Who The Intern may write to",
            listName: "allowlist",
            sentence:
                "Mail from this account goes only to these addresses and domains. Anything else is held back" +
                (notice.to === undefined ? "." : ", and a notice goes to the notice address.") +
                " With an empty list, The Intern may write to anyone.",
            verb: "Allow",
            entries: account.allow,
            emptyText: "Nobody yet, so The Intern may write to anyone.",
            save: async (entries) => void (await change({ allow: entries })),
            report,
        }),
    );

/* Connection */

const serverText = (host: string | undefined, port: number | undefined, security: string) =>
    host === undefined ? "None" : `${host}:${port ?? "default"} (${security === "" ? "default" : security})`;

type ConnectionProps = TabProps & { reload: Reload; onRemoved: (result: ComponentChildren) => void };

const ConnectionTab = ({ account, change, report, reload, onRemoved }: ConnectionProps) => {
    const connected = useContext(isConnected);
    const { form, setForm, set } = useForm(formFor(account));
    const { isCalling, failure, call, clear } = useCall();
    const [test, setTest] = useState<TestResult | undefined>(undefined);
    const [signIn, setSignIn] = useState<SignInStart | undefined>(undefined);
    const [isEditing, setEditing] = useState(false);
    const container = useRef<HTMLDivElement>(null);
    useEditFocus(isEditing, container, ".mail-account-form input, .mail-account-form textarea", ".mail-edit");
    const settings = JSON.stringify(formFor(account));
    const stored = useRef(settings);

    // A reread that brought different settings replaces the form; the team member's own edits stay otherwise.
    useEffect(() => {
        if (stored.current === settings) return;
        stored.current = settings;
        setForm(JSON.parse(settings) as MailForm);
    }, [settings, setForm]);
    // The sign-in's instructions are done with once the account is ready.
    useEffect(() => {
        if (account.status === "ready") setSignIn(undefined);
    }, [account.status]);

    const invoke = (operation: string) => pageClient().invoke(operation, { name: account.name });
    const save = () =>
        call(async () => {
            try {
                const { name: _name, ...changed } = changeInput(account, form);
                await change(changed);
            } finally {
                setForm(clearSecret);
            }
            report(`Saved the connection of ${account.name}.`);
            setEditing(false);
        });
    const runTest = () => call(async () => setTest((await invoke("mail.accounts.test")) as TestResult));
    const startSignIn = () => call(async () => setSignIn((await invoke("mail.accounts.signin")) as SignInStart));
    const remove = () =>
        call(async () => {
            const { heldResultReplies } = (await invoke("mail.accounts.remove")) as { heldResultReplies: string[] };
            onRemoved(removedText(account.name, heldResultReplies));
            await reload();
        });
    const cancel = () => {
        setForm(formFor(account));
        clear();
        setEditing(false);
    };
    const isDisabled = !connected || isCalling;
    const refusedField = isEditing ? fieldOfKey(keyOf(failure)) : undefined;
    const refusalOf = (name: keyof MailForm) => h(RefusalAt, { failure, isHere: refusedField === name });
    return h(
        "div",
        { class: "mail-tab", ref: container, "data-editing": String(isEditing) },
        h(
            "section",
            { class: "card mail-connection", "aria-labelledby": "mail-connection-heading" },
            h("h3", { id: "mail-connection-heading" }, "Connection"),
            h(
                "dl",
                { class: "mail-facts" },
                fact(
                    "mail-imap",
                    "Incoming (IMAP)",
                    serverText(account.imapHost, account.imapPort, account.imapSecurity),
                ),
                account.kind === "owned"
                    ? fact(
                          "mail-smtp",
                          "Outgoing (SMTP)",
                          serverText(account.smtpHost, account.smtpPort, account.smtpSecurity),
                      )
                    : null,
                fact("mail-login", "Login", account.login),
                fact("mail-auth", "Sign-in", account.auth),
                fact("mail-interval", "Checks for new mail", `every ${account.checkIntervalSeconds} seconds`),
                fact(
                    "mail-checked",
                    "Last check",
                    account.lastCheck === undefined ? "" : timeText(account.lastCheck, new Date()),
                ),
                fact("mail-error", "Last error", account.lastError?.message ?? ""),
            ),
            isEditing
                ? h(
                      "div",
                      { class: "mail-account-form" },
                      ...serverFields(form, set, refusalOf),
                      selectBox("Sign-in", "auth", form.auth, AUTHS, set("auth"), null, refusalOf("auth")),
                      ...authFields(form, set, refusalOf),
                      textBox(
                          "Check interval (seconds)",
                          "checkIntervalSeconds",
                          form.checkIntervalSeconds,
                          set("checkIntervalSeconds"),
                          "text",
                          refusalOf("checkIntervalSeconds"),
                      ),
                  )
                : null,
            h(RefusalAt, { failure, isHere: refusedField === undefined }),
            h(
                "div",
                { class: "actions" },
                isEditing
                    ? [
                          actionButton("Save", "mail-save", isDisabled, save),
                          actionButton("Cancel", "button-secondary mail-cancel", isCalling, cancel),
                      ]
                    : actionButton("Change", "button-secondary mail-edit", !connected, () => setEditing(true)),
                actionButton("Test the connection", "button-secondary mail-test", isDisabled, runTest),
                hasSignIn(account.auth)
                    ? actionButton("Sign in", "button-secondary mail-signin", isDisabled, startSignIn)
                    : null,
            ),
            test === undefined ? null : h(TestOutcome, { result: test }),
            signIn === undefined ? null : h(SignInOutcome, { start: signIn }),
        ),
        h(
            "section",
            { class: "mail-removal" },
            h(
                "p",
                null,
                account.kind === "owned"
                    ? "Removing the account stops its triage. A job that still owes mail from it waits until you name another account for it."
                    : "Removing the account stops its triage. The mailbox itself stays as it is.",
            ),
            actionButton("Remove this account", "button-destructive mail-remove", isDisabled, remove),
        ),
    );
};

/* The page */

const TAB_TITLES: Record<MailTab, string> = {
    triage: "Triage",
    senders: "Senders",
    sending: "Sending",
    connection: "Connection",
};

const tabsOf = (account: MailAccountView): MailTab[] =>
    account.kind === "owned" ? ["triage", "senders", "sending", "connection"] : ["triage", "senders", "connection"];

const tabHash = (name: string, tab: MailTab) => routeHash({ page: "mail_account", name, tab });

export type AccountPageProps = {
    account: MailAccountView;
    tab: MailTab;
    roles: readonly string[];
    notice: MailNoticeView;
    /** Counts the times the page was told to read again; the account's details are read with it. */
    changes: number;
    reload: Reload;
    /** Called with the removal's report once the account is removed. */
    onRemoved: (result: ComponentChildren) => void;
};

// A failed read of the mailbox's folders: the folder box can't suggest them, so the page says why. A service that
// can't be reached is the connection banner's to show.
const FoldersFailure = ({ error }: { error: unknown }) => {
    const text = refusalText(error);
    if (text === undefined) return null;
    return h(
        "div",
        { class: "error refusal mail-folders-failure", role: "alert" },
        `The mailbox's folders couldn't be read: ${text}`,
    );
};

export const AccountPage = ({ account, tab, roles, notice, changes, reload, onRemoved }: AccountPageProps) => {
    const { name, status } = account;
    const [detail, setDetail] = useState<MailAccountDetail | undefined>(undefined);
    const [failure, setFailure] = useState<{ error: unknown } | undefined>(undefined);
    const [folders, setFolders] = useState<{ name: string; folders: string[] } | undefined>(undefined);
    const [foldersFailure, setFoldersFailure] = useState<{ error: unknown } | undefined>(undefined);
    const [saved, setSaved] = useState<{ tab: MailTab; text: ComponentChildren } | undefined>(undefined);
    // Reads overlap and finish in any order: only the one that started last may show what it read.
    const latestRead = useRef(0);
    const tabs = tabsOf(account);
    const shown = tabs.includes(tab) ? tab : "triage";

    useEffect(() => {
        const thisRead = ++latestRead.current;
        pageClient()
            .invoke("mail.accounts.get", { name })
            .then(
                (read) => {
                    if (thisRead !== latestRead.current) return;
                    setDetail((read as { account: MailAccountDetail }).account);
                    setFailure(undefined);
                },
                (error) => thisRead === latestRead.current && setFailure({ error }),
            );
        return () => {
            latestRead.current += 1;
        };
    }, [name, changes]);
    // The mailbox's folders, which only a `ready` account gives; while it isn't, the folders read before stay.
    useEffect(() => {
        if (status !== "ready") return;
        let isCurrent = true;
        pageClient()
            .invoke("mail.accounts.folders", { name })
            .then(
                (read) => {
                    if (!isCurrent) return;
                    setFolders({ name, folders: (read as { folders: string[] }).folders });
                    setFoldersFailure(undefined);
                },
                (error) => isCurrent && setFoldersFailure({ error }),
            );
        return () => {
            isCurrent = false;
        };
    }, [name, status, changes]);
    // An owned account's tab in the address of a monitored account shows the first tab, at its own address.
    useEffect(() => {
        if (shown !== tab) window.location.replace(tabHash(name, shown));
    }, [name, shown, tab]);

    const change: Change = async (input) => {
        const written = (await pageClient().invoke("mail.accounts.change", { name, ...input })) as Written;
        setDetail(written.account);
        await reload();
        return written;
    };
    const report = (text: ComponentChildren) => setSaved({ tab: shown, text });
    const tabProps = { account, change, report };
    const panels: Record<MailTab, () => ComponentChildren> = {
        triage: () =>
            detail === undefined || detail.name !== name
                ? null
                : h(TriageTab, {
                      detail,
                      roles,
                      folders: folders?.name === name ? folders.folders : undefined,
                      change,
                      report,
                      key: name,
                  }),
        senders: () => h(SendersTab, tabProps),
        sending: () => h(SendingTab, { ...tabProps, notice }),
        connection: () => h(ConnectionTab, { ...tabProps, reload, onRemoved, key: name }),
    };
    return h(
        "div",
        { class: "mail-account-page", "data-account": name },
        h("a", { class: "mail-back", href: routeHash({ page: "mail" }) }, "← All accounts"),
        h(
            "div",
            { class: "mail-account-title" },
            h("h3", null, h("span", { "data-verbatim": "" }, name)),
            h("span", { class: "badge badge-origin mail-kind" }, account.kind),
            h("span", { class: "mail-address", "data-verbatim": "" }, account.address),
            h(StatusBadge, { account }),
        ),
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        foldersFailure !== undefined ? h(FoldersFailure, { error: foldersFailure.error }) : null,
        saved !== undefined && saved.tab === shown ? h("p", { class: "mail-saved", role: "status" }, saved.text) : null,
        h(Tabs, {
            label: "Account settings",
            className: "mail-tabs",
            shown,
            onShow: (id) => {
                window.location.hash = tabHash(name, id as MailTab);
            },
            tabs: tabs.map((id): Tab => ({ id, title: TAB_TITLES[id], panel: panels[id]() })),
        }),
    );
};

/**
 * The Mail page (S-009 REQ-018). At `#/mail` it lists the mail accounts, one row each with its name, kind, address,
 * status and a one-line summary of its triage, with a warning when no account is owned, "Add an account", the notice
 * settings and a line on what the front desk can set up. `#/mail/new` is the add sequence (`mail_add.ts`) and
 * `#/mail/<name>/<tab>` an account's page (`mail_account.ts`). The service owns the rules, and its refusal shows next to
 * what it concerns. The accounts and the notice are read again after a mail `settings_changed` delta and on each new
 * instance snapshot; a `mail_account_status` delta sets one account's status and skip count without a read. A refusal
 * of a read shows on the page; a lost connection is the banner's to show.
 */
import { type ComponentChildren, h } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { listen } from "../components/activity.ts";
import { isConnected } from "../components/connection_banner.ts";
import { useEditFocus } from "../components/edit_focus.ts";
import {
    actionButton,
    fact,
    NOT_SET,
    type Reload,
    type Report,
    StatusBadge,
    selectBox,
    textBox,
    useCall,
} from "../components/mail_fields.ts";
import { RefusalMessage } from "../components/refusal.ts";
import { type FeedConnection, pageClient } from "../feed_connection.ts";
import {
    applyStatusDelta,
    type MailAccountView,
    type MailDelta,
    type MailNoticeView,
    type MailState,
    type MailStatusDelta,
    needsReload,
    triageSummary,
} from "../model/mail.ts";
import { type Route, routeHash } from "../model/routes.ts";
import { timeText } from "../model/time_text.ts";
import { AccountPage } from "./mail_account.ts";
import { AddAccount } from "./mail_add.ts";

/** The addresses of the Mail page: the list, the add sequence and an account's tab. */
export type MailRoute = Extract<Route, { page: "mail" | "mail_new" | "mail_account" }>;

type Apply = (delta: MailStatusDelta) => void;
type Data = { state: MailState; roles: string[] };

// A feed connection has no way to remove a listener, so it gets one that speaks to the mounted page.
let mountedReload: Reload | undefined;
let mountedApply: Apply | undefined;
const attachedFeeds = new WeakSet<FeedConnection>();

const attachFeed = (feed: FeedConnection) => {
    if (attachedFeeds.has(feed)) return;
    attachedFeeds.add(feed);
    feed.onInstanceSnapshot(() => void mountedReload?.());
    listen(feed, (event) => {
        if (event.type !== "instance-delta") return;
        const delta = event.delta as MailDelta;
        if (needsReload(delta)) void mountedReload?.();
        if (delta.type === "mail_account_status") mountedApply?.(delta as MailStatusDelta);
    });
};

const readData = async (): Promise<Data> => {
    const client = pageClient();
    const { accounts } = (await client.invoke("mail.accounts.list")) as { accounts: MailAccountView[] };
    const { notice } = (await client.invoke("mail.notices.get")) as { notice: MailNoticeView };
    const { roles } = (await client.invoke("roles.list")) as { roles: { name: string }[] };
    return { state: { accounts, notice }, roles: roles.map((role) => role.name) };
};

/** Without an owned account no email is a request and nothing is sent; the page says so where the accounts show. */
const NO_OWNED_ACCOUNT =
    "No owned account. Nobody can ask The Intern for work by email, and it can't send mail or notices until you add one.";

/** One account's row: a link to its page, with its name, kind, address, status and triage summary. */
const AccountRow = ({ account }: { account: MailAccountView }) => {
    const { lastAt } = account.skipped;
    return h(
        "a",
        {
            class: "card mail-account",
            href: routeHash({ page: "mail_account", name: account.name, tab: "triage" }),
            "data-account": account.name,
        },
        h(
            "div",
            { class: "mail-account-heading" },
            h("h3", { "data-verbatim": "" }, account.name),
            h("span", { class: "badge badge-origin mail-kind" }, account.kind),
            h("span", { class: "mail-address", "data-verbatim": "" }, account.address),
            h(StatusBadge, { account }),
        ),
        h(
            "p",
            { class: "mail-summary" },
            h("span", { "data-verbatim": "" }, triageSummary(account).join(" · ")),
            lastAt === undefined ? null : `, the last one ${timeText(lastAt, new Date())}`,
        ),
        account.lastError === undefined
            ? null
            : h("p", { class: "mail-error", "data-verbatim": "" }, account.lastError.message),
    );
};

/** The accounts, the warning when none is owned, and the link that opens the add sequence. */
const Accounts = ({ accounts }: { accounts: readonly MailAccountView[] }) =>
    h(
        "section",
        { class: "mail-accounts", "aria-labelledby": "mail-accounts-heading" },
        h(
            "div",
            { class: "mail-accounts-heading" },
            h("h3", { id: "mail-accounts-heading" }, "Email accounts"),
            h("a", { class: "button mail-add", href: routeHash({ page: "mail_new" }) }, "Add an account"),
        ),
        accounts.some((account) => account.kind === "owned")
            ? null
            : h("p", { class: "mail-no-owned", role: "status" }, NO_OWNED_ACCOUNT),
        ...accounts.map((account) => h(AccountRow, { account, key: account.name })),
    );

const noticeText = (notice: MailNoticeView) =>
    notice.to === undefined ? "Notice cleared" : `Notice set: to ${notice.to}, from ${notice.from}`;

const NoticeSettings = ({
    notice,
    accounts,
    reload,
    report,
}: {
    notice: MailNoticeView;
    accounts: readonly MailAccountView[];
    reload: Reload;
    report: Report;
}) => {
    const connected = useContext(isConnected);
    const [to, setTo] = useState(notice.to ?? "");
    const [from, setFrom] = useState(notice.from ?? "");
    const [isEditing, setEditing] = useState(false);
    const { isCalling, failure, call, clear } = useCall();
    const container = useRef<HTMLElement>(null);
    useEditFocus(isEditing, container, ".mail-notice-form input", ".mail-notice-change");
    const stored = `${notice.to ?? ""}\n${notice.from ?? ""}`;

    // A reread that brought a different notice replaces the form.
    useEffect(() => {
        const [heldTo, heldFrom] = stored.split("\n");
        setTo(heldTo ?? "");
        setFrom(heldFrom ?? "");
    }, [stored]);

    const send = (input: Record<string, string>) =>
        call(async () => {
            const answer = (await pageClient().invoke("mail.notices.set", input)) as { notice: MailNoticeView };
            report(noticeText(answer.notice));
            setEditing(false);
            await reload();
        });
    const cancel = () => {
        setTo(notice.to ?? "");
        setFrom(notice.from ?? "");
        clear();
        setEditing(false);
    };
    const isDisabled = !connected || isCalling;
    return h(
        "section",
        { class: "card mail-notice", "aria-labelledby": "mail-notice-heading", ref: container },
        h("h3", { id: "mail-notice-heading" }, "Notice mail"),
        h(
            "p",
            { class: "mail-notice-text" },
            "Held-back mail, and the question of a Blocked job that has no sender to ask, go to the notice address.",
        ),
        h(
            "dl",
            { class: "mail-facts" },
            fact("mail-notice-to", "Notice address", notice.to ?? NOT_SET),
            fact("mail-notice-from", "Sending account", notice.from ?? NOT_SET),
        ),
        isEditing
            ? h(
                  "div",
                  { class: "mail-notice-form" },
                  textBox("Notice address", "to", to, setTo),
                  selectBox(
                      "Sending account",
                      "from",
                      from,
                      accounts.map((account) => account.name),
                      setFrom,
                      NOT_SET,
                  ),
              )
            : null,
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        h(
            "div",
            { class: "actions" },
            isEditing
                ? [
                      actionButton("Save", "mail-notice-save", isDisabled, () => send({ to, from })),
                      actionButton("Cancel", "button-secondary mail-notice-cancel", isCalling, cancel),
                  ]
                : actionButton("Change", "button-secondary mail-notice-change", !connected, () => setEditing(true)),
            notice.to === undefined
                ? null
                : actionButton("Clear", "button-secondary mail-notice-clear", isDisabled, () => send({})),
        ),
    );
};

/** What the front desk can do here, with something to ask it. */
const DeskHint = () =>
    h(
        "p",
        { class: "mail-desk-hint" },
        "The ",
        h("a", { href: routeHash({ page: "desk" }) }, "front desk"),
        " can set all of this up for you. Ask it, for example: “Block everything from @spam.example on intern.” " +
            "Passwords, client secrets, password commands and sign-in stay with you.",
    );

const MissingAccount = ({ name }: { name: string }) =>
    h(
        "div",
        { class: "mail-missing" },
        h("a", { class: "mail-back", href: routeHash({ page: "mail" }) }, "← All accounts"),
        h("p", null, "There is no mail account named ", h("span", { "data-verbatim": "" }, name), "."),
    );

/** The mail accounts with their live status, the add sequence or one account's page, by the address. */
export const MailPage = ({ feed, route }: { feed: FeedConnection | null | undefined; route: MailRoute }) => {
    const [data, setData] = useState<Data | undefined>(undefined);
    const [failure, setFailure] = useState<{ error: unknown } | undefined>(undefined);
    const [result, setResult] = useState<ComponentChildren | undefined>(undefined);
    const [changes, setChanges] = useState(0);

    useEffect(() => {
        // `undefined` means the tab is still connecting: the first read waits for the feed.
        if (feed === undefined) return;
        let isClosed = false;
        // The status deltas seen since a read began are put back on what it returns, as a read can straddle one.
        const seenStatuses: MailStatusDelta[] = [];
        // Reads overlap and finish in any order: only the one that started last may show what it read.
        let latestRead = 0;
        const reload: Reload = async () => {
            const thisRead = ++latestRead;
            const seenBefore = seenStatuses.length;
            setChanges((count) => count + 1);
            try {
                const read = await readData();
                if (isClosed || thisRead !== latestRead) return;
                setData({ ...read, state: seenStatuses.slice(seenBefore).reduce(applyStatusDelta, read.state) });
                setFailure(undefined);
            } catch (error) {
                if (!isClosed && thisRead === latestRead) setFailure({ error });
            }
        };
        const apply: Apply = (delta) => {
            seenStatuses.push(delta);
            setData((held) => (held === undefined ? held : { ...held, state: applyStatusDelta(held.state, delta) }));
        };
        mountedReload = reload;
        mountedApply = apply;
        if (feed !== null) attachFeed(feed);
        void reload();
        return () => {
            isClosed = true;
            if (mountedReload === reload) mountedReload = undefined;
            if (mountedApply === apply) mountedApply = undefined;
        };
    }, [feed]);
    // A result belongs to the list: it is done with once the team member has gone on to another part of the page.
    useEffect(() => {
        if (route.page !== "mail") setResult(undefined);
    }, [route.page]);

    const reload: Reload = async () => void (await mountedReload?.());
    const view = (): ComponentChildren => {
        if (data === undefined) return null;
        const { accounts, notice } = data.state;
        if (route.page === "mail_new") return h(AddAccount, { accounts, reload });
        if (route.page === "mail_account") {
            const account = accounts.find((candidate) => candidate.name === route.name);
            if (account === undefined) return h(MissingAccount, { name: route.name });
            return h(AccountPage, {
                account,
                tab: route.tab,
                roles: data.roles,
                notice,
                changes,
                reload,
                onRemoved: (text) => {
                    window.location.hash = routeHash({ page: "mail" });
                    // The result is set after the address changed, so leaving the account's page doesn't drop it.
                    queueMicrotask(() => setResult(text));
                },
                key: route.name,
            });
        }
        return [
            h(Accounts, { accounts }),
            h(NoticeSettings, { notice, accounts, reload, report: setResult }),
            h(DeskHint, null),
        ];
    };
    return h(
        "div",
        { class: "mail" },
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        result === undefined || route.page !== "mail"
            ? null
            : h("p", { class: "mail-result mail-saved", role: "status" }, result),
        view(),
    );
};

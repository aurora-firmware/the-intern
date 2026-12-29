/**
 * The default triage categories (S-009 REQ-028): the set an account uses while its configuration names none, one for
 * each kind of account. They are a default value of the configuration, so an upgrade that changes this file reaches
 * every account that kept the default set, and nothing copies them into `config.toml` until an account's categories
 * change.
 */
import type { MailAccount, MailCategory, MailKind } from "./mail_model.ts";

const SPAM: MailCategory = {
    name: "Spam and automatic mail",
    description:
        "Spam, advertising nobody asked for, automatic replies such as out-of-office notices, and delivery failure reports.",
    action: "discard",
};

const INFORMATION: MailCategory = {
    name: "For information",
    description: "Mail that tells the team something and asks for nothing, such as a notification or a newsletter.",
    action: "record",
};

const OWNED_DEFAULTS: readonly MailCategory[] = [
    SPAM,
    INFORMATION,
    { name: "Request", description: "Mail that asks The Intern to do something.", action: "hand_off" },
    {
        name: "Missing information",
        description: "A request that can't be worked on until its sender says more.",
        action: "ask_sender",
    },
];

const MONITORED_DEFAULTS: readonly MailCategory[] = [
    SPAM,
    INFORMATION,
    { name: "Needs a reply", description: "Mail that the mailbox's owner should answer.", action: "draft" },
];

/** The default set of the kind, as a new list each time. */
export const defaultCategories = (kind: MailKind): MailCategory[] =>
    (kind === "owned" ? OWNED_DEFAULTS : MONITORED_DEFAULTS).map((category) => ({ ...category }));

/** The categories the account triages with: its own list, or the default set of its kind when it names none. */
export const categoriesInForce = (account: Pick<MailAccount, "kind" | "categories">): MailCategory[] =>
    account.categories ?? defaultCategories(account.kind);

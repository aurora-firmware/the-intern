import { type ModelErrorStart, whatToDo } from "../core/api/component.ts";
import type { JobStatus } from "../core/api/jobs.ts";

export type MailKind = "owned" | "monitored";
export type MailSecurity = "tls" | "starttls" | "none";
export type MailAuth = "password" | "password_command" | "google" | "microsoft" | "microsoft_app";

export type MailAccount = {
    name: string;
    kind: MailKind;
    address: string;
    imapHost: string;
    imapPort: number;
    imapSecurity: MailSecurity;
    smtpHost?: string;
    smtpPort?: number;
    smtpSecurity: MailSecurity;
    login: string;
    auth: MailAuth;
    passwordCommand?: string[];
    clientId?: string;
    tenant?: string;
    checkIntervalSeconds: number;
    /** The role of the lead of the account's triage jobs. */
    triageRole: string;
    allow: string[];
    /** A monitored account's triage switch; an owned account has none, because its intake is always on. */
    triage?: boolean;
    blocked: string[];
    trusted: string[];
    /** The account's own categories in their order; undefined while it uses the default set of its kind. */
    categories?: MailCategory[];
};

export type OwnedCategoryAction = "discard" | "record" | "hand_off" | "ask_sender";
export type MonitoredCategoryAction = "discard" | "record" | "draft";
export type MailCategoryAction = OwnedCategoryAction | MonitoredCategoryAction;

export type MailCategory = {
    name: string;
    description: string;
    action: MailCategoryAction;
    /** The role a `hand_off` category hands to; none leaves the choice to the lead. */
    role?: string;
    /** The folder the category's email is moved to. */
    folder?: string;
};

export type MailNotice = { to: string; from: string };

export class MailRuleError extends Error {
    readonly key: string;
    readonly reason: string;

    constructor(key: string, reason: string) {
        super(`${key}: ${reason}`);
        this.name = "MailRuleError";
        this.key = key;
        this.reason = reason;
    }
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const ADDRESS_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+$/;
const DOMAIN_ENTRY_PATTERN = /^@[^\s@,;<>]+$/;
const KINDS: readonly string[] = ["owned", "monitored"];
const SECURITIES: readonly string[] = ["tls", "starttls", "none"];
const AUTHS: readonly string[] = ["password", "password_command", "google", "microsoft", "microsoft_app"];
const TENANT_ALIASES: readonly string[] = ["organizations", "consumers", "common"];
const MIN_INTERVAL_SECONDS = 10;
const MAX_INTERVAL_SECONDS = 3600;
const DEFAULT_INTERVAL_SECONDS = 60;
const DEFAULT_TRIAGE_ROLE = "triage";
const CATEGORY_KEYS: readonly string[] = ["name", "description", "action", "role", "folder"];
const CATEGORY_ACTIONS: Record<MailKind, readonly string[]> = {
    owned: ["discard", "record", "hand_off", "ask_sender"],
    monitored: ["discard", "record", "draft"],
};
const HAND_OFF_ACTION = "hand_off";

type Raw = Record<string, unknown>;

export const accountKey = (name: string): string => `mail/${name}`;

const refuse = (label: string, key: string, reason: string): never => {
    throw new MailRuleError(key, `${label}: ${reason}`);
};

const requiredString = (raw: Raw, key: string, label: string): string => {
    const value = raw[key];
    if (typeof value !== "string" || value.trim() === "") {
        return refuse(label, key, "is required and must be a non-empty string");
    }
    return value;
};

const optionalString = (raw: Raw, key: string, label: string): string | undefined => {
    if (raw[key] === undefined) {
        return undefined;
    }
    return requiredString(raw, key, label);
};

const oneOf = (raw: Raw, key: string, label: string, allowed: readonly string[], fallback?: string): string => {
    const value = raw[key] ?? fallback;
    if (typeof value !== "string" || !allowed.includes(value)) {
        return refuse(label, key, `must be one of ${allowed.join(", ")}`);
    }
    return value;
};

const port = (raw: Raw, key: string, label: string, fallback: number): number => {
    const value = raw[key] ?? fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
        return refuse(label, key, "must be a whole number from 1 to 65535");
    }
    return value;
};

const defaultPort = (security: string, tlsPort: number, plainPort: number): number =>
    security === "tls" ? tlsPort : plainPort;

const interval = (raw: Raw, label: string): number => {
    const value = raw.check_interval_seconds ?? DEFAULT_INTERVAL_SECONDS;
    if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < MIN_INTERVAL_SECONDS ||
        value > MAX_INTERVAL_SECONDS
    ) {
        return refuse(
            label,
            "check_interval_seconds",
            `must be a whole number from ${MIN_INTERVAL_SECONDS} to ${MAX_INTERVAL_SECONDS}`,
        );
    }
    return value;
};

// The allowlist, the blocked senders and the trusted senders are written the same way (REQ-012, REQ-027).
const entryList = (raw: Raw, key: "allow" | "blocked" | "trusted", label: string): string[] => {
    const value = raw[key] ?? [];
    if (!Array.isArray(value)) {
        return refuse(label, key, "must be a list of addresses and @domain entries");
    }
    for (const entry of value) {
        if (typeof entry !== "string" || !(ADDRESS_PATTERN.test(entry) || DOMAIN_ENTRY_PATTERN.test(entry))) {
            refuse(label, key, `entry ${JSON.stringify(entry)} is not an address or an @domain`);
        }
    }
    return value as string[];
};

const triageSwitch = (raw: Raw, kind: MailKind, label: string): boolean | undefined => {
    const value = raw.triage;
    if (kind === "owned") {
        if (value !== undefined) refuse(label, "triage", "is for monitored accounts only");
        return undefined;
    }
    if (value !== undefined && typeof value !== "boolean") return refuse(label, "triage", "must be true or false");
    return value ?? false;
};

const isTable = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value);

// A category is named in its refusal by its name, or by its position while it has no usable name.
const categoryRefusal = (label: string, category: string, key: string, reason: string): never =>
    refuse(label, "categories", `category ${category}: ${key} ${reason}`);

const categoryText = (raw: Raw, key: string, label: string, category: string): string => {
    const value = raw[key];
    if (typeof value !== "string" || value.trim() === "") {
        return categoryRefusal(label, category, key, "is required and must be a non-empty string");
    }
    return value;
};

const parseCategory = (raw: unknown, position: number, kind: MailKind, label: string): MailCategory => {
    const fallback = String(position);
    if (!isTable(raw)) return refuse(label, "categories", `category ${fallback}: must be a table`);
    const named = typeof raw.name === "string" && raw.name.trim() !== "" ? JSON.stringify(raw.name) : fallback;
    const unknown = Object.keys(raw).find((key) => !CATEGORY_KEYS.includes(key));
    if (unknown !== undefined) categoryRefusal(label, named, unknown, "is not a category setting");
    const name = categoryText(raw, "name", label, named);
    const description = categoryText(raw, "description", label, named);
    const allowed = CATEGORY_ACTIONS[kind];
    const { action } = raw;
    if (typeof action !== "string" || !allowed.includes(action)) {
        categoryRefusal(label, named, "action", `must be one of ${allowed.join(", ")} for ${kind} accounts`);
    }
    const category: MailCategory = { name, description, action: action as MailCategoryAction };
    if (raw.role !== undefined) {
        if (action !== HAND_OFF_ACTION) {
            categoryRefusal(label, named, "role", `is allowed with the action ${HAND_OFF_ACTION} only`);
        }
        category.role = categoryText(raw, "role", label, named);
    }
    if (raw.folder !== undefined) category.folder = categoryText(raw, "folder", label, named);
    return category;
};

const categoryList = (raw: Raw, kind: MailKind, label: string): MailCategory[] | undefined => {
    const value = raw.categories;
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) return refuse(label, "categories", "must be a list of categories");
    const seen = new Set<string>();
    return value.map((entry, index) => {
        const category = parseCategory(entry, index + 1, kind, label);
        const lowered = category.name.toLowerCase();
        if (seen.has(lowered)) {
            categoryRefusal(label, JSON.stringify(category.name), "name", "is used by another category");
        }
        seen.add(lowered);
        return category;
    });
};

const ownedOnly = (raw: Raw, key: string, label: string): void => {
    if (raw[key] !== undefined) {
        refuse(label, key, "is for owned accounts only");
    }
};

const passwordCommand = (raw: Raw, auth: string, label: string): string[] | undefined => {
    const value = raw.password_command;
    if (auth !== "password_command") {
        if (value !== undefined) {
            refuse(label, "password_command", "is allowed with auth password_command only");
        }
        return undefined;
    }
    if (!Array.isArray(value) || value.length === 0 || value.some((part) => typeof part !== "string" || part === "")) {
        return refuse(label, "password_command", "is required with auth password_command: a non-empty command list");
    }
    return value as string[];
};

const tenantFor = (raw: Raw, auth: string, label: string): string | undefined => {
    if (auth !== "microsoft" && auth !== "microsoft_app") {
        return undefined;
    }
    const tenant = requiredString(raw, "tenant", label);
    if (auth === "microsoft_app" && TENANT_ALIASES.includes(tenant)) {
        refuse(label, "tenant", "must be a tenant ID with auth microsoft_app");
    }
    return tenant;
};

const clientIdFor = (raw: Raw, auth: string, label: string): string | undefined =>
    auth === "google" || auth === "microsoft" || auth === "microsoft_app"
        ? requiredString(raw, "client_id", label)
        : optionalString(raw, "client_id", label);

export const validateMailAccount = (raw: Raw, label: string): MailAccount => {
    const name = requiredString(raw, "name", label);
    if (!NAME_PATTERN.test(name)) {
        refuse(label, "name", "must be 1 to 64 letters, digits and hyphens, starting with a letter or digit");
    }
    const kind = oneOf(raw, "kind", label, KINDS) as MailKind;
    const address = requiredString(raw, "address", label);
    if (!ADDRESS_PATTERN.test(address)) {
        refuse(label, "address", "must be one email address");
    }
    const imapSecurity = oneOf(raw, "imap_security", label, SECURITIES, "tls") as MailSecurity;
    const smtpSecurity = oneOf(raw, "smtp_security", label, SECURITIES, "tls") as MailSecurity;
    const auth = oneOf(raw, "auth", label, AUTHS) as MailAuth;
    const account: MailAccount = {
        name,
        kind,
        address,
        imapHost: requiredString(raw, "imap_host", label),
        imapPort: port(raw, "imap_port", label, defaultPort(imapSecurity, 993, 143)),
        imapSecurity,
        smtpSecurity,
        login: optionalString(raw, "login", label) ?? address,
        auth,
        checkIntervalSeconds: interval(raw, label),
        triageRole: optionalString(raw, "triage_role", label) ?? DEFAULT_TRIAGE_ROLE,
        allow: [],
        blocked: entryList(raw, "blocked", label),
        trusted: entryList(raw, "trusted", label),
    };
    const triage = triageSwitch(raw, kind, label);
    if (triage !== undefined) account.triage = triage;
    const categories = categoryList(raw, kind, label);
    if (categories !== undefined) account.categories = categories;
    const command = passwordCommand(raw, auth, label);
    if (command) {
        account.passwordCommand = command;
    }
    const clientId = clientIdFor(raw, auth, label);
    if (clientId) {
        account.clientId = clientId;
    }
    const tenant = tenantFor(raw, auth, label);
    if (tenant) {
        account.tenant = tenant;
    }
    if (kind === "monitored") {
        ownedOnly(raw, "smtp_host", label);
        ownedOnly(raw, "allow", label);
        return account;
    }
    const smtpHost = optionalString(raw, "smtp_host", label);
    const smtpPort = port(raw, "smtp_port", label, defaultPort(smtpSecurity, 465, 587));
    if (smtpHost) {
        account.smtpHost = smtpHost;
        account.smtpPort = smtpPort;
    }
    account.allow = entryList(raw, "allow", label);
    return account;
};

const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Whether a list names the address (REQ-012, REQ-027): a full address without regard to letter case, or `@domain` for
 * every address at that domain and not its subdomains. An empty list names nobody.
 */
export const senderMatches = (entries: readonly string[], address: string): boolean => {
    const lowered = address.toLowerCase();
    const domain = lowered.slice(lowered.lastIndexOf("@"));
    return entries.some((entry) => {
        const wanted = entry.toLowerCase();
        return wanted.startsWith("@") ? wanted === domain : wanted === lowered;
    });
};

export const isAllowed = (allow: string[], address: string): boolean =>
    allow.length === 0 || senderMatches(allow, address);

/** Whether intake skips the email: its sender is on the account's blocked list. An email with no sender never is. */
export const isBlockedSender = (account: Pick<MailAccount, "blocked">, sender: string | null): boolean =>
    sender !== null && senderMatches(account.blocked, sender);

/**
 * Whether the sender may ask The Intern for work through the account (REQ-027): anyone while the trusted list is
 * empty, else a sender the list names, or the notice address.
 */
export const isTrustedSender = (
    account: Pick<MailAccount, "trusted">,
    sender: string | null,
    noticeTo: string | undefined,
): boolean => {
    if (account.trusted.length === 0) return true;
    if (sender === null) return false;
    return (noticeTo !== undefined && sameAddress(sender, noticeTo)) || senderMatches(account.trusted, sender);
};

/** Whether the daemon takes in the account's new mail: an owned account, or a monitored one whose triage is on. */
export const hasIntake = (account: Pick<MailAccount, "kind" | "triage">): boolean =>
    account.kind === "owned" || account.triage === true;

export const notAllowedRecipients = (
    account: MailAccount,
    recipients: string[],
    noticeTo: string | undefined,
): string[] =>
    recipients.filter(
        (recipient) =>
            !(noticeTo !== undefined && sameAddress(recipient, noticeTo)) && !isAllowed(account.allow, recipient),
    );

/**
 * Refuses the account for the notice address it is paired with (REQ-013), naming the account's own key: a monitored
 * account at that address can't have its triage on, and no blocked entry may match it.
 */
export const checkAccountWithNotice = (account: MailAccount, noticeTo: string): void => {
    if (account.kind === "monitored" && account.triage === true && sameAddress(account.address, noticeTo)) {
        refuse(account.name, "triage", `${noticeTo} is the notice address, so mail to it can't start triage jobs`);
    }
    const entry = account.blocked.find((candidate) => senderMatches([candidate], noticeTo));
    if (entry !== undefined) {
        refuse(account.name, "blocked", `entry ${JSON.stringify(entry)} matches the notice address ${noticeTo}`);
    }
};

export const checkNotice = (notice: MailNotice, accounts: readonly MailAccount[]): void => {
    if (accounts.some((account) => account.kind === "owned" && sameAddress(account.address, notice.to))) {
        throw new MailRuleError("notice_to", `${notice.to} is the address of an owned account`);
    }
    const triaged = accounts.find(
        (account) => account.kind === "monitored" && account.triage === true && sameAddress(account.address, notice.to),
    );
    if (triaged !== undefined) {
        throw new MailRuleError(
            "notice_to",
            `${notice.to} is the address of the monitored account ${triaged.name}, whose triage is on`,
        );
    }
    const blocking = accounts.find((account) => senderMatches(account.blocked, notice.to));
    if (blocking !== undefined) {
        throw new MailRuleError("notice_to", `the blocked senders of the account ${blocking.name} match ${notice.to}`);
    }
    const sender = accounts.find((account) => account.name === notice.from);
    if (sender?.kind !== "owned" || sender.smtpHost === undefined) {
        throw new MailRuleError("notice_from", `${notice.from} is not an owned account with an SMTP host`);
    }
};

export type ThreadHeaders = { inReplyTo?: string; references?: string[] };

export const threadParentOf = (headers: ThreadHeaders, isKnown: (messageId: string) => boolean): string | undefined => {
    if (headers.inReplyTo !== undefined && isKnown(headers.inReplyTo)) {
        return headers.inReplyTo;
    }
    return [...(headers.references ?? [])].reverse().find(isKnown);
};

export type MailRoute = "new" | "related" | "input";

export const routeFor = (status: JobStatus | undefined): MailRoute => {
    if (status === undefined) {
        return "new";
    }
    return status === "done" ? "related" : "input";
};

export const questionSubject = ({
    startingSubject,
    mailText,
}: {
    startingSubject?: string;
    mailText: string;
}): string => startingSubject ?? mailText.split("\n")[0];

export type RequestMail = {
    sender: string;
    subject: string;
    date: string;
    text: string;
    messagePath: string;
    attachmentPaths: string[];
};

export const requestText = (mail: RequestMail): string => {
    const attachments =
        mail.attachmentPaths.length === 0
            ? "No attachments."
            : `Attachments:\n${mail.attachmentPaths.map((path) => `- ${path}`).join("\n")}`;
    return [
        `From: ${mail.sender}`,
        `Subject: ${mail.subject}`,
        `Date: ${mail.date}`,
        `Saved message: ${mail.messagePath}`,
        attachments,
        "",
        mail.text,
    ].join("\n");
};

export const MAIL_HEADERS: readonly string[] = [
    "From",
    "To",
    "Subject",
    "Date",
    "Message-ID",
    "In-Reply-To",
    "References",
    "MIME-Version",
    "Content-Type",
    "Content-Transfer-Encoding",
    "Content-Disposition",
    "Content-ID",
    "Auto-Submitted",
];

export type MailNoticeText = { subject: string; text: string };

export const heldBackNotice = (held: { account: string; recipients: string[]; subject: string }): MailNoticeText => ({
    subject: `Email held back: ${held.subject}`,
    text: [
        `The email "${held.subject}" from the account ${held.account} was not sent.`,
        `These recipients are not on the account's allowlist: ${held.recipients.join(", ")}.`,
        "None of the recipients received it.",
    ].join("\n"),
});

export const refusedNotice = (refused: {
    account: string;
    recipients: string[];
    subject: string;
    serverAnswer?: string;
    daemonReason?: string;
}): MailNoticeText => ({
    subject: `Email refused: ${refused.subject}`,
    text: [
        refused.daemonReason === undefined
            ? `The mail server refused the email "${refused.subject}" from the account ${refused.account}.`
            : `The Intern refused the email "${refused.subject}" from the account ${refused.account}.`,
        `Recipients: ${refused.recipients.join(", ")}.`,
        refused.daemonReason === undefined
            ? `Server answer: ${refused.serverAnswer}`
            : `Reason: ${refused.daemonReason}`,
        "It will not be tried again.",
    ].join("\n"),
});

/** The one email a pi agent error owes the notice address as it starts (S-009 REQ-013, REQ-016). */
export const modelErrorNotice = ({ model, kind, message, since }: ModelErrorStart): MailNoticeText => ({
    subject: `pi agent error on ${model}`,
    text: [`The Intern can't use the model ${model} since ${since}.`, `Error: ${message}`, whatToDo(kind)].join("\n"),
});

export type HeldMail = { kind: "result" | "question" | "email"; recipients: readonly string[] };

const HELD_MAIL_PHRASES: Record<HeldMail["kind"], string> = {
    result: "the result reply to",
    question: "the question to",
    email: "an email to",
};

const joinAsList = (items: readonly string[]): string =>
    items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/** The Blocked reason's line for a job held for a removed mail account (S-009 REQ-003). It is never mailed. */
export const heldMailLine = (account: string, owed: readonly HeldMail[]): string => {
    const mails = owed.map((mail) => `${HELD_MAIL_PHRASES[mail.kind]} ${mail.recipients.join(", ")}`);
    return `The mail account ${account} was removed. This job owes ${joinAsList(mails)}. Tell it which owned account to send from, or cancel the job.`;
};

/**
 * The Mail page's decision logic (S-009 REQ-018): the accounts and notice settings it holds, how a status delta from
 * the instance feed changes them, when the feed makes the page read again, the server values of the known providers,
 * the triage summary of an account's row, the order of the categories, the box a refusal belongs to, and how a form
 * becomes the input of `mail.accounts.create` and `mail.accounts.change`. It imports nothing, so Node tests it without
 * a DOM. A secret field is never filled from the service: `formFor` and `emptyForm` leave it empty, and `clearSecret`
 * empties it after a call.
 */

export type MailAuth = "password" | "password_command" | "google" | "microsoft" | "microsoft_app";
export type MailStatus = "connecting" | "ready" | "failing" | "needs_sign_in";
export type MailKind = "owned" | "monitored";

/** The emails an account skipped for a blocked sender, and the time of the last one. */
export type MailSkips = { count: number; lastAt?: string };

/** An account as `mail.accounts.list` returns it: its settings and its status, with no secret. */
export type MailAccountView = {
    name: string;
    kind: MailKind;
    address: string;
    imapHost: string;
    imapPort: number;
    imapSecurity: string;
    smtpHost?: string;
    smtpPort?: number;
    smtpSecurity: string;
    login: string;
    auth: MailAuth;
    passwordCommand?: string[];
    clientId?: string;
    tenant?: string;
    checkIntervalSeconds: number;
    triageRole: string;
    /** A monitored account's triage switch; an owned account has none, because its mail is always triaged. */
    triage?: boolean;
    allow: string[];
    blocked: string[];
    trusted: string[];
    status: MailStatus;
    lastError?: { message: string; at: string };
    lastCheck?: string;
    categoryCount: number;
    skipped: MailSkips;
};

export type MailCategoryAction = "discard" | "record" | "hand_off" | "ask_sender" | "draft";

export type MailCategory = {
    name: string;
    description: string;
    action: MailCategoryAction;
    role?: string;
    folder?: string;
};

/** An account as `mail.accounts.get` returns it: the listed values, its categories in force and its instructions. */
export type MailAccountDetail = MailAccountView & {
    categories: MailCategory[];
    categoriesDefault: boolean;
    instructions?: string;
    instructionsVersion?: string;
};

/** A category folder a save tried to create; `message` is the mail server's own words when it refused. */
export type FolderOutcome = { folder: string; result: "created" | "refused"; message?: string };

export type MailNoticeView = { to?: string; from?: string };

export type MailState = { accounts: MailAccountView[]; notice: MailNoticeView };

/** The deltas the page looks at. Declared here so the page imports no daemon type. */
export type MailStatusDelta = {
    type: "mail_account_status";
    name: string;
    status: MailStatus;
    lastError?: { message: string; at: string };
    lastCheck?: string;
    skipped?: MailSkips;
};
export type MailDelta = MailStatusDelta | { type: string; section?: string; kind?: string };

/** The mail sections of the settings file; a change of either makes the page read again. */
const MAIL_SECTIONS: readonly string[] = ["mail", "mail_account"];

/** Sets the named account's status, last error, last check and skip count from the delta, which carries them all. */
export const applyStatusDelta = (state: MailState, delta: MailStatusDelta): MailState => {
    if (!state.accounts.some((account) => account.name === delta.name)) {
        return state;
    }
    const accounts = state.accounts.map((account): MailAccountView => {
        if (account.name !== delta.name) {
            return account;
        }
        const { lastError: _error, lastCheck: _check, ...rest } = account;
        return {
            ...rest,
            status: delta.status,
            ...(delta.lastError && { lastError: delta.lastError }),
            ...(delta.lastCheck && { lastCheck: delta.lastCheck }),
            ...(delta.skipped && { skipped: delta.skipped }),
        };
    });
    return { ...state, accounts };
};

/**
 * Whether the delta makes the page read again: a settings change of a mail section, a change of the roles, which the
 * triage role is picked from, or a change of an account's instruction file.
 */
export const needsReload = (delta: MailDelta): boolean => {
    if (delta.type === "files_changed") return delta.kind === "account";
    if (delta.type !== "settings_changed" || delta.section === undefined) return false;
    return MAIL_SECTIONS.includes(delta.section) || delta.section === "role";
};

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** How many emails an account skipped, in words. */
export const skippedText = (skipped: MailSkips): string =>
    skipped.count === 0 ? "no email skipped" : `${plural(skipped.count, "email", "emails")} skipped`;

/** Whether the account's new mail is triaged: always for an owned account, by its switch for a monitored one. */
export const isTriageOn = (account: Pick<MailAccountView, "kind" | "triage">): boolean =>
    account.kind === "owned" || account.triage === true;

/** The parts of an account's one-line triage summary: on or off, the triage role, the categories and the mail skipped. */
export const triageSummary = (account: MailAccountView): string[] => [
    isTriageOn(account) ? "Triage on" : "Triage off",
    `triage role ${account.triageRole}`,
    plural(account.categoryCount, "category", "categories"),
    skippedText(account.skipped),
];

/* Known providers */

export type MailProvider = "google" | "microsoft" | "other";

type ServerValues = Pick<
    MailForm,
    "imapHost" | "imapPort" | "imapSecurity" | "smtpHost" | "smtpPort" | "smtpSecurity" | "auth"
>;

const NO_SERVER_VALUES: ServerValues = {
    imapHost: "",
    imapPort: "",
    imapSecurity: "",
    smtpHost: "",
    smtpPort: "",
    smtpSecurity: "",
    auth: "password",
};

/** The server values of the providers the page knows, as the email chapter of the manual gives them. */
export const PROVIDER_VALUES: Record<Exclude<MailProvider, "other">, ServerValues> = {
    google: {
        imapHost: "imap.gmail.com",
        imapPort: "993",
        imapSecurity: "tls",
        smtpHost: "smtp.gmail.com",
        smtpPort: "465",
        smtpSecurity: "tls",
        auth: "google",
    },
    microsoft: {
        imapHost: "outlook.office365.com",
        imapPort: "993",
        imapSecurity: "tls",
        smtpHost: "smtp.office365.com",
        smtpPort: "587",
        smtpSecurity: "starttls",
        auth: "microsoft",
    },
};

const SERVER_FIELDS = Object.keys(NO_SERVER_VALUES) as (keyof ServerValues)[];
const SMTP_FIELDS: readonly string[] = ["smtpHost", "smtpPort", "smtpSecurity"];

/**
 * The form after the team member picks a provider: a known provider fills in its server values and its sign-in, and
 * "other" empties the values a known provider filled in, leaving what was typed. A monitored account has no SMTP
 * server, so none is filled in for it.
 */
export const applyProvider = (form: MailForm, from: MailProvider, to: MailProvider): MailForm => {
    const filled = from === "other" ? undefined : PROVIDER_VALUES[from];
    const values = to === "other" ? NO_SERVER_VALUES : PROVIDER_VALUES[to];
    const next = { ...form };
    for (const field of SERVER_FIELDS) {
        const isTyped = to === "other" && (filled === undefined || form[field] !== filled[field]);
        if (isTyped) continue;
        next[field] = form.kind === "monitored" && SMTP_FIELDS.includes(field) ? "" : values[field];
    }
    return next;
};

/* Categories */

/** The actions a category of each kind of account may name, in the order the page offers them. */
export const CATEGORY_ACTIONS: Record<MailKind, readonly MailCategoryAction[]> = {
    owned: ["discard", "record", "hand_off", "ask_sender"],
    monitored: ["discard", "record", "draft"],
};

/** What each action does, as the page says it. */
export const ACTION_TEXT: Record<MailCategoryAction, string> = {
    discard: "Discard",
    record: "Record a summary",
    hand_off: "Hand off to a role",
    ask_sender: "Ask the sender",
    draft: "Record a summary and draft a reply",
};

/** What a category does with its mail, in one line: its action, the role it hands to and the folder it moves to. */
export const categoryActionText = (category: MailCategory): string => {
    const action =
        category.action === "hand_off" && category.role !== undefined && category.role !== ""
            ? `Hand off to ${category.role}`
            : category.action === "hand_off"
              ? "Hand off to the role that fits"
              : ACTION_TEXT[category.action];
    const folder = (category.folder ?? "").trim();
    return folder === "" ? action : `${action}, move to ${folder}`;
};

/** The list with the category at `index` moved one place up (`by` -1) or down (`by` 1); unchanged at either end. */
export const moveCategory = <T>(list: readonly T[], index: number, by: -1 | 1): T[] => {
    const target = index + by;
    const next = [...list];
    if (index < 0 || index >= list.length || target < 0 || target >= list.length) return next;
    [next[index], next[target]] = [next[target] as T, next[index] as T];
    return next;
};

/**
 * The categories as `mail.accounts.change` takes them: an empty folder is left out, and so is the role, which only a
 * hand-off names.
 */
export const categoriesInput = (categories: readonly MailCategory[]): MailCategory[] =>
    categories.map((category) => {
        const folder = (category.folder ?? "").trim();
        const role = (category.role ?? "").trim();
        return {
            name: category.name.trim(),
            description: category.description.trim(),
            action: category.action,
            ...(category.action === "hand_off" && role !== "" && { role }),
            ...(folder !== "" && { folder }),
        };
    });

/** What the folder field of a category says about the name typed in it. */
export type FolderHint = "empty" | "unknown" | "exists" | "new";

/**
 * Whether the typed folder exists in the mailbox or will be created: `folders` is the mailbox's folders, or
 * `undefined` while the page has none to compare with, because the account isn't `ready`.
 */
export const folderHint = (typed: string, folders: readonly string[] | undefined): FolderHint => {
    const folder = typed.trim();
    if (folder === "") return "empty";
    if (folders === undefined) return "unknown";
    return folders.includes(folder) ? "exists" : "new";
};

/** The mailbox's folders whose name holds the typed text, without regard to letter case; all of them for no text. */
export const folderSuggestions = (typed: string, folders: readonly string[]): string[] => {
    const wanted = typed.trim().toLowerCase();
    return folders.filter((folder) => folder.toLowerCase().includes(wanted) && folder !== typed.trim());
};

/* Refusals */

// The service names the key first, alone ("blocked: ...") or after the account's name ("work.imap_port: ...").
const KEY_PATTERN = /^(?:[^\s:]*\.)?([A-Za-z_]+): /;
const CATEGORY_PATTERN = /category ("(?:[^"\\]|\\.)*")/;

/** The settings key a refusal names first, as the service's refusals of a mail setting do (S-009 REQ-001). */
export const refusalKey = (message: string): string | undefined => KEY_PATTERN.exec(message)?.[1];

/** The name of the category a refusal of the `categories` key is about, when it names one. */
export const refusedCategory = (message: string): string | undefined => {
    const quoted = CATEGORY_PATTERN.exec(message)?.[1];
    if (quoted === undefined) return undefined;
    try {
        return JSON.parse(quoted) as string;
    } catch {
        return undefined;
    }
};

/* The connection form */

/** The form's fields, all text as typed. `passwordCommand` holds one part per line. */
export type MailForm = {
    name: string;
    kind: string;
    address: string;
    imapHost: string;
    imapPort: string;
    imapSecurity: string;
    smtpHost: string;
    smtpPort: string;
    smtpSecurity: string;
    login: string;
    auth: string;
    passwordCommand: string;
    clientId: string;
    tenant: string;
    checkIntervalSeconds: string;
    password: string;
    clientSecret: string;
};

type SecretField = "password" | "clientSecret";
type AuthField = SecretField | "passwordCommand" | "clientId" | "tenant";

const SECRET_FIELDS: readonly SecretField[] = ["password", "clientSecret"];

const FIELDS_BY_AUTH: Record<string, readonly AuthField[]> = {
    password: ["password"],
    password_command: ["passwordCommand"],
    google: ["clientId", "clientSecret"],
    microsoft: ["clientId", "tenant"],
    microsoft_app: ["clientId", "tenant", "clientSecret"],
};

/** The auth-specific fields an `auth` kind needs; an unknown kind needs none. */
export const fieldsFor = (auth: string): readonly AuthField[] => FIELDS_BY_AUTH[auth] ?? [];

/** Whether an account of this `auth` signs in through its provider, with a code or a link. */
export const hasSignIn = (auth: string): boolean => auth === "google" || auth === "microsoft";

export const emptyForm = (): MailForm => ({
    name: "",
    kind: "owned",
    address: "",
    imapHost: "",
    imapPort: "",
    imapSecurity: "",
    smtpHost: "",
    smtpPort: "",
    smtpSecurity: "",
    login: "",
    auth: "password",
    passwordCommand: "",
    clientId: "",
    tenant: "",
    checkIntervalSeconds: "",
    password: "",
    clientSecret: "",
});

/** The form of an existing account, with both secret fields empty. */
export const formFor = (account: MailAccountView): MailForm => ({
    name: account.name,
    kind: account.kind,
    address: account.address,
    imapHost: account.imapHost,
    imapPort: String(account.imapPort),
    imapSecurity: account.imapSecurity,
    smtpHost: account.smtpHost ?? "",
    smtpPort: account.smtpPort === undefined ? "" : String(account.smtpPort),
    smtpSecurity: account.smtpSecurity,
    login: account.login,
    auth: account.auth,
    passwordCommand: (account.passwordCommand ?? []).join("\n"),
    clientId: account.clientId ?? "",
    tenant: account.tenant ?? "",
    checkIntervalSeconds: String(account.checkIntervalSeconds),
    password: "",
    clientSecret: "",
});

/** The form after a call: every secret field empty, the rest as it was. */
export const clearSecret = (form: MailForm): MailForm => ({ ...form, password: "", clientSecret: "" });

const splitLines = (text: string): string[] =>
    text
        .split("\n")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "");

type Setting = { key: string; field: keyof MailForm; read: (text: string) => unknown };

const asText = (text: string): string => text.trim();
// A blank field has no number: `Number("")` would be 0, so it reads as empty text and is left out or set to `null`.
// Text that is not a finite number stays text: `NaN` and `Infinity` would reach the wire as `null` and clear the
// setting, so the service refuses the text instead and says which key.
const asNumber = (text: string): number | string => {
    const typed = text.trim();
    const number = Number(typed);
    return typed === "" || !Number.isFinite(number) ? typed : number;
};

const SETTINGS: readonly Setting[] = [
    { key: "kind", field: "kind", read: asText },
    { key: "address", field: "address", read: asText },
    { key: "imap_host", field: "imapHost", read: asText },
    { key: "imap_port", field: "imapPort", read: asNumber },
    { key: "imap_security", field: "imapSecurity", read: asText },
    { key: "smtp_host", field: "smtpHost", read: asText },
    { key: "smtp_port", field: "smtpPort", read: asNumber },
    { key: "smtp_security", field: "smtpSecurity", read: asText },
    { key: "login", field: "login", read: asText },
    { key: "auth", field: "auth", read: asText },
    { key: "password_command", field: "passwordCommand", read: splitLines },
    { key: "client_id", field: "clientId", read: asText },
    { key: "tenant", field: "tenant", read: asText },
    { key: "check_interval_seconds", field: "checkIntervalSeconds", read: asNumber },
];

/** The form field that holds the setting a refusal names by its key, or the secret it names; none for another key. */
export const fieldOfKey = (key: string | undefined): keyof MailForm | undefined => {
    if (key === "name" || key === "password" || key === "clientSecret") return key;
    return SETTINGS.find((setting) => setting.key === key)?.field;
};

const isEmptyValue = (value: unknown): boolean => value === "" || (Array.isArray(value) && value.length === 0);

/** The secrets the form's auth kind keeps, only for a field that is filled. */
const secretsOf = (form: MailForm): Partial<Record<SecretField, string>> => {
    const kept = fieldsFor(form.auth);
    const secrets: Partial<Record<SecretField, string>> = {};
    for (const field of SECRET_FIELDS) {
        if (kept.includes(field) && form[field] !== "") {
            secrets[field] = form[field];
        }
    }
    return secrets;
};

/** The input of `mail.accounts.create`: each filled setting under its operation key, and a secret only when filled. */
export const createInput = (form: MailForm): Record<string, unknown> => {
    const input: Record<string, unknown> = { name: form.name.trim() };
    const kept = fieldsFor(form.auth) as readonly string[];
    for (const { key, field, read } of SETTINGS) {
        // A field of another sign-in than the one chosen is left out, whatever was typed in it before the choice.
        if (field in FIELD_OWNERS && !kept.includes(field)) continue;
        if (form.kind === "monitored" && SMTP_FIELDS.includes(field)) continue;
        const value = read(form[field]);
        if (!isEmptyValue(value)) {
            input[key] = value;
        }
    }
    return { ...input, ...secretsOf(form) };
};

const FIELD_OWNERS: Record<string, true> = { passwordCommand: true, clientId: true, tenant: true };

/**
 * The input of `mail.accounts.change` for the connection settings: the name, each setting that differs from the
 * account (`null` where the form emptied one), and a secret only when filled.
 */
export const changeInput = (account: MailAccountView, form: MailForm): Record<string, unknown> => {
    const held = formFor(account);
    const input: Record<string, unknown> = { name: account.name };
    for (const { key, field, read } of SETTINGS) {
        const value = read(form[field]);
        if (JSON.stringify(value) === JSON.stringify(read(held[field]))) {
            continue;
        }
        input[key] = isEmptyValue(value) ? null : value;
    }
    return { ...input, ...secretsOf(form) };
};

/* The add sequence */

/** The steps of adding an account, in their order. */
export const ADD_STEPS = ["kind", "provider", "signin", "test"] as const;
export type AddStep = (typeof ADD_STEPS)[number];

const SIGN_IN_FIELDS: readonly string[] = ["auth", "passwordCommand", "clientId", "tenant", "password", "clientSecret"];

/** The step of the add sequence that holds the box of the setting a refusal names; the last step for any other. */
export const addStepOfKey = (key: string | undefined): AddStep => {
    const field = fieldOfKey(key);
    if (field === undefined || field === "checkIntervalSeconds") return "test";
    if (field === "kind") return "kind";
    return SIGN_IN_FIELDS.includes(field) ? "signin" : "provider";
};

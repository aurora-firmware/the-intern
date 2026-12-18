/**
 * The text the `bob mail` commands print (S-009 REQ-017, REQ-020). Pure: each function turns a service answer into
 * text. A detail is built field by field from `MailAccountDetail`, which has no field for a secret, so none can reach
 * the output. Every value goes through `terminal_text.ts`: the values of an account come from the configuration file,
 * its instructions from a file a team member wrote, and a server's words from the network. Imports types only, never
 * the daemon.
 */
import type { SignInStart } from "../accounts/sign_in.ts";
import type { MailCategory } from "../mail/mail_model.ts";
import type {
    FolderOutcome,
    MailAccountDetail,
    MailAccountView,
    MailNoticeView,
    MailTestResult,
    ServerCheck,
} from "../mail/mail_operations.ts";
import { block, continued, flat } from "./terminal_text.ts";

const NOTHING = "(none)";
const NEVER = "never";

// An owned account has no switch: its mail is always taken in.
const triageSwitchText = (account: MailAccountView): string =>
    account.kind === "owned" || account.triage === true ? "on" : "off";

const countText = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

const entriesText = (entries: readonly string[]): string =>
    entries.length === 0 ? NOTHING : entries.map(flat).join(", ");

/** One line: name, address, kind, status, last check and the triage summary (switch, role, number of categories). */
export function formatAccountLine(account: MailAccountView): string {
    const lastCheck = account.lastCheck === undefined ? NEVER : flat(account.lastCheck);
    const categories = countText(account.categoryCount, "category", "categories");
    const triage = `triage ${triageSwitchText(account)}, role ${flat(account.triageRole)}, ${categories}`;
    return `${flat(account.name)}  ${flat(account.address)}  ${account.kind}  ${account.status}  checked ${lastCheck}  ${triage}`;
}

function endpointText(host: string | undefined, port: number | undefined, security: string): string {
    return host === undefined || port === undefined ? NOTHING : `${flat(host)}:${port} (${security})`;
}

function lastErrorText(account: MailAccountView): string {
    if (account.lastError === undefined) return NOTHING;
    return `${continued(account.lastError.message)} (${flat(account.lastError.at)})`;
}

function skippedText({ count, lastAt }: MailAccountView["skipped"]): string {
    return lastAt === undefined ? String(count) : `${count}, the last at ${flat(lastAt)}`;
}

// One line for each category in its order: what the lead does with its mail, then the mail that belongs to it.
function categoryLine(category: MailCategory, position: number): string {
    const role = category.role === undefined ? "" : ` to ${flat(category.role)}`;
    const folder = category.folder === undefined ? "" : `, folder ${flat(category.folder)}`;
    const name = `${position}. ${flat(category.name)}`;
    return `  ${name} (${flat(category.action)}${role}${folder}): ${flat(category.description)}`;
}

function categoryLines(account: MailAccountDetail): string[] {
    if (account.categories.length === 0) return [`Categories: ${NOTHING}`];
    const heading = account.categoriesDefault ? "Categories (the default set):" : "Categories:";
    return [heading, ...account.categories.map((category, index) => categoryLine(category, index + 1))];
}

// Every line of the instructions is indented, so none reads as a field of this listing.
function instructionLines(instructions: string | undefined): string[] {
    if (instructions === undefined) return [`Instructions: ${NOTHING}`];
    const lines = block(instructions).trimEnd().split("\n");
    return ["Instructions:", ...lines.map((line) => `    ${line}`)];
}

/**
 * The account's settings, triage switch and role, sender lists, allowlist, skip count, status and last error, one per
 * line, then its categories and its instructions.
 */
export function formatAccountDetail(account: MailAccountDetail): string {
    const lines = [
        flat(account.name),
        `Address: ${flat(account.address)}`,
        `Kind: ${account.kind}`,
        `IMAP: ${endpointText(account.imapHost, account.imapPort, account.imapSecurity)}`,
        `SMTP: ${endpointText(account.smtpHost, account.smtpPort, account.smtpSecurity)}`,
        `Login: ${flat(account.login)}`,
        `Authentication: ${account.auth}`,
    ];
    if (account.passwordCommand !== undefined) {
        lines.push(`Password command: ${account.passwordCommand.map(flat).join(" ")}`);
    }
    if (account.clientId !== undefined) lines.push(`Client id: ${flat(account.clientId)}`);
    if (account.tenant !== undefined) lines.push(`Tenant: ${flat(account.tenant)}`);
    lines.push(
        `Check interval: ${account.checkIntervalSeconds} seconds`,
        `Triage: ${triageSwitchText(account)}`,
        `Triage role: ${flat(account.triageRole)}`,
        `Blocked senders: ${entriesText(account.blocked)}`,
        `Trusted senders: ${entriesText(account.trusted)}`,
        `Allowlist: ${entriesText(account.allow)}`,
        `Skipped emails: ${skippedText(account.skipped)}`,
        `Status: ${account.status}`,
        `Last check: ${account.lastCheck === undefined ? NEVER : flat(account.lastCheck)}`,
        `Last error: ${lastErrorText(account)}`,
        ...categoryLines(account),
        ...instructionLines(account.instructions),
    );
    return lines.join("\n");
}

/** One line for each category folder a create or a change tried to create, with the server's words for a refusal. */
export function formatFolderOutcomes(folders: readonly FolderOutcome[]): string[] {
    return folders.map(({ folder, result, message }) => {
        const reason = message === undefined ? "" : ` - ${continued(message)}`;
        return `Folder ${flat(folder)}: ${result}${reason}`;
    });
}

function checkText(label: string, check: ServerCheck): string {
    if (check.ok) return `${label}: ok`;
    return check.message === undefined ? `${label}: failed` : `${label}: failed - ${continued(check.message)}`;
}

/** One line per server checked. */
export function formatTestResult(result: MailTestResult): string {
    const lines = [checkText("IMAP", result.imap)];
    if (result.smtp !== undefined) lines.push(checkText("SMTP", result.smtp));
    return lines.join("\n");
}

/** What a team member does next: enter the code at the address, or open the address and forward the port. */
export function formatSignInStart(start: SignInStart): string {
    if (start.kind === "device_code") {
        return `Open ${flat(start.address)} and enter the code ${flat(start.code)}.`;
    }
    return `Open ${flat(start.address)} in a browser. On another machine, forward port ${start.port} to this one first.`;
}

/** The addresses mail notices go to and come from. */
export function formatNotices(notices: MailNoticeView): string {
    const value = (text: string | undefined) => (text === undefined ? NOTHING : flat(text));
    return `To: ${value(notices.to)}\nFrom: ${value(notices.from)}`;
}

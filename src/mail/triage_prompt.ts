/**
 * The account section of a triage lead's system prompt (S-009 REQ-026, REQ-028): the account, its instructions and its
 * categories. It is a pure function of its input, so the section's bytes change only when the instruction file or the
 * account's values do (S-008 REQ-015).
 */
import type { MailAccount, MailCategory, MailCategoryAction } from "./mail_model.ts";
import { categoriesInForce } from "./triage_categories.ts";

const ACTION_TEXT: Record<MailCategoryAction, string> = {
    discard: "discard the email",
    record: "record the email as information",
    hand_off: "hand the email off as a request",
    ask_sender: "ask the sender for the missing information",
    draft: "record the email and save a draft answer",
};

function categoryLines(category: MailCategory, position: number): string[] {
    const action =
        category.action === "hand_off" && category.role !== undefined
            ? `${ACTION_TEXT.hand_off} to the role \`${category.role}\``
            : category.action === "hand_off"
              ? `${ACTION_TEXT.hand_off} to the role you choose`
              : ACTION_TEXT[category.action];
    return [
        `${position}. **${category.name}**: ${category.description}`,
        `   - What to do: ${action}.`,
        ...(category.folder === undefined ? [] : [`   - Folder: move the email to \`${category.folder}\`.`]),
    ];
}

function categoriesPart(categories: readonly MailCategory[]): string {
    if (categories.length === 0) {
        return (
            "## Categories\n\n" +
            "This account has no categories. Triage this email by the instructions above alone; `set_category` " +
            "refuses every name."
        );
    }
    return [
        "## Categories",
        "",
        "Pick exactly one of these categories for the email, or none when none fits. They are in the team's order.",
        "",
        ...categories.flatMap((category, index) => categoryLines(category, index + 1)),
        "",
        "Record the category you pick with `set_category`, giving its name as written here. When no category fits, " +
            "record none: leave the category out of the call, which also clears one recorded earlier.",
    ].join("\n");
}

const MONITORED_PART =
    "## A monitored mailbox\n\n" +
    "This mailbox belongs to a person on the team, and The Intern only watches it. Its email is not a request to The " +
    "Intern: `mark_request` is refused for this job, and nothing is sent from this account or to the email's sender. " +
    "Sort the email, draft an answer where a category says so, and summarise it. Create no follow-up job and hand off " +
    "to no role.";

/** The section's text: the same bytes for the same account values and the same instructions. */
export function renderAccountSection(account: MailAccount, instructions: string | undefined): string {
    const kind = account.kind === "owned" ? "an owned account" : "a monitored account";
    const text = instructions?.trim() ?? "";
    return [
        "# This mail account",
        "",
        `This job's email arrived in the mail account \`${account.name}\`, ${kind}, at ${account.address}.`,
        "",
        "The team wrote what follows for this account. Where it differs from your role's instructions, it wins for " +
            "this account.",
        ...(text === "" ? [] : ["", "## The account's instructions", "", text]),
        "",
        categoriesPart(categoriesInForce(account)),
        ...(account.kind === "monitored" ? ["", MONITORED_PART] : []),
    ].join("\n");
}

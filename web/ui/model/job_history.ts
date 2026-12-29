/** The readable text for a history entry of a job (S-006 REQ-005, B-088): labels and values as the Job page shows them. */

export type HistoryChange = { field: string; old: unknown; new: unknown };

export const STATUS_LABELS: Record<string, string> = {
    to_do: "To do",
    in_progress: "In progress",
    blocked: "Blocked",
    done: "Done",
};

export const FIELD_LABELS: Record<string, string> = {
    title: "Title",
    description: "Description",
    definitionOfDone: "Definition of done",
    status: "Status",
    blockedReason: "Blocked reason",
    requestMark: "Request mark",
    mailCategory: "Mail category",
    resolution: "Resolution",
    related: "Related",
    mail: "Mail",
    repair: "Repair",
};

const MAIL_LABELS: Record<string, string> = {
    received: "Received",
    sent: "Sent",
    held_back: "Held back",
    may_not_have_gone_out: "May not have gone out",
    refused: "Refused",
    account_removed: "Account removed",
    not_sent: "Not sent",
};

type Record_ = Record<string, unknown>;

const mailText = (mail: Record_): string => {
    const to = Array.isArray(mail.to) ? mail.to.join(", ") : String(mail.to);
    const extras = [
        typeof mail.text === "string" ? mail.text : undefined,
        Array.isArray(mail.notAllowed) ? `not allowed: ${mail.notAllowed.join(", ")}` : undefined,
        typeof mail.serverAnswer === "string" ? `server answer: ${mail.serverAnswer}` : undefined,
        typeof mail.daemonReason === "string" ? `reason: ${mail.daemonReason}` : undefined,
    ].filter((extra) => extra !== undefined);
    const label = MAIL_LABELS[String(mail.mail)] ?? String(mail.mail);
    return [`${label}, from ${mail.from} to ${to}, subject "${mail.subject}"`, ...extras].join(", ");
};

const objectText = (field: string, value: Record_): string => {
    if (field === "resolution") return `${value.kind}: ${value.justification}`;
    if (field === "repair") return `rule ${value.rule}: ${value.did}`;
    if (field === "mail") return mailText(value);
    return JSON.stringify(value);
};

const valueText = (field: string, value: unknown): string => {
    if (value === null || value === undefined) return "none";
    if (typeof value === "string") return field === "status" ? (STATUS_LABELS[value] ?? value) : value;
    if (typeof value === "object") return objectText(field, value as Record_);
    return String(value);
};

export const historyText = (entry: HistoryChange): string =>
    `${FIELD_LABELS[entry.field] ?? entry.field}: ${valueText(entry.field, entry.old)} → ${valueText(entry.field, entry.new)}`;

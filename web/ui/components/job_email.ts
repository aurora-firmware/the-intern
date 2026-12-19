/**
 * The Job page's email section (S-009 REQ-018, S-006 REQ-003): what `jobs.get` returns of a job that came by email.
 * Each attachment shows its name and size and nothing else: no route or operation sends one to a browser. The mail
 * account, the request mark and the mail category sit in the page's details card.
 */
import { h } from "preact";
import { emailDateText } from "../model/email_date.ts";
import type { JobRecord } from "./job_record.ts";

export type EmailDetails = {
    account: string;
    sender: string;
    subject: string;
    message: { path: string; attachments: { name: string; size: number; path: string }[] } | null;
    thread: {
        direction: "received" | "sent";
        sender: string;
        recipients: string[];
        subject: string;
        date: string | null;
    }[];
};

/** A job as `jobs.get` returns it: the record, with the request's text and, for a job by email, its details and mark. */
export type EmailJobRecord = Omit<JobRecord, "request"> & {
    request: JobRecord["request"] & { text?: string };
    email?: EmailDetails;
    requestMark?: string;
    /** The category the lead recorded with the set category tool (S-009 REQ-028); absent while it recorded none. */
    mailCategory?: string | null;
};

const TEXT_STYLE = "margin: 0; overflow-wrap: anywhere; white-space: pre-wrap;";

type Thread = EmailDetails["thread"][number];

const threadText = (entry: Thread): string =>
    [
        entry.direction,
        `from ${entry.sender}`,
        `to ${entry.recipients.join(", ")}`,
        entry.subject,
        emailDateText(entry.date, new Date()),
    ].join(", ");

/** The email details of a job that came by email, or nothing for any other job. */
export const JobEmail = ({ record }: { record: EmailJobRecord }) => {
    const { email } = record;
    if (email === undefined) return null;
    const attachments = email.message?.attachments ?? [];
    return h(
        "section",
        { class: "card job-email", "data-section": "email", "aria-labelledby": "job-email-heading" },
        h("h3", { id: "job-email-heading" }, "Email"),
        h(
            "p",
            { class: "job-email-head" },
            h(
                "span",
                { class: "job-field", "data-field": "subject" },
                h("strong", { class: "job-value", "data-verbatim": "" }, email.subject),
            ),
            " ",
            h(
                "span",
                { class: "job-field job-email-sender", "data-field": "sender" },
                "from ",
                h("span", { class: "job-value", "data-verbatim": "" }, email.sender),
            ),
        ),
        h(
            "div",
            { class: "job-field", "data-field": "message" },
            h("p", { class: "job-value", style: TEXT_STYLE, "data-verbatim": "" }, record.request.text ?? ""),
        ),
        h(
            "div",
            { class: "job-email-files" },
            attachments.length === 0
                ? null
                : h(
                      "ul",
                      { class: "job-field job-attachments", "data-field": "attachments", "aria-label": "Attachments" },
                      ...attachments.map((attachment, index) =>
                          h(
                              "li",
                              { class: "chip job-attachment", key: index },
                              `${attachment.name}, ${attachment.size} bytes`,
                          ),
                      ),
                  ),
            email.message === null
                ? null
                : h(
                      "details",
                      { class: "job-email-saved" },
                      h("summary", null, "Saved message"),
                      h("code", { "data-verbatim": "" }, email.message.path),
                  ),
        ),
        h(
            "div",
            { class: "job-field", "data-field": "thread" },
            h("h4", null, "Job thread"),
            h(
                "ol",
                { class: "job-thread" },
                ...email.thread.map((entry, index) =>
                    h("li", { class: "job-thread-entry", key: index }, threadText(entry)),
                ),
            ),
        ),
    );
};

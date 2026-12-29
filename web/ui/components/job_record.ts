/**
 * The Job page's record (S-006 REQ-003): its types and the drawing of the job's fields, worklog and history. The page
 * places them: the header with the short number, title and status; the details card with status, lead and origin; the
 * Resolution box of a Done job and the Blocked box of a Blocked one; and the worklog and history as compact rows.
 */
import { type ComponentChildren, h } from "preact";
import { useEffect, useState } from "preact/hooks";
import { pageClient } from "../feed_connection.ts";
import { FIELD_LABELS, STATUS_LABELS } from "../model/job_history.ts";
import { timeText } from "../model/time_text.ts";
import type { JobAnswerData } from "./job_answer.ts";

export type Observed = { remoteAddress?: string; remotePort?: number };
export type Author =
    | { kind: "agent"; conversationId: string; role: string }
    | { kind: "team_member"; wayIn: string; observed?: Observed }
    | { kind: "daemon" };
export type OnDemand = { wayIn: string; observed?: Observed; frontDesk?: string };
export type Origin =
    | { kind: "request"; wayIn: string; observed?: Observed; frontDesk?: string }
    | { kind: "schedule"; entry: string; fireTime: string; onDemand?: OnDemand }
    | { kind: "mail_triage"; account: string; sender?: string }
    | { kind: "follow_up"; jobId: string };
export type JobRecord = {
    id: string;
    leadConversation?: string;
    number: string;
    title: string;
    description: string;
    definitionOfDone: string;
    status: string;
    blockedReason?: string;
    hold?: { line: string; then: "complete" | "block" | "resume" };
    request: { origin: Origin };
    resolution?: { kind: string; justification: string };
    answer?: JobAnswerData;
    related?: string[];
};
export type WorklogEntry = { at: string; author: Author; text: string };
export type HistoryEntry = { at: string; author: Author; field: string; old: unknown; new: unknown };

const TEXT_STYLE = "margin: 0; overflow-wrap: anywhere; white-space: pre-wrap;";

const addressOf = (observed?: Observed): string =>
    observed?.remoteAddress === undefined
        ? ""
        : ` from ${observed.remoteAddress}${observed.remotePort === undefined ? "" : `:${observed.remotePort}`}`;

/** The short number of the job a follow-up came from, or `undefined` until it is read and when the read fails. */
const useJobNumber = (jobId: string | undefined): string | undefined => {
    const [read, setRead] = useState<{ jobId: string; number: string }>();
    useEffect(() => {
        if (jobId === undefined) return;
        let isCurrent = true;
        pageClient()
            .invoke("jobs.get", { job: jobId })
            .then((job) => {
                if (isCurrent) setRead({ jobId, number: (job as JobRecord).number });
            })
            .catch(() => undefined);
        return () => {
            isCurrent = false;
        };
    }, [jobId]);
    return read?.jobId === jobId ? read?.number : undefined;
};

const onDemandText = ({ wayIn, observed, frontDesk }: OnDemand): string =>
    frontDesk === undefined
        ? `, on demand by ${wayIn}${addressOf(observed)}`
        : `, on demand by ${wayIn} through the front desk`;

const originText = (origin: Origin, sourceNumber: string | undefined, now: Date): string => {
    switch (origin.kind) {
        case "request":
            return origin.frontDesk === undefined
                ? `Request by ${origin.wayIn}${addressOf(origin.observed)}`
                : `Request by ${origin.wayIn} through the front desk`;
        case "schedule":
            return `Schedule ${origin.entry}, fire time ${timeText(origin.fireTime, now)}${origin.onDemand === undefined ? "" : onDemandText(origin.onDemand)}`;
        case "mail_triage":
            return `Triage of the mail account ${origin.account}${origin.sender === undefined ? "" : `, email from ${origin.sender}`}`;
        case "follow_up":
            return sourceNumber === undefined ? "Follow-up of another job" : `Follow-up of job ${sourceNumber}`;
    }
};

const authorText = (author: Author): ComponentChildren => {
    switch (author.kind) {
        case "agent":
            return [h("span", { "data-verbatim": "" }, author.role), " agent"];
        case "team_member":
            return `Team member by ${author.wayIn}${addressOf(author.observed)}`;
        case "daemon":
            return "The daemon";
    }
};

export const Field = ({ name, label, value }: { name: string; label: string; value: string }) =>
    h(
        "div",
        { class: "job-field", "data-field": name },
        h("h3", null, label),
        h("p", { class: "job-value", style: TEXT_STYLE }, value),
    );

/** A fact of the details card: its label and its value, as a pair of a description list. */
const Detail = ({ name, label, children }: { name: string; label: string; children?: ComponentChildren }) =>
    h(
        "div",
        { class: "job-field job-detail", "data-field": name },
        h("dt", null, label),
        h("dd", { class: "job-value" }, children),
    );

/** The header: the way back to the Board, then the short number, the title and a pill with the status. */
export const JobHeader = ({ number, record }: { number: string; record: JobRecord | undefined }) =>
    h(
        "div",
        { class: "job-header" },
        h("p", { class: "page-back" }, h("a", { href: "#/" }, h("span", { "aria-hidden": "true" }, "← "), "Board")),
        h(
            "div",
            { class: "job-title-row" },
            h(
                "h2",
                { class: "page-heading job-heading" },
                h("span", { class: "job-number" }, record?.number ?? number),
                // A job with no title yet shows its short number alone.
                record === undefined || record.title === ""
                    ? null
                    : [
                          " ",
                          h(
                              "span",
                              { class: "job-field job-title", "data-field": "title", key: "title" },
                              h("span", { class: "job-value" }, record.title),
                          ),
                      ],
            ),
            record === undefined
                ? null
                : h(
                      "span",
                      { class: `status-pill status-pill-${record.status}` },
                      h("span", { class: "dot", "aria-hidden": "true" }),
                      STATUS_LABELS[record.status] ?? record.status,
                  ),
        ),
    );

/** The details card: status, lead, origin, and for a job by email the mail account and the request mark. */
export const JobDetails = ({
    record,
    leadRole,
    now,
    email,
}: {
    record: JobRecord;
    leadRole: string | undefined;
    now: Date;
    email?: { account: string; requestMark: string | undefined; category: string | undefined };
}) => {
    const { origin } = record.request;
    const sourceNumber = useJobNumber(origin.kind === "follow_up" ? origin.jobId : undefined);
    return h(
        "section",
        { class: "side-card job-details", "aria-labelledby": "job-details-heading" },
        h("h3", { id: "job-details-heading" }, "Details"),
        h(
            "dl",
            { class: "job-detail-list" },
            h(Detail, { name: "status", label: FIELD_LABELS.status }, STATUS_LABELS[record.status] ?? record.status),
            leadRole === undefined
                ? null
                : h(
                      Detail,
                      { name: "lead", label: "Lead" },
                      h("span", { class: "chip", "data-verbatim": "" }, leadRole),
                  ),
            h(Detail, { name: "origin", label: "Origin" }, originText(origin, sourceNumber, now)),
            email === undefined
                ? null
                : [
                      h(Detail, { name: "account", label: "Mail account", key: "account" }, email.account),
                      h(
                          Detail,
                          { name: "request-mark", label: "Request mark", key: "mark" },
                          email.requestMark === "true" ? "Set" : "Not set",
                      ),
                      h(
                          Detail,
                          { name: "category", label: "Mail category", key: "category" },
                          email.category === undefined ? "None" : h("span", { "data-verbatim": "" }, email.category),
                      ),
                  ],
        ),
    );
};

/** The Blocked box of a Blocked job: its reason, then what the page puts under it, the answer box. */
export const BlockedBox = ({ record, children }: { record: JobRecord; children?: ComponentChildren }) =>
    h(
        "section",
        { class: "job-blocked", "aria-labelledby": "job-blocked-heading" },
        h("h3", { id: "job-blocked-heading" }, "Blocked"),
        h(
            "div",
            { class: "job-field", "data-field": "blocked-reason" },
            h("p", { class: "job-value job-blocked-reason", "data-verbatim": "" }, record.blockedReason ?? ""),
        ),
        children,
    );

/**
 * The Resolution box of a Done job: how it ended, then what the page passes, the job's answer with its files, and the
 * justification, folded. A job with no answer shows how it ended and the justification alone.
 */
export const ResolutionBox = ({
    resolution,
    children,
}: {
    resolution: NonNullable<JobRecord["resolution"]>;
    children?: ComponentChildren;
}) =>
    h(
        "section",
        { class: "job-resolution", "data-section": "resolution", "aria-labelledby": "job-resolution-heading" },
        h(
            "div",
            { class: "job-resolution-head" },
            h("h3", { id: "job-resolution-heading" }, "Resolution"),
            h(
                "span",
                {
                    class: `job-field job-resolution-kind job-resolution-${resolution.kind}`,
                    "data-field": "resolution",
                },
                h("span", { class: "job-value" }, resolution.kind),
            ),
        ),
        children,
        h(
            "details",
            { class: "job-justification" },
            h("summary", null, "Justification"),
            h(
                "div",
                { class: "job-field", "data-field": "justification" },
                h("p", { class: "job-value", style: TEXT_STYLE, "data-verbatim": "" }, resolution.justification),
            ),
        ),
    );

/** The jobs related to this one, each a link to its page. `action` draws what the page offers next to a related job. */
export const RelatedJobs = ({
    numbers,
    action,
}: {
    numbers: readonly string[];
    action?: (number: string) => ReturnType<typeof h>;
}) =>
    numbers.length === 0
        ? null
        : h(
              "section",
              { class: "job-related", "data-section": "related" },
              h(
                  "ul",
                  { class: "job-related-list" },
                  ...numbers.map((number) =>
                      h("li", { key: number }, h("a", { href: `#/jobs/${number}` }, number), action?.(number) ?? null),
                  ),
              ),
          );

/** The worklog or the history as compact rows; `empty` says why there are none. */
export const Entries = ({ name, empty, items }: { name: string; empty: string; items: ReturnType<typeof h>[] }) =>
    h(
        "section",
        { class: `job-${name}`, "data-section": name },
        items.length === 0 ? h("p", { class: "job-entries-empty" }, empty) : null,
        h("ol", { class: "job-entries" }, ...items),
    );

/** One row: the time, who wrote it, and the text. */
export const EntryItem = ({ entry, text, now }: { entry: WorklogEntry | HistoryEntry; text: string; now: Date }) =>
    h(
        "li",
        { class: "job-entry" },
        h(
            "span",
            { class: "caption" },
            h("span", { class: "job-entry-time" }, timeText(entry.at, now)),
            " ",
            h("span", { class: "job-entry-who" }, authorText(entry.author)),
        ),
        h("p", { class: "job-entry-text", "data-verbatim": "" }, text),
    );

export const Missing = ({ number }: { number: string }) =>
    h("p", { class: "job-missing" }, `The job ${number} doesn't exist. `, h("a", { href: "#/" }, "Back to the Board"));

/**
 * The Job page (S-006 REQ-003, REQ-005). A tab asks the worker for deltas first, reads the job, its history and its
 * worklog, and applies the worklog entries that came in meanwhile. Any other delta of the job reads the job and its
 * history again: `job_done` carries no justification and history has no delta. The live activity is `JobActivity`.
 */
import { Fragment, h } from "preact";
import { useContext, useEffect, useState } from "preact/hooks";
import { ClientError } from "../client/client.ts";
import { AnswerBox } from "../components/answer_box.ts";
import { ConversationControls } from "../components/conversation_controls.ts";
import { ConversationSettings } from "../components/conversation_settings.ts";
import { EditForm, FinishForm, RelateForm, UnrelateButton } from "../components/job_actions.ts";
import { JobActivity } from "../components/job_activity.ts";
import { JobAnswer } from "../components/job_answer.ts";
import { type EmailJobRecord, JobEmail } from "../components/job_email.ts";
import {
    BlockedBox,
    Entries,
    EntryItem,
    Field,
    type HistoryEntry,
    JobDetails,
    JobHeader,
    type JobRecord,
    Missing,
    RelatedJobs,
    ResolutionBox,
    type WorklogEntry,
} from "../components/job_record.ts";
import { refusalText } from "../components/refusal.ts";
import { instanceView } from "../components/shell.ts";
import { ConversationSkills, LeadSkills } from "../components/skills_panel.ts";
import { Tabs } from "../components/tabs.ts";
import { type FeedConnection, pageClient } from "../feed_connection.ts";
import { FIELD_LABELS, historyText } from "../model/job_history.ts";

type JobDeltaLike = { type: string; number?: string; numbers?: string[]; entry?: WorklogEntry };

type JobView = {
    phase: "loading" | "found" | "missing";
    record?: JobRecord;
    worklog: WorklogEntry[];
    history: HistoryEntry[];
    failure?: string;
};

const RECORD_DELTA_TYPES: readonly string[] = ["job_changed", "job_status_changed", "job_done", "job_related_changed"];
const PAGE_SIZE = 500;
const EMPTY_VIEW: JobView = { phase: "loading", worklog: [], history: [] };
const isNotFound = (error: unknown) => error instanceof ClientError && error.code === "not_found";

const readRecord = async (number: string) => (await pageClient().invoke("jobs.get", { job: number })) as JobRecord;
const allEntries = async <T>(operation: string, number: string): Promise<T[]> => {
    const entries: T[] = [];
    let cursor: string | undefined;
    do {
        const page = (await pageClient().invoke(operation, {
            job: number,
            limit: PAGE_SIZE,
            ...(cursor !== undefined && { cursor }),
        })) as { entries: T[]; cursor?: string };
        entries.push(...page.entries);
        cursor = page.cursor;
    } while (cursor !== undefined);
    return entries;
};

/** The view without its earlier failure, and with this one when it is worth telling. */
const withFailure = (view: JobView, error: unknown): JobView => {
    const { failure: _cleared, ...rest } = view;
    const text = error === undefined ? undefined : refusalText(error);
    return { ...rest, ...(text !== undefined && { failure: text }) };
};

const withEntries = (worklog: WorklogEntry[], added: readonly WorklogEntry[]): WorklogEntry[] => {
    const entries = [...worklog];
    const keys = new Set(entries.map((entry) => JSON.stringify(entry)));
    for (const entry of added) if (!keys.has(JSON.stringify(entry))) entries.push(entry);
    return entries;
};

type JobController = {
    reload(): Promise<void>;
    onDelta(delta: JobDeltaLike): void;
};

const createJobController = (number: string, publish: (view: JobView) => void): JobController => {
    let view = EMPTY_VIEW;
    let fullGeneration = 0;
    let recordGeneration = 0;
    let buffered: WorklogEntry[] | undefined;
    let isRefreshWaiting = false;
    const show = (next: JobView) => {
        view = next;
        publish(view);
    };
    const readAgain = async () => {
        const mine = ++recordGeneration;
        const full = fullGeneration;
        try {
            const [record, history] = await Promise.all([
                readRecord(number),
                allEntries<HistoryEntry>("jobs.history.list", number),
            ]);
            if (mine !== recordGeneration || full !== fullGeneration) return;
            show({ ...withFailure(view, undefined), record, history });
        } catch (error) {
            if (mine !== recordGeneration || full !== fullGeneration) return;
            show(withFailure(view, error));
        }
    };
    return {
        async reload() {
            const mine = ++fullGeneration;
            recordGeneration++;
            buffered = [];
            isRefreshWaiting = false;
            try {
                const [record, history, worklog] = await Promise.all([
                    readRecord(number),
                    allEntries<HistoryEntry>("jobs.history.list", number),
                    allEntries<WorklogEntry>("jobs.worklog.list", number),
                ]);
                if (mine !== fullGeneration) return;
                const missed = buffered ?? [];
                buffered = undefined;
                show({ phase: "found", record, history, worklog: withEntries(worklog, missed) });
                if (isRefreshWaiting) void readAgain();
            } catch (error) {
                if (mine !== fullGeneration) return;
                buffered = undefined;
                show(isNotFound(error) ? { ...EMPTY_VIEW, phase: "missing" } : withFailure(view, error));
            }
        },
        onDelta(delta) {
            const mentioned = delta.numbers ?? [delta.number];
            if (!mentioned.some((held) => held?.toLowerCase() === number.toLowerCase())) return;
            if (delta.type === "job_worklog_added" && delta.entry !== undefined) {
                if (buffered !== undefined) buffered.push(delta.entry);
                else if (view.phase === "found") show({ ...view, worklog: withEntries(view.worklog, [delta.entry]) });
            } else if (RECORD_DELTA_TYPES.includes(delta.type)) {
                if (buffered !== undefined) isRefreshWaiting = true;
                else if (view.phase === "found") void readAgain();
            }
        },
    };
};

// A feed connection has no way to remove a listener, so it gets one pair of listeners that speak to the mounted page.
let mountedJob: JobController | undefined;
const attachedFeeds = new WeakSet<FeedConnection>();

const attachFeed = (feed: FeedConnection) => {
    if (attachedFeeds.has(feed)) return;
    attachedFeeds.add(feed);
    feed.onEvent((event) => {
        if (event.type === "instance-delta") mountedJob?.onDelta(event.delta as JobDeltaLike);
    });
    feed.onInstanceSnapshot(() => void mountedJob?.reload());
};

/** The description and the definition of done, with Edit, which turns the card into the edit form until saved. */
const JobText = ({ record }: { record: JobRecord }) => {
    const [isEditing, setEditing] = useState(false);
    return h(
        "section",
        { class: "card job-text", "aria-label": "Description and definition of done" },
        isEditing
            ? h(EditForm, { record, onDone: () => setEditing(false) })
            : [
                  h(
                      "button",
                      {
                          type: "button",
                          class: "button button-secondary job-edit-open",
                          key: "edit",
                          onClick: () => setEditing(true),
                      },
                      "Edit",
                  ),
                  h(Field, {
                      name: "description",
                      label: FIELD_LABELS.description,
                      value: record.description,
                      key: "description",
                  }),
                  h(Field, {
                      name: "definition-of-done",
                      label: FIELD_LABELS.definitionOfDone,
                      value: record.definitionOfDone,
                      key: "done",
                  }),
              ],
    );
};

/** The related jobs, each with Remove, and the form that relates another. */
const Related = ({ record }: { record: JobRecord }) =>
    h(
        "section",
        { class: "side-card job-related-card", "aria-labelledby": "job-related-heading" },
        h("h3", { id: "job-related-heading" }, "Related jobs"),
        (record.related ?? []).length === 0 ? h("p", { class: "side-quiet" }, "No related jobs.") : null,
        h(RelatedJobs, {
            numbers: record.related ?? [],
            action: (other) => h(UnrelateButton, { number: record.number, other }),
        }),
        h(RelateForm, { number: record.number }),
    );

/** The way to finish a job that isn't Done: the answer and the justification, Complete and Cancel job. */
const Finish = ({ record }: { record: JobRecord }) =>
    h(
        "section",
        { class: "side-card job-finish-card", "aria-labelledby": "job-finish-heading", key: record.number },
        h("h3", { id: "job-finish-heading" }, "Finish the job"),
        h(FinishForm, { number: record.number }),
    );

type FoundProps = { feed: FeedConnection | null | undefined; number: string; view: JobView; record: JobRecord };

const FoundJob = ({ feed, number, view, record }: FoundProps) => {
    const leadRole = useContext(instanceView)?.leadRoleByJob[record.id];
    const now = new Date();
    const email = (record as EmailJobRecord).email;
    const lead = record.leadConversation;
    const activity = h(JobActivity, {
        feed,
        jobId: record.id,
        leadConversation: lead,
        controls: (conversationId, state, entries) =>
            h(
                Fragment,
                { key: conversationId },
                h(ConversationControls, {
                    number,
                    conversationId,
                    state,
                    steerCount: entries.filter((entry) => entry.kind === "intern.steer").length,
                    isBlockedLead: record.status === "blocked" && conversationId === lead,
                    isToDoLead: record.status === "to_do" && conversationId === lead,
                }),
                // The lead's settings and skills sit in the side column; an invoked agent's stay with its activity.
                conversationId === lead
                    ? null
                    : [
                          h(ConversationSettings, { conversationId, key: "settings" }),
                          h(ConversationSkills, { conversationId, feed, key: "skills" }),
                      ],
            ),
    });
    return h(
        "div",
        { class: "job-layout" },
        h(
            "div",
            { class: "job-main" },
            record.status === "done" && record.resolution !== undefined
                ? h(
                      ResolutionBox,
                      { resolution: record.resolution },
                      record.answer === undefined
                          ? null
                          : h(
                                "div",
                                { class: "job-resolution-answer" },
                                h(JobAnswer, {
                                    number,
                                    answer: record.answer,
                                    label: "Answer for the person who asked",
                                }),
                            ),
                  )
                : null,
            record.status === "blocked"
                ? h(
                      BlockedBox,
                      { record },
                      h(AnswerBox, {
                          number,
                          isBlocked: true,
                          ...(record.hold !== undefined && { hold: record.hold }),
                      }),
                  )
                : h(AnswerBox, { number, isBlocked: false }),
            h(JobText, { record, key: record.number }),
            h(JobEmail, { record: record as EmailJobRecord }),
            h(Tabs, {
                label: "Job record",
                className: "card job-tabs",
                tabs: [
                    { id: "activity", title: "Activity", panel: activity },
                    {
                        id: "worklog",
                        title: "Worklog",
                        panel: h(Entries, {
                            name: "worklog",
                            empty: "No worklog entries yet.",
                            items: view.worklog.map((entry, index) =>
                                h(EntryItem, { entry, text: entry.text, now, key: index }),
                            ),
                        }),
                    },
                    {
                        id: "history",
                        title: "History",
                        panel: h(Entries, {
                            name: "history",
                            empty: "No history yet.",
                            items: view.history.map((entry, index) =>
                                h(EntryItem, { entry, text: historyText(entry), now, key: index }),
                            ),
                        }),
                    },
                ],
            }),
        ),
        h(
            "aside",
            { class: "job-side job-actions", "aria-label": "Job details" },
            h(JobDetails, {
                record,
                leadRole,
                now,
                ...(email !== undefined && {
                    email: {
                        account: email.account,
                        requestMark: (record as EmailJobRecord).requestMark,
                        category: (record as EmailJobRecord).mailCategory ?? undefined,
                    },
                }),
            }),
            record.status === "done" ? null : h(Finish, { record }),
            h(Related, { record }),
            lead === undefined ? null : h(LeadSkills, { conversationId: lead, role: leadRole, feed, key: lead }),
            lead === undefined
                ? null
                : h(ConversationSettings, {
                      conversationId: lead,
                      title: "Lead conversation settings",
                      className: "side-card job-lead-settings",
                      key: `settings-${lead}`,
                  }),
        ),
    );
};

/** The Job page's record: the job's fields, worklog and history, kept current by the instance feed. */
export const JobPage = ({ feed, number }: { feed: FeedConnection | null | undefined; number: string }) => {
    const [view, setView] = useState<JobView>(EMPTY_VIEW);

    useEffect(() => {
        // `undefined` means the tab is still connecting: asking the worker for deltas comes before the read.
        if (feed === undefined) return;
        const controller = createJobController(number, setView);
        mountedJob = controller;
        if (feed !== null) attachFeed(feed);
        void controller.reload();
        return () => {
            if (mountedJob === controller) mountedJob = undefined;
        };
    }, [feed, number]);

    const record = view.phase === "found" ? view.record : undefined;
    return h(
        "div",
        { class: "job" },
        view.phase === "missing" ? h("h2", { class: "page-heading" }, "Job") : h(JobHeader, { number, record }),
        view.failure !== undefined ? h("div", { class: "error", role: "alert" }, view.failure) : null,
        view.phase === "missing" ? h(Missing, { number }) : null,
        record !== undefined ? h(FoundJob, { feed, number, view, record }) : null,
    );
};

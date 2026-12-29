/**
 * The Board page (S-006 REQ-002, REQ-025). A tab asks the worker for job deltas first, then reads `jobs.list` per
 * status, and applies the deltas that came in meanwhile, so a read can't hide a change. Above the columns, a tile per
 * status gives its count; beside them, the overview's recent changes and next schedule fires. A search narrows the jobs
 * shown by short number, title or lead's role, among the jobs the page holds. The Done column groups its jobs by the
 * day of their last change and shows today's first; its switch reaches the others.
 */
import { h } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { ClientError, UnreachableError } from "../client/client.ts";
import { type Counts, NextFires, RecentChanges, useJobChanges } from "../components/overview.ts";
import { Dot, instanceView } from "../components/shell.ts";
import { type FeedConnection, pageClient } from "../feed_connection.ts";
import {
    addDoneJobs,
    applyJobDelta,
    type BoardCard,
    type BoardJob,
    type BoardState,
    type BoardStatus,
    blockedText,
    boardColumns,
    type DoneRange,
    doneGroups,
    type JobDelta,
    matchesSearch,
} from "../model/board.ts";
import { timeText } from "../model/time_text.ts";

const LABELS: Record<BoardStatus, string> = {
    to_do: "To do",
    in_progress: "In progress",
    blocked: "Blocked",
    done: "Done",
};
const DOTS: Record<BoardStatus, "idle" | "running" | "blocked" | "clear"> = {
    to_do: "idle",
    in_progress: "running",
    blocked: "blocked",
    done: "clear",
};
const EMPTY_TEXTS: Record<BoardStatus, string> = {
    to_do: "Nothing waiting to start",
    in_progress: "No job is being worked on",
    blocked: "Nothing needs you",
    done: "No job is done yet",
};
const RANGES: readonly [DoneRange, string][] = [
    ["today", "Today"],
    ["week", "7 days"],
    ["all", "All"],
];
const RESOLUTION_WORDS = { completed: "Completed", cancelled: "Cancelled" } as const;
const FIRST_FIRES = 3;
const DONE_PAGE_SIZE = 50;
const OPEN_PAGE_SIZE = 500;
const JOB_DELTA_TYPES: readonly string[] = [
    "job_created",
    "job_changed",
    "job_status_changed",
    "job_done",
    "job_related_changed",
];

type JobsPage = { jobs: BoardJob[]; cursor?: string };
type BoardView = { columns: BoardState; doneCursor?: string; isLoaded: boolean; failure?: string };
type BoardReading = { jobs: BoardJob[]; doneCursor?: string };

const EMPTY_VIEW: BoardView = { columns: boardColumns([]), isLoaded: false };

/** A job as `jobs.list` and the feed's `job_created` delta send it: the lead's role is looked up by its `id`. */
type ListedJob = BoardJob & { id?: string; resolution?: { kind: BoardJob["resolutionKind"] } };

const toBoardJob = (job: ListedJob): ListedJob => ({
    ...(job.id !== undefined && { id: job.id }),
    number: job.number,
    title: job.title,
    status: job.status,
    ...(job.description !== undefined && { description: job.description }),
    ...(job.definitionOfDone !== undefined && { definitionOfDone: job.definitionOfDone }),
    ...(job.blockedReason !== undefined && { blockedReason: job.blockedReason }),
    ...(job.updatedAt !== undefined && { updatedAt: job.updatedAt }),
    ...(job.resolution?.kind !== undefined && { resolutionKind: job.resolution.kind }),
});

const listJobs = async (status: BoardStatus, limit: number, cursor?: string): Promise<JobsPage> => {
    const page = (await pageClient().invoke("jobs.list", {
        status,
        limit,
        ...(cursor !== undefined && { cursor }),
    })) as JobsPage;
    return { jobs: page.jobs.map(toBoardJob), ...(page.cursor !== undefined && { cursor: page.cursor }) };
};

const allJobs = async (status: BoardStatus): Promise<BoardJob[]> => {
    const jobs: BoardJob[] = [];
    let cursor: string | undefined;
    do {
        const page = await listJobs(status, OPEN_PAGE_SIZE, cursor);
        jobs.push(...page.jobs);
        cursor = page.cursor;
    } while (cursor !== undefined);
    return jobs;
};

/** Every page of To do, In progress and Blocked, and the first page of Done. */
const readBoard = async (): Promise<BoardReading> => {
    const [toDo, inProgress, blocked, done] = await Promise.all([
        allJobs("to_do"),
        allJobs("in_progress"),
        allJobs("blocked"),
        listJobs("done", DONE_PAGE_SIZE),
    ]);
    return {
        jobs: [...toDo, ...inProgress, ...blocked, ...done.jobs],
        ...(done.cursor !== undefined && { doneCursor: done.cursor }),
    };
};

/** A refusal or failure worth telling the team member; a service that can't be reached shows the banner instead. */
const failureText = (error: unknown): string | undefined => {
    if (error instanceof UnreachableError || (error instanceof ClientError && error.code === "unavailable")) {
        return undefined;
    }
    return error instanceof Error ? error.message : String(error);
};

type BoardController = {
    /** Reads the board; deltas that arrive during the read are applied to its result. */
    reload(): Promise<void>;
    onDelta(delta: JobDelta): void;
    loadMoreDone(): Promise<void>;
};

const createBoardController = (publish: (view: BoardView) => void): BoardController => {
    let view = EMPTY_VIEW;
    let generation = 0;
    let buffered: JobDelta[] | undefined;
    let isLoadingMore = false;
    const show = (next: BoardView) => {
        view = next;
        publish(view);
    };
    return {
        async reload() {
            const mine = ++generation;
            buffered = [];
            try {
                const reading = await readBoard();
                if (mine !== generation) return;
                const at = new Date().toISOString();
                const columns = (buffered ?? []).reduce(
                    (held, delta) => applyJobDelta(held, delta, at),
                    boardColumns(reading.jobs),
                );
                buffered = undefined;
                show({
                    columns,
                    isLoaded: true,
                    ...(reading.doneCursor !== undefined && { doneCursor: reading.doneCursor }),
                });
            } catch (error) {
                if (mine !== generation) return;
                buffered = undefined;
                const { failure: _cleared, ...rest } = view;
                const text = failureText(error);
                show({ ...rest, ...(text !== undefined && { failure: text }) });
            }
        },
        onDelta(delta) {
            if (buffered !== undefined) {
                buffered.push(delta);
            } else if (view.isLoaded) {
                show({ ...view, columns: applyJobDelta(view.columns, delta, new Date().toISOString()) });
            }
        },
        async loadMoreDone() {
            if (view.doneCursor === undefined || isLoadingMore) return;
            isLoadingMore = true;
            try {
                const page = await listJobs("done", DONE_PAGE_SIZE, view.doneCursor);
                const { doneCursor: _used, ...rest } = view;
                show({
                    ...rest,
                    columns: addDoneJobs(view.columns, page.jobs),
                    ...(page.cursor !== undefined && { doneCursor: page.cursor }),
                });
            } catch (error) {
                const text = failureText(error);
                if (text !== undefined) show({ ...view, failure: text });
            } finally {
                isLoadingMore = false;
            }
        },
    };
};

const isJobDelta = (delta: unknown): delta is JobDelta =>
    typeof delta === "object" &&
    delta !== null &&
    JOB_DELTA_TYPES.includes((delta as { type?: unknown }).type as string);

// A feed connection has no way to remove a listener, so it gets one pair of listeners that speak to the mounted page.
let mountedBoard: BoardController | undefined;
const attachedFeeds = new WeakSet<FeedConnection>();

const attachFeed = (feed: FeedConnection) => {
    if (attachedFeeds.has(feed)) return;
    attachedFeeds.add(feed);
    feed.onEvent((event) => {
        if (event.type === "instance-delta" && isJobDelta(event.delta)) mountedBoard?.onDelta(event.delta);
    });
    feed.onInstanceSnapshot(() => void mountedBoard?.reload());
};

let cachedDay = "";
const cachedTexts = new Map<string, string>();

/**
 * `timeText` builds date formatters on each call, which adds up over hundreds of cards and a render on every view
 * change. A time's text only changes with the day, so each is formatted once per day.
 */
const lastChangeText = (at: string): string => {
    const now = new Date();
    const day = now.toDateString();
    if (day !== cachedDay) {
        cachedDay = day;
        cachedTexts.clear();
    }
    let text = cachedTexts.get(at);
    if (text === undefined) {
        text = timeText(at, now);
        cachedTexts.set(at, text);
    }
    return text;
};

const columnId = (status: BoardStatus) => `board-column-${status}`;

/** The role of the job's lead, as a chip; a screen reader hears it as the lead. */
const LeadChip = ({ role }: { role: string }) =>
    h(
        "span",
        { class: "chip board-lead" },
        h("span", { class: "visually-hidden" }, "Lead: "),
        h("span", { "data-verbatim": "" }, role),
    );

const JobCard = ({ job, leadRole }: { job: BoardCard; leadRole: string | undefined }) => {
    const isBlocked = job.status === "blocked";
    return h(
        "li",
        { class: isBlocked ? "card card-blocked board-card" : "card board-card" },
        h(
            "a",
            { class: "board-card-title", href: `#/jobs/${job.number}` },
            h("strong", { class: "board-card-number" }, job.number),
            " ",
            job.title,
        ),
        h(
            "p",
            { class: "board-card-meta" },
            leadRole !== undefined ? h(LeadChip, { role: leadRole }) : null,
            job.lastChange !== "" ? h("span", null, `changed ${lastChangeText(job.lastChange)}`) : null,
        ),
        job.descriptionStart !== "" ? h("p", { class: "board-card-description" }, job.descriptionStart) : null,
        isBlocked
            ? h(
                  "div",
                  { class: "board-card-blocked" },
                  h("span", { class: "badge badge-blocked" }, "Blocked"),
                  h("p", { class: "reason" }, blockedText(job)),
              )
            : null,
    );
};

/** A Done job as one row: its number and title, how and when it ended, and its lead. */
const DoneRow = ({ job, leadRole }: { job: BoardCard; leadRole: string | undefined }) => {
    const how = job.resolutionKind === undefined ? "Done" : RESOLUTION_WORDS[job.resolutionKind];
    return h(
        "li",
        { class: "board-card board-done-row" },
        h(
            "a",
            { class: "board-card-title", href: `#/jobs/${job.number}` },
            h("strong", { class: "board-card-number" }, job.number),
            " ",
            job.title,
        ),
        h(
            "span",
            { class: "board-done-how" },
            job.lastChange !== "" ? `${how} ${lastChangeText(job.lastChange)}` : how,
            leadRole !== undefined ? [" · ", h("span", { "data-verbatim": "", key: "lead" }, leadRole)] : null,
        ),
    );
};

const leadRoleOf = (job: BoardCard, leadRoleByJob: Readonly<Record<string, string>>): string | undefined => {
    const { id } = job as ListedJob;
    return id === undefined ? undefined : leadRoleByJob[id];
};

/** A column's heading: its dot, its name and how many jobs it shows. */
const ColumnHead = ({ status, count }: { status: BoardStatus; count: number | undefined }) =>
    h(
        "div",
        { class: "board-column-head" },
        h(Dot, { tone: DOTS[status] }),
        h("h3", { id: `${columnId(status)}-heading`, tabIndex: -1 }, LABELS[status]),
        count === undefined ? null : h("span", { class: "board-column-count" }, String(count)),
    );

const Placeholder = ({ status }: { status: BoardStatus }) => h("p", { class: "board-empty" }, EMPTY_TEXTS[status]);

type ColumnProps = {
    status: BoardStatus;
    jobs: BoardCard[];
    leadRoleByJob: Readonly<Record<string, string>>;
};

const Column = ({ status, jobs, leadRoleByJob }: ColumnProps) =>
    h(
        "section",
        {
            class: "board-column",
            "data-status": status,
            id: columnId(status),
            "aria-labelledby": `${columnId(status)}-heading`,
        },
        h(ColumnHead, { status, count: jobs.length }),
        jobs.length === 0 ? h(Placeholder, { status }) : null,
        h(
            "ul",
            { class: "board-cards" },
            ...jobs.map((job) => h(JobCard, { job, leadRole: leadRoleOf(job, leadRoleByJob), key: job.number })),
        ),
    );

type DoneColumnProps = {
    jobs: BoardCard[];
    total: number | undefined;
    leadRoleByJob: Readonly<Record<string, string>>;
    range: DoneRange;
    onRange: (range: DoneRange) => void;
    isSearching: boolean;
    hasMore: boolean;
    onMore: () => void;
};

/**
 * The Done column: a switch between today, the last seven days and every Done job, then the jobs grouped by the day of
 * their last change. A search looks through every Done job the page holds, whatever the switch says.
 */
const DoneColumn = ({ jobs, total, leadRoleByJob, range, onRange, isSearching, hasMore, onMore }: DoneColumnProps) => {
    const groups = doneGroups(jobs, isSearching ? "all" : range, new Date());
    return h(
        "section",
        {
            class: "board-column board-column-done",
            "data-status": "done",
            id: columnId("done"),
            "aria-labelledby": `${columnId("done")}-heading`,
        },
        h(ColumnHead, { status: "done", count: isSearching ? jobs.length : total }),
        h(
            "div",
            { class: "board-range", role: "group", "aria-label": "Done jobs to show" },
            ...RANGES.map(([value, label]) =>
                h(
                    "button",
                    {
                        type: "button",
                        key: value,
                        "aria-pressed": range === value ? "true" : "false",
                        onClick: () => onRange(value),
                    },
                    label,
                ),
            ),
        ),
        groups.length === 0 ? h("p", { class: "board-empty" }, doneEmptyText(range, jobs.length, isSearching)) : null,
        ...groups.map((group) =>
            h(
                "div",
                { class: "board-done-group", key: group.label },
                h("h4", null, group.label),
                h(
                    "ul",
                    { class: "board-done-list" },
                    ...group.jobs.map((job) =>
                        h(DoneRow, { job, leadRole: leadRoleOf(job, leadRoleByJob), key: job.number }),
                    ),
                ),
            ),
        ),
        hasMore && range === "all" && !isSearching
            ? h("button", { type: "button", class: "button button-secondary board-more", onClick: onMore }, "Load more")
            : null,
    );
};

const doneEmptyText = (range: DoneRange, held: number, isSearching: boolean): string => {
    if (isSearching || held === 0) return EMPTY_TEXTS.done;
    if (range === "today") return "No job finished today";
    if (range === "week") return "No job finished in the last 7 days";
    return EMPTY_TEXTS.done;
};

/** A tile per status with its count from `jobs.counts`; each tile moves to its column. */
const StatusTiles = ({ counts }: { counts: Counts }) =>
    h(
        "ul",
        { class: "board-tiles", "aria-label": "Jobs by status" },
        ...(Object.keys(LABELS) as BoardStatus[]).map((status) =>
            h(
                "li",
                { key: status, "data-status": status },
                h(
                    "a",
                    {
                        class: "board-tile",
                        href: "#/",
                        onClick: (event: Event) => {
                            event.preventDefault();
                            document.getElementById(columnId(status))?.scrollIntoView({ block: "start" });
                            document.getElementById(`${columnId(status)}-heading`)?.focus({ preventScroll: true });
                        },
                    },
                    h(Dot, { tone: DOTS[status] }),
                    h("span", { class: "board-tile-label" }, LABELS[status]),
                    h("strong", { class: "board-tile-count" }, String(counts[status] ?? 0)),
                ),
            ),
        ),
    );

/** The Board: tiles of counts, four columns of jobs kept current by the instance feed, and the overview beside them. */
export const BoardPage = ({ feed }: { feed: FeedConnection | null | undefined }) => {
    const [view, setView] = useState<BoardView>(EMPTY_VIEW);
    const [typed, setTyped] = useState("");
    const [range, setRange] = useState<DoneRange>("today");
    const controller = useRef<BoardController>(undefined);
    controller.current ??= createBoardController(setView);
    const board = controller.current;
    const leadRoleByJob = useContext(instanceView)?.leadRoleByJob ?? {};
    const [changes, onMoreChanges] = useJobChanges(feed);

    useEffect(() => {
        // `undefined` means the tab is still connecting: asking the worker for deltas comes before the read.
        if (feed === undefined) return;
        mountedBoard = board;
        if (feed !== null) attachFeed(feed);
        void board.reload();
        return () => {
            if (mountedBoard === board) mountedBoard = undefined;
        };
    }, [feed, board]);

    const isEmpty = view.isLoaded && view.columns.every((column) => column.jobs.length === 0);
    const isSearching = typed.trim() !== "";
    const shown = (column: (typeof view.columns)[number]) =>
        isSearching
            ? column.jobs.filter((job) => matchesSearch(job, leadRoleOf(job, leadRoleByJob), typed))
            : column.jobs;
    return h(
        "div",
        { class: "board" },
        h(
            "div",
            { class: "board-head" },
            h("h2", { class: "page-heading" }, "Board"),
            h(
                "label",
                { class: "board-find" },
                "Find a job",
                h("input", {
                    type: "search",
                    placeholder: "Number, title, lead or category",
                    value: typed,
                    onInput: (event: Event) => setTyped((event.target as HTMLInputElement).value),
                }),
            ),
        ),
        view.failure !== undefined ? h("div", { class: "error", role: "alert" }, view.failure) : null,
        changes.isLoaded ? h(StatusTiles, { counts: changes.counts }) : null,
        isEmpty
            ? h("p", null, "No jobs yet. ", h("a", { href: "#/desk" }, "Ask the Front desk"), " to start one.")
            : null,
        h(
            "div",
            { class: "board-body" },
            h(
                "div",
                { class: "board-columns" },
                ...view.columns.map((column) =>
                    column.status === "done"
                        ? h(DoneColumn, {
                              key: column.status,
                              jobs: shown(column),
                              total: changes.isLoaded ? (changes.counts.done ?? 0) : undefined,
                              leadRoleByJob,
                              range,
                              onRange: setRange,
                              isSearching,
                              hasMore: view.doneCursor !== undefined,
                              onMore: () => void board.loadMoreDone(),
                          })
                        : h(Column, { key: column.status, status: column.status, jobs: shown(column), leadRoleByJob }),
                ),
            ),
            h(
                "aside",
                { class: "board-side", "aria-label": "Overview" },
                h(RecentChanges, { view: changes, onMore: onMoreChanges }),
                h(NextFires, { feed, first: FIRST_FIRES }),
            ),
        ),
    );
};

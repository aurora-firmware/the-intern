/**
 * The Board's decision logic (S-006 REQ-002): which column a job sits in, how an instance feed delta moves or changes
 * a card, how older Done jobs join the column, which jobs a search finds, and how the Done jobs group by day. It imports
 * nothing, so Node tests it without a DOM.
 */

export type BoardStatus = "to_do" | "in_progress" | "blocked" | "done";

/** The part of a job the Board holds. */
export type BoardJob = {
    number: string;
    title: string;
    status: BoardStatus;
    description?: string;
    definitionOfDone?: string;
    blockedReason?: string;
    /** When `jobs.list` last saw the job change. */
    updatedAt?: string;
    /** The mail category the lead recorded on a job that came by email; `null` once the lead cleared it. */
    mailCategory?: string | null;
    /** How a Done job ended, when the Board has read it. */
    resolutionKind?: BoardResolution["kind"];
};

/** A job as a card shows it: with its last change and the start of its description. */
export type BoardCard = BoardJob & { lastChange: string; descriptionStart: string };

export type BoardColumn = { status: BoardStatus; jobs: BoardCard[] };

/** The four columns, in the order the Board shows them. */
export type BoardState = BoardColumn[];

/** How a job ended, as the feed's `job_done` delta carries it. */
export type BoardResolution = { kind: "completed" | "cancelled"; justification: string };

/** The job deltas of the instance feed. Declared here so the Board imports no daemon type. */
export type JobDelta =
    | { type: "job_created"; job: BoardJob }
    | {
          type: "job_changed";
          number: string;
          fields: Partial<
              Pick<BoardJob, "title" | "description" | "definitionOfDone" | "blockedReason" | "mailCategory">
          >;
      }
    | { type: "job_status_changed"; number: string; old: BoardStatus; new: BoardStatus; blockedReason?: string }
    | { type: "job_done"; number: string; resolution: BoardResolution }
    | { type: "job_related_changed"; numbers: [string, string] };

/** The deltas the Board applies: the job deltas, and a worklog entry, which leaves the cards as they are. */
export type BoardDelta = JobDelta | { type: "job_worklog_added"; number: string };

const COLUMN_ORDER: readonly BoardStatus[] = ["to_do", "in_progress", "blocked", "done"];

const BLOCKED_TEXT_LIMIT = 120;

const DESCRIPTION_START_LIMIT = 120;

/** The first line of a description, cut to about 120 characters. */
const descriptionStartOf = (description: string | undefined): string =>
    (description ?? "").split("\n", 1)[0]?.slice(0, DESCRIPTION_START_LIMIT) ?? "";

/** A card for a job; a job without a stored time takes `fallbackTime`. */
const toCard = (job: BoardJob, fallbackTime: string): BoardCard => ({
    ...job,
    lastChange: job.updatedAt ?? fallbackTime,
    descriptionStart: descriptionStartOf(job.description),
});

/** Sorts jobs into the four columns, keeping the order they came in. */
export const boardColumns = (jobs: readonly BoardJob[]): BoardState => {
    const cards = jobs.map((entry) => toCard(entry, ""));
    return COLUMN_ORDER.map((status) => ({ status, jobs: cards.filter((entry) => entry.status === status) }));
};

const findJob = (state: BoardState, number: string): BoardCard | undefined =>
    state.flatMap((column) => column.jobs).find((entry) => entry.number === number);

const withoutJob = (state: BoardState, number: string): BoardState =>
    state.map((column) => ({ status: column.status, jobs: column.jobs.filter((entry) => entry.number !== number) }));

/** Puts a job in the column of its status: the front of Done, the end of any other. */
const placeJob = (state: BoardState, placed: BoardCard): BoardState =>
    state.map((column) => {
        if (column.status !== placed.status) {
            return column;
        }
        return {
            status: column.status,
            jobs: placed.status === "done" ? [placed, ...column.jobs] : [...column.jobs, placed],
        };
    });

const moveJob = (state: BoardState, number: string, change: Partial<BoardCard>): BoardState => {
    const held = findJob(state, number);
    if (held === undefined) {
        return state;
    }
    const { blockedReason: _dropped, ...rest } = held;
    return placeJob(withoutJob(state, number), { ...rest, ...change });
};

const changeJob = (state: BoardState, number: string, change: Partial<BoardCard>): BoardState =>
    state.map((column) => ({
        status: column.status,
        jobs: column.jobs.map((entry) => (entry.number === number ? { ...entry, ...change } : entry)),
    }));

/**
 * Applies one instance feed delta at the time `at`, which the caller reads: a delta carries no time, so the card's last
 * change becomes `at` until the next read. A job the board doesn't hold is ignored.
 */
export const applyJobDelta = (state: BoardState, delta: BoardDelta, at: string): BoardState => {
    switch (delta.type) {
        case "job_created":
            return findJob(state, delta.job.number) === undefined ? placeJob(state, toCard(delta.job, at)) : state;
        case "job_changed": {
            const start =
                delta.fields.description === undefined
                    ? {}
                    : { descriptionStart: descriptionStartOf(delta.fields.description) };
            return changeJob(state, delta.number, { ...delta.fields, ...start, lastChange: at });
        }
        case "job_status_changed": {
            const reason =
                delta.new === "blocked" && delta.blockedReason !== undefined
                    ? { blockedReason: delta.blockedReason }
                    : {};
            return moveJob(state, delta.number, { status: delta.new, ...reason, lastChange: at });
        }
        case "job_done":
            return moveJob(state, delta.number, {
                status: "done",
                resolutionKind: delta.resolution.kind,
                lastChange: at,
            });
        case "job_related_changed":
            return delta.numbers.reduce((next, number) => changeJob(next, number, { lastChange: at }), state);
        case "job_worklog_added":
            return state;
    }
};

/** Adds older Done jobs after the ones held, each short number once. */
export const addDoneJobs = (state: BoardState, older: readonly BoardJob[]): BoardState =>
    state.map((column) => {
        if (column.status !== "done") {
            return column;
        }
        const held = new Set(column.jobs.map((entry) => entry.number));
        const added: BoardCard[] = [];
        for (const entry of older) {
            if (!held.has(entry.number)) {
                held.add(entry.number);
                added.push(toCard({ ...entry, status: "done" }, ""));
            }
        }
        return { status: column.status, jobs: [...column.jobs, ...added] };
    });

/** The Blocked reason, or the start of it when it is long. */
export const blockedText = (blocked: BoardJob): string => {
    const reason = blocked.blockedReason ?? "";
    return reason.length <= BLOCKED_TEXT_LIMIT ? reason : `${reason.slice(0, BLOCKED_TEXT_LIMIT)}…`;
};

/**
 * Whether a job matches what the team member typed to find it: its short number, its title, its lead's role or its
 * mail category contains the text, ignoring case and the spaces around it. Empty text matches every job.
 */
export const matchesSearch = (job: BoardJob, leadRole: string | undefined, typed: string): boolean => {
    const wanted = typed.trim().toLowerCase();
    if (wanted === "") return true;
    return [job.number, job.title, leadRole ?? "", job.mailCategory ?? ""].some((text) =>
        text.toLowerCase().includes(wanted),
    );
};

/** Which Done jobs the Done column shows: those changed today, in the last seven days, or all it holds. */
export type DoneRange = "today" | "week" | "all";

export type DoneGroupLabel = "Today" | "Yesterday" | "Earlier this week" | "Older";

export type DoneGroup = { label: DoneGroupLabel; jobs: BoardCard[] };

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_DAYS = 7;

/** The number of local calendar days from `at` to `now`; a time that can't be read counts as long ago. */
const daysAgo = (at: string, now: Date): number => {
    const time = Date.parse(at);
    if (Number.isNaN(time)) return Number.POSITIVE_INFINITY;
    const then = new Date(time);
    const dayOf = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
    return Math.round((dayOf(now) - dayOf(then)) / DAY_MS);
};

const groupOf = (days: number): DoneGroupLabel => {
    if (days <= 0) return "Today";
    if (days === 1) return "Yesterday";
    if (days < WEEK_DAYS) return "Earlier this week";
    return "Older";
};

const GROUP_ORDER: readonly DoneGroupLabel[] = ["Today", "Yesterday", "Earlier this week", "Older"];

/**
 * The Done jobs the range shows, grouped by the local day of their last change, each group in the order the column
 * holds them. Groups with no job are left out.
 */
export const doneGroups = (jobs: readonly BoardCard[], range: DoneRange, now: Date): DoneGroup[] => {
    const grouped = new Map<DoneGroupLabel, BoardCard[]>();
    for (const job of jobs) {
        const days = daysAgo(job.lastChange, now);
        if (range === "today" && days > 0) continue;
        if (range === "week" && days >= WEEK_DAYS) continue;
        const label = groupOf(days);
        const held = grouped.get(label);
        if (held === undefined) grouped.set(label, [job]);
        else held.push(job);
    }
    return GROUP_ORDER.flatMap((label) => {
        const held = grouped.get(label);
        return held === undefined ? [] : [{ label, jobs: held }];
    });
};

/**
 * The overview on the Board (S-006 REQ-025): the count of jobs in each status, the most recent job changes with a link
 * to each job, and the next schedule fires with a link to the Schedules page. It reads on opening and on each instance
 * snapshot, and again, at most once a second, after the deltas `overviewReadsAfter` names; `schedules.list` is also
 * read again when the soonest due time shown has passed.
 */
import { h } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { type FeedConnection, pageClient } from "../feed_connection.ts";
import {
    appendChanges,
    type JobChangeView,
    type NextFire,
    nextFires,
    overviewReadsAfter,
    soonestFirePassed,
} from "../model/overview.ts";
import type { ScheduleDelta } from "../model/schedules.ts";
import { throttled } from "../model/throttle.ts";
import { timeText } from "../model/time_text.ts";

const FIRST_CHANGES = 5;
const FIRST_FIRES = 3;
const MORE_FIRES = 10;
const READ_INTERVAL_MS = 1000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const STATUSES = [
    ["to_do", "To do"],
    ["in_progress", "In progress"],
    ["blocked", "Blocked"],
    ["done", "Done"],
] as const;
const KIND_WORDS: Readonly<Record<string, string>> = {
    created: "Created",
    blocked: "Blocked",
    answered: "Answered",
    completed: "Completed",
    cancelled: "Cancelled",
};

type Counts = Readonly<Record<string, number>>;
type ChangesPage = { changes: JobChangeView[]; cursor?: string };
type OverviewView = {
    counts: Counts;
    changes: JobChangeView[];
    cursor: string | undefined;
    hasMoreChangesLoaded: boolean;
    fires: NextFire[];
    isLoaded: boolean;
};

const EMPTY_VIEW: OverviewView = {
    counts: {},
    changes: [],
    cursor: undefined,
    hasMoreChangesLoaded: false,
    fires: [],
    isLoaded: false,
};

type Mounted = { onSnapshot(): void; onDelta(delta: ScheduleDelta): void };

// A feed connection has no way to remove a listener, so it gets one pair of listeners that speak to the mounted overview.
let mountedOverview: Mounted | undefined;
const attachedFeeds = new WeakSet<FeedConnection>();

const attachFeed = (feed: FeedConnection) => {
    if (attachedFeeds.has(feed)) return;
    attachedFeeds.add(feed);
    feed.onEvent((event) => {
        if (event.type === "instance-delta") mountedOverview?.onDelta(event.delta as ScheduleDelta);
    });
    feed.onInstanceSnapshot(() => mountedOverview?.onSnapshot());
};

/** Reads the overview and keeps it current. A failed read shows nothing new: the next delta or snapshot reads again. */
const useOverview = (feed: FeedConnection | null | undefined): [OverviewView, () => void] => {
    const [view, setView] = useState<OverviewView>(EMPTY_VIEW);
    const held = useRef<OverviewView>(EMPTY_VIEW);
    const loadMore = useRef<() => void>(() => undefined);
    const update = (change: (current: OverviewView) => OverviewView) => {
        held.current = change(held.current);
        setView(held.current);
    };

    useEffect(() => {
        // `undefined` means the tab is still connecting: asking the worker for deltas comes before the read.
        if (feed === undefined) return;
        let isClosed = false;
        let latestChangesRead = 0;
        let latestScheduleRead = 0;
        let isLoadingOlder = false;
        let passedTimer: unknown;

        const readChanges = async () => {
            const mine = ++latestChangesRead;
            try {
                const client = pageClient();
                const [counts, page] = await Promise.all([
                    client.invoke("jobs.counts") as Promise<Counts>,
                    client.invoke("jobs.changes.list", { limit: FIRST_CHANGES }) as Promise<ChangesPage>,
                ]);
                if (isClosed || mine !== latestChangesRead) return;
                update((current) => ({
                    ...current,
                    counts,
                    changes: current.hasMoreChangesLoaded ? appendChanges(page.changes, current.changes) : page.changes,
                    cursor: current.hasMoreChangesLoaded ? current.cursor : page.cursor,
                    isLoaded: true,
                }));
            } catch {
                // The next delta or snapshot reads again; the connection banner tells a lost connection.
            }
        };

        const armPassedTimer = (fires: NextFire[]) => {
            clearTimeout(passedTimer as ReturnType<typeof setTimeout>);
            const soonest = fires[0];
            if (soonest === undefined) return;
            const wait = Math.min(Date.parse(soonest.due) - Date.now() + 1, MAX_TIMER_MS);
            passedTimer = setTimeout(
                () => {
                    if (!isClosed && soonestFirePassed(held.current.fires, new Date())) readSchedulesLater();
                },
                Math.max(wait, 0),
            );
        };

        const readSchedules = async () => {
            const mine = ++latestScheduleRead;
            try {
                const { schedules } = (await pageClient().invoke("schedules.list")) as {
                    schedules: { name: string; nextDueTime?: string | null }[];
                };
                if (isClosed || mine !== latestScheduleRead) return;
                const fires = nextFires(schedules);
                update((current) => ({ ...current, fires }));
                armPassedTimer(fires);
            } catch {
                // As for the changes: the next trigger reads again.
            }
        };

        const readAll = () => {
            void readChanges();
            void readSchedules();
        };
        const readChangesLater = throttled(() => !isClosed && void readChanges(), READ_INTERVAL_MS);
        const readSchedulesLater = throttled(() => !isClosed && void readSchedules(), READ_INTERVAL_MS);

        loadMore.current = async () => {
            const { cursor } = held.current;
            if (cursor === undefined || isLoadingOlder) return;
            isLoadingOlder = true;
            try {
                const page = (await pageClient().invoke("jobs.changes.list", {
                    limit: FIRST_CHANGES,
                    cursor,
                })) as ChangesPage;
                if (isClosed) return;
                update((current) => ({
                    ...current,
                    changes: appendChanges(current.changes, page.changes),
                    cursor: page.cursor,
                    hasMoreChangesLoaded: true,
                }));
            } catch {
                // The button stays, so the team member can ask again.
            } finally {
                isLoadingOlder = false;
            }
        };

        const mounted: Mounted = {
            onSnapshot: readAll,
            onDelta(delta) {
                const reads = overviewReadsAfter(delta);
                if (reads.changes) readChangesLater();
                if (reads.schedules) readSchedulesLater();
            },
        };
        mountedOverview = mounted;
        if (feed !== null) attachFeed(feed);
        readAll();
        return () => {
            isClosed = true;
            clearTimeout(passedTimer as ReturnType<typeof setTimeout>);
            if (mountedOverview === mounted) mountedOverview = undefined;
        };
    }, [feed]);

    return [view, () => void loadMore.current()];
};

const StatusCounts = ({ counts }: { counts: Counts }) =>
    h(
        "ul",
        { class: "overview-counts", "aria-label": "Jobs by status" },
        ...STATUSES.map(([status, label]) => h("li", { key: status }, `${label}: ${counts[status] ?? 0}`)),
    );

const Change = ({ change, now }: { change: JobChangeView; now: Date }) =>
    h(
        "li",
        { class: "overview-change" },
        h("span", null, KIND_WORDS[change.kind] ?? change.kind),
        " ",
        h("span", null, timeText(change.at, now)),
        " ",
        h("a", { href: `#/jobs/${change.number}` }, `${change.number} ${change.title}`),
    );

const Fire = ({ fire, now }: { fire: NextFire; now: Date }) =>
    h(
        "li",
        { class: "overview-fire" },
        h("a", { href: "#/schedules" }, fire.entry),
        " ",
        h("span", null, timeText(fire.due, now)),
    );

/** The overview: counts, recent changes and next fires, kept current by the instance feed. */
export const Overview = ({ feed }: { feed: FeedConnection | null | undefined }) => {
    const [view, onMoreChanges] = useOverview(feed);
    const [shownFires, setShownFires] = useState(FIRST_FIRES);
    if (!view.isLoaded) return null;
    const now = new Date();
    return h(
        "div",
        { class: "overview" },
        h("section", null, h("h2", null, "Overview"), h(StatusCounts, { counts: view.counts })),
        h(
            "section",
            { "aria-label": "Recent changes" },
            h("h3", null, "Recent changes"),
            view.changes.length === 0 ? h("p", null, "No changes yet.") : null,
            h(
                "ul",
                { class: "overview-list" },
                ...view.changes.map((change) =>
                    h(Change, { change, now, key: `${change.at}|${change.kind}|${change.number}` }),
                ),
            ),
            view.cursor !== undefined
                ? h(
                      "button",
                      { type: "button", class: "button button-secondary", onClick: onMoreChanges },
                      "More changes",
                  )
                : null,
        ),
        h(
            "section",
            { "aria-label": "Next fires" },
            h("h3", null, "Next fires"),
            view.fires.length === 0 ? h("p", null, "No schedule fires are due.") : null,
            h(
                "ul",
                { class: "overview-list" },
                ...view.fires
                    .slice(0, shownFires)
                    .map((fire) => h(Fire, { fire, now, key: `${fire.entry}|${fire.due}` })),
            ),
            view.fires.length > shownFires
                ? h(
                      "button",
                      {
                          type: "button",
                          class: "button button-secondary",
                          onClick: () => setShownFires(shownFires + MORE_FIRES),
                      },
                      "More fires",
                  )
                : null,
        ),
    );
};

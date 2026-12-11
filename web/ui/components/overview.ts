/**
 * The overview of the work (S-006 REQ-025): the count of jobs in each status, the most recent job changes with a link
 * to each job, and the next schedule fires with a link to the Schedules page. The Board shows all three; the Front desk
 * shows the next fires (REQ-008). Each part reads on opening and on each instance snapshot, and again, at most once a
 * second, after the deltas `overviewReadsAfter` names; `schedules.list` is also read again when the soonest due time
 * shown has passed.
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
const MORE_FIRES = 10;
const READ_INTERVAL_MS = 1000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const KIND_WORDS: Readonly<Record<string, string>> = {
    created: "Created",
    blocked: "Blocked",
    answered: "Answered",
    completed: "Completed",
    cancelled: "Cancelled",
};

export type Counts = Readonly<Record<string, number>>;
type ChangesPage = { changes: JobChangeView[]; cursor?: string };

/** The counts and the recent changes, as `jobs.counts` and `jobs.changes.list` give them. */
export type ChangesView = {
    counts: Counts;
    changes: JobChangeView[];
    cursor: string | undefined;
    hasMoreChangesLoaded: boolean;
    isLoaded: boolean;
};

const EMPTY_CHANGES: ChangesView = {
    counts: {},
    changes: [],
    cursor: undefined,
    hasMoreChangesLoaded: false,
    isLoaded: false,
};

type Mounted = { onSnapshot(): void; onDelta(delta: ScheduleDelta): void };

// A feed connection has no way to remove a listener, so it gets one pair of listeners that speak to the mounted parts.
const mountedParts = new Set<Mounted>();
const attachedFeeds = new WeakSet<FeedConnection>();

const attachFeed = (feed: FeedConnection) => {
    if (attachedFeeds.has(feed)) return;
    attachedFeeds.add(feed);
    feed.onEvent((event) => {
        if (event.type !== "instance-delta") return;
        for (const part of mountedParts) part.onDelta(event.delta as ScheduleDelta);
    });
    feed.onInstanceSnapshot(() => {
        for (const part of mountedParts) part.onSnapshot();
    });
};

/** Keeps `part` told of the feed while the component is mounted, and reads once at the start. */
const mountPart = (feed: FeedConnection | null, part: Mounted): (() => void) => {
    mountedParts.add(part);
    if (feed !== null) attachFeed(feed);
    part.onSnapshot();
    return () => mountedParts.delete(part);
};

/**
 * Reads the counts and the recent changes and keeps them current. A failed read shows nothing new: the next delta or
 * snapshot reads again. The second value loads an older page of changes.
 */
export const useJobChanges = (feed: FeedConnection | null | undefined): [ChangesView, () => void] => {
    const [view, setView] = useState<ChangesView>(EMPTY_CHANGES);
    const held = useRef<ChangesView>(EMPTY_CHANGES);
    const loadMore = useRef<() => void>(() => undefined);
    const update = (change: (current: ChangesView) => ChangesView) => {
        held.current = change(held.current);
        setView(held.current);
    };

    useEffect(() => {
        // `undefined` means the tab is still connecting: asking the worker for deltas comes before the read.
        if (feed === undefined) return;
        let isClosed = false;
        let latestRead = 0;
        let isLoadingOlder = false;

        const readChanges = async () => {
            const mine = ++latestRead;
            try {
                const client = pageClient();
                const [counts, page] = await Promise.all([
                    client.invoke("jobs.counts") as Promise<Counts>,
                    client.invoke("jobs.changes.list", { limit: FIRST_CHANGES }) as Promise<ChangesPage>,
                ]);
                if (isClosed || mine !== latestRead) return;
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
        const readChangesLater = throttled(() => !isClosed && void readChanges(), READ_INTERVAL_MS);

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

        const unmount = mountPart(feed, {
            onSnapshot: () => void readChanges(),
            onDelta: (delta) => {
                if (overviewReadsAfter(delta).changes) readChangesLater();
            },
        });
        return () => {
            isClosed = true;
            unmount();
        };
    }, [feed]);

    return [view, () => void loadMore.current()];
};

/** Reads the next schedule fires and keeps them current; `undefined` until the first read has answered. */
export const useNextFires = (feed: FeedConnection | null | undefined): NextFire[] | undefined => {
    const [fires, setFires] = useState<NextFire[] | undefined>(undefined);
    const held = useRef<NextFire[]>([]);

    useEffect(() => {
        if (feed === undefined) return;
        let isClosed = false;
        let latestRead = 0;
        let passedTimer: unknown;

        const armPassedTimer = (shown: NextFire[]) => {
            clearTimeout(passedTimer as ReturnType<typeof setTimeout>);
            const soonest = shown[0];
            if (soonest === undefined) return;
            const wait = Math.min(Date.parse(soonest.due) - Date.now() + 1, MAX_TIMER_MS);
            passedTimer = setTimeout(
                () => {
                    if (!isClosed && soonestFirePassed(held.current, new Date())) readSchedulesLater();
                },
                Math.max(wait, 0),
            );
        };

        const readSchedules = async () => {
            const mine = ++latestRead;
            try {
                const { schedules } = (await pageClient().invoke("schedules.list")) as {
                    schedules: { name: string; nextDueTime?: string | null }[];
                };
                if (isClosed || mine !== latestRead) return;
                const next = nextFires(schedules);
                held.current = next;
                setFires(next);
                armPassedTimer(next);
            } catch {
                // As for the changes: the next trigger reads again.
            }
        };
        const readSchedulesLater = throttled(() => !isClosed && void readSchedules(), READ_INTERVAL_MS);

        const unmount = mountPart(feed, {
            onSnapshot: () => void readSchedules(),
            onDelta: (delta) => {
                if (overviewReadsAfter(delta).schedules) readSchedulesLater();
            },
        });
        return () => {
            isClosed = true;
            clearTimeout(passedTimer as ReturnType<typeof setTimeout>);
            unmount();
        };
    }, [feed]);

    return fires;
};

const Change = ({ change, now }: { change: JobChangeView; now: Date }) =>
    h(
        "li",
        { class: "overview-change" },
        h("span", { class: `overview-kind overview-kind-${change.kind}` }, KIND_WORDS[change.kind] ?? change.kind),
        " ",
        h("span", { class: "overview-when" }, timeText(change.at, now)),
        " ",
        h("a", { href: `#/jobs/${change.number}` }, `${change.number} ${change.title}`),
    );

/** The recent changes, newest first, as a side card, with More changes while older ones exist. */
export const RecentChanges = ({ view, onMore }: { view: ChangesView; onMore: () => void }) => {
    if (!view.isLoaded) return null;
    const now = new Date();
    return h(
        "section",
        { class: "side-card overview-changes", "aria-labelledby": "overview-changes-heading" },
        h("h3", { id: "overview-changes-heading" }, "Recent changes"),
        view.changes.length === 0 ? h("p", { class: "side-quiet" }, "No changes yet.") : null,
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
                  { type: "button", class: "button button-secondary side-more", onClick: onMore },
                  "More changes",
              )
            : null,
    );
};

const Fire = ({ fire, now }: { fire: NextFire; now: Date }) =>
    h(
        "li",
        { class: "overview-fire" },
        h("a", { href: "#/schedules" }, fire.entry),
        " ",
        h("span", { class: "overview-when" }, timeText(fire.due, now)),
    );

type NextFiresProps = {
    feed: FeedConnection | null | undefined;
    /** How many fires show before More fires. */
    first: number;
    /** Whether to end with a link to the Schedules page. */
    hasScheduleLink?: boolean;
};

/** The next schedule fires, soonest first, each linking to the Schedules page, as a side card. */
export const NextFires = ({ feed, first, hasScheduleLink = false }: NextFiresProps) => {
    const fires = useNextFires(feed);
    const [shown, setShown] = useState(first);
    if (fires === undefined) return null;
    const now = new Date();
    const hasMore = fires.length > shown;
    return h(
        "section",
        { class: "side-card overview-fires", "aria-labelledby": "overview-fires-heading" },
        h("h3", { id: "overview-fires-heading" }, "Next schedule fires"),
        fires.length === 0 ? h("p", { class: "side-quiet" }, "No schedule fires are due.") : null,
        h(
            "ul",
            { class: "overview-list overview-fire-list" },
            ...fires.slice(0, shown).map((fire) => h(Fire, { fire, now, key: `${fire.entry}|${fire.due}` })),
        ),
        hasMore || hasScheduleLink
            ? h(
                  "div",
                  { class: "side-links" },
                  hasMore
                      ? h(
                            "button",
                            {
                                type: "button",
                                class: "button button-secondary side-more",
                                onClick: () => setShown(shown + MORE_FIRES),
                            },
                            "More fires",
                        )
                      : null,
                  hasScheduleLink ? h("a", { href: "#/schedules" }, "All schedules") : null,
              )
            : null,
    );
};

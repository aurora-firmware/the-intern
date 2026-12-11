/**
 * The Schedules page (S-007 REQ-012): each schedule entry with its next due time, its recent scheduled runs linked to
 * their Job pages, and its skipped fires with the reason and any open run's link. A team member adds an entry from New
 * schedule, and changes, runs and removes entries here; the service owns the rules, and its refusal shows next to the
 * form or entry it concerns. The
 * entries are read again after a `shouldRereadSchedules` delta, on each new instance snapshot and when the connection
 * returns; a skipped fire joins its entry with `addSkip`. Roles, models and workspaces are native choices from
 * `roles.list`, `models.list` and `workspaces.list`.
 */
import { h } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { listen } from "../components/activity.ts";
import { useEditFocus } from "../components/edit_focus.ts";
import { RefusalMessage } from "../components/refusal.ts";
import { type Choices, CreateEntry, type Entry, EntryCard, RunLegend } from "../components/schedule_entries.ts";
import { type FeedConnection, pageClient } from "../feed_connection.ts";
import type { BoardStatus } from "../model/board.ts";
import {
    addSkip,
    addSkips,
    type ScheduleCard,
    type ScheduleDelta,
    type ScheduleHistoryItem,
    type SchedulesState,
    shouldRereadSchedules,
} from "../model/schedules.ts";

type RunsItem =
    | { kind: "run"; firedAt: string; job: { number: string; status: BoardStatus } }
    | { kind: "skip"; skip: ScheduleSkipText };
type ScheduleSkipText = { entry: string; dueTime: string; reason: string; openRun: string | null };
type Data = { entries: Entry[]; cards: SchedulesState; choices: Choices };
type Reload = () => Promise<void>;
type Apply = (delta: ScheduleDelta) => void;

const RECENT_RUNS = 10;
/** How often the time until each next due time is drawn again; the due times themselves come from the service. */
const CLOCK_TICK_MS = 60_000;

// A feed connection has no way to remove a listener, so it gets one that speaks to the mounted page.
let mountedReload: Reload | undefined;
let mountedApply: Apply | undefined;
const attachedFeeds = new WeakSet<FeedConnection>();

const attachFeed = (feed: FeedConnection) => {
    if (attachedFeeds.has(feed)) return;
    attachedFeeds.add(feed);
    feed.onInstanceSnapshot(() => void mountedReload?.());
    listen(feed, (event) => {
        if (event.type !== "instance-delta") return;
        const delta = event.delta as ScheduleDelta;
        if (shouldRereadSchedules(delta)) void mountedReload?.();
        mountedApply?.(delta);
    });
};

const historyItemOf = (item: RunsItem): ScheduleHistoryItem =>
    item.kind === "run"
        ? { kind: "run", firedAt: item.firedAt, jobNumber: item.job.number, status: item.job.status }
        : { kind: "skip", skip: item.skip };

const readData = async (): Promise<Data> => {
    const client = pageClient();
    const { schedules } = (await client.invoke("schedules.list")) as { schedules: Entry[] };
    const cards: ScheduleCard[] = await Promise.all(
        schedules.map(async ({ name }) => {
            const { items } = (await client.invoke("schedules.runs", { name, limit: RECENT_RUNS })) as {
                items: RunsItem[];
            };
            return { name, history: items.map(historyItemOf) };
        }),
    );
    const { roles } = (await client.invoke("roles.list")) as { roles: { name: string }[] };
    const models = (await client.invoke("models.list")) as Choices["models"];
    const { workspaces } = (await client.invoke("workspaces.list")) as { workspaces: { path: string }[] };
    const choices = {
        roles: roles.map((role) => role.name),
        models,
        workspaces: workspaces.map((workspace) => workspace.path),
    };
    return { entries: schedules, cards, choices };
};

/** The schedule entries, each with its next due time, recent scheduled runs and skipped fires. */
export const SchedulesPage = ({ feed }: { feed: FeedConnection | null | undefined }) => {
    const [data, setData] = useState<Data | undefined>(undefined);
    const [failure, setFailure] = useState<{ error: unknown } | undefined>(undefined);
    const [isAdding, setAdding] = useState(false);
    const [now, setNow] = useState(() => new Date());
    const container = useRef<HTMLDivElement>(null);
    useEditFocus(isAdding, container, ".schedule-create input", ".schedule-new");

    useEffect(() => {
        const tick = setInterval(() => setNow(new Date()), CLOCK_TICK_MS);
        return () => clearInterval(tick);
    }, []);

    useEffect(() => {
        // `undefined` means the tab is still connecting: the first read waits for the feed.
        if (feed === undefined) return;
        let isClosed = false;
        // A read can straddle a skip delta, and the delta does not trigger a reread: the skips seen since the read
        // began are put back on what it returns.
        const seenSkips: ScheduleDelta[] = [];
        // Reads overlap and finish in any order: only the one that started last may show what it read.
        let latestRead = 0;
        const reload: Reload = async () => {
            const thisRead = ++latestRead;
            const seenBefore = seenSkips.length;
            try {
                const read = await readData();
                if (isClosed || thisRead !== latestRead) return;
                setData({ ...read, cards: addSkips(read.cards, seenSkips.slice(seenBefore)) });
                setFailure(undefined);
            } catch (error) {
                if (!isClosed && thisRead === latestRead) setFailure({ error });
            }
        };
        const apply: Apply = (delta) => {
            if (delta.type === "schedule_fire_skipped") seenSkips.push(delta);
            setData((held) => (held === undefined ? held : { ...held, cards: addSkip(held.cards, delta) }));
        };
        mountedReload = reload;
        mountedApply = apply;
        if (feed !== null) attachFeed(feed);
        void reload();
        return () => {
            isClosed = true;
            if (mountedReload === reload) mountedReload = undefined;
            if (mountedApply === apply) mountedApply = undefined;
        };
    }, [feed]);

    const reload: Reload = async () => void (await mountedReload?.());
    return h(
        "div",
        { class: "schedules", ref: container },
        h(
            "div",
            { class: "schedules-toolbar" },
            h("p", { class: "caption schedules-intro" }, "Work that starts on its own, at set times."),
            data === undefined || isAdding
                ? null
                : h(
                      "button",
                      { type: "button", class: "button schedule-new", onClick: () => setAdding(true) },
                      "New schedule",
                  ),
        ),
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        data === undefined
            ? null
            : [
                  h(RunLegend, null),
                  isAdding ? h(CreateEntry, { choices: data.choices, reload, onClose: () => setAdding(false) }) : null,
                  ...data.entries.map((entry) =>
                      h(EntryCard, {
                          entry,
                          card: data.cards.find((card) => card.name === entry.name),
                          choices: data.choices,
                          reload,
                          now,
                          key: entry.name,
                      }),
                  ),
              ],
    );
};

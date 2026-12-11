/**
 * The Usage report (S-006 REQ-027): one row for each conversation that holds usage, named by what it belongs to, with
 * its figures and, when opened, its usage by model and by tool. `usage.list` is read on opening and on each new
 * instance snapshot and after a `run_finished` delta (at most once a second), and again with 20 more rows each time
 * "Show more" is pressed. A conversation's facts (`conversations.get`) and its job's short number (`jobs.get`) are
 * read once for each conversation and job, and kept while the page is open, since neither changes.
 */
import { type ComponentChild, h } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { listen } from "../components/activity.ts";
import { RefusalMessage } from "../components/refusal.ts";
import { type FeedConnection, pageClient } from "../feed_connection.ts";
import { costText, tokenText } from "../model/number_text.ts";
import { throttled } from "../model/throttle.ts";
import { type ConversationFacts, conversationName, rowTotals, type UsageFigures } from "../model/usage.ts";

const ROW_STEP = 20;
const REFRESH_INTERVAL_MS = 1000;

type Usage = { models: Record<string, UsageFigures>; tools: Record<string, UsageFigures> };
type UsageRow = Usage & { conversationId: string };
type Listing = {
    id: string;
    isFrontDesk: boolean;
    jobId: string | null;
    isLead: boolean;
    seat: { role: string } | null;
};

// A feed connection has no way to remove a listener, so it gets one that speaks to the mounted page.
let mountedRead: (() => void) | undefined;
let mountedRunFinished: (() => void) | undefined;
const attachedFeeds = new WeakSet<FeedConnection>();

const attachFeed = (feed: FeedConnection) => {
    if (attachedFeeds.has(feed)) return;
    attachedFeeds.add(feed);
    feed.onInstanceSnapshot(() => mountedRead?.());
    listen(feed, (event) => {
        if (event.type === "instance-delta" && (event.delta as { type?: string }).type === "run_finished") {
            mountedRunFinished?.();
        }
    });
};

const factsOf = (listing: Listing): ConversationFacts => ({
    id: listing.id,
    isFrontDesk: listing.isFrontDesk,
    jobId: listing.jobId,
    isLead: listing.isLead,
    role: listing.seat?.role ?? null,
});

const unreadFacts = (id: string): ConversationFacts => ({
    id,
    isFrontDesk: false,
    jobId: null,
    isLead: false,
    role: null,
});

const figuresRows = (kind: "model" | "tool", bucket: Record<string, UsageFigures>) =>
    Object.entries(bucket).map(([name, figures]) =>
        h(
            "tr",
            { key: `${kind} ${name}` },
            h("td", null, kind),
            h("td", null, name),
            h("td", { class: "status-number" }, tokenText(figures.input)),
            h("td", { class: "status-number" }, tokenText(figures.output)),
            h("td", { class: "status-number" }, costText(figures.cost.total)),
        ),
    );

const FiguresTable = ({ usage }: { usage: Usage }) =>
    h(
        "table",
        { class: "usage-figures" },
        h(
            "thead",
            null,
            h(
                "tr",
                null,
                h("th", null, "Kind"),
                h("th", null, "Name"),
                h("th", { class: "status-number" }, "In"),
                h("th", { class: "status-number" }, "Out"),
                h("th", { class: "status-number" }, "Cost"),
            ),
        ),
        h("tbody", null, ...figuresRows("model", usage.models), ...figuresRows("tool", usage.tools)),
    );

const Row = ({
    row,
    facts,
    jobNumber,
}: {
    row: UsageRow;
    facts: ConversationFacts | undefined;
    jobNumber: string | null;
}) => {
    const name = conversationName(facts ?? unreadFacts(row.conversationId), jobNumber);
    const totals = rowTotals(row);
    const notes: string[] = [];
    if (facts === undefined) notes.push("its name is being read");
    else if (facts.jobId !== null && jobNumber === null) notes.push("its job is being read");
    const role = facts?.role ?? null;
    const roleStart = role !== null && name.text.endsWith(role) ? name.text.length - role.length : name.text.length;
    const label = name.text.slice(0, roleStart);
    const title: ComponentChild[] =
        name.job === undefined
            ? [label]
            : [h("a", { href: name.job.href }, name.job.number), label.slice(name.job.number.length)];
    // A role's name is the team member's own word for it, not the page's wording.
    if (role !== null && roleStart < name.text.length) title.push(h("span", { "data-verbatim": "" }, role));
    return h(
        "details",
        { class: "usage-row", "data-conversation": row.conversationId },
        h(
            "summary",
            null,
            h("span", { class: "usage-name" }, ...title),
            " ",
            h("span", { class: "usage-models" }, Object.keys(row.models).join(", ")),
            " ",
            h("span", { class: "usage-in" }, `${tokenText(totals.input)} in`),
            " ",
            h("span", { class: "usage-out" }, `${tokenText(totals.output)} out`),
            " ",
            h("span", { class: "usage-cost" }, costText(totals.cost)),
            notes.map((note) => h("span", { class: "usage-note", role: "status", key: note }, ` (${note})`)),
        ),
        h(FiguresTable, { usage: row }),
    );
};

/** The conversations that hold usage, with their figures, kept current. */
export const UsagePage = ({ feed }: { feed: FeedConnection | null | undefined }) => {
    const [rows, setRows] = useState<UsageRow[] | undefined>(undefined);
    const [facts, setFacts] = useState<Record<string, ConversationFacts>>({});
    const [jobNumbers, setJobNumbers] = useState<Record<string, string>>({});
    const [count, setCount] = useState(0);
    // The number of rows asked for: each "Show more" raises it by a step and reads again, so there is no cursor.
    const limit = useRef(ROW_STEP);
    const readAgain = useRef<() => void>(() => undefined);
    const [failure, setFailure] = useState<{ error: unknown } | undefined>(undefined);

    useEffect(() => {
        // `undefined` means the tab is still connecting: the first read waits for the feed.
        if (feed === undefined) return;
        let isClosed = false;
        let latestRead = 0;
        // What has been asked for, so each conversation and each job is read once; a refused read is asked again.
        const asked = new Set<string>();
        const readOnce = (key: string, read: () => Promise<void>) => {
            if (asked.has(key)) return;
            asked.add(key);
            read().catch((error) => {
                asked.delete(key);
                if (!isClosed) setFailure({ error });
            });
        };
        const readJobNumber = (jobId: string) =>
            readOnce(`job ${jobId}`, async () => {
                const job = (await pageClient().invoke("jobs.get", { job: jobId })) as { number: string };
                if (!isClosed) setJobNumbers((held) => ({ ...held, [jobId]: job.number }));
            });
        const readFacts = (conversationId: string) =>
            readOnce(`conversation ${conversationId}`, async () => {
                const listing = (await pageClient().invoke("conversations.get", { conversationId })) as Listing;
                if (isClosed) return;
                setFacts((held) => ({ ...held, [conversationId]: factsOf(listing) }));
                if (listing.jobId !== null) readJobNumber(listing.jobId);
            });
        // Reads overlap and finish in any order: only the one that started last may show what it read.
        const read = async () => {
            const thisRead = ++latestRead;
            try {
                const answer = (await pageClient().invoke("usage.list", { limit: limit.current })) as {
                    conversations: UsageRow[];
                    count: number;
                };
                if (isClosed || thisRead !== latestRead) return;
                setRows(answer.conversations);
                setCount(answer.count);
                setFailure(undefined);
                for (const { conversationId } of answer.conversations) readFacts(conversationId);
            } catch (error) {
                if (!isClosed && thisRead === latestRead) setFailure({ error });
            }
        };
        const reload = () => void read();
        readAgain.current = reload;
        mountedRead = reload;
        const reloadSoon = throttled(reload, REFRESH_INTERVAL_MS);
        mountedRunFinished = reloadSoon;
        if (feed !== null) attachFeed(feed);
        void read();
        return () => {
            isClosed = true;
            if (mountedRead === reload) mountedRead = undefined;
            if (mountedRunFinished === reloadSoon) mountedRunFinished = undefined;
        };
    }, [feed]);

    return h(
        "div",
        { class: "usage-report" },
        h(
            "p",
            { class: "page-intro" },
            "What each conversation has spent over the life of this instance, the costliest first.",
        ),
        h(
            "div",
            { class: "card usage-rows" },
            failure === undefined ? null : h(RefusalMessage, { error: failure.error }),
            rows === undefined && failure === undefined ? h("p", { role: "status" }, "Reading…") : null,
            rows?.length === 0 ? h("p", null, "No usage yet") : null,
            ...(rows ?? []).map((row) => {
                const rowFacts = facts[row.conversationId];
                const jobNumber = rowFacts?.jobId == null ? null : (jobNumbers[rowFacts.jobId] ?? null);
                return h(Row, { row, facts: rowFacts, jobNumber, key: row.conversationId });
            }),
        ),
        rows !== undefined && count > rows.length
            ? h(
                  "button",
                  {
                      type: "button",
                      class: "button button-secondary usage-more",
                      onClick: () => {
                          limit.current += ROW_STEP;
                          readAgain.current();
                      },
                  },
                  "Show more",
              )
            : null,
    );
};

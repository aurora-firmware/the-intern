/**
 * The reminders card of the Front desk page (S-011 REQ-013): the next waiting reminders, soonest first, each with the
 * first line of its text, its recipient and its due time, the two counts when they are not 0, and See all, which opens
 * the Reminders page. It reads on opening and on each instance snapshot, and again, at most once a second, after each
 * `reminder_changed` delta. `useReminders` is the read the Reminders page shares.
 */
import { h } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { type FeedConnection, pageClient } from "../feed_connection.ts";
import {
    countsText,
    dueOnCardText,
    firstLine,
    type ReminderList,
    recipientText,
    shouldReadReminders,
} from "../model/reminders.ts";
import { throttled } from "../model/throttle.ts";
import { listen } from "./activity.ts";

const CARD_REMINDERS = 3;
const READ_INTERVAL_MS = 1000;

/**
 * Reads `reminders.list` with the input `query` gives, on opening and on each instance snapshot, and again, throttled,
 * after each `reminder_changed` delta, and keeps the latest answer. `undefined` stands until a read has answered; a
 * failed read leaves the answer held and is the `failure`, which the next read clears. `reread` reads at once.
 */
export const useReminders = (feed: FeedConnection | null | undefined, query: () => Record<string, unknown>) => {
    const [list, setList] = useState<ReminderList | undefined>(undefined);
    const [failure, setFailure] = useState<{ error: unknown } | undefined>(undefined);
    const latestQuery = useRef(query);
    latestQuery.current = query;
    const read = useRef<() => void>(() => undefined);

    useEffect(() => {
        // `undefined` means the tab is still connecting: the first read waits for the feed.
        if (feed === undefined) return;
        let isClosed = false;
        // Reads overlap and finish in any order: only the one that started last may show what it read.
        let latestRead = 0;
        const readNow = async () => {
            const mine = ++latestRead;
            try {
                const answer = (await pageClient().invoke("reminders.list", latestQuery.current())) as ReminderList;
                if (isClosed || mine !== latestRead) return;
                setList(answer);
                setFailure(undefined);
            } catch (error) {
                if (!isClosed && mine === latestRead) setFailure({ error });
            }
        };
        read.current = () => void readNow();
        const readLater = throttled(() => !isClosed && void readNow(), READ_INTERVAL_MS);
        void readNow();
        const unlisten =
            feed === null
                ? undefined
                : listen(feed, (event) => {
                      if (event.type === "instance-snapshot") void readNow();
                      else if (event.type === "instance-delta" && shouldReadReminders(event.delta as { type: string }))
                          readLater();
                  });
        return () => {
            isClosed = true;
            read.current = () => undefined;
            unlisten?.();
        };
    }, [feed]);

    return { list, failure, reread: () => read.current() };
};

const WAITING_QUERY = { state: "waiting", limit: CARD_REMINDERS };

/** The next waiting reminders, soonest first, as a side card with the counts and See all. */
export const RemindersCard = ({ feed }: { feed: FeedConnection | null | undefined }) => {
    const { list } = useReminders(feed, () => WAITING_QUERY);
    if (list === undefined) return null;
    const counts = countsText(list);
    return h(
        "section",
        { class: "side-card reminders-card", "aria-labelledby": "reminders-card-heading" },
        h("h3", { id: "reminders-card-heading" }, "Reminders"),
        list.reminders.length === 0 ? h("p", { class: "side-quiet" }, "No reminders are waiting.") : null,
        h(
            "ul",
            { class: "reminders-card-list" },
            ...list.reminders.map((reminder) =>
                h(
                    "li",
                    { class: "reminder-item", key: reminder.number },
                    h("span", { class: "reminder-text", "data-verbatim": "" }, firstLine(reminder.text)),
                    h(
                        "span",
                        { class: "caption reminder-to" },
                        reminder.recipient.address === undefined ? null : "To ",
                        h("span", { "data-verbatim": "" }, recipientText(reminder)),
                    ),
                    h("span", { class: "caption reminder-when" }, dueOnCardText(reminder, new Date())),
                ),
            ),
        ),
        counts.length === 0 ? null : h("p", { class: "side-hint reminders-counts" }, counts.join(", ")),
        h("div", { class: "side-links" }, h("a", { class: "reminders-all", href: "#/reminders" }, "See all")),
    );
};

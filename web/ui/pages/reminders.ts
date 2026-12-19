/**
 * The Reminders page (S-011 REQ-014): every reminder in the order of `reminders.list`, with more on request, each with
 * its text, recipient, kind, next due time, state, the reason when it is late or not sent, its last outcome and where it
 * was set, linking the job. A team member cancels a waiting reminder after one confirmation; the service owns the rules,
 * and its refusal shows with the reminder it concerns. The page reads again on each instance snapshot and after each
 * `reminder_changed` delta (`useReminders`). It is reached from the card's See all and has no sidebar link.
 */
import { type ComponentChildren, h } from "preact";
import { useContext, useRef, useState } from "preact/hooks";
import { isConnected } from "../components/connection_banner.ts";
import { RefusalMessage } from "../components/refusal.ts";
import { useReminders } from "../components/reminders_card.ts";
import { type FeedConnection, pageClient } from "../feed_connection.ts";
import {
    countsText,
    kindText,
    lastOutcomeText,
    limitToRead,
    nextDueText,
    originOf,
    PAGE_SIZE,
    type ReminderItem,
    reasonText,
    recipientText,
    stateText,
} from "../model/reminders.ts";

/** A label and its value, as the pair of a definition list. */
const fact = (label: string, className: string, ...content: ComponentChildren[]) => [
    h("dt", { key: `${className}-label` }, label),
    h("dd", { class: `reminder-${className}`, key: className }, ...content),
];

/** The question Cancel asks, and what the service said when it refused. */
const ReminderCard = ({ reminder, reread }: { reminder: ReminderItem; reread: () => void }) => {
    const connected = useContext(isConnected);
    const [isCalling, setCalling] = useState(false);
    const [failure, setFailure] = useState<{ error: unknown } | undefined>(undefined);
    const question = useRef<HTMLDialogElement>(null);
    const now = new Date();
    const reason = reasonText(reminder, now);
    const origin = originOf(reminder, now);

    const cancel = async () => {
        question.current?.close();
        setCalling(true);
        setFailure(undefined);
        try {
            await pageClient().invoke("reminders.cancel", { number: reminder.number });
            reread();
        } catch (error) {
            setFailure({ error });
        } finally {
            setCalling(false);
        }
    };

    return h(
        "section",
        { class: "card reminder", "data-number": String(reminder.number) },
        h("h3", { class: "reminder-title" }, "Reminder ", h("span", { class: "reminder-number" }, reminder.number)),
        h("p", { class: "reminder-text", "data-verbatim": "" }, reminder.text),
        h(
            "dl",
            { class: "reminder-facts" },
            ...fact("To", "recipient", h("span", { "data-verbatim": "" }, recipientText(reminder))),
            ...fact("Kind", "kind", h("span", { "data-verbatim": "" }, kindText(reminder))),
            ...fact("Next due", "next", nextDueText(reminder, now)),
            ...fact("State", "state", stateText(reminder)),
            ...(reason === undefined ? [] : fact("Reason", "reason", h("span", { "data-verbatim": "" }, reason))),
            ...fact("Last outcome", "last", h("span", { "data-verbatim": "" }, lastOutcomeText(reminder, now))),
            ...fact(
                "Set",
                "origin",
                h("span", { class: "reminder-origin-text", "data-verbatim": "" }, origin.text),
                origin.job === undefined
                    ? null
                    : [" ", h("a", { class: "reminder-job", href: `#/jobs/${origin.job}` }, `Job ${origin.job}`)],
            ),
        ),
        reminder.state === "waiting"
            ? h(
                  "div",
                  { class: "actions reminder-actions" },
                  h(
                      "button",
                      {
                          type: "button",
                          class: "button button-destructive reminder-cancel",
                          disabled: !connected || isCalling,
                          onClick: () => question.current?.showModal(),
                      },
                      "Cancel",
                  ),
              )
            : null,
        failure === undefined ? null : h(RefusalMessage, { error: failure.error }),
        h(
            "dialog",
            { ref: question, class: "reminder-cancel-dialog" },
            h("p", null, `Cancel reminder ${reminder.number}? No email is sent for it.`),
            h(
                "div",
                { class: "actions" },
                h(
                    "button",
                    {
                        type: "button",
                        class: "button button-secondary reminder-cancel-keep",
                        onClick: () => question.current?.close(),
                    },
                    "Keep it",
                ),
                h(
                    "button",
                    {
                        type: "button",
                        class: "button button-destructive reminder-cancel-confirm",
                        disabled: !connected,
                        onClick: cancel,
                    },
                    "Cancel it",
                ),
            ),
        ),
    );
};

/** Every reminder in the order the service gives, with the counts and More. */
export const RemindersPage = ({ feed }: { feed: FeedConnection | null | undefined }) => {
    const wanted = useRef(PAGE_SIZE);
    const { list, failure, reread } = useReminders(feed, () => ({ limit: limitToRead(wanted.current) }));
    const counts = list === undefined ? [] : countsText(list);
    const more = () => {
        wanted.current += PAGE_SIZE;
        reread();
    };
    return h(
        "div",
        { class: "reminders" },
        h("p", { class: "caption reminders-intro" }, "Emails The Intern sends at a set time."),
        counts.length === 0 ? null : h("p", { class: "reminders-counts" }, counts.join(", ")),
        failure === undefined ? null : h(RefusalMessage, { error: failure.error }),
        list?.reminders.length === 0
            ? h("p", { class: "side-quiet reminders-empty" }, "No reminder has been set.")
            : null,
        ...(list?.reminders ?? []).map((reminder) => h(ReminderCard, { reminder, reread, key: reminder.number })),
        list?.cursor === undefined
            ? null
            : h(
                  "button",
                  { type: "button", class: "button button-secondary reminders-more", onClick: more },
                  "More reminders",
              ),
    );
};

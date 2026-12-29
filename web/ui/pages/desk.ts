/**
 * The Front desk page (S-006 REQ-008): a box to send the front desk messages and, under it, its conversation since the
 * last reset in a window that scrolls, newest first, kept current by the shared stream. Clear conversation resets the
 * front desk after one confirmation, so the page and the front desk's context both start empty. A message waits its turn when the front desk is busy (busy mode `followUp`). Stop ends only
 * the chat turn, so it asks for no confirmation; the messages still queued are dropped, and the page names those it
 * sent. The activity is `ConversationActivity` with no `controls`: this page draws its own Stop. Beside the chat, a side
 * panel shows what needs a team member and whether an agent is running (REQ-024), the next schedule fires (REQ-008,
 * REQ-025), and the form that creates a job directly, folded (REQ-008).
 */
import { Fragment, h } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import {
    createNoticeWatcher,
    type DeskNotice,
    historyBound,
    type NoticeWatcher,
    rebuildNotices,
} from "../client/desk_notices.ts";
import { ConversationActivity, failureText, listen } from "../components/activity.ts";
import { isConnected } from "../components/connection_banner.ts";
import { CreateJobForm } from "../components/create_job.ts";
import { NextFires } from "../components/overview.ts";
import { RefusalMessage } from "../components/refusal.ts";
import { RemindersCard } from "../components/reminders_card.ts";
import { AgentMarker, Dot, instanceView } from "../components/shell.ts";
import { DraftTextBox } from "../components/text_box.ts";
import { type FeedConnection, pageClient } from "../feed_connection.ts";
import { type ActivityEntry, type EntriesPage, sinceReset } from "../model/activity.ts";
import { droppedMessages, type SentMessage, unsettledMessages } from "../model/desk_queue.ts";
import { createDraftStore, loadDraft } from "../model/drafts.ts";
import { requestId } from "../model/request_id.ts";

const PAGE = "desk";
const BOX = "message";
const SEND_HINT_ID = "desk-send-hint";
const FRONT_DESK_ROLE = "front desk";
const FIRST_FIRES = 5;
const drafts = createDraftStore(window.sessionStorage);

type Desk = { conversationId: string };
type Submitted = { submissionId?: string; held?: true };
type Reload = () => Promise<void>;

// A feed connection has no way to remove a listener, so it gets one that speaks to the mounted page.
let mountedReload: Reload | undefined;
const attachedFeeds = new WeakSet<FeedConnection>();

const attachFeed = (feed: FeedConnection) => {
    if (attachedFeeds.has(feed)) return;
    attachedFeeds.add(feed);
    feed.onInstanceSnapshot(() => void mountedReload?.());
};

/** Whether the front desk is answering, from the state its conversation's stream gives. */
const useIsBusy = (feed: FeedConnection | null | undefined, conversationId: string | undefined): boolean => {
    const [isBusy, setBusy] = useState(false);
    useEffect(() => {
        setBusy(false);
        if (!feed || conversationId === undefined) return;
        return listen(feed, (event) => {
            if (event.type === "conversation-snapshot" && event.conversationId === conversationId) {
                setBusy((event.snapshot as { busy: boolean }).busy);
            } else if (event.type === "conversation-delta" && event.conversationId === conversationId) {
                const view = (event.delta as { view?: { busy: boolean } }).view;
                if (view !== undefined) setBusy(view.busy);
            }
        });
    }, [feed, conversationId]);
    return isBusy;
};

const readStates = async (sent: readonly SentMessage[]): Promise<Map<string, string>> => {
    const states = new Map<string, string>();
    for (const { submissionId } of sent) {
        const { state } = (await pageClient().invoke("submissions.get", { submissionId })) as { state: string };
        states.set(submissionId, state);
    }
    return states;
};

const FIRST_ENTRIES = { order: "descending", limit: 200 } as const;

/**
 * The notices of the front desk's jobs (S-006 REQ-008): rebuilt at load from the jobs since the last reset or the
 * oldest entry shown, and kept current from the instance feed by a watcher. The worker's first snapshot is usually sent before the page is
 * drawn, so the watcher starts with the page, reading the jobs as they are then, and takes every delta after. Each
 * later snapshot, which follows a feed that ended, has the watcher catch up on the jobs missed meanwhile; a start that
 * had failed runs again instead. Held by key, so a notice that both a rebuild and a delta give shows once.
 */
const useDeskNotices = (
    feed: FeedConnection | null | undefined,
    conversationId: string | undefined,
    setFailure: (failure: { error: unknown }) => void,
): readonly DeskNotice[] => {
    const [notices, setNotices] = useState<readonly DeskNotice[]>([]);
    const held = useRef(new Map<string, DeskNotice>());
    const watcher = useRef<NoticeWatcher | undefined>(undefined);
    const invoke = (name: string, input: unknown) => pageClient().invoke(name, input);
    const add = (found: readonly DeskNotice[]) => {
        if (found.length === 0) return;
        for (const notice of found) held.current.set(notice.key, notice);
        setNotices([...held.current.values()]);
    };

    useEffect(() => {
        held.current.clear();
        watcher.current = undefined;
        setNotices([]);
        if (!feed) return;
        let isClosed = false;
        let work = Promise.resolve();
        const run = (step: () => Promise<void>) => {
            work = work
                .then(() => (isClosed ? undefined : step()))
                .catch((error) => {
                    if (!isClosed && failureText(error) !== undefined) setFailure({ error });
                });
        };
        const started = createNoticeWatcher(invoke);
        watcher.current = started;
        let isStarted = false;
        const start = async () => {
            await started.start();
            isStarted = true;
            started.markShown([...held.current.values()]);
        };
        run(start);
        const unlisten = listen(feed, (event) => {
            if (event.type === "instance-delta") run(async () => add(await started.delta(event.delta)));
            // A start that failed, as the page opened while the feed couldn't be reached, is run again.
            else if (event.type === "instance-snapshot")
                run(async () => (isStarted ? add(await started.catchUp()) : start()));
        });
        return () => {
            isClosed = true;
            unlisten();
        };
    }, [feed]);

    useEffect(() => {
        if (feed === undefined || conversationId === undefined) return;
        let isClosed = false;
        const rebuild = async () => {
            const page = (await invoke("conversations.entries", { conversationId, ...FIRST_ENTRIES })) as EntriesPage;
            const oldestFirst: ActivityEntry[] = [...page.entries].reverse();
            const bound = sinceReset(oldestFirst).clearedAt ?? historyBound(oldestFirst, page.next === undefined);
            const found = await rebuildNotices(invoke, bound);
            if (isClosed) return;
            add(found);
            watcher.current?.markShown(found);
        };
        rebuild().catch((error) => {
            if (!isClosed && failureText(error) !== undefined) setFailure({ error });
        });
        return () => {
            isClosed = true;
        };
    }, [feed, conversationId]);
    return notices;
};

/**
 * The titles of the Blocked jobs, read with `jobs.get` for each short number the instance view gives. A number whose
 * read fails shows without a title.
 */
const useTitles = (numbers: readonly string[]): ReadonlyMap<string, string> => {
    const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map());
    const key = numbers.join(" ");
    useEffect(() => {
        let isCurrent = true;
        const wanted = key === "" ? [] : key.split(" ");
        Promise.all(
            wanted.map((number) =>
                pageClient()
                    .invoke("jobs.get", { job: number })
                    .then(
                        (job) => [number, (job as { title: string }).title] as const,
                        () => undefined,
                    ),
            ),
        ).then((read) => {
            if (isCurrent) setTitles(new Map(read.flatMap((entry) => (entry === undefined ? [] : [entry]))));
        });
        return () => {
            isCurrent = false;
        };
    }, [key]);
    return titles;
};

/** What needs a team member: each Blocked job, linking to its page, or that nothing is blocked (S-006 REQ-024). */
const NeedsYou = () => {
    const blocked = useContext(instanceView)?.blockedJobs ?? [];
    const titles = useTitles(blocked);
    return h(
        "section",
        { class: "side-card desk-needs", "aria-labelledby": "desk-needs-heading" },
        h("h3", { id: "desk-needs-heading" }, "Needs you"),
        blocked.length === 0
            ? h("p", { class: "side-line" }, h(Dot, { tone: "clear" }), "Nothing is blocked")
            : [
                  h("p", { class: "side-line desk-needs-count", key: "count" }, `${blocked.length} Blocked`),
                  h(
                      "ul",
                      { class: "desk-needs-jobs", key: "jobs" },
                      ...blocked.map((number) =>
                          h(
                              "li",
                              { key: number },
                              h(
                                  "a",
                                  { href: `#/jobs/${number}`, class: "desk-needs-job" },
                                  h(Dot, { tone: "blocked" }),
                                  h("strong", null, number),
                                  titles.has(number) ? ` ${titles.get(number)}` : "",
                              ),
                          ),
                      ),
                  ),
                  h("p", { class: "side-hint", key: "hint" }, "Answer here in the chat, or on the job's page."),
              ],
    );
};

/** Whether an agent of the instance is running (S-006 REQ-024). */
const Agents = () => {
    const view = useContext(instanceView);
    return h(
        "section",
        { class: "side-card desk-agents", "aria-labelledby": "desk-agents-heading" },
        h("h3", { id: "desk-agents-heading" }, "Agents"),
        view === undefined ? null : h("p", { class: "side-line" }, h(AgentMarker, { isRunning: view.agentRunning })),
    );
};

/**
 * The side panel: what needs a team member, the agents, the next schedule fires, the next reminders, and creating a job
 * directly.
 */
const DeskSide = ({ feed }: { feed: FeedConnection | null | undefined }) =>
    h(
        "aside",
        { class: "desk-side", "aria-label": "What is happening" },
        h(NeedsYou, null),
        h(Agents, null),
        h(NextFires, { feed, first: FIRST_FIRES, hasScheduleLink: true }),
        h(RemindersCard, { feed }),
        h(
            "details",
            { class: "side-card desk-create" },
            h("summary", null, "+ Create a job directly"),
            h(CreateJobForm, null),
        ),
    );

/**
 * Clear conversation with its confirmation. A reset sent during an answer would land in the middle of it, so clearing
 * waits until the front desk has finished or is stopped.
 */
const ClearButton = ({ isDisabled, onClear }: { isDisabled: boolean; onClear: () => void }) => {
    const dialog = useRef<HTMLDialogElement>(null);
    return h(
        Fragment,
        null,
        h(
            "button",
            {
                type: "button",
                class: "button button-secondary desk-clear",
                disabled: isDisabled,
                onClick: () => dialog.current?.showModal(),
            },
            "Clear conversation",
        ),
        h(
            "dialog",
            { ref: dialog, class: "desk-clear-dialog" },
            h(
                "p",
                null,
                "Clear this conversation? Every team member shares it. The front desk forgets what was said, and this page starts empty. Jobs are not changed.",
            ),
            h(
                "div",
                { class: "actions" },
                h(
                    "button",
                    {
                        type: "button",
                        class: "button button-secondary desk-clear-cancel",
                        onClick: () => dialog.current?.close(),
                    },
                    "Keep it",
                ),
                h(
                    "button",
                    {
                        type: "button",
                        class: "button button-destructive desk-clear-confirm",
                        disabled: isDisabled,
                        onClick: () => {
                            dialog.current?.close();
                            onClear();
                        },
                    },
                    "Clear",
                ),
            ),
        ),
    );
};

/** The box that sends the front desk a message, Stop, and its conversation with Clear conversation. */
export const DeskPage = ({ feed }: { feed: FeedConnection | null | undefined }) => {
    const connected = useContext(isConnected);
    const [conversationId, setConversationId] = useState<string | undefined>(undefined);
    const [failure, setFailure] = useState<{ error: unknown } | undefined>(undefined);
    const [isCalling, setCalling] = useState(false);
    const [dropped, setDropped] = useState<SentMessage[]>([]);
    const sent = useRef<SentMessage[]>([]);
    const clearRef = useRef<(() => void) | null>(null);
    const chatWindow = useRef<HTMLDivElement>(null);
    const isBusy = useIsBusy(feed, conversationId);
    const notices = useDeskNotices(feed, conversationId, setFailure);

    useEffect(() => {
        // `undefined` means the tab is still connecting: asking the worker to follow comes before the read.
        if (feed === undefined) return;
        let isClosed = false;
        // Reads overlap and finish in any order: only the one that started last may show what it read.
        let latestRead = 0;
        const reload: Reload = async () => {
            const thisRead = ++latestRead;
            try {
                const desk = (await pageClient().invoke("desk.get")) as Desk;
                if (isClosed || thisRead !== latestRead) return;
                feed?.follow([desk.conversationId]);
                setConversationId(desk.conversationId);
                setFailure(undefined);
            } catch (error) {
                if (!isClosed && thisRead === latestRead) setFailure({ error });
            }
        };
        mountedReload = reload;
        if (feed !== null) attachFeed(feed);
        void reload();
        return () => {
            isClosed = true;
            if (mountedReload === reload) mountedReload = undefined;
            feed?.follow([]);
        };
    }, [feed]);

    const call = async (action: () => Promise<void>) => {
        setCalling(true);
        setFailure(undefined);
        try {
            await action();
        } catch (error) {
            setFailure({ error });
        } finally {
            setCalling(false);
        }
    };

    const send = () =>
        call(async () => {
            const content = loadDraft(drafts, PAGE, BOX) ?? "";
            const answer = (await pageClient().invoke("conversations.submit", {
                conversationId,
                content,
                requestId: requestId(),
                busyMode: "followUp",
            })) as Submitted;
            if (answer.submissionId !== undefined)
                sent.current.push({ submissionId: answer.submissionId, text: content });
            setDropped([]);
            clearRef.current?.();
            if (chatWindow.current !== null) chatWindow.current.scrollTop = 0;
        });

    const canSend = connected && !isCalling && conversationId !== undefined;

    const stop = () =>
        call(async () => {
            const before = await readStates(sent.current);
            await pageClient().invoke("conversations.abort", { conversationId });
            const after = await readStates(sent.current);
            setDropped(droppedMessages(sent.current, before, after));
            sent.current = unsettledMessages(sent.current, after);
        });

    const clear = () =>
        call(async () => {
            await pageClient().invoke("conversations.reset", { conversationId });
            setDropped([]);
        });

    const conversation = h(
        "section",
        { class: "card desk", "aria-label": "Conversation" },
        h(
            "div",
            { class: "desk-compose" },
            h(
                "label",
                null,
                "Message",
                h(DraftTextBox, {
                    page: PAGE,
                    box: BOX,
                    clearRef,
                    store: drafts,
                    describedBy: SEND_HINT_ID,
                    // Enter sends as the Send button does, when the button could be pressed and there is something to send.
                    onEnter: () => {
                        if (canSend && (loadDraft(drafts, PAGE, BOX) ?? "").trim() !== "") void send();
                    },
                }),
            ),
            h(
                "div",
                { class: "desk-compose-row" },
                h("p", { id: SEND_HINT_ID, class: "desk-hint caption" }, "Shift+Enter for new line"),
                isBusy
                    ? h(
                          "button",
                          {
                              type: "button",
                              class: "button button-stop desk-stop",
                              disabled: !connected || isCalling,
                              onClick: stop,
                          },
                          "Stop",
                      )
                    : null,
                h(
                    "button",
                    {
                        type: "button",
                        class: "button desk-send",
                        disabled: !canSend,
                        onClick: send,
                    },
                    "Send",
                ),
            ),
        ),
        dropped.length > 0
            ? h(
                  "div",
                  { class: "desk-dropped", role: "status" },
                  h("p", null, "Stopped. These messages were dropped, not answered:"),
                  h("ul", null, ...dropped.map((message) => h("li", { key: message.submissionId }, message.text))),
              )
            : null,
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        h(
            "div",
            { class: "desk-chat-bar" },
            h("p", { class: "desk-hint caption" }, "Newest first"),
            h(ClearButton, { isDisabled: !canSend || isBusy, onClear: clear }),
        ),
        h(
            "div",
            // It scrolls, so it takes the focus for the keyboard to scroll it.
            { ref: chatWindow, class: "desk-chat", role: "region", "aria-label": "Messages", tabIndex: 0 },
            conversationId !== undefined
                ? // The chat sits right under the page's h2, so a message's `#` draws as h3.
                  h(ConversationActivity, {
                      feed,
                      conversationId,
                      role: FRONT_DESK_ROLE,
                      notices,
                      headingLevel: 2,
                      isChat: true,
                      key: conversationId,
                  })
                : null,
        ),
    );
    return h(
        Fragment,
        null,
        h("p", { class: "page-lede" }, "Ask for anything; the front desk answers here and starts jobs on the Board."),
        h("div", { class: "desk-layout" }, conversation, h(DeskSide, { feed })),
    );
};

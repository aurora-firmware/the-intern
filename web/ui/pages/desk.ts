/**
 * The Front desk page (S-006 REQ-008): the front desk's recent conversation, kept current by the shared stream, and a
 * box to send it messages. A message waits its turn when the front desk is busy (busy mode `followUp`). Stop ends only
 * the chat turn, so it asks for no confirmation; the messages still queued are dropped, and the page names those it
 * sent. The activity is `ConversationActivity` with no `controls`: this page draws its own Stop. Below it sits the
 * form that creates a job directly (REQ-008).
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
import { RefusalMessage } from "../components/refusal.ts";
import { DraftTextBox } from "../components/text_box.ts";
import { type FeedConnection, pageClient } from "../feed_connection.ts";
import type { ActivityEntry, EntriesPage } from "../model/activity.ts";
import { droppedMessages, type SentMessage, unsettledMessages } from "../model/desk_queue.ts";
import { createDraftStore, loadDraft } from "../model/drafts.ts";
import { requestId } from "../model/request_id.ts";

const PAGE = "desk";
const BOX = "message";
const SEND_HINT_ID = "desk-send-hint";
const FRONT_DESK_ROLE = "front desk";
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
 * The notices of the front desk's jobs (S-006 REQ-008): rebuilt at load from the jobs since the oldest entry shown, and
 * kept current from the instance feed by a watcher. The worker's first snapshot is usually sent before the page is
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
            const found = await rebuildNotices(invoke, historyBound(oldestFirst, page.next === undefined));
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

/** The front desk's conversation, the box that sends it a message, and Stop. */
export const DeskPage = ({ feed }: { feed: FeedConnection | null | undefined }) => {
    const connected = useContext(isConnected);
    const [conversationId, setConversationId] = useState<string | undefined>(undefined);
    const [failure, setFailure] = useState<{ error: unknown } | undefined>(undefined);
    const [isCalling, setCalling] = useState(false);
    const [dropped, setDropped] = useState<SentMessage[]>([]);
    const sent = useRef<SentMessage[]>([]);
    const clearRef = useRef<(() => void) | null>(null);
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

    const conversation = h(
        "div",
        { class: "desk" },
        conversationId !== undefined
            ? // The chat sits right under the page's h2, so a message's `#` draws as h3.
              h(ConversationActivity, {
                  feed,
                  conversationId,
                  role: FRONT_DESK_ROLE,
                  notices,
                  headingLevel: 2,
                  key: conversationId,
              })
            : null,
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
        h("p", { id: SEND_HINT_ID, class: "desk-hint caption" }, "Enter sends; Shift+Enter starts a new line."),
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
        isBusy
            ? h(
                  "button",
                  {
                      type: "button",
                      class: "button button-destructive desk-stop",
                      disabled: !connected || isCalling,
                      onClick: stop,
                  },
                  "Stop",
              )
            : null,
    );
    return h(Fragment, null, conversation, h(CreateJobForm, null));
};

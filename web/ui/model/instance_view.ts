/**
 * The instance view the shared worker keeps (S-006 REQ-002, REQ-024; ADR-007 decision 11): the short numbers of the
 * Blocked jobs, whether an agent is running and each job's lead role, folded from the instance snapshot and deltas. It
 * imports nothing, so Node tests it without a DOM.
 */

export type InstanceView = {
    blockedJobs: readonly string[];
    agentRunning: boolean;
    leadRoleByJob: Readonly<Record<string, string>>;
};

type Conversation = {
    jobId: string | null;
    isLead: boolean;
    role: string | null;
    isBusy: boolean;
    isClosed: boolean;
};

/** What the fold needs beyond the view: each conversation's facts and the admission's waiting list. */
type Facts = {
    conversations: ReadonlyMap<string, Conversation>;
    waiting: ReadonlySet<string>;
};

const BLOCKED = "blocked";
const BUSY_STATUSES = new Set(["running", "waiting for a worker thread"]);

/**
 * A view carries no more than its three fields, so a page and a message hold only what they show. The facts a later
 * delta needs stay beside it, keyed by the view object the fold returned.
 */
const factsOfView = new WeakMap<InstanceView, Facts>();

const asRecord = (raw: unknown): Record<string, unknown> =>
    typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
const asList = (raw: unknown): unknown[] => (Array.isArray(raw) ? raw : []);
const asString = (raw: unknown): string | null => (typeof raw === "string" ? raw : null);
const roleOf = (seat: unknown): string | null => asString(asRecord(seat).role);

function viewOf(blockedJobs: readonly string[], facts: Facts): InstanceView {
    const leadRoleByJob: Record<string, string> = {};
    let agentRunning = false;
    for (const [id, conversation] of facts.conversations) {
        if (conversation.isLead && conversation.jobId !== null && conversation.role !== null) {
            leadRoleByJob[conversation.jobId] = conversation.role;
        }
        if (conversation.isBusy && !conversation.isClosed && !facts.waiting.has(id)) agentRunning = true;
    }
    const view = { blockedJobs, agentRunning, leadRoleByJob };
    factsOfView.set(view, facts);
    return view;
}

export const emptyInstanceView: InstanceView = viewOf([], { conversations: new Map(), waiting: new Set() });

const waitingOf = (admission: unknown): Set<string> =>
    new Set(asList(asRecord(admission).waiting).flatMap((waiter) => asString(asRecord(waiter).conversationId) ?? []));

/** The view of an instance snapshot. */
export function instanceViewFromSnapshot(snapshot: unknown): InstanceView {
    const { conversations, admission, jobs } = asRecord(snapshot);
    const known = new Map<string, Conversation>();
    for (const raw of asList(conversations)) {
        const entry = asRecord(raw);
        const id = asString(entry.id);
        if (id === null) continue;
        const status = asString(entry.status);
        known.set(id, {
            jobId: asString(entry.jobId),
            isLead: entry.isLead === true,
            role: roleOf(entry.seat),
            isBusy: status !== null && BUSY_STATUSES.has(status),
            isClosed: status === "closed",
        });
    }
    const blockedJobs = asList(jobs).flatMap((raw) => {
        const job = asRecord(raw);
        return job.status === BLOCKED ? (asString(job.number) ?? []) : [];
    });
    return viewOf(blockedJobs, { conversations: known, waiting: waitingOf(admission) });
}

function withConversation(view: InstanceView, facts: Facts, id: string, change: Partial<Conversation>): InstanceView {
    const before = facts.conversations.get(id);
    const after: Conversation = {
        jobId: null,
        isLead: false,
        role: null,
        isBusy: false,
        isClosed: false,
        ...before,
        ...change,
    };
    if (
        before !== undefined &&
        (Object.keys(after) as (keyof Conversation)[]).every((key) => before[key] === after[key])
    ) {
        return view;
    }
    return viewOf(view.blockedJobs, { ...facts, conversations: new Map(facts.conversations).set(id, after) });
}

function withBlocked(view: InstanceView, facts: Facts, number: string, isBlocked: boolean): InstanceView {
    if (view.blockedJobs.includes(number) === isBlocked) return view;
    const blockedJobs = isBlocked ? [...view.blockedJobs, number] : view.blockedJobs.filter((each) => each !== number);
    return viewOf(blockedJobs, facts);
}

/**
 * The view after one instance delta, or the same view when the delta changes nothing it holds. A `conversation_created`
 * may carry what `conversations.get` answered: `jobId`, `isLead` and `seat`.
 */
export function applyInstanceDelta(view: InstanceView, delta: unknown): InstanceView {
    const facts = factsOfView.get(view);
    if (facts === undefined) return view;
    const body = asRecord(delta);
    const conversationId = asString(body.conversationId);
    switch (body.type) {
        case "job_status_changed": {
            const number = asString(body.number);
            if (number === null) return view;
            if (body.new === BLOCKED) return withBlocked(view, facts, number, true);
            return body.old === BLOCKED ? withBlocked(view, facts, number, false) : view;
        }
        case "job_done": {
            const number = asString(body.number);
            return number === null ? view : withBlocked(view, facts, number, false);
        }
        case "conversation_created":
            if (conversationId === null) return view;
            return withConversation(view, facts, conversationId, {
                jobId: asString(body.jobId),
                isLead: body.isLead === true,
                role: roleOf(body.seat),
            });
        case "run_started":
        case "run_finished":
            if (conversationId === null) return view;
            if (body.type === "run_finished" && !facts.conversations.has(conversationId)) return view;
            return withConversation(view, facts, conversationId, { isBusy: body.type === "run_started" });
        case "seat_changed":
            if (conversationId === null || !facts.conversations.has(conversationId)) return view;
            return withConversation(view, facts, conversationId, { role: roleOf(body.seat) });
        case "status_changed":
            if (conversationId === null || !facts.conversations.has(conversationId)) return view;
            return withConversation(view, facts, conversationId, { isClosed: body.status === "closed" });
        case "admission_changed": {
            const waiting = waitingOf(body.admission);
            const isSame = waiting.size === facts.waiting.size && [...waiting].every((id) => facts.waiting.has(id));
            return isSame ? view : viewOf(view.blockedJobs, { ...facts, waiting });
        }
        default:
            return view;
    }
}

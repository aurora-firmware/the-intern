/**
 * The front desk notice model (S-005 REQ-009, S-006 REQ-008, ADR-016 decisions 6 and 7): a pure module the Front desk
 * page and `bob chat` both load. It imports nothing, so it runs in a browser as it runs in Node (ADR-006 decision 4).
 */

export type Invoke = (name: string, input: unknown) => Promise<unknown>;

export type DeskNotice = {
    key: string;
    number: string;
    kind: "blocked" | "done";
    at: string;
    reason?: string;
    resolution?: "completed" | "cancelled";
    answer?: { text: string; files: { path: string; size: number }[] };
};

type HistoryEntry = { at: string; field: string; new: unknown };

const asRecord = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/**
 * Whether a job's origin is the front desk's: a request with `frontDesk`, or a scheduled run whose `onDemand` has
 * `frontDesk` (CR-012). A fired run, a team member's run and a follow-up are not.
 */
export function isFrontDeskOrigin(origin: unknown): boolean {
    const record = asRecord(origin);
    if (record.kind === "request") return record.frontDesk !== undefined;
    if (record.kind === "schedule") return asRecord(record.onDemand).frontDesk !== undefined;
    return false;
}

/** The notices a `jobs.get` result gives: a Blocked notice per block and a Done notice at the completion. */
export function noticesOfJob(job: unknown): DeskNotice[] {
    const record = asRecord(job);
    const number = String(record.number);
    const history = (Array.isArray(record.history) ? record.history : []) as HistoryEntry[];
    const notices: DeskNotice[] = [];
    for (const entry of history) {
        if (entry.field !== "status") continue;
        const key = (kind: string) => `${number} ${kind} ${entry.at}`;
        if (entry.new === "blocked") {
            const why = history.find((other) => other.field === "blockedReason" && other.at === entry.at);
            notices.push({
                key: key("blocked"),
                number,
                kind: "blocked",
                at: entry.at,
                ...(why !== undefined && { reason: String(why.new) }),
            });
        } else if (entry.new === "done") {
            const resolution = asRecord(record.resolution).kind as "completed" | "cancelled" | undefined;
            const answer = record.answer as DeskNotice["answer"];
            notices.push({
                key: key("done"),
                number,
                kind: "done",
                at: entry.at,
                ...(resolution !== undefined && { resolution }),
                ...(answer !== undefined && { answer }),
            });
        }
    }
    return notices;
}

/** The notices at or after `bound` (all of them when it is undefined) of every front desk job. */
export async function rebuildNotices(invoke: Invoke, bound: number | undefined): Promise<DeskNotice[]> {
    const notices: DeskNotice[] = [];
    let cursor: string | undefined;
    do {
        const page = asRecord(await invoke("jobs.list", { frontDesk: true, ...(cursor !== undefined && { cursor }) }));
        for (const listed of (Array.isArray(page.jobs) ? page.jobs : []) as { number: string; updatedAt: string }[]) {
            if (bound !== undefined && Date.parse(listed.updatedAt) < bound) continue;
            const found = noticesOfJob(await invoke("jobs.get", { job: listed.number }));
            notices.push(...found.filter((notice) => bound === undefined || Date.parse(notice.at) >= bound));
        }
        cursor = typeof page.cursor === "string" ? page.cursor : undefined;
    } while (cursor !== undefined);
    return notices;
}

/** The `at` of the oldest entry that has one, or undefined once the transcript's start is shown. */
export function historyBound(entries: readonly { at?: number }[], startShown: boolean): number | undefined {
    if (startShown) return undefined;
    return entries.find((entry) => entry.at !== undefined)?.at;
}

/** The entries with each notice just before the first entry later than it, after the last when none is. */
export function placeNotices<E extends { at?: number }>(
    entries: readonly E[],
    notices: readonly DeskNotice[],
): Array<{ entry: E } | { notice: DeskNotice }> {
    const byTime = [...notices].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const placed: Array<{ entry: E } | { notice: DeskNotice }> = [];
    let next = 0;
    for (const entry of entries) {
        if (entry.at !== undefined) {
            while (next < byTime.length && Date.parse((byTime[next] as DeskNotice).at) < entry.at) {
                placed.push({ notice: byTime[next++] as DeskNotice });
            }
        }
        placed.push({ entry });
    }
    for (; next < byTime.length; next++) placed.push({ notice: byTime[next] as DeskNotice });
    return placed;
}

export type NoticeWatcher = {
    start(): Promise<void>;
    delta(delta: unknown): Promise<DeskNotice[]>;
    catchUp(): Promise<DeskNotice[]>;
    markShown(notices: readonly DeskNotice[]): void;
};

const OPEN_STATUSES = ["to_do", "in_progress", "blocked"];

/** Every job of `jobs.list` for the front desk with `filter`, newest first, page by page as the caller reads on. */
async function* listedJobs(
    invoke: Invoke,
    filter: { status?: string },
): AsyncGenerator<{ number: string; updatedAt: string }> {
    let cursor: string | undefined;
    do {
        const page = asRecord(
            await invoke("jobs.list", { frontDesk: true, ...filter, ...(cursor !== undefined && { cursor }) }),
        );
        yield* (Array.isArray(page.jobs) ? page.jobs : []) as { number: string; updatedAt: string }[];
        cursor = typeof page.cursor === "string" ? page.cursor : undefined;
    } while (cursor !== undefined);
}

/**
 * Watches the front desk's jobs live and catches up after a new instance snapshot (ADR-016 decision 6). A tracked job
 * maps to its baseline in milliseconds, or to undefined when it was found after start.
 */
export function createNoticeWatcher(invoke: Invoke): NoticeWatcher {
    const tracked = new Map<string, number | undefined>();
    const known = new Set<string>();
    const shown = new Set<string>();

    /** The notices of `number` after its baseline that weren't shown, recorded as shown; a Done job is untracked. */
    async function fresh(number: string): Promise<DeskNotice[]> {
        const baseline = tracked.get(number);
        const job = await invoke("jobs.get", { job: number });
        if (asRecord(job).status === "done") tracked.delete(number);
        const notices = noticesOfJob(job).filter(
            (notice) => !shown.has(notice.key) && (baseline === undefined || Date.parse(notice.at) > baseline),
        );
        for (const notice of notices) shown.add(notice.key);
        return notices;
    }

    return {
        async start() {
            for (const status of OPEN_STATUSES) {
                for await (const listed of listedJobs(invoke, { status })) {
                    tracked.set(listed.number, Date.parse(listed.updatedAt));
                    known.add(listed.number);
                }
            }
            for await (const newest of listedJobs(invoke, {})) {
                known.add(newest.number);
                break;
            }
        },

        async delta(delta) {
            const record = asRecord(delta);
            const number = String(asRecord(record.job).number ?? record.number);
            if (record.type === "job_created") {
                if (isFrontDeskOrigin(asRecord(asRecord(record.job).request).origin)) {
                    tracked.set(number, undefined);
                    known.add(number);
                }
                return [];
            }
            if (!tracked.has(number)) return [];
            const isBlock = record.type === "job_status_changed" && record.new === "blocked";
            if (!isBlock && record.type !== "job_done") return [];
            const notices = await fresh(number);
            if (record.type === "job_done") tracked.delete(number);
            return notices;
        },

        async catchUp() {
            const found: string[] = [];
            for await (const listed of listedJobs(invoke, {})) {
                if (known.has(listed.number)) break;
                found.push(listed.number);
            }
            for (const number of found) {
                tracked.set(number, undefined);
                known.add(number);
            }
            const notices: DeskNotice[] = [];
            for (const number of [...tracked.keys()]) notices.push(...(await fresh(number)));
            return notices;
        },

        markShown(notices) {
            for (const notice of notices) shown.add(notice.key);
        },
    };
}

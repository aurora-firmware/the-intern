/**
 * The Status page (S-006 REQ-011): the daemon's state as `daemon.status` reports it, the usage in total (`usage.get`),
 * the available models and thinking levels (`models.list`), and the mail accounts (`mail.accounts.list`) it keeps for
 * the health conditions. Status and the usage total are read on opening, after each instance delta at most once a
 * second, and every 10 seconds while the page is open; the models after a `settings_changed` delta, and the accounts
 * after a `settings_changed` delta of a mail section. A `mail_account_status` delta sets that account's status with no
 * read. Each new instance snapshot reads all of them again.
 */
import { type ComponentChild, h } from "preact";
import { useContext, useEffect, useState } from "preact/hooks";
import { listen } from "../components/activity.ts";
import { ExportDownload } from "../components/export_download.ts";
import { noDefaultModel } from "../components/no_model_banner.ts";
import { RefusalMessage } from "../components/refusal.ts";
import { type FeedConnection, pageClient } from "../feed_connection.ts";
import {
    applyStatusDelta,
    type MailAccountView,
    type MailDelta,
    type MailStatusDelta,
    needsReload,
} from "../model/mail.ts";
import { throttled } from "../model/throttle.ts";

const REFRESH_INTERVAL_MS = 1000;
const PERIODIC_READ_MS = 10_000;

type Totals = { input: number; output: number; totalTokens: number; cost: { total: number } };
type UsageReport = { models: Record<string, Totals>; tools: Record<string, Totals> };
type Status = {
    phase: string;
    startedAt: string;
    versions: { intern: string; pi: string };
    instance: { configDir: string; stateDir: string; dataDir: string; runtimeDir: string };
    workerThreads: { count: number; inUse: number; waiting: unknown[] };
};
type ModelSummary = { model: string; thinkingLevels: string[] };
type Refresh = {
    readState: () => void;
    readModels: () => void;
    readMail: () => void;
    applyMailStatus: (delta: MailStatusDelta) => void;
    readAll: () => void;
};

// A feed connection has no way to remove a listener, so it gets one that speaks to the mounted page.
let mountedRefresh: Refresh | undefined;
const attachedFeeds = new WeakSet<FeedConnection>();

const attachFeed = (feed: FeedConnection) => {
    if (attachedFeeds.has(feed)) return;
    attachedFeeds.add(feed);
    feed.onInstanceSnapshot(() => mountedRefresh?.readAll());
    listen(feed, (event) => {
        if (event.type !== "instance-delta") return;
        mountedRefresh?.readState();
        const delta = event.delta as MailDelta;
        if (delta.type === "settings_changed") mountedRefresh?.readModels();
        if (needsReload(delta)) mountedRefresh?.readMail();
        if (delta.type === "mail_account_status") mountedRefresh?.applyMailStatus(delta as MailStatusDelta);
    });
};

const readStatus = async (): Promise<Status> => (await pageClient().invoke("daemon.status")) as Status;

const readUsage = async (): Promise<UsageReport> => (await pageClient().invoke("usage.get", {})) as UsageReport;

const readMail = async (): Promise<MailAccountView[]> =>
    ((await pageClient().invoke("mail.accounts.list", {})) as { accounts: MailAccountView[] }).accounts;

const readModels = async (): Promise<ModelSummary[]> =>
    (await pageClient().invoke("models.list", {})) as ModelSummary[];

const field = (label: string, name: string, value: string | number, isVerbatim = false) =>
    h(
        "div",
        null,
        h("dt", null, label),
        h("dd", { "data-field": name, ...(isVerbatim ? { "data-verbatim": "" } : {}) }, String(value)),
    );

const StatusSection = ({ status }: { status: Status }) =>
    h(
        "section",
        { class: "status-daemon" },
        h("h3", null, "Daemon"),
        h(
            "dl",
            null,
            field("Phase", "phase", status.phase),
            field("Started", "startedAt", status.startedAt),
            field("The Intern", "intern", status.versions.intern),
            field("pi", "pi", status.versions.pi),
            field("Config directory", "configDir", status.instance.configDir, true),
            field("State directory", "stateDir", status.instance.stateDir, true),
            field("Data directory", "dataDir", status.instance.dataDir, true),
            field("Runtime directory", "runtimeDir", status.instance.runtimeDir, true),
            field("Worker threads", "workerThreadCount", status.workerThreads.count),
            field("Worker threads in use", "workerThreadsInUse", status.workerThreads.inUse),
            field("Worker threads waiting", "workerThreadsWaiting", status.workerThreads.waiting.length),
        ),
    );

const NoModelSection = ({ message }: { message: string }) =>
    h("section", { class: "status-no-model" }, h("h3", null, "No default model"), h("p", null, message));

const usageRows = (kind: "model" | "tool", bucket: Record<string, Totals>) =>
    Object.entries(bucket).map(([name, totals]) =>
        h(
            "li",
            { class: "usage-row", "data-kind": kind, "data-name": name, "data-total-tokens": totals.totalTokens },
            `${kind} ${name}: ${totals.input} in, ${totals.output} out, ${totals.totalTokens} tokens, cost ${totals.cost.total}`,
        ),
    );

const UsageSection = ({ usage }: { usage: UsageReport }) => {
    const rows = [...usageRows("model", usage.models), ...usageRows("tool", usage.tools)];
    return h(
        "section",
        { class: "status-usage-section" },
        h("h3", null, "Usage"),
        h(
            "section",
            { class: "status-usage status-usage-total" },
            h("h4", null, "Total"),
            rows.length === 0 ? h("p", null, "No usage yet") : h("ul", null, rows),
        ),
    );
};

const ModelsSection = ({ models }: { models: ModelSummary[] }) =>
    h(
        "section",
        { class: "status-models" },
        h("h3", null, "Models"),
        h(
            "ul",
            null,
            models.map(({ model, thinkingLevels }) =>
                h(
                    "li",
                    { class: "status-model", "data-model": model, key: model },
                    h("code", null, model),
                    " ",
                    h("span", { class: "status-model-levels" }, thinkingLevels.join(", ")),
                ),
            ),
        ),
    );

/** The daemon's state, the usage and the models, kept current. */
export const StatusPage = ({ feed }: { feed: FeedConnection | null | undefined }) => {
    const [status, setStatus] = useState<Status | undefined>(undefined);
    const [usage, setUsage] = useState<UsageReport | undefined>(undefined);
    // Kept for the health conditions; the page shows nothing from it yet, and only marks its root with each account's
    // status and last check, so a test can see that a status delta reached it.
    const [mailAccounts, setMailAccounts] = useState<MailAccountView[] | undefined>(undefined);
    const [models, setModels] = useState<ModelSummary[] | undefined>(undefined);
    const notice = useContext(noDefaultModel);
    const [failure, setFailure] = useState<{ error: unknown } | undefined>(undefined);

    useEffect(() => {
        // `undefined` means the tab is still connecting: the first read waits for the feed.
        if (feed === undefined) return;
        let isClosed = false;
        // Reads of one kind overlap and finish in any order: only the one that started last may show what it read.
        // The kinds are independent, so each has its own counter.
        const load = <T>(read: () => Promise<T>, show: (value: T) => void) => {
            let latestRead = 0;
            return async () => {
                const thisRead = ++latestRead;
                try {
                    const value = await read();
                    if (isClosed || thisRead !== latestRead) return;
                    show(value);
                    setFailure(undefined);
                } catch (error) {
                    if (!isClosed && thisRead === latestRead) setFailure({ error });
                }
            };
        };
        const loadStatus = load(readStatus, setStatus);
        const loadUsage = load(readUsage, setUsage);
        const loadModels = load(readModels, setModels);
        const readState = throttled(() => void Promise.all([loadStatus(), loadUsage()]), REFRESH_INTERVAL_MS);
        const loadMail = load(readMail, setMailAccounts);
        const refresh: Refresh = {
            readState,
            readModels: () => void loadModels(),
            readMail: () => void loadMail(),
            applyMailStatus: (delta) =>
                setMailAccounts((accounts) =>
                    accounts === undefined ? accounts : applyStatusDelta({ accounts, notice: {} }, delta).accounts,
                ),
            readAll: () => void Promise.all([loadStatus(), loadUsage(), loadModels(), loadMail()]),
        };
        mountedRefresh = refresh;
        if (feed !== null) attachFeed(feed);
        refresh.readAll();
        const periodicRead = setInterval(readState, PERIODIC_READ_MS);
        return () => {
            isClosed = true;
            clearInterval(periodicRead);
            if (mountedRefresh === refresh) mountedRefresh = undefined;
        };
    }, [feed]);

    const parts: ComponentChild[] = [
        failure !== undefined ? h(RefusalMessage, { error: failure.error }) : null,
        notice === null ? null : h(NoModelSection, { message: notice.message }),
        status === undefined ? null : h(StatusSection, { status }),
        usage === undefined ? null : h(UsageSection, { usage }),
        models === undefined ? null : h(ModelsSection, { models }),
        h(ExportDownload, null),
    ];
    const mailMarks = mailAccounts?.map(({ name, status, lastCheck }) => ({ name, status, lastCheck }));
    return h("div", { class: "status", "data-mail-accounts": JSON.stringify(mailMarks ?? []) }, ...parts);
};

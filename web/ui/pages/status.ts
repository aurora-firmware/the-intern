/**
 * The Status page (S-006 REQ-011): the daemon's state as `daemon.status` reports it, the usage in total (`usage.get`),
 * the available models and thinking levels (`models.list`), and the mail accounts (`mail.accounts.list`) it keeps for
 * the health conditions. Status and the usage total are read on opening, after each instance delta at most once a
 * second, and every 10 seconds while the page is open; the models after a `settings_changed` delta, and the accounts
 * after a `settings_changed` delta of a mail section. A `mail_account_status` delta sets that account's status with no
 * read. Each new instance snapshot reads all of them again.
 */
import { type ComponentChild, h } from "preact";
import { useEffect, useState } from "preact/hooks";
import { listen } from "../components/activity.ts";
import { ExportDownload } from "../components/export_download.ts";
import { RefusalMessage } from "../components/refusal.ts";
import { type FeedConnection, pageClient } from "../feed_connection.ts";
import { type HealthCondition, healthOf, type SignInPart, signInSteps } from "../model/health.ts";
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
    defaultModel: { model: string; thinkingLevel?: string } | null;
    noDefaultModel: { piAgentDir: string } | null;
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

type Mark = "ok" | "warning" | "blocking" | "info";

const MARK_WORDS: Record<Mark, string> = {
    ok: "OK",
    warning: "Warning",
    blocking: "Needs a team member",
    info: "Info",
};

const markOf = (conditions: HealthCondition[]): Mark =>
    conditions.some((condition) => condition.severity === "blocking")
        ? "blocking"
        : conditions.length > 0
          ? "warning"
          : "ok";

const Check = ({
    name,
    mark,
    className,
    children,
}: {
    name: string;
    mark: Mark;
    className?: string;
    children?: ComponentChild;
}) =>
    h(
        "li",
        {
            class: `status-check status-mark-${mark}${className === undefined ? "" : ` ${className}`}`,
            "data-check": name,
        },
        h("span", { class: "status-lamp", "aria-hidden": "true" }),
        h("strong", null, name),
        " ",
        h("span", { class: "status-state" }, MARK_WORDS[mark]),
        h("div", { class: "status-check-detail" }, children),
    );

const signInText = (parts: SignInPart[]) =>
    parts.map((part) => ("code" in part ? h("code", null, part.code) : part.text));

const HealthSection = ({ status, accounts }: { status: Status; accounts: MailAccountView[] }) => {
    const health = healthOf(status, accounts);
    const phase = health.conditions.filter((condition) => condition.kind === "phase");
    const model = health.conditions.filter((condition) => condition.kind === "no_default_model");
    const mail = health.conditions.filter((condition) => condition.kind === "mail_account");
    const verdict = {
        nothing: { mark: "ok", text: "Everything is up" },
        warnings: { mark: "warning", text: "Up, with a warning" },
        blocking: { mark: "blocking", text: "Needs a team member" },
    }[health.outcome] as { mark: Mark; text: string };
    const { piAgentDir } = status.noDefaultModel ?? { piAgentDir: null };
    return h(
        "section",
        { class: "status-health" },
        h(
            "h3",
            { class: `status-verdict status-mark-${verdict.mark}` },
            h("span", { class: "status-lamp", "aria-hidden": "true" }),
            verdict.text,
        ),
        h(
            "ul",
            { class: "status-checks" },
            h(Check, { name: "Service", mark: markOf(phase) }, status.phase),
            h(
                Check,
                {
                    name: "Default model",
                    mark: markOf(model),
                    className: status.defaultModel === null ? "status-no-model" : undefined,
                },
                status.defaultModel === null
                    ? [
                          "None. ",
                          piAgentDir === null
                              ? "Sign in to pi and choose a default model."
                              : signInText(signInSteps(piAgentDir)),
                      ]
                    : status.defaultModel.model,
            ),
            h(
                Check,
                { name: "Mail accounts", mark: markOf(mail) },
                mail.length === 0
                    ? "Every account is ready"
                    : h(
                          "ul",
                          null,
                          mail.map((condition) =>
                              condition.kind === "mail_account"
                                  ? h(
                                        "li",
                                        { key: condition.name },
                                        h("a", { href: condition.href }, condition.name),
                                        ` (${condition.accountKind}): ${condition.status.replaceAll("_", " ")}`,
                                    )
                                  : null,
                          ),
                      ),
            ),
            h(
                Check,
                { name: "Agents working", mark: "info" },
                `${status.workerThreads.inUse} of ${status.workerThreads.count} worker threads in use, ` +
                    `${status.workerThreads.waiting.length} conversations waiting`,
            ),
        ),
    );
};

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
    // The root also carries each account's status and last check, so a test can see that a status delta reached it.
    const [mailAccounts, setMailAccounts] = useState<MailAccountView[] | undefined>(undefined);
    const [models, setModels] = useState<ModelSummary[] | undefined>(undefined);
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
        status === undefined ? null : h(HealthSection, { status, accounts: mailAccounts ?? [] }),
        status === undefined ? null : h(StatusSection, { status }),
        usage === undefined ? null : h(UsageSection, { usage }),
        models === undefined ? null : h(ModelsSection, { models }),
        h(ExportDownload, null),
    ];
    const mailMarks = mailAccounts?.map(({ name, status, lastCheck }) => ({ name, status, lastCheck }));
    return h("div", { class: "status", "data-mail-accounts": JSON.stringify(mailMarks ?? []) }, ...parts);
};

/**
 * The Status page (S-006 REQ-011): the daemon's state as `daemon.status` reports it, the usage in total (`usage.get`),
 * the available models and thinking levels (`models.list`), and the mail accounts (`mail.accounts.list`) it keeps for
 * the health conditions. Status and the usage total are read on opening, after each instance delta at most once a
 * second, and every 10 seconds while the page is open; the models after a `settings_changed` delta, and the accounts
 * after a `settings_changed` delta of a mail section. A `mail_account_status` delta sets that account's status with no
 * read. Each new instance snapshot reads all of them again. A button checks the connection of the models with a pi
 * agent error (`models.check`), and the page then reads the status once more.
 */
import { type ComponentChild, Fragment, h } from "preact";
import { useContext, useEffect, useState } from "preact/hooks";
import { listen } from "../components/activity.ts";
import { isConnected } from "../components/connection_banner.ts";
import { ExportDownload } from "../components/export_download.ts";
import { byProvider, type ModelSummary, ProviderModels } from "../components/provider_models.ts";
import { RefusalMessage, refusalText } from "../components/refusal.ts";
import { type FeedConnection, pageClient } from "../feed_connection.ts";
import { type HealthCondition, healthOf, type ModelError } from "../model/health.ts";
import {
    applyStatusDelta,
    type MailAccountView,
    type MailDelta,
    type MailStatusDelta,
    needsReload,
} from "../model/mail.ts";
import { costText, tokenText } from "../model/number_text.ts";
import { throttled } from "../model/throttle.ts";
import { timeText } from "../model/time_text.ts";
import { rowTotals } from "../model/usage.ts";

const REFRESH_INTERVAL_MS = 1000;
const PERIODIC_READ_MS = 10_000;

type Totals = { input: number; output: number; totalTokens: number; cost: { total: number } };
type UsageReport = { models: Record<string, Totals>; tools: Record<string, Totals> };
type Status = {
    phase: string;
    defaultModel: { model: string; thinkingLevel?: string } | null;
    noDefaultModel: { message: string } | null;
    modelErrors: ModelError[];
    startedAt: string;
    versions: { intern: string; pi: string };
    instance: { configDir: string; stateDir: string; dataDir: string; runtimeDir: string };
    workerThreads: { count: number; inUse: number; waiting: unknown[] };
};
/** What a part of the page holds: nothing yet (being read), its data, a refusal of its latest read, or data and refusal. */
type Read<T> = { value?: T; failure?: { error: unknown } };
type Refresh = {
    readState: () => void;
    /** Reads the status now, whatever was read before. */
    readStatusNow: () => Promise<void>;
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

const field = (label: string, name: string, value: ComponentChild, isVerbatim = false) =>
    h(
        "div",
        null,
        h("dt", null, label),
        h("dd", { "data-field": name, ...(isVerbatim ? { "data-verbatim": "" } : {}) }, value),
    );

const AGO_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
    ["day", 86_400],
    ["hour", 3600],
    ["minute", 60],
    ["second", 1],
];

/** How long before `now` the time `at` was, in the browser's language ("3 days ago"). */
const howLongAgo = (at: string, now: Date): string => {
    const seconds = Math.round((Date.parse(at) - now.getTime()) / 1000);
    const [unit, size] = AGO_UNITS.find(([, each]) => Math.abs(seconds) >= each) ?? ["second", 1];
    return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(Math.trunc(seconds / size), unit);
};

/** When the service started, in local time, and how long ago. */
const StartedLine = ({ startedAt }: { startedAt: string }) => {
    const now = new Date();
    return h(
        "p",
        { class: "status-started caption" },
        "Running since ",
        h(
            "span",
            { "data-field": "startedAt" },
            h("span", { class: "status-started-time" }, timeText(startedAt, now)),
            ", ",
            h("span", { class: "status-started-ago" }, howLongAgo(startedAt, now)),
        ),
    );
};

/** The versions and the four folders, folded away. */
const FactsSection = ({ status }: { status: Status }) =>
    h(
        "div",
        { class: "status-facts" },
        h(
            "details",
            { class: "status-details" },
            h("summary", null, "Versions and folders"),
            h(
                "dl",
                null,
                field("The Intern", "intern", status.versions.intern),
                field("pi", "pi", status.versions.pi),
                field("Config directory", "configDir", status.instance.configDir, true),
                field("State directory", "stateDir", status.instance.stateDir, true),
                field("Data directory", "dataDir", status.instance.dataDir, true),
                field("Runtime directory", "runtimeDir", status.instance.runtimeDir, true),
            ),
        ),
    );

/** Shows the data of a read part, or says it is being read, and gives the refusal of its read in the part. */
const readPart = <T>(read: Read<T>, show: (value: T) => ComponentChild, reading?: ComponentChild) =>
    h(
        Fragment,
        null,
        read.failure === undefined ? null : h(RefusalMessage, { error: read.failure.error }),
        read.value !== undefined
            ? show(read.value)
            : read.failure !== undefined && refusalText(read.failure.error) !== undefined
              ? null
              : (reading ?? h("p", { role: "status" }, "Reading…")),
    );

/** Grey bars standing for content not read yet; the "Reading…" text beside them says so in words. */
const Placeholder = ({ lines }: { lines: number }) =>
    h(
        "div",
        { class: "status-placeholder", "aria-hidden": "true" },
        Array.from({ length: lines }, (_, index) => h("span", { key: index })),
    );

const readingWith = (lines: number) =>
    h(Fragment, null, h("p", { role: "status" }, "Reading…"), h(Placeholder, { lines }));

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

/** The message with each backtick span shown as code and no backtick character left. */
const messageParts = (message: string) =>
    message.split("`").map((part, index) => (index % 2 === 1 ? h("code", null, part) : part));

/** Each item with a comma after all but the last, or "None". */
const commaList = (items: ComponentChild[]) =>
    items.length === 0 ? "None" : items.flatMap((item, index) => (index === 0 ? [item] : [", ", item]));

const jobLink = (number: string) => h("a", { href: `#/jobs/${number}`, key: number }, number);

/** A conversation an error affects: the job's number or the front desk, its role and its id. */
const affectedConversation = ({ conversationId, job, role }: ModelError["conversations"][number]) =>
    h(
        "li",
        { key: conversationId },
        job === null
            ? h("a", { href: "#/desk" }, "front desk")
            : h(Fragment, null, jobLink(job), ", ", h("span", { "data-verbatim": "" }, role)),
        " (conversation ",
        h("span", { "data-verbatim": "" }, conversationId),
        ")",
    );

/** One pi agent error in full: the condition it gives says which model can't be used and what to do (S-006 REQ-011). */
const ModelErrorCondition = ({ error }: { error: ModelError }) =>
    h(
        "div",
        { class: "status-condition status-model-error" },
        h("h4", null, "Pi agent error on ", h("code", null, error.model)),
        h(
            "dl",
            null,
            field("Message", "message", error.message, true),
            field("Since", "since", h("time", { dateTime: error.since }, timeText(error.since, new Date()))),
            field("Affected jobs", "jobs", commaList(error.jobs.map(jobLink))),
            field(
                "Affected conversations",
                "conversations",
                error.conversations.length === 0
                    ? "None"
                    : h("ul", null, error.conversations.map(affectedConversation)),
            ),
            field("What to do", "whatToDo", error.whatToDo),
        ),
    );

/** The answer of `models.check`. */
type CheckResult = { cleared: string[]; kept: { model: string; message: string }[] };

const checkModels = async (): Promise<CheckResult> => (await pageClient().invoke("models.check", {})) as CheckResult;

/** What the check button's latest press gave: it is running, its answer, or why it failed. */
type CheckState = { isRunning?: true; result?: CheckResult; failure?: Error };

/** What a finished check says: what cleared and what stays, or that there was nothing to check. */
const CheckOutcome = ({ result }: { result: CheckResult }) =>
    h(
        Fragment,
        null,
        result.cleared.length === 0 && result.kept.length === 0 ? h("p", null, "Nothing needed checking.") : null,
        result.cleared.length === 0
            ? null
            : h(
                  "p",
                  { "data-result": "cleared" },
                  "Cleared: ",
                  commaList(result.cleared.map((model) => h("code", { key: model }, model))),
              ),
        result.kept.length === 0
            ? null
            : h(
                  "div",
                  { "data-result": "kept" },
                  h("p", null, "These stay:"),
                  h(
                      "ul",
                      null,
                      result.kept.map(({ model, message }) =>
                          h(
                              "li",
                              { key: model },
                              h("code", null, model),
                              ": ",
                              h("span", { "data-verbatim": "" }, message),
                          ),
                      ),
                  ),
              ),
    );

/** The button that checks the connection of the models with a pi agent error (S-006 REQ-011). */
const ConnectionCheck = () => {
    const connected = useContext(isConnected);
    const [check, setCheck] = useState<CheckState>({});
    const run = async () => {
        setCheck({ isRunning: true });
        try {
            const result = await checkModels();
            // The errors the page lists are those of its status read, so it reads again before it says what stays.
            await mountedRefresh?.readStatusNow();
            setCheck({ result });
        } catch (error) {
            setCheck({ failure: error as Error });
        }
    };
    return h(
        "div",
        { class: "status-connection" },
        h(
            "button",
            {
                type: "button",
                class: "button button-outline status-check-button",
                disabled: !connected || check.isRunning === true,
                onClick: () => void run(),
            },
            "Check the connection",
        ),
        h(
            "div",
            { class: "status-check-result", "aria-live": "polite" },
            check.isRunning ? h("p", null, "Checking the connection…") : null,
            check.result === undefined ? null : h(CheckOutcome, { result: check.result }),
        ),
        check.failure === undefined
            ? null
            : h("div", { class: "error refusal", role: "alert", "data-verbatim": "" }, check.failure.message),
    );
};

const HealthSection = ({ status, mail: mailRead }: { status: Status; mail: Read<MailAccountView[]> }) => {
    const health = healthOf(status, mailRead.value ?? []);
    const phase = health.conditions.filter((condition) => condition.kind === "phase");
    const model = health.conditions.filter((condition) => condition.kind === "no_default_model");
    const modelErrors = health.conditions.filter((condition) => condition.kind === "model_error");
    const mail = health.conditions.filter((condition) => condition.kind === "mail_account");
    const verdict = {
        nothing: { mark: "ok", text: "Everything is up" },
        warnings: { mark: "warning", text: "Up, with a warning" },
        blocking: { mark: "blocking", text: "Needs a team member" },
    }[health.outcome] as { mark: Mark; text: string };
    const message = status.noDefaultModel?.message ?? null;
    return h(
        Fragment,
        null,
        h(
            "div",
            { class: `status-verdict-row status-mark-${verdict.mark}` },
            h("span", { class: "status-lamp status-lamp-large", "aria-hidden": "true" }),
            h(
                "div",
                null,
                h("h3", { class: "status-verdict" }, verdict.text),
                h(StartedLine, { startedAt: status.startedAt }),
            ),
        ),
        h(
            "ul",
            { class: "status-checks" },
            h(Check, { name: "Service", mark: markOf(phase) }, status.phase),
            h(
                Check,
                { name: "Default model", mark: markOf(model) },
                status.defaultModel === null ? "None" : status.defaultModel.model,
            ),
            h(
                Check,
                { name: "Mail accounts", mark: markOf(mail) },
                readPart(mailRead, () =>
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
            ),
            h(
                Check,
                { name: "Agents working", mark: "info" },
                `${status.workerThreads.inUse} of ${status.workerThreads.count} worker threads in use, ` +
                    `${status.workerThreads.waiting.length} conversations waiting`,
            ),
        ),
        status.defaultModel === null
            ? h(
                  "p",
                  { class: "status-no-model status-condition" },
                  h("strong", null, "No default model."),
                  " ",
                  message === null ? "Choose a default model." : messageParts(message),
                  " ",
                  h("a", { href: "#/models" }, "Models page"),
              )
            : null,
        modelErrors.map(({ error }) => h(ModelErrorCondition, { key: error.model, error })),
        h(ConnectionCheck, null),
        h(FactsSection, { status }),
    );
};

const usageLines = (kind: "model" | "tool", bucket: Record<string, Totals>) =>
    Object.entries(bucket).map(([name, totals]) =>
        h(
            "tr",
            {
                class: "status-usage-line",
                key: `${kind} ${name}`,
                "data-kind": kind,
                "data-name": name,
                "data-total-tokens": totals.totalTokens,
            },
            h("td", null, name),
            h("td", { class: "status-number" }, tokenText(totals.input)),
            h("td", { class: "status-number" }, tokenText(totals.output)),
            h("td", { class: "status-number" }, costText(totals.cost.total)),
        ),
    );

const UsageTable = ({
    title,
    kind,
    bucket,
}: {
    title: string;
    kind: "model" | "tool";
    bucket: Record<string, Totals>;
}) =>
    h(
        "table",
        { class: "status-usage-table", "data-usage-by": kind },
        h("caption", null, title),
        h(
            "thead",
            null,
            h(
                "tr",
                null,
                h("th", null, kind === "model" ? "Model" : "Tool"),
                h("th", { class: "status-number" }, "Tokens in"),
                h("th", { class: "status-number" }, "Tokens out"),
                h("th", { class: "status-number" }, "Cost"),
            ),
        ),
        h("tbody", null, usageLines(kind, bucket)),
    );

const UsageSection = ({ usage }: { usage: UsageReport }) => {
    const total = rowTotals(usage);
    return h(
        "section",
        { class: "status-usage status-usage-total" },
        h(
            "dl",
            { class: "status-usage-sum" },
            field("Cost", "usage-cost", costText(total.cost)),
            field("Tokens in", "usage-input", tokenText(total.input)),
            field("Tokens out", "usage-output", tokenText(total.output)),
        ),
        Object.keys(usage.models).length === 0
            ? null
            : h(UsageTable, { title: "By model", kind: "model", bucket: usage.models }),
        Object.keys(usage.tools).length === 0
            ? null
            : h(UsageTable, { title: "By tool", kind: "tool", bucket: usage.tools }),
    );
};

const ModelsList = ({ models, defaultModel }: { models: ModelSummary[]; defaultModel: string | null }) =>
    h(
        "div",
        { class: "status-providers" },
        [...byProvider(models)].map(([provider, own]) =>
            h(ProviderModels, { key: provider, provider, models: own, defaultModel }),
        ),
    );

/** The daemon's state, the usage and the models, kept current. */
export const StatusPage = ({ feed }: { feed: FeedConnection | null | undefined }) => {
    const [status, setStatus] = useState<Read<Status>>({});
    const [usage, setUsage] = useState<Read<UsageReport>>({});
    // The root also carries each account's status and last check, so a test can see that a status delta reached it.
    const [mailAccounts, setMailAccounts] = useState<Read<MailAccountView[]>>({});
    const [models, setModels] = useState<Read<ModelSummary[]>>({});

    useEffect(() => {
        // `undefined` means the tab is still connecting: the first read waits for the feed.
        if (feed === undefined) return;
        let isClosed = false;
        // Reads of one kind overlap and finish in any order: only the one that started last may show what it read.
        // The kinds are independent, so each has its own counter, and each part keeps its own refusal.
        const load = <T>(read: () => Promise<T>, show: (update: (previous: Read<T>) => Read<T>) => void) => {
            let latestRead = 0;
            return async () => {
                const thisRead = ++latestRead;
                try {
                    const value = await read();
                    if (isClosed || thisRead !== latestRead) return;
                    show(() => ({ value }));
                } catch (error) {
                    if (!isClosed && thisRead === latestRead) show((previous) => ({ ...previous, failure: { error } }));
                }
            };
        };
        const loadStatus = load(readStatus, setStatus);
        const loadUsage = load(readUsage, setUsage);
        const loadModels = load(readModels, setModels);
        const readState = throttled(() => void Promise.all([loadStatus(), loadUsage()]), REFRESH_INTERVAL_MS);
        const loadMail = load(readMail, setMailAccounts);
        // A read of the accounts is a picture from before a status delta that arrives while it is under way, and it
        // would put the older status back. So a delta that comes during a read makes the page read again.
        let statusDeltas = 0;
        const loadMailCurrent = async (): Promise<void> => {
            const seen = statusDeltas;
            await loadMail();
            if (statusDeltas !== seen && !isClosed) await loadMailCurrent();
        };
        const refresh: Refresh = {
            readState,
            readStatusNow: loadStatus,
            readModels: () => void loadModels(),
            readMail: () => void loadMailCurrent(),
            applyMailStatus: (delta) => {
                statusDeltas += 1;
                setMailAccounts((previous) =>
                    previous.value === undefined
                        ? previous
                        : {
                              ...previous,
                              value: applyStatusDelta({ accounts: previous.value, notice: {} }, delta).accounts,
                          },
                );
            },
            readAll: () => void Promise.all([loadStatus(), loadUsage(), loadModels(), loadMailCurrent()]),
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

    const mailMarks = mailAccounts.value?.map(({ name, status, lastCheck }) => ({ name, status, lastCheck }));
    return h(
        "div",
        { class: "status", "data-mail-accounts": JSON.stringify(mailMarks ?? []) },
        h("p", { class: "page-intro" }, "Is The Intern healthy, what has it spent, and which models can it use."),
        h(
            "div",
            { class: "status-lead" },
            h(
                "section",
                { class: "status-health card" },
                readPart(
                    status,
                    (value) => h(HealthSection, { status: value, mail: mailAccounts }),
                    h(
                        Fragment,
                        null,
                        h(
                            "div",
                            { class: "status-verdict-row status-reading" },
                            h("span", { class: "status-lamp status-lamp-large", "aria-hidden": "true" }),
                            h("p", { role: "status" }, "Reading…"),
                        ),
                        h(Placeholder, { lines: 2 }),
                    ),
                ),
            ),
            h(ExportDownload, null),
        ),
        h(
            "section",
            { class: "status-usage-section" },
            h(
                "header",
                { class: "status-section-heading" },
                h("h3", null, "Usage, all time"),
                h("a", { href: "#/usage" }, "Usage per conversation", h("span", { "aria-hidden": "true" }, " →")),
            ),
            h(
                "div",
                { class: "card" },
                readPart(usage, (value) => h(UsageSection, { usage: value }), readingWith(3)),
            ),
        ),
        h(
            "section",
            { class: "status-models" },
            h("header", { class: "status-section-heading" }, h("h3", null, "Models")),
            readPart(
                models,
                (value) => h(ModelsList, { models: value, defaultModel: status.value?.defaultModel?.model ?? null }),
                h("div", { class: "card" }, readingWith(1)),
            ),
        ),
    );
};

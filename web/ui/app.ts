import { h, render } from "preact";
import { ConnectionBanner, isConnected } from "./components/connection_banner.ts";
import { noDefaultModel } from "./components/no_model_banner.ts";
import { instanceView, modelErrors, shell } from "./components/shell.ts";
import { connectFeed, type FeedConnection } from "./feed_connection.ts";
import type { NoDefaultModelNotice } from "./feed_hub.ts";
import type { ModelError } from "./model/health.ts";
import type { InstanceView } from "./model/instance_view.ts";
import { parseRoute, type Route } from "./model/routes.ts";
import { BoardPage } from "./pages/board.ts";
import { DeskPage } from "./pages/desk.ts";
import { JobPage } from "./pages/job.ts";
import { MailPage, type MailRoute } from "./pages/mail.ts";
import { ModelsPage } from "./pages/models.ts";
import { RemindersPage } from "./pages/reminders.ts";
import { RolesPage } from "./pages/roles.ts";
import { SchedulesPage } from "./pages/schedules.ts";
import { StatusPage } from "./pages/status.ts";
import { UsagePage } from "./pages/usage.ts";
import { WorkspacesPage } from "./pages/workspaces.ts";

type PageName = Exclude<Route["page"], "unknown" | "role" | "mail_new" | "mail_account">;

/** The page a route is part of: a role's own page is the Roles page's, and the add sequence and an account the Mail page's. */
const pageOf = (route: Route): PageName => {
    if (route.page === "unknown") return "board";
    if (route.page === "role") return "roles";
    return route.page === "mail_new" || route.page === "mail_account" ? "mail" : route.page;
};

/** The headings of the pages. */
const PAGE_HEADINGS: Record<PageName, string> = {
    board: "Board",
    job: "Job",
    desk: "Front desk",
    roles: "Roles",
    workspaces: "Workspaces",
    schedules: "Schedules",
    mail: "Mail",
    models: "Models",
    status: "Status",
    usage: "Usage report",
    reminders: "Reminders",
};

/** The pages reached from another page, with the link back to it. */
const BACK_LINKS: Partial<Record<PageName, { href: string; label: string }>> = {
    usage: { href: "#/status", label: "Status" },
    reminders: { href: "#/desk", label: "Front desk" },
};

const showRoute = (route: Route) => {
    // A part of a page has its page's heading and sidebar link.
    const page = pageOf(route);
    // The Usage report has no sidebar link: it is reached from the Status page, whose link stays marked. The Reminders
    // page has none either, and is reached from the Front desk page's card.
    const backLink = BACK_LINKS[page];
    return h(
        shell,
        { active: page === "usage" ? "status" : page },
        h(ConnectionBanner, null),
        backLink === undefined
            ? null
            : h(
                  "p",
                  { class: "page-back" },
                  h("a", { href: backLink.href }, h("span", { "aria-hidden": "true" }, "← "), backLink.label),
              ),
        // The Board and the Job page draw their own heading row: the Board's holds the search, the Job page's the job.
        page === "board" || page === "job" ? null : h("h2", { class: "page-heading" }, PAGE_HEADINGS[page]),
        page === "board" ? h(BoardPage, { feed }) : null,
        route.page === "desk" ? h(DeskPage, { feed }) : null,
        page === "roles" ? h(RolesPage, { feed, role: route.page === "role" ? route.name : undefined }) : null,
        route.page === "workspaces" ? h(WorkspacesPage, { feed }) : null,
        route.page === "schedules" ? h(SchedulesPage, { feed }) : null,
        page === "mail" ? h(MailPage, { feed, route: route as MailRoute }) : null,
        route.page === "models" ? h(ModelsPage, { feed }) : null,
        route.page === "status" ? h(StatusPage, { feed }) : null,
        route.page === "usage" ? h(UsagePage, { feed }) : null,
        route.page === "reminders" ? h(RemindersPage, { feed }) : null,
        route.page === "job" ? h(JobPage, { feed, number: route.number, key: route.number }) : null,
    );
};

let connected = true;
let notice: NoDefaultModelNotice | null = null;
let view: InstanceView | undefined;
let errors: readonly ModelError[] = [];
/** `undefined` while the tab connects, `null` when it could not. */
let feed: FeedConnection | null | undefined;

/** The page waits for the instance view, so its content never shows without the Blocked count and the running marker; a tab that cannot connect shows the page with its banner at once. */
const isWaitingForView = () => view === undefined && connected && feed !== null;

const renderCurrentRoute = () => {
    if (isWaitingForView()) {
        render(null, document.body);
        return;
    }
    render(
        h(
            isConnected.Provider,
            { value: connected },
            h(
                noDefaultModel.Provider,
                { value: notice },
                h(
                    modelErrors.Provider,
                    { value: errors },
                    h(instanceView.Provider, { value: view }, showRoute(parseRoute(window.location.hash))),
                ),
            ),
        ),
        document.body,
    );
};

const setConnected = (value: boolean) => {
    connected = value;
    renderCurrentRoute();
};

window.addEventListener("hashchange", renderCurrentRoute);
renderCurrentRoute();
connectFeed().then(
    (connection) => {
        connection.onConnection(setConnected);
        connection.onNoDefaultModel((value) => {
            notice = value;
            renderCurrentRoute();
        });
        connection.onModelErrors((value) => {
            errors = value;
            renderCurrentRoute();
        });
        connection.onInstanceView((value) => {
            view = value;
            renderCurrentRoute();
        });
        feed = connection;
        renderCurrentRoute();
    },
    (error) => {
        console.error("The tab could not connect to the feed", error);
        feed = null;
        setConnected(false);
    },
);

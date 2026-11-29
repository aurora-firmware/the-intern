import { type ComponentChildren, createContext, Fragment, h } from "preact";
import { useContext } from "preact/hooks";
import type { InstanceView } from "../model/instance_view.ts";
import { NoModelBanner } from "./no_model_banner.ts";

export type ShellPage = "board" | "desk" | "roles" | "workspaces" | "status" | "schedules" | "mail" | "job";

const LINKS: { page: ShellPage; label: string; href: string }[] = [
    { page: "board", label: "Board", href: "#/" },
    { page: "desk", label: "Front desk", href: "#/desk" },
    { page: "roles", label: "Roles", href: "#/roles" },
    { page: "workspaces", label: "Workspaces", href: "#/workspaces" },
    { page: "schedules", label: "Schedules", href: "#/schedules" },
    { page: "mail", label: "Mail", href: "#/mail" },
    { page: "status", label: "Status", href: "#/status" },
];

/** The instance view the worker sent, or `undefined` until it has; the shell shows the Blocked count and the running marker from it, above each page. */
export const instanceView = createContext<InstanceView | undefined>(undefined);

/** Until the worker has sent a view the bar stands with no count, so a page shows it from its first render and never a false zero. */
const NeedsMe = () => {
    const view = useContext(instanceView);
    return h(
        "div",
        { class: "needs-me" },
        h("a", { href: "#/" }, view === undefined ? "Blocked" : `${view.blockedJobs.length} Blocked`),
        h(
            "p",
            { class: "agent-marker", role: "status" },
            view === undefined
                ? "Checking for a running agent"
                : view.agentRunning
                  ? "An agent is running"
                  : "No agent is running",
        ),
    );
};

export type ShellProps = {
    /** The page being shown; its sidebar link is marked active. The Job page has no link. */
    active: ShellPage;
    children?: ComponentChildren;
};

/** The frame every page sits in, as two siblings of the flex body: the Dark Blue sidebar with the white logo and the page links, and the content area. */
export const shell = ({ active, children }: ShellProps) =>
    h(
        Fragment,
        null,
        h(
            "nav",
            { class: "sidebar" },
            h("img", {
                src: "assets/brand/logo.svg",
                alt: "Aurora Firmware",
                width: 96,
                height: 96,
                style: "margin: 0 1.5rem 1rem",
            }),
            h("div", { class: "app-title" }, "The Intern"),
            ...LINKS.map((link) =>
                h("a", { href: link.href, "aria-current": link.page === active ? "page" : undefined }, link.label),
            ),
        ),
        h("main", null, h(NeedsMe, null), h(NoModelBanner, null), children),
    );

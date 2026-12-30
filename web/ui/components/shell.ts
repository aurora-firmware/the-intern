import { type ComponentChildren, createContext, Fragment, h } from "preact";
import { useContext } from "preact/hooks";
import type { ModelError } from "../model/health.ts";
import type { InstanceView } from "../model/instance_view.ts";
import { NoModelBanner } from "./no_model_banner.ts";

export type ShellPage =
    | "board"
    | "desk"
    | "roles"
    | "workspaces"
    | "status"
    | "schedules"
    | "mail"
    | "models"
    | "job"
    | "reminders";

const LINKS: { page: ShellPage; label: string; href: string }[] = [
    { page: "desk", label: "Front desk", href: "#/desk" },
    { page: "board", label: "Board", href: "#/" },
    { page: "roles", label: "Roles", href: "#/roles" },
    { page: "workspaces", label: "Workspaces", href: "#/workspaces" },
    { page: "schedules", label: "Schedules", href: "#/schedules" },
    { page: "mail", label: "Mail", href: "#/mail" },
    { page: "models", label: "Models", href: "#/models" },
    { page: "status", label: "Status", href: "#/status" },
];

/** The instance view the worker sent, or `undefined` until it has; the shell shows the Blocked count and the running marker from it, above each page. */
export const instanceView = createContext<InstanceView | undefined>(undefined);

/** The pi agent errors the worker's status checks report (S-002 REQ-024); empty until one is reported. */
export const modelErrors = createContext<readonly ModelError[]>([]);

/** The red light on the Status entry while there is a pi agent error (S-006 REQ-001). */
const StatusLight = () =>
    useContext(modelErrors).length === 0
        ? null
        : h("span", { class: "dot dot-blocked sidebar-light", role: "img", "aria-label": "A model can't be used" });

/** A coloured status dot; the text next to it says what it means. */
export const Dot = ({ tone }: { tone: "blocked" | "clear" | "running" | "idle" }) =>
    h("span", { class: `dot dot-${tone}`, "aria-hidden": "true" });

/** Whether an agent of the instance is running (S-006 REQ-024), with a blue or grey dot. */
export const AgentMarker = ({ isRunning }: { isRunning: boolean }) =>
    h(
        "span",
        { class: "agent-marker" },
        h(Dot, { tone: isRunning ? "running" : "idle" }),
        isRunning ? "An agent is running" : "No agent is running",
    );

/** The links to the Blocked jobs by short number, separated by commas. */
const BlockedLinks = ({ numbers }: { numbers: readonly string[] }) =>
    h(
        Fragment,
        null,
        ...numbers.flatMap((number, index) => [
            index === 0 ? null : ", ",
            h("a", { href: `#/jobs/${number}`, key: number }, h("strong", null, number)),
        ]),
    );

/**
 * What needs a team member (S-006 REQ-024): how many jobs are Blocked, a link to each, and whether an agent is
 * running. A red-tinted bar while a job is Blocked, a slim white one otherwise.
 */
const NeedsMe = () => {
    const view = useContext(instanceView);
    if (view === undefined) return null;
    const blocked = view.blockedJobs;
    const agent = h(AgentMarker, { isRunning: view.agentRunning });
    if (blocked.length === 0) {
        return h(
            "div",
            { class: "needs-me needs-me-quiet", role: "status" },
            h("span", { class: "needs-count" }, h(Dot, { tone: "clear" }), "Nothing is blocked"),
            agent,
        );
    }
    const only = blocked.length === 1 ? blocked[0] : undefined;
    return h(
        "div",
        { class: "needs-me needs-me-blocked", role: "status" },
        h("span", { class: "needs-count" }, h(Dot, { tone: "blocked" }), `${blocked.length} Blocked`),
        h(
            "span",
            { class: "needs-jobs" },
            h(BlockedLinks, { numbers: blocked }),
            only === undefined ? " need an answer" : " needs an answer",
        ),
        only === undefined
            ? h("a", { class: "needs-open", href: "#/" }, "Open the Board")
            : h("a", { class: "needs-open", href: `#/jobs/${only}` }, `Open ${only}`),
        agent,
    );
};

export type ShellProps = {
    /** The page being shown; its sidebar link is marked active. The Job page has no link. */
    active: ShellPage;
    children?: ComponentChildren;
};

/**
 * The frame every page sits in, as two siblings of the flex body: the Dark Blue sidebar with the white logo, the page
 * links and the Status entry's red light, and the content area.
 */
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
                h(
                    "a",
                    { href: link.href, "aria-current": link.page === active ? "page" : undefined },
                    link.label,
                    link.page === "status" ? h(StatusLight, null) : null,
                ),
            ),
        ),
        // The Front desk shows what needs a team member in its own side panel.
        h("main", null, active === "desk" ? null : h(NeedsMe, null), h(NoModelBanner, null), children),
    );

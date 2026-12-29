export type Route =
    | { page: "board" }
    | { page: "job"; number: string }
    | { page: "desk" }
    | { page: "roles" }
    | { page: "role"; name: string }
    | { page: "workspaces" }
    | { page: "schedules" }
    | { page: "mail" }
    | { page: "mail_new" }
    | { page: "mail_account"; name: string; tab: MailTab }
    | { page: "models" }
    | { page: "status" }
    | { page: "usage" }
    | { page: "reminders" }
    | { page: "unknown" };

/** The tabs of a mail account's page (S-009 REQ-018); `sending` is an owned account's. */
export const MAIL_TABS = ["triage", "senders", "sending", "connection"] as const;
export type MailTab = (typeof MAIL_TABS)[number];

const JOB_PREFIX = "#/jobs/";
const ROLE_PREFIX = "#/roles/";
const MAIL_PREFIX = "#/mail/";
const MAIL_NEW = "#/mail/new";
const FIXED_PAGES = new Map<string, Route>([
    ["#/desk", { page: "desk" }],
    ["#/roles", { page: "roles" }],
    ["#/workspaces", { page: "workspaces" }],
    ["#/schedules", { page: "schedules" }],
    ["#/mail", { page: "mail" }],
    ["#/models", { page: "models" }],
    ["#/status", { page: "status" }],
    ["#/usage", { page: "usage" }],
    ["#/reminders", { page: "reminders" }],
]);

export const parseRoute = (hash: string): Route => {
    if (hash === "" || hash === "#" || hash === "#/") {
        return { page: "board" };
    }
    if (hash.startsWith(JOB_PREFIX)) {
        const number = hash.slice(JOB_PREFIX.length);
        return number !== "" && !number.includes("/") ? { page: "job", number } : { page: "unknown" };
    }
    if (hash.startsWith(ROLE_PREFIX)) {
        const name = hash.slice(ROLE_PREFIX.length);
        if (name === "" || name.includes("/")) return { page: "unknown" };
        try {
            return { page: "role", name: decodeURIComponent(name) };
        } catch {
            return { page: "unknown" };
        }
    }
    if (hash === MAIL_NEW) return { page: "mail_new" };
    if (hash.startsWith(MAIL_PREFIX)) return parseMailAccount(hash.slice(MAIL_PREFIX.length));
    return FIXED_PAGES.get(hash) ?? { page: "unknown" };
};

/** `<name>/<tab>`: an account's page. The name alone is no address, since an account may be named `new`. */
const parseMailAccount = (rest: string): Route => {
    const [name, tab, ...more] = rest.split("/");
    const known = MAIL_TABS.find((candidate) => candidate === tab);
    if (name === undefined || name === "" || known === undefined || more.length > 0) return { page: "unknown" };
    try {
        return { page: "mail_account", name: decodeURIComponent(name), tab: known };
    } catch {
        return { page: "unknown" };
    }
};

export const routeHash = (route: Route): string => {
    switch (route.page) {
        case "job":
            return `${JOB_PREFIX}${route.number}`;
        case "role":
            return `${ROLE_PREFIX}${encodeURIComponent(route.name)}`;
        case "mail_new":
            return MAIL_NEW;
        case "mail_account":
            return `${MAIL_PREFIX}${encodeURIComponent(route.name)}/${route.tab}`;
        case "desk":
        case "roles":
        case "workspaces":
        case "schedules":
        case "mail":
        case "models":
        case "status":
        case "usage":
        case "reminders":
            return `#/${route.page}`;
        case "board":
        case "unknown":
            return "#/";
    }
};

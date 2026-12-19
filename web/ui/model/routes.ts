export type Route =
    | { page: "board" }
    | { page: "job"; number: string }
    | { page: "desk" }
    | { page: "roles" }
    | { page: "role"; name: string }
    | { page: "workspaces" }
    | { page: "schedules" }
    | { page: "mail" }
    | { page: "models" }
    | { page: "status" }
    | { page: "usage" }
    | { page: "reminders" }
    | { page: "unknown" };

const JOB_PREFIX = "#/jobs/";
const ROLE_PREFIX = "#/roles/";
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
    return FIXED_PAGES.get(hash) ?? { page: "unknown" };
};

export const routeHash = (route: Route): string => {
    switch (route.page) {
        case "job":
            return `${JOB_PREFIX}${route.number}`;
        case "role":
            return `${ROLE_PREFIX}${encodeURIComponent(route.name)}`;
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

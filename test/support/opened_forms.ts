/**
 * The forms the web pages draw only on request: a role's form after Edit, the form that creates a role, a mail
 * account's form after Edit and the form that adds one, a schedule entry's form after Edit, the form that adds one and
 * the question Remove asks. The page-wide checks (contrast, page words, self-contained)
 * open each before they read the page, so what the forms draw is checked too.
 */
import type { Page } from "playwright-core";
import { scaled } from "./time_scale.ts";

const WAIT_MS = scaled(30_000);

type FormPage = { name: string; path: string; ready: string; open: (page: Page) => Promise<void> };

/** Presses the button `press` matches, then waits until what `shows` matches is drawn. */
const opener = (press: string, shows: string) => async (page: Page) => {
    await page.locator(press).first().click({ timeout: WAIT_MS });
    await page.locator(shows).first().waitFor({ timeout: WAIT_MS });
};

/** The Roles pages with a form open: the role `role` being edited, and the form that creates a role. */
export const roleFormPages = (role: string): FormPage[] => [
    {
        name: "Role being edited",
        path: `/ui/#/roles/${encodeURIComponent(role)}`,
        ready: "main .role",
        open: opener("main .role-edit", "main .role-form textarea"),
    },
    {
        name: "Roles with the form creating a role open",
        path: "/ui/#/roles",
        ready: "main .role-card",
        open: opener("main .role-new", "main .role-create input"),
    },
];

/** The Mail page with a form open: the first account being edited, and the form that adds an account. */
export const mailFormPages = (): FormPage[] => [
    {
        name: "Mail with an account being edited",
        path: "/ui/#/mail",
        ready: "main .mail-account",
        open: opener("main .mail-account .mail-edit", "main .mail-account-form input"),
    },
    {
        name: "Mail with the form adding an account open",
        path: "/ui/#/mail",
        ready: "main .mail-account",
        open: opener("main .mail-add", "main .mail-create input"),
    },
];

/** The Schedules page with a form open: the first entry being edited, the form adding an entry, and Remove asking. */
export const scheduleFormPages = (): FormPage[] => [
    {
        name: "Schedules with an entry being edited",
        path: "/ui/#/schedules",
        ready: "main .schedule",
        open: opener("main .schedule .schedule-edit", "main .schedule .schedule-form input"),
    },
    {
        name: "Schedules with the form adding an entry open",
        path: "/ui/#/schedules",
        ready: "main .schedule",
        open: opener("main .schedule-new", "main .schedule-create input"),
    },
    {
        name: "Schedules with Remove asking",
        path: "/ui/#/schedules",
        ready: "main .schedule",
        open: opener("main .schedule .schedule-remove", "main .schedule dialog[open] .schedule-remove-confirm"),
    },
];

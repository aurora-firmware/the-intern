/**
 * The forms the web pages draw only on request: a role's form after Edit, the form that creates a role, the Mail
 * page's notice form, add sequence and account tabs, a schedule entry's form after Edit, the form that adds one and
 * the question Remove asks, the question Cancel asks on the Reminders page, the Front desk's form that creates a job,
 * and a job's edit form, its worklog and its history. The page-wide checks (contrast, page words, self-contained)
 * open each before they read the page, so what the forms draw is checked too.
 */
import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { startReminderRig } from "./reminder_rig.ts";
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

/**
 * The Mail page's other views: the notice form, each step of the add sequence, and each tab of the page of `account`,
 * an owned account, with a category and the connection being changed.
 */
export const mailFormPages = (account: string): FormPage[] => {
    const tab = (name: string) => `/ui/#/mail/${encodeURIComponent(account)}/${name}`;
    const next = async (page: Page, shows: string) => {
        await page.locator("main .mail-add-next").click({ timeout: WAIT_MS });
        await page.locator(shows).first().waitFor({ timeout: WAIT_MS });
    };
    // The sequence keeps its step while its address stays the same, so each view starts it again from the list.
    const toKind = async (page: Page) => {
        await page.locator("main .mail-add-cancel").click({ timeout: WAIT_MS });
        await opener("main .mail-add", "main .mail-kind-choice")(page);
    };
    const toProvider = async (page: Page) => {
        await toKind(page);
        await opener("main .mail-kind-choice", "main .mail-create input[name='name']")(page);
    };
    const toSignIn = async (page: Page) => {
        await toProvider(page);
        await next(page, "main .mail-create select[name='auth']");
    };
    return [
        {
            name: "Mail with the notice being changed",
            path: "/ui/#/mail",
            ready: "main .mail-account",
            open: opener("main .mail-notice-change", "main .mail-notice-form input"),
        },
        {
            name: "Mail's add sequence at the kind",
            path: "/ui/#/mail/new",
            ready: "main .mail-create",
            open: toKind,
        },
        {
            name: "Mail's add sequence at the provider",
            path: "/ui/#/mail/new",
            ready: "main .mail-create",
            open: toProvider,
        },
        {
            name: "Mail's add sequence at the sign-in",
            path: "/ui/#/mail/new",
            ready: "main .mail-create",
            open: toSignIn,
        },
        {
            name: "Mail's add sequence at the test",
            path: "/ui/#/mail/new",
            ready: "main .mail-create",
            open: async (page) => {
                await toSignIn(page);
                await next(page, "main .mail-create-submit");
            },
        },
        {
            name: "Mail account's Triage tab with a category being changed",
            path: tab("triage"),
            ready: "main .mail-category",
            open: opener("main .mail-category-edit", "main .mail-category-form input"),
        },
        {
            name: "Mail account's Senders tab",
            path: tab("senders"),
            ready: "main .mail-entries[data-list='trusted'] input",
            open: async () => undefined,
        },
        {
            name: "Mail account's Sending tab",
            path: tab("sending"),
            ready: "main .mail-entries[data-list='allow'] input",
            open: async () => undefined,
        },
        {
            name: "Mail account's Connection tab with the connection being changed",
            path: tab("connection"),
            ready: "main .mail-connection .mail-edit",
            open: opener("main .mail-connection .mail-edit", "main .mail-account-form input"),
        },
    ];
};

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

/** The Reminders page with the question Cancel asks open. */
export const reminderFormPages = (): FormPage[] => [
    {
        name: "Reminders with Cancel asking",
        path: "/ui/#/reminders",
        ready: "main .reminder",
        open: opener("main .reminder .reminder-cancel", "main .reminder dialog[open] .reminder-cancel-confirm"),
    },
];

/** The Reminders page, and the Front desk with its reminders card, which each hold a reminder to read. */
export const reminderPages = (): Omit<FormPage, "open">[] => [
    { name: "Reminders", path: "/ui/#/reminders", ready: "main .reminder" },
    { name: "Front desk with the reminders card", path: "/ui/#/desk", ready: "main .reminders-card .reminder-item" },
];

/**
 * A daemon of the reminder rig that serves the web interface and holds one waiting reminder, so the Reminders page and
 * the card have content for the page-wide checks. Settles with its port.
 */
export async function startRemindersWorld(): Promise<number> {
    const rig = await startReminderRig({ clockStart: new Date(2026, 10, 12, 8, 59), hasNetworkListener: true });
    await rig.untilStatus("intern", "ready");
    const [result] = await rig.ask({
        name: "set_reminder",
        arguments: { text: "Renew the certificate.", date: "2026-11-20" },
    });
    assert.equal(result?.isError, false, result?.text);
    assert.ok(rig.port !== undefined, "the rig serves the web interface");
    return rig.port;
}

/** The Front desk with the form that creates a job unfolded. */
export const deskFormPages = (): FormPage[] => [
    {
        name: "Front desk with the form creating a job open",
        path: "/ui/#/desk",
        ready: "main .desk-create",
        open: opener("main .desk-create > summary", "main .create-job textarea"),
    },
];

/** The Job page of `number` with its edit form open, and with its Worklog and History tabs shown. */
export const jobFormPages = (number: string): FormPage[] => [
    {
        name: "Job being edited",
        path: `/ui/#/jobs/${number}`,
        ready: "main .job-text .job-edit-open",
        open: opener("main .job-text .job-edit-open", "main .job-edit textarea"),
    },
    {
        name: "Job with its worklog shown",
        path: `/ui/#/jobs/${number}`,
        ready: "main .job-tabs",
        open: opener("main .job-tabs #tab-worklog", "main #tabpanel-worklog:not([hidden])"),
    },
    {
        name: "Job with its history shown",
        path: `/ui/#/jobs/${number}`,
        ready: "main .job-tabs",
        open: opener("main .job-tabs #tab-history", "main #tabpanel-history:not([hidden]) .job-entry"),
    },
];

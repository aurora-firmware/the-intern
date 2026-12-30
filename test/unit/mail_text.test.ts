/**
 * What the `bob mail` commands print (S-009 REQ-017, REQ-020): a list line with the triage summary, an account's
 * detail with its triage settings, the folders a change tried to create, a login check, a sign-in start and the notice
 * settings, from the service's result shapes alone.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    formatAccountDetail,
    formatAccountLine,
    formatFolderOutcomes,
    formatNotices,
    formatSignInStart,
    formatTestResult,
} from "../../src/cli/mail_text.ts";
import { modelErrorNotice } from "../../src/mail/mail_model.ts";
import type { MailAccountDetail } from "../../src/mail/mail_operations.ts";
import { whatToDo } from "../../src/models/model_error_text.ts";

const ESC = String.fromCharCode(27);
const CHECKED_AT = "2026-11-04T10:00:00.000Z";
const SKIPPED_AT = "2026-11-05T08:30:00.000Z";

function account(overrides: Partial<MailAccountDetail> = {}): MailAccountDetail {
    return {
        name: "work",
        kind: "owned",
        address: "bob@example.org",
        imapHost: "imap.example.org",
        imapPort: 993,
        imapSecurity: "tls",
        smtpHost: "smtp.example.org",
        smtpPort: 465,
        smtpSecurity: "tls",
        login: "bob",
        auth: "password",
        checkIntervalSeconds: 60,
        triageRole: "triage",
        allow: ["alice@example.org", "@example.com"],
        blocked: [],
        trusted: [],
        categoryCount: 2,
        skipped: { count: 0 },
        categories: [
            { name: "Spam and automatic mail", description: "Spam and auto-replies.", action: "discard" },
            { name: "Request", description: "Mail that asks for work.", action: "hand_off" },
        ],
        categoriesDefault: true,
        status: "ready",
        lastCheck: CHECKED_AT,
        ...overrides,
    };
}

describe("the account line of bob mail list", () => {
    it("prints_name_address_kind_status_and_last_check_on_one_line", () => {
        const line = formatAccountLine(account());
        assert.equal(line.split("\n").length, 1);
        for (const part of ["work", "bob@example.org", "owned", "ready", CHECKED_AT]) {
            assert.ok(line.includes(part), `${part} is in ${line}`);
        }
    });

    it("ends_with_the_triage_switch_the_triage_role_and_the_number_of_categories", () => {
        assert.ok(formatAccountLine(account()).endsWith("  triage on, role triage, 2 categories"));
        const monitored = account({ kind: "monitored", triage: false, triageRole: "sorter", categoryCount: 1 });
        assert.ok(formatAccountLine(monitored).endsWith("  triage off, role sorter, 1 category"));
        assert.ok(formatAccountLine({ ...monitored, triage: true }).includes("triage on, "));
    });

    it("says_never_for_an_account_not_yet_checked", () => {
        const line = formatAccountLine(account({ lastCheck: undefined, status: "connecting" }));
        assert.ok(line.includes("connecting"));
        assert.ok(line.includes("never"));
    });

    it("keeps_a_name_with_a_line_break_and_an_escape_on_one_clean_line", () => {
        const line = formatAccountLine(account({ name: `a\nb${ESC}]52;c;ZXZpbA==\u0007` }));
        assert.equal(line.split("\n").length, 1);
        assert.ok(!line.includes(ESC));
    });
});

describe("the detail of bob mail show", () => {
    it("prints_settings_allowlist_triage_role_status_and_last_error", () => {
        const text = formatAccountDetail(
            account({ status: "failing", lastError: { message: "login refused", at: CHECKED_AT } }),
        );
        for (const part of [
            "work",
            "bob@example.org",
            "imap.example.org",
            "993",
            "smtp.example.org",
            "465",
            "bob",
            "password",
            "60",
            "alice@example.org",
            "@example.com",
            "triage",
            "failing",
            "login refused",
            CHECKED_AT,
        ]) {
            assert.ok(text.includes(part), `${part} is in ${text}`);
        }
    });

    it("prints_no_last_error_line_value_when_the_account_has_none", () => {
        const text = formatAccountDetail(account());
        assert.ok(text.includes("Last error: (none)"));
    });

    it("prints_the_password_command_of_a_password_command_account_but_never_a_secret", () => {
        const text = formatAccountDetail(
            account({ auth: "password_command", passwordCommand: ["pass", "show", "work"] }),
        );
        assert.ok(text.includes("pass show work"));
        const leaking = { ...account(), password: "hunter2", clientSecret: "s3cret" } as MailAccountDetail;
        const leaked = formatAccountDetail(leaking);
        assert.ok(!leaked.includes("hunter2"));
        assert.ok(!leaked.includes("s3cret"));
    });

    it("prints_none_for_an_empty_allowlist_and_empty_sender_lists", () => {
        const lines = formatAccountDetail(account({ allow: [] })).split("\n");
        assert.ok(lines.includes("Allowlist: (none)"));
        assert.ok(lines.includes("Blocked senders: (none)"));
        assert.ok(lines.includes("Trusted senders: (none)"));
    });

    it("prints_both_sender_lists_and_the_triage_switch_of_a_monitored_account", () => {
        const lines = formatAccountDetail(
            account({ kind: "monitored", triage: false, blocked: ["@spam.example"], trusted: ["ana@example.com"] }),
        ).split("\n");
        assert.ok(lines.includes("Triage: off"));
        assert.ok(lines.includes("Blocked senders: @spam.example"));
        assert.ok(lines.includes("Trusted senders: ana@example.com"));
    });

    it("prints_the_triage_switch_of_an_owned_account_as_on", () => {
        assert.ok(formatAccountDetail(account()).split("\n").includes("Triage: on"));
    });

    it("prints_the_skip_count_with_the_time_of_the_last_skip", () => {
        assert.ok(formatAccountDetail(account()).split("\n").includes("Skipped emails: 0"));
        const skipped = formatAccountDetail(account({ skipped: { count: 3, lastAt: SKIPPED_AT } }));
        assert.ok(skipped.split("\n").includes(`Skipped emails: 3, the last at ${SKIPPED_AT}`));
    });

    it("prints_each_category_in_order_with_its_action_role_and_folder_and_says_when_they_are_the_default_set", () => {
        const defaults = formatAccountDetail(account()).split("\n");
        const at = defaults.indexOf("Categories (the default set):");
        assert.notEqual(at, -1);
        assert.equal(defaults[at + 1], "  1. Spam and automatic mail (discard): Spam and auto-replies.");
        assert.equal(defaults[at + 2], "  2. Request (hand_off): Mail that asks for work.");

        const own = formatAccountDetail(
            account({
                categoriesDefault: false,
                categories: [
                    {
                        name: "Invoices",
                        description: "Invoices from suppliers.",
                        action: "hand_off",
                        role: "accounts",
                        folder: "Invoices/2027",
                    },
                ],
            }),
        ).split("\n");
        assert.ok(own.includes("Categories:"));
        assert.ok(own.includes("  1. Invoices (hand_off to accounts, folder Invoices/2027): Invoices from suppliers."));
    });

    it("prints_none_for_an_account_with_no_categories_and_no_instructions", () => {
        const lines = formatAccountDetail(account({ categories: [], categoriesDefault: false })).split("\n");
        assert.ok(lines.includes("Categories: (none)"));
        assert.ok(lines.includes("Instructions: (none)"));
    });

    it("prints_the_instructions_indented_so_no_line_of_them_reads_as_a_field", () => {
        const text = formatAccountDetail(
            account({ instructions: `Invoices mailbox.\nStatus: ready${ESC}[2J\n`, instructionsVersion: "v1" }),
        );
        const lines = text.split("\n");
        const at = lines.indexOf("Instructions:");
        assert.deepEqual(lines.slice(at + 1), ["    Invoices mailbox.", "    Status: ready"]);
        assert.ok(!text.includes(ESC));
        assert.ok(!text.includes("v1"));
    });

    it("keeps_an_error_message_with_an_escape_free_of_control_sequences", () => {
        const text = formatAccountDetail(
            account({ lastError: { message: `bad${ESC}[2Jnews\nFake: line`, at: CHECKED_AT } }),
        );
        assert.ok(!text.includes(ESC));
        assert.ok(!text.split("\n").includes("Fake: line"));
    });
});

describe("the folders of a create or a change", () => {
    it("prints_one_line_for_each_folder_with_the_servers_words_for_a_refusal", () => {
        const lines = formatFolderOutcomes([
            { folder: "Invoices/2027", result: "created" },
            { folder: "Locked", result: "refused", message: `NO not allowed${ESC}[2J` },
        ]);
        assert.deepEqual(lines, ["Folder Invoices/2027: created", "Folder Locked: refused - NO not allowed"]);
    });
});

describe("the sign-in start", () => {
    it("prints_the_microsoft_code_and_address", () => {
        const text = formatSignInStart({
            kind: "device_code",
            code: "ABCD-1234",
            address: "https://example.org/device",
        });
        assert.ok(text.includes("ABCD-1234"));
        assert.ok(text.includes("https://example.org/device"));
    });

    it("prints_the_google_address_to_open_and_the_port_to_forward", () => {
        const text = formatSignInStart({
            kind: "browser",
            address: "https://accounts.example.org/auth?x=1",
            port: 38123,
        });
        assert.ok(text.includes("https://accounts.example.org/auth?x=1"));
        assert.ok(text.includes("38123"));
    });
});

describe("the login check result", () => {
    it("prints_imap_and_smtp_as_ok", () => {
        const text = formatTestResult({ imap: { ok: true }, smtp: { ok: true } });
        assert.ok(text.includes("IMAP: ok"));
        assert.ok(text.includes("SMTP: ok"));
    });

    it("prints_the_servers_words_when_a_login_is_refused", () => {
        const text = formatTestResult({ imap: { ok: false, message: "AUTHENTICATIONFAILED" } });
        assert.ok(text.includes("IMAP: failed - AUTHENTICATIONFAILED"));
        assert.ok(!text.includes("SMTP"));
    });
});

describe("the notice settings", () => {
    it("prints_the_to_and_from_accounts", () => {
        const text = formatNotices({ to: "bob@example.org", from: "work" });
        assert.ok(text.includes("To: bob@example.org"));
        assert.ok(text.includes("From: work"));
    });

    it("prints_none_for_an_unset_notice", () => {
        assert.equal(formatNotices({}), "To: (none)\nFrom: (none)");
    });
});

describe("the pi agent error email", () => {
    const since = "2026-11-04T10:00:00.000Z";

    for (const kind of ["failed", "unknown"] as const) {
        it(`holds the model, the message, since when and what to do for a ${kind} model, ac_013_3`, () => {
            const notice = modelErrorNotice({ model: "openai/gpt-x", kind, message: "You hit your limit.", since });

            assert.deepEqual(notice, {
                subject: "pi agent error on openai/gpt-x",
                text: [
                    `The Intern can't use the model openai/gpt-x since ${since}.`,
                    "Error: You hit your limit.",
                    whatToDo(kind),
                ].join("\n"),
            });
        });
    }
});

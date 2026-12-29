/**
 * The Mail page's pure model (S-009 REQ-018): status deltas, reloads, the triage summary, the known providers, the
 * categories, the box a refusal belongs to, the form turned into operation input, and secrets.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    addStepOfKey,
    applyProvider,
    applyStatusDelta,
    categoriesInput,
    categoryActionText,
    changeInput,
    clearSecret,
    createInput,
    emptyForm,
    fieldOfKey,
    fieldsFor,
    folderHint,
    folderSuggestions,
    formFor,
    type MailAccountView,
    type MailForm,
    type MailStatusDelta,
    moveCategory,
    needsReload,
    refusalKey,
    refusedCategory,
    triageSummary,
} from "../../web/ui/model/mail.ts";

const account = (name: string, extra: Partial<MailAccountView> = {}): MailAccountView => ({
    name,
    kind: "owned",
    address: `${name}@example.com`,
    imapHost: "imap.example.com",
    imapPort: 993,
    imapSecurity: "tls",
    smtpHost: "smtp.example.com",
    smtpPort: 465,
    smtpSecurity: "tls",
    login: `${name}@example.com`,
    auth: "password",
    checkIntervalSeconds: 300,
    triageRole: "triage",
    allow: ["boss@example.com"],
    blocked: [],
    trusted: [],
    status: "ready",
    categoryCount: 4,
    skipped: { count: 0 },
    ...extra,
});

const statusDelta = (name: string, extra: Partial<MailStatusDelta> = {}): MailStatusDelta => ({
    type: "mail_account_status",
    name,
    status: "failing",
    ...extra,
});

const filled = (extra: Partial<MailForm> = {}): MailForm => ({
    ...emptyForm(),
    name: "work",
    kind: "owned",
    address: "work@example.com",
    imapHost: "imap.example.com",
    imapPort: "993",
    imapSecurity: "tls",
    login: "work@example.com",
    auth: "password",
    ...extra,
});

describe("applyStatusDelta", () => {
    it("updates the status, last error and last check of the named account only", () => {
        const state = { accounts: [account("a"), account("b")], notice: {} };
        const lastError = { message: "refused", at: "2026-11-20T10:00:00.000Z" };
        const next = applyStatusDelta(state, statusDelta("b", { lastError, lastCheck: "2026-11-20T10:01:00.000Z" }));
        assert.deepEqual(next.accounts[0], account("a"));
        assert.equal(next.accounts[1]?.status, "failing");
        assert.deepEqual(next.accounts[1]?.lastError, lastError);
        assert.equal(next.accounts[1]?.lastCheck, "2026-11-20T10:01:00.000Z");
    });

    it("drops a last error the delta no longer carries", () => {
        const held = account("a", { lastError: { message: "old", at: "2026-11-20T09:00:00.000Z" } });
        const next = applyStatusDelta({ accounts: [held], notice: {} }, statusDelta("a", { status: "ready" }));
        assert.equal("lastError" in (next.accounts[0] as object), false);
    });

    it("sets the skip count the delta carries, without a read", () => {
        const skipped = { count: 2, lastAt: "2026-11-20T10:02:00.000Z" };
        const next = applyStatusDelta({ accounts: [account("a")], notice: {} }, statusDelta("a", { skipped }));
        assert.deepEqual(next.accounts[0]?.skipped, skipped);
    });

    it("leaves the state alone for an account it does not hold", () => {
        const state = { accounts: [account("a")], notice: {} };
        assert.deepEqual(applyStatusDelta(state, statusDelta("zzz")), state);
    });
});

describe("needsReload", () => {
    it("is true for a settings change of the mail sections", () => {
        assert.equal(needsReload({ type: "settings_changed", section: "mail" }), true);
        assert.equal(needsReload({ type: "settings_changed", section: "mail_account" }), true);
    });

    it("is true for a change of the roles and of an account's instruction file", () => {
        assert.equal(needsReload({ type: "settings_changed", section: "role" }), true);
        assert.equal(needsReload({ type: "files_changed", kind: "account" }), true);
        assert.equal(needsReload({ type: "files_changed", kind: "role" }), false);
    });

    it("is false for another section and for another delta", () => {
        assert.equal(needsReload({ type: "settings_changed", section: "schedule" }), false);
        assert.equal(needsReload(statusDelta("a")), false);
    });
});

describe("createInput", () => {
    it("sends the secret only when the field is filled", () => {
        assert.equal("password" in createInput(filled()), false);
        assert.equal(createInput(filled({ password: "hunter2" })).password, "hunter2");
    });

    it("leaves out the SMTP server of a monitored account and the fields of another sign-in", () => {
        const input = createInput(
            filled({ kind: "monitored", smtpHost: "smtp.example.com", smtpPort: "465", clientId: "stale" }),
        );
        assert.equal("smtp_host" in input, false);
        assert.equal("smtp_port" in input, false);
        assert.equal("client_id" in input, false);
    });

    it("keys the settings as the operation does and turns numbers into numbers", () => {
        const input = createInput(filled());
        assert.equal(input.imap_host, "imap.example.com");
        assert.equal(input.imap_port, 993);
        assert.equal("smtp_host" in input, false);
    });

    it("leaves out a blank number field instead of sending 0", () => {
        const input = createInput(filled({ smtpPort: "", checkIntervalSeconds: "  " }));
        assert.equal("smtp_port" in input, false);
        assert.equal("check_interval_seconds" in input, false);
    });

    it("sends text that is not a number as typed, so the service refuses it, not as NaN (B-098)", () => {
        const input = createInput(filled({ imapPort: "abc", smtpPort: "25x", checkIntervalSeconds: "60s" }));
        assert.equal(input.imap_port, "abc");
        assert.equal(input.smtp_port, "25x");
        assert.equal(input.check_interval_seconds, "60s");
    });

    it("sends non-finite number text as typed, so it never reaches the wire as null (B-098)", () => {
        for (const text of ["Infinity", "-Infinity", "1e999"]) {
            const input = createInput(filled({ imapPort: text, checkIntervalSeconds: text }));
            assert.equal(input.imap_port, text);
            assert.equal(input.check_interval_seconds, text);
            const changed = changeInput(account("work"), { ...formFor(account("work")), smtpPort: text });
            assert.equal(changed.smtp_port, text);
        }
    });

    it("sends the password command as a list of words", () => {
        const input = createInput(filled({ auth: "password_command", passwordCommand: "pass\nshow\nwork" }));
        assert.deepEqual(input.password_command, ["pass", "show", "work"]);
    });

    it("leaves out a secret the auth kind does not keep", () => {
        const input = createInput(filled({ auth: "password_command", passwordCommand: "x", password: "stale" }));
        assert.equal("password" in input, false);
    });
});

describe("changeInput", () => {
    it("sends the name and only the settings that differ", () => {
        const form = { ...formFor(account("work")), imapHost: "imap.other.com" };
        assert.deepEqual(changeInput(account("work"), form), { name: "work", imap_host: "imap.other.com" });
    });

    it("sends null for an emptied optional setting", () => {
        const form = { ...formFor(account("work")), smtpHost: "" };
        assert.equal(changeInput(account("work"), form).smtp_host, null);
    });

    it("sends null for a number field the form emptied, not 0", () => {
        const form = { ...formFor(account("work")), smtpPort: "", checkIntervalSeconds: "" };
        const input = changeInput(account("work"), form);
        assert.equal(input.smtp_port, null);
        assert.equal(input.check_interval_seconds, null);
    });

    it("sends a number field's text as typed when it is not a number, never NaN or null (B-098)", () => {
        const form = { ...formFor(account("work")), checkIntervalSeconds: "60s", imapPort: "abc" };
        const input = changeInput(account("work"), form);
        assert.equal(input.check_interval_seconds, "60s");
        assert.equal(input.imap_port, "abc");
        assert.equal(JSON.stringify(input).includes("null"), false);
    });

    it("sends a secret only when the field is filled", () => {
        const form = formFor(account("work"));
        assert.equal("password" in changeInput(account("work"), form), false);
        assert.equal(changeInput(account("work"), { ...form, password: "new" }).password, "new");
    });
});

describe("secret fields", () => {
    it("starts every secret field empty, even for an account that has a secret", () => {
        const form = formFor(account("work", { auth: "google", clientId: "id" }));
        assert.equal(form.password, "");
        assert.equal(form.clientSecret, "");
        assert.equal(emptyForm().password, "");
        assert.equal(emptyForm().clientSecret, "");
    });

    it("empties them after a call and keeps the rest", () => {
        const form = clearSecret(filled({ password: "p", clientSecret: "c" }));
        assert.equal(form.password, "");
        assert.equal(form.clientSecret, "");
        assert.equal(form.name, "work");
    });
});

describe("fieldsFor", () => {
    it("names the fields each auth kind needs", () => {
        assert.deepEqual(fieldsFor("password"), ["password"]);
        assert.deepEqual(fieldsFor("password_command"), ["passwordCommand"]);
        assert.deepEqual(fieldsFor("google"), ["clientId", "clientSecret"]);
        assert.deepEqual(fieldsFor("microsoft"), ["clientId", "tenant"]);
        assert.deepEqual(fieldsFor("microsoft_app"), ["clientId", "tenant", "clientSecret"]);
    });
});

describe("triageSummary", () => {
    it("says on or off, the triage role, the categories and the mail skipped", () => {
        assert.deepEqual(triageSummary(account("a")), [
            "Triage on",
            "triage role triage",
            "4 categories",
            "no email skipped",
        ]);
        const monitored = account("b", {
            kind: "monitored",
            triage: false,
            triageRole: "sorter",
            categoryCount: 1,
            skipped: { count: 1, lastAt: "2026-11-20T10:02:00.000Z" },
        });
        assert.deepEqual(triageSummary(monitored), [
            "Triage off",
            "triage role sorter",
            "1 category",
            "1 email skipped",
        ]);
        assert.equal(triageSummary({ ...monitored, triage: true })[0], "Triage on");
    });
});

describe("applyProvider", () => {
    it("fills in the server values and the sign-in of a known provider (S-009 AC-018.3)", () => {
        const form = applyProvider(filled({ imapHost: "", imapPort: "", imapSecurity: "" }), "other", "microsoft");
        assert.equal(form.imapHost, "outlook.office365.com");
        assert.equal(form.imapPort, "993");
        assert.equal(form.imapSecurity, "tls");
        assert.equal(form.smtpHost, "smtp.office365.com");
        assert.equal(form.smtpPort, "587");
        assert.equal(form.smtpSecurity, "starttls");
        assert.equal(form.auth, "microsoft");
        assert.equal(applyProvider(form, "microsoft", "google").imapHost, "imap.gmail.com");
    });

    it("fills in no SMTP server for a monitored account", () => {
        const form = applyProvider(filled({ kind: "monitored" }), "other", "google");
        assert.equal(form.imapHost, "imap.gmail.com");
        assert.equal(form.smtpHost, "");
        assert.equal(form.smtpPort, "");
    });

    it("empties what a known provider filled in and keeps what was typed, for another provider", () => {
        const filledIn = applyProvider(filled(), "other", "google");
        const form = applyProvider({ ...filledIn, imapHost: "imap.mine.example" }, "google", "other");
        assert.equal(form.imapHost, "imap.mine.example");
        assert.equal(form.smtpHost, "");
        assert.equal(form.auth, "password");
        assert.equal(applyProvider(filled(), "other", "other").imapHost, "imap.example.com");
    });
});

describe("the categories", () => {
    const list = ["a", "b", "c"];

    it("moves one a place up or down and leaves the ends alone", () => {
        assert.deepEqual(moveCategory(list, 2, -1), ["a", "c", "b"]);
        assert.deepEqual(moveCategory(list, 0, 1), ["b", "a", "c"]);
        assert.deepEqual(moveCategory(list, 0, -1), list);
        assert.deepEqual(moveCategory(list, 2, 1), list);
    });

    it("sends a category without an empty folder, and a role only with a hand-off", () => {
        assert.deepEqual(
            categoriesInput([
                { name: " Bills ", description: " Invoices. ", action: "record", role: "accounting", folder: " " },
                { name: "Bugs", description: "Defects.", action: "hand_off", role: "developer", folder: "Bugs" },
                { name: "Other", description: "The rest.", action: "hand_off", role: "" },
            ]),
            [
                { name: "Bills", description: "Invoices.", action: "record" },
                { name: "Bugs", description: "Defects.", action: "hand_off", role: "developer", folder: "Bugs" },
                { name: "Other", description: "The rest.", action: "hand_off" },
            ],
        );
    });

    it("says what a category does with its mail", () => {
        const base = { name: "n", description: "d" };
        assert.equal(categoryActionText({ ...base, action: "discard" }), "Discard");
        assert.equal(categoryActionText({ ...base, action: "hand_off" }), "Hand off to the role that fits");
        assert.equal(
            categoryActionText({ ...base, action: "hand_off", role: "developer", folder: "Bugs" }),
            "Hand off to developer, move to Bugs",
        );
    });

    it("tells a folder of the mailbox from a new one, and neither without the mailbox's folders", () => {
        const folders = ["INBOX", "Receipts"];
        assert.equal(folderHint(" ", folders), "empty");
        assert.equal(folderHint("Receipts", folders), "exists");
        assert.equal(folderHint("Receipts/2027", folders), "new");
        assert.equal(folderHint("receipts", folders), "new");
        assert.equal(folderHint("Receipts", undefined), "unknown");
    });

    it("suggests the folders that hold the typed text, but not the one typed in full", () => {
        const folders = ["INBOX", "Receipts", "Old receipts"];
        assert.deepEqual(folderSuggestions("rec", folders), ["Receipts", "Old receipts"]);
        assert.deepEqual(folderSuggestions("Receipts", folders), ["Old receipts"]);
        assert.deepEqual(folderSuggestions("", folders), folders);
    });
});

describe("the box a refusal belongs to", () => {
    it("reads the key a refusal names first", () => {
        assert.equal(refusalKey('blocked: account intern: entry "x" is not an address or an @domain'), "blocked");
        assert.equal(refusalKey("check_interval_seconds: work: must be a whole number"), "check_interval_seconds");
        assert.equal(refusalKey("work.imap_port: must be a whole number from 1 to 65535"), "imap_port");
        assert.equal(refusalKey('There is already a mail account named "work".'), undefined);
    });

    it("reads the category a refusal of the categories names", () => {
        const refusal = 'categories: work: category "Needs a \\"reply\\"": description is required';
        assert.equal(refusedCategory(refusal), 'Needs a "reply"');
        assert.equal(refusedCategory("categories: work: category 2: must be a table"), undefined);
    });

    it("maps a key to the field of the connection form and to the step of the add sequence", () => {
        assert.equal(fieldOfKey("imap_port"), "imapPort");
        assert.equal(fieldOfKey("clientSecret"), "clientSecret");
        assert.equal(fieldOfKey("blocked"), undefined);
        assert.equal(addStepOfKey("kind"), "kind");
        assert.equal(addStepOfKey("name"), "provider");
        assert.equal(addStepOfKey("smtp_host"), "provider");
        assert.equal(addStepOfKey("tenant"), "signin");
        assert.equal(addStepOfKey("password"), "signin");
        assert.equal(addStepOfKey(undefined), "test");
    });
});

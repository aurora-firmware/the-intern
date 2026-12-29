import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    checkAccountWithNotice,
    checkNotice,
    hasIntake,
    isBlockedSender,
    isTrustedSender,
    type MailAccount,
    MailRuleError,
    senderMatches,
    validateMailAccount,
} from "../../src/mail/mail_model.ts";
import { mailAccountSection } from "../../src/mail/mail_section.ts";
import { parseMessage } from "../../src/mail/mime.ts";
import { categoriesInForce, defaultCategories } from "../../src/mail/triage_categories.ts";
import { renderAccountSection } from "../../src/mail/triage_prompt.ts";

const owned = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    name: "intern",
    kind: "owned",
    address: "intern@example.com",
    imap_host: "imap.example.com",
    smtp_host: "smtp.example.com",
    auth: "password",
    ...overrides,
});

const monitored = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    name: "support",
    kind: "monitored",
    address: "help@example.com",
    imap_host: "imap.example.com",
    auth: "password",
    ...overrides,
});

const accountOf = (raw: Record<string, unknown>): MailAccount => validateMailAccount(raw, String(raw.name));

const refusalOf = (run: () => unknown): MailRuleError => {
    try {
        run();
    } catch (error) {
        assert.ok(error instanceof MailRuleError, String(error));
        return error;
    }
    return assert.fail("expected a MailRuleError");
};

const senderOf = async (from: string | undefined): Promise<string | null> => {
    const header = from === undefined ? "" : `From: ${from}\r\n`;
    return (await parseMessage(`${header}To: intern@example.com\r\nSubject: Hello\r\n\r\nText\r\n`)).from;
};

describe("the sender lists (S-009 AC-027.2)", () => {
    const account = accountOf(owned({ blocked: ["@spam.example"], trusted: ["Ana@Example.com", "@spam.example"] }));
    const isTrusted = (sender: string | null) => sender !== null && senderMatches(account.trusted, sender);

    it("takes the first From address as the sender, trusted in any letter case and not blocked", async () => {
        const sender = await senderOf("Ana <ana@example.com>, x@spam.example");
        assert.equal(sender, "ana@example.com");
        assert.equal(isTrusted(sender), true);
        assert.equal(isBlockedSender(account, sender), false);
    });

    it("blocks a sender that is on both lists", async () => {
        const sender = await senderOf("x@spam.example");
        assert.equal(isTrusted(sender), true);
        assert.equal(isBlockedSender(account, sender), true);
    });

    it("matches a domain entry for that domain and not for its subdomains", async () => {
        const sender = await senderOf("bo@dev.spam.example");
        assert.equal(isTrusted(sender), false);
        assert.equal(isBlockedSender(account, sender), false);
    });

    it("matches no list for an email with no From address", async () => {
        const sender = await senderOf(undefined);
        assert.equal(sender, null);
        assert.equal(isTrusted(sender), false);
        assert.equal(isBlockedSender(account, sender), false);
        assert.equal(isTrustedSender(account, sender, undefined), false);
    });

    it("names nobody with an empty list", () => {
        assert.equal(senderMatches([], "ana@example.com"), false);
    });
});

describe("who may ask through an account (S-009 REQ-027)", () => {
    const listed = accountOf(owned({ trusted: ["ana@example.com"] }));

    it("lets any sender ask while the trusted list is empty, one with no address included", () => {
        const open = accountOf(owned());
        assert.equal(isTrustedSender(open, "bo@other.org", undefined), true);
        assert.equal(isTrustedSender(open, null, undefined), true);
    });

    it("lets only a listed sender and the notice address ask once the list has an entry", () => {
        assert.equal(isTrustedSender(listed, "ANA@example.com", "ops@example.com"), true);
        assert.equal(isTrustedSender(listed, "Ops@Example.com", "ops@example.com"), true);
        assert.equal(isTrustedSender(listed, "bo@other.org", "ops@example.com"), false);
        assert.equal(isTrustedSender(listed, "ops@example.com", undefined), false);
    });
});

describe("the accounts intake runs for (S-009 REQ-010)", () => {
    it("runs for an owned account and for a monitored account whose triage is on", () => {
        assert.equal(hasIntake(accountOf(owned())), true);
        assert.equal(hasIntake(accountOf(monitored({ triage: true }))), true);
        assert.equal(hasIntake(accountOf(monitored({ triage: false }))), false);
        assert.equal(hasIntake(accountOf(monitored())), false);
    });
});

describe("the category rules (S-009 AC-028.2)", () => {
    const category = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
        name: "Invoices",
        description: "Bills and invoices from suppliers.",
        action: "record",
        ...extra,
    });
    const refused = (raw: Record<string, unknown>): MailRuleError => refusalOf(() => accountOf(raw));

    it("refuses two categories whose names differ only in letter case, naming the category and the key", () => {
        const error = refused(owned({ categories: [category(), category({ name: "invoices" })] }));
        assert.equal(error.key, "categories");
        assert.match(error.reason, /category "invoices": name /);
    });

    it("refuses a category with no description", () => {
        const error = refused(owned({ categories: [category({ description: undefined })] }));
        assert.equal(error.key, "categories");
        assert.match(error.reason, /category "Invoices": description /);
    });

    it("refuses hand_off on a monitored account and draft on an owned account", () => {
        const handOff = refused(monitored({ categories: [category({ action: "hand_off" })] }));
        assert.equal(handOff.key, "categories");
        assert.match(handOff.reason, /category "Invoices": action must be one of discard, record, draft /);
        const draft = refused(owned({ categories: [category({ action: "draft" })] }));
        assert.equal(draft.key, "categories");
        assert.match(draft.reason, /category "Invoices": action must be one of discard, record, hand_off, ask_sender /);
    });

    it("refuses a role on a category that doesn't hand off", () => {
        const error = refused(owned({ categories: [category({ role: "accounts" })] }));
        assert.equal(error.key, "categories");
        assert.match(error.reason, /category "Invoices": role /);
    });

    it("accepts a hand-off with no role, a hand-off with a role, and a folder", () => {
        const account = accountOf(
            owned({
                categories: [
                    category({ name: "Request", action: "hand_off" }),
                    category({ name: "Bills", action: "hand_off", role: "accounts" }),
                    category({ folder: "Invoices/2027" }),
                ],
            }),
        );
        assert.deepEqual(
            account.categories?.map(({ name, role, folder }) => [name, role, folder]),
            [
                ["Request", undefined, undefined],
                ["Bills", "accounts", undefined],
                ["Invoices", undefined, "Invoices/2027"],
            ],
        );
    });

    it("refuses an unknown category key, a category that is no table and a nameless category by its position", () => {
        assert.match(refused(owned({ categories: [category({ colour: "red" })] })).reason, /"Invoices": colour /);
        assert.match(refused(owned({ categories: ["Invoices"] })).reason, /category 1: must be a table/);
        assert.match(refused(owned({ categories: [category(), category({ name: "" })] })).reason, /category 2: name /);
    });

    it("names the account and the key through the configuration section", () => {
        try {
            mailAccountSection.parse([owned({ categories: [category({ action: "draft" })] })]);
            assert.fail("the section was accepted");
        } catch (error) {
            assert.equal((error as { key?: string }).key, "intern.categories");
        }
    });
});

describe("the categories in force (S-009 REQ-028)", () => {
    it("uses the default set of the kind while the account names none", () => {
        assert.deepEqual(
            categoriesInForce(accountOf(owned())).map(({ name, action }) => [name, action]),
            [
                ["Spam and automatic mail", "discard"],
                ["For information", "record"],
                ["Request", "hand_off"],
                ["Missing information", "ask_sender"],
            ],
        );
        assert.deepEqual(
            categoriesInForce(accountOf(monitored())).map(({ name, action }) => [name, action]),
            [
                ["Spam and automatic mail", "discard"],
                ["For information", "record"],
                ["Needs a reply", "draft"],
            ],
        );
    });

    it("keeps an empty list as no categories, and the default sets pass the rules of their kind", () => {
        assert.deepEqual(categoriesInForce(accountOf(owned({ categories: [] }))), []);
        accountOf(owned({ categories: defaultCategories("owned") }));
        accountOf(monitored({ categories: defaultCategories("monitored") }));
    });

    it("writes no categories key for the default set, the whole list once set, and an empty list as empty", () => {
        const serialized = (raw: Record<string, unknown>) =>
            (mailAccountSection.serialize([accountOf(raw)]) as Record<string, unknown>[])[0] as Record<string, unknown>;
        assert.equal("categories" in serialized(owned()), false);
        assert.deepEqual(serialized(owned({ categories: [] })).categories, []);
        const list = [
            { name: "Bills", description: "Invoices.", action: "hand_off", role: "accounts", folder: "Bills" },
        ];
        const written = serialized(owned({ categories: list, blocked: ["@spam.example"], trusted: ["a@b.example"] }));
        assert.deepEqual(written.categories, list);
        assert.deepEqual([written.blocked, written.trusted], [["@spam.example"], ["a@b.example"]]);
        assert.deepEqual(mailAccountSection.parse([written]), [
            accountOf(owned({ categories: list, blocked: ["@spam.example"], trusted: ["a@b.example"] })),
        ]);
    });
});

describe("the notice pairings (S-009 REQ-013)", () => {
    const sender = accountOf(owned());
    const noticeKey = (accounts: MailAccount[]): string =>
        refusalOf(() => checkNotice({ to: "ops@example.com", from: "intern" }, accounts)).key;

    it("refuses a notice address that is a monitored account's address while its triage is on", () => {
        const on = accountOf(monitored({ address: "Ops@Example.com", triage: true }));
        const off = accountOf(monitored({ address: "ops@example.com" }));
        assert.equal(noticeKey([sender, on]), "notice_to");
        checkNotice({ to: "ops@example.com", from: "intern" }, [sender, off]);
        assert.equal(refusalOf(() => checkAccountWithNotice(on, "ops@example.com")).key, "triage");
        checkAccountWithNotice(off, "ops@example.com");
    });

    it("refuses a notice address a blocked list matches, by address or by domain, on either kind", () => {
        for (const entry of ["OPS@example.com", "@example.com"]) {
            const blocking = accountOf(monitored({ blocked: [entry] }));
            assert.equal(noticeKey([sender, blocking]), "notice_to", entry);
            assert.equal(refusalOf(() => checkAccountWithNotice(blocking, "ops@example.com")).key, "blocked", entry);
            const own = accountOf(owned({ blocked: [entry] }));
            assert.equal(noticeKey([own]), "notice_to", entry);
        }
        checkNotice({ to: "ops@example.com", from: "intern" }, [accountOf(owned({ blocked: ["@spam.example"] }))]);
    });
});

describe("the account section of a triage lead's prompt (S-009 REQ-026, REQ-028)", () => {
    const withCategories = accountOf(
        owned({
            categories: [
                { name: "Bills", description: "Invoices from suppliers.", action: "hand_off", role: "accounts" },
                { name: "Newsletters", description: "Mail nobody answers.", action: "record", folder: "Read later" },
            ],
        }),
    );

    it("names the account, says its instructions win, and holds the instructions and each category in order", () => {
        const text = renderAccountSection(withCategories, "Answer in Dutch.\n");
        assert.match(text, /the mail account `intern`, an owned account, at intern@example\.com/);
        assert.match(text, /Where it differs from your role's instructions, it wins for this account\./);
        assert.ok(text.includes("Answer in Dutch."));
        const bills = text.indexOf("1. **Bills**: Invoices from suppliers.");
        const newsletters = text.indexOf("2. **Newsletters**: Mail nobody answers.");
        assert.ok(bills > text.indexOf("Answer in Dutch.") && newsletters > bills);
        assert.ok(text.includes("hand the email off as a request to the role `accounts`"));
        assert.ok(text.includes("move the email to `Read later`"));
        assert.ok(text.includes("`set_category`"));
        assert.equal(text.includes("monitored"), false);
    });

    it("leaves the instructions out when the file is missing or blank, and is the same bytes for the same input", () => {
        const none = renderAccountSection(withCategories, undefined);
        assert.equal(none.includes("The account's instructions"), false);
        assert.equal(renderAccountSection(withCategories, " \n"), none);
        assert.equal(renderAccountSection(withCategories, undefined), none);
    });

    it("gives the default set to an account that names none, and says so when the list is written empty", () => {
        assert.ok(renderAccountSection(accountOf(owned()), undefined).includes("3. **Request**"));
        const empty = renderAccountSection(accountOf(owned({ categories: [] })), "Sort by project.");
        assert.ok(empty.includes("This account has no categories."));
        assert.ok(empty.includes("by the instructions above alone"));
    });

    it("tells the lead of a monitored account's job that the email is no request and nothing is sent", () => {
        const text = renderAccountSection(accountOf(monitored({ triage: true })), undefined);
        assert.match(text, /`support`, a monitored account, at help@example\.com/);
        assert.ok(text.includes("`mark_request` is refused"));
        assert.ok(text.includes("Create no follow-up job and hand off to no role."));
        assert.ok(text.includes("3. **Needs a reply**"));
    });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRoute, routeHash } from "../../web/ui/model/routes.ts";

describe("parseRoute", () => {
    it("answers the board for an empty hash", () => {
        assert.deepEqual(parseRoute(""), { page: "board" });
    });

    it("answers the board for a bare hash and for #/", () => {
        assert.deepEqual(parseRoute("#"), { page: "board" });
        assert.deepEqual(parseRoute("#/"), { page: "board" });
    });

    it("answers the job route with its short number", () => {
        assert.deepEqual(parseRoute("#/jobs/W-3"), { page: "job", number: "W-3" });
    });

    it("answers a role's route with its name", () => {
        assert.deepEqual(parseRoute("#/roles/helper"), { page: "role", name: "helper" });
        assert.deepEqual(parseRoute("#/roles/code%20review"), { page: "role", name: "code review" });
    });

    it("answers each other page's route", () => {
        assert.deepEqual(parseRoute("#/desk"), { page: "desk" });
        assert.deepEqual(parseRoute("#/roles"), { page: "roles" });
        assert.deepEqual(parseRoute("#/workspaces"), { page: "workspaces" });
        assert.deepEqual(parseRoute("#/models"), { page: "models" });
        assert.deepEqual(parseRoute("#/status"), { page: "status" });
    });

    it("answers the Mail page's routes: the list, the add sequence and an account's tab", () => {
        assert.deepEqual(parseRoute("#/mail"), { page: "mail" });
        assert.deepEqual(parseRoute("#/mail/new"), { page: "mail_new" });
        assert.deepEqual(parseRoute("#/mail/intern/triage"), { page: "mail_account", name: "intern", tab: "triage" });
        assert.deepEqual(parseRoute("#/mail/intern/senders"), { page: "mail_account", name: "intern", tab: "senders" });
        assert.deepEqual(parseRoute("#/mail/intern/sending"), { page: "mail_account", name: "intern", tab: "sending" });
        assert.deepEqual(parseRoute("#/mail/new/connection"), {
            page: "mail_account",
            name: "new",
            tab: "connection",
        });
    });

    it("answers the Reminders page for its address and no other (S-011 AC-014.1)", () => {
        assert.deepEqual(parseRoute("#/reminders"), { page: "reminders" });
        for (const hash of ["#/reminders/", "#/reminders/3", "#/Reminders"]) {
            assert.deepEqual(parseRoute(hash), { page: "unknown" }, hash);
        }
    });

    it("answers unknown for any other hash", () => {
        for (const hash of [
            "#/mail/",
            "#/mail/intern",
            "#/mail/intern/nope",
            "#/mail/intern/triage/x",
            "#/mail//triage",
            "#/nope",
            "#/jobs",
            "#/jobs/",
            "#/jobs/W-3/x",
            "#/roles/",
            "#/roles/helper/x",
            "#/roles/%E0",
            "#/desk/x",
            "#desk",
            "#/Desk",
            "x",
        ]) {
            assert.deepEqual(parseRoute(hash), { page: "unknown" }, hash);
        }
    });
});

describe("routeHash", () => {
    it("gives the same page again for every address", () => {
        for (const hash of [
            "#/",
            "#/jobs/W-3",
            "#/desk",
            "#/roles",
            "#/roles/helper",
            "#/roles/code%20review",
            "#/workspaces",
            "#/status",
            "#/mail",
            "#/mail/new",
            "#/mail/intern/senders",
        ]) {
            assert.deepEqual(parseRoute(routeHash(parseRoute(hash))), parseRoute(hash), hash);
        }
    });

    it("writes the address of each page", () => {
        assert.equal(routeHash({ page: "board" }), "#/");
        assert.equal(routeHash({ page: "job", number: "W-3" }), "#/jobs/W-3");
        assert.equal(routeHash({ page: "desk" }), "#/desk");
        assert.equal(routeHash({ page: "models" }), "#/models");
        assert.equal(routeHash({ page: "reminders" }), "#/reminders");
        assert.equal(routeHash({ page: "role", name: "code review" }), "#/roles/code%20review");
        assert.equal(routeHash({ page: "unknown" }), "#/");
    });
});

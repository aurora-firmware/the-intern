/** The Status page's health conditions (S-006 REQ-011): which conditions apply, the outcome, and the status's message. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type HealthInput, healthOf } from "../../web/ui/model/health.ts";
import type { MailAccountView, MailStatus } from "../../web/ui/model/mail.ts";

const READY_STATUS: HealthInput = {
    phase: "ready",
    defaultModel: { model: "anthropic/sonnet" },
    noDefaultModel: null,
    modelErrors: [],
};

const modelError = (model: string) => ({
    model,
    message: "the sign-in ended",
    since: "2026-12-30T10:00:00.000Z",
    jobs: ["W-1"],
    conversations: [{ conversationId: "c-1", job: "W-1", role: "bob" }],
    whatToDo: "Sign in again.",
});

const account = (name: string, kind: "owned" | "monitored", status: MailStatus): MailAccountView => ({
    name,
    kind,
    address: `${name}@example.test`,
    imapHost: "imap.example.test",
    imapPort: 993,
    imapSecurity: "tls",
    smtpSecurity: "tls",
    login: name,
    auth: "password",
    checkIntervalSeconds: 60,
    triageRole: "triage",
    allow: [],
    blocked: [],
    trusted: [],
    status,
    categoryCount: 3,
    skipped: { count: 0 },
});

describe("healthOf", () => {
    it("gives no condition and the outcome nothing when all is well, ac_011_2", () => {
        const health = healthOf(READY_STATUS, [
            account("a", "owned", "ready"),
            account("b", "monitored", "connecting"),
        ]);
        assert.deepEqual(health, { outcome: "nothing", conditions: [] });
    });

    it("gives no condition for no mail account, ac_011_2", () => {
        assert.deepEqual(healthOf(READY_STATUS, []), { outcome: "nothing", conditions: [] });
    });

    for (const phase of ["starting", "stopping"]) {
        it(`blocks while the phase is ${phase}, ac_011_2`, () => {
            const health = healthOf({ ...READY_STATUS, phase }, []);
            assert.deepEqual(health, {
                outcome: "blocking",
                conditions: [{ severity: "blocking", kind: "phase", phase }],
            });
        });
    }

    it("blocks with the no-default-model condition and the status's message, ac_011_2", () => {
        const health = healthOf({ ...READY_STATUS, defaultModel: null, noDefaultModel: { message: "Sign in." } }, []);
        assert.deepEqual(health, {
            outcome: "blocking",
            conditions: [{ severity: "blocking", kind: "no_default_model", message: "Sign in." }],
        });
    });

    it("gives a null message when the status names none, ac_011_2", () => {
        const health = healthOf({ ...READY_STATUS, defaultModel: null }, []);
        assert.deepEqual(health.conditions, [{ severity: "blocking", kind: "no_default_model", message: null }]);
    });

    it("blocks with one condition for each pi agent error, after the default model, ac_011_6", () => {
        const errors = [modelError("faux/faux-1"), modelError("faux/faux-2")];
        const health = healthOf({ ...READY_STATUS, defaultModel: null, modelErrors: errors }, [
            account("watched", "monitored", "failing"),
        ]);
        assert.equal(health.outcome, "blocking");
        assert.deepEqual(health.conditions.slice(1, 3), [
            { severity: "blocking", kind: "model_error", error: errors[0] },
            { severity: "blocking", kind: "model_error", error: errors[1] },
        ]);
        assert.deepEqual(
            health.conditions.map((condition) => condition.kind),
            ["no_default_model", "model_error", "model_error", "mail_account"],
        );
    });

    for (const status of ["failing", "needs_sign_in"] as const) {
        it(`blocks for an owned account ${status}, ac_011_2`, () => {
            const health = healthOf(READY_STATUS, [account("mine", "owned", status)]);
            assert.equal(health.outcome, "blocking");
            assert.deepEqual(health.conditions, [
                {
                    severity: "blocking",
                    kind: "mail_account",
                    name: "mine",
                    accountKind: "owned",
                    status,
                    href: "#/mail",
                },
            ]);
        });

        it(`warns for a monitored account ${status}, ac_011_5`, () => {
            const health = healthOf(READY_STATUS, [account("watched", "monitored", status)]);
            assert.equal(health.outcome, "warnings");
            assert.deepEqual(health.conditions, [
                {
                    severity: "warning",
                    kind: "mail_account",
                    name: "watched",
                    accountKind: "monitored",
                    status,
                    href: "#/mail",
                },
            ]);
        });
    }

    it("gives the outcome blocking and lists every condition when blocking and warnings mix, ac_011_2", () => {
        const health = healthOf({ ...READY_STATUS, phase: "starting" }, [
            account("watched", "monitored", "failing"),
            account("mine", "owned", "needs_sign_in"),
        ]);
        assert.equal(health.outcome, "blocking");
        assert.deepEqual(
            health.conditions.map((condition) => condition.severity),
            ["blocking", "warning", "blocking"],
        );
    });
});

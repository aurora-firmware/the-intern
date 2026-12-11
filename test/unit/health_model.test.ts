/** The Status page's health conditions (S-006 REQ-011): which conditions apply, the outcome, and the sign-in steps. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCatalogue } from "../../src/service/operations.ts";
import { type StatusSources, statusOperation } from "../../src/service/status_operation.ts";
import { type HealthInput, healthOf, signInSteps } from "../../web/ui/model/health.ts";
import type { MailAccountView, MailStatus } from "../../web/ui/model/mail.ts";

const READY_STATUS: HealthInput = {
    phase: "ready",
    defaultModel: { model: "anthropic/sonnet" },
    noDefaultModel: null,
};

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
    allow: [],
    status,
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

    it("blocks with the no-default-model condition and the folder, ac_011_2", () => {
        const health = healthOf({ ...READY_STATUS, defaultModel: null, noDefaultModel: { piAgentDir: "/pi" } }, []);
        assert.deepEqual(health, {
            outcome: "blocking",
            conditions: [{ severity: "blocking", kind: "no_default_model", piAgentDir: "/pi" }],
        });
    });

    it("gives a null folder when the status names none, ac_011_2", () => {
        const health = healthOf({ ...READY_STATUS, defaultModel: null }, []);
        assert.deepEqual(health.conditions, [{ severity: "blocking", kind: "no_default_model", piAgentDir: null }]);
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

describe("signInSteps", () => {
    const daemonMessage = async (piAgentDir: string): Promise<string> => {
        const status: StatusSources = {
            phase: () => "ready",
            startedAt: new Date(0),
            versions: { intern: "1", pi: "1" },
            dirs: { configDir: "", stateDir: "", dataDir: "", runtimeDir: "" } as StatusSources["dirs"],
            admission: () => ({ capacity: 1, active: [], waiting: [] }),
            noDefaultModel: () => ({ piAgentDir }),
        };
        const catalogue = createCatalogue([statusOperation], {
            context: { status },
            phase: () => "ready",
            logger: { error: () => {}, info: () => {}, debug: () => {} },
        });
        const result = (await catalogue.invoke("daemon.status", {}, { actor: { kind: "team_member" } })) as {
            noDefaultModel: { message: string };
        };
        return result.noDefaultModel.message;
    };

    it("reads, joined, as the daemon's message without its backticks, ac_011_2", async () => {
        const joined = signInSteps("/home/x/.pi/agent")
            .map((part) => ("text" in part ? part.text : part.code))
            .join("");
        assert.equal(joined, (await daemonMessage("/home/x/.pi/agent")).replaceAll("`", ""));
    });

    it("gives the folder, pi, /login and /model as code parts, ac_011_2", () => {
        const codes = signInSteps("/pi").flatMap((part) => ("code" in part ? [part.code] : []));
        assert.deepEqual(codes, ["/pi", "pi", "/login", "/model"]);
    });
});

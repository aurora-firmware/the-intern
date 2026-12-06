/**
 * The mail account status on the instance feed and in `daemon.status` (S-002 REQ-012, REQ-014; S-009 REQ-005): the
 * accounts layer comes into the daemon from the wiring, each change of a mail account is one `mail_account_status`
 * delta in the feed's sequence, and the status operation lists the accounts.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type AccountClock, createAccountStatusHub } from "../../src/accounts/account_status.ts";
import { type Accounts, createAccounts } from "../../src/accounts/accounts.ts";
import type { RunningDaemon, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import type { InstanceDelta } from "../../src/feed/instance_feed.ts";
import type { Caller } from "../../src/service/operations.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";
import { runTestDaemon } from "../support/in_process_daemon.ts";
import { scaled } from "../support/time_scale.ts";
import { until, within } from "../support/wait.ts";

const WAIT_TIMEOUT_MS = scaled(10_000);
const TEAM_MEMBER: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
const NOW = new Date("2026-11-19T10:00:00.000Z");
const START = { checkIntervalSeconds: 60, needsSignIn: false, retry: () => {} };

const fixedClock: AccountClock = { now: () => NOW, wait: () => new Promise(() => {}) };

type Fixture = {
    context: ServiceContext;
    daemon: RunningDaemon;
    status(): Promise<{ mailAccounts: unknown }>;
};

async function startDaemon(accounts: Accounts | undefined): Promise<Fixture> {
    const env = await createHermeticEnv();
    let captured: ServiceContext | undefined;
    const daemon = runTestDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger: createLogger({ verbose: false, stream: { write: () => true } }),
        components: [
            {
                name: "capture",
                start: async (ctx) => {
                    captured = ctx;
                },
            },
        ],
        ...(accounts && { accounts }),
    });
    await until("the daemon to be ready", () => daemon.phase() === "ready" && captured !== undefined, {
        timeoutMs: WAIT_TIMEOUT_MS,
    });
    assert.ok(captured, "the daemon has started");
    return {
        context: captured,
        daemon,
        status: async () =>
            (await daemon.catalogue.invoke("daemon.status", {}, TEAM_MEMBER)) as { mailAccounts: unknown },
    };
}

async function nextDelta(
    subscription: ReturnType<ServiceContext["instanceFeed"]["subscribe"]>,
): Promise<InstanceDelta> {
    const result = await within(subscription.next(), WAIT_TIMEOUT_MS, "the next delta");
    assert.ok("delta" in result, "the subscription stays open");
    return result.delta;
}

describe("mail account status on the instance feed", () => {
    it("publishes one mail_account_status delta per change, with the error and last check, in the feed's sequence", async () => {
        const accounts = createAccounts({ clock: fixedClock });
        const hub = accounts.status;
        const { context } = await startDaemon(accounts);
        const subscription = context.instanceFeed.subscribe();
        hub.start("mail", "work", START);
        hub.report("mail", "work", { kind: "needs_sign_in", message: "token expired" });
        const first = await nextDelta(subscription);
        const second = await nextDelta(subscription);
        assert.deepEqual(first, { seq: 1, type: "mail_account_status", name: "work", status: "connecting" });
        assert.deepEqual(second, {
            seq: 2,
            type: "mail_account_status",
            name: "work",
            status: "needs_sign_in",
            lastError: { message: "token expired", at: NOW.toISOString() },
            lastCheck: NOW.toISOString(),
        });
        subscription.close();
    });

    it("publishes nothing for an account of another owner", async () => {
        const accounts = createAccounts({ clock: fixedClock });
        const hub = accounts.status;
        const { context } = await startDaemon(accounts);
        const subscription = context.instanceFeed.subscribe();
        hub.start("other", "x", START);
        hub.start("mail", "work", START);
        const delta = await nextDelta(subscription);
        assert.equal(delta.type === "mail_account_status" && delta.name, "work");
        subscription.close();
    });

    it("tells a new subscriber each mail account's current status as deltas right after the snapshot (S-009 AC-005.2)", async () => {
        const accounts = createAccounts({ clock: fixedClock });
        const hub = accounts.status;
        const { context } = await startDaemon(accounts);
        hub.start("mail", "work", START);
        hub.start("mail", "home", START);
        hub.report("mail", "home", { kind: "ready" });
        hub.start("other", "x", START);
        const subscription = context.instanceFeed.subscribe();
        hub.report("mail", "work", { kind: "ready" });
        const deltas = [await nextDelta(subscription), await nextDelta(subscription), await nextDelta(subscription)];
        assert.deepEqual(deltas, [
            { seq: 1, type: "mail_account_status", name: "work", status: "connecting" },
            {
                seq: 2,
                type: "mail_account_status",
                name: "home",
                status: "ready",
                lastCheck: NOW.toISOString(),
            },
            {
                seq: 3,
                type: "mail_account_status",
                name: "work",
                status: "ready",
                lastCheck: NOW.toISOString(),
            },
        ]);
        subscription.close();
    });

    it("publishes no mail_account_status delta for a hub that is not the daemon's accounts layer", async () => {
        const { context } = await startDaemon(undefined);
        const subscription = context.instanceFeed.subscribe();
        createAccountStatusHub({ clock: fixedClock }).start("mail", "work", START);
        context.fileChanges.publish({ path: "/x", kind: "role" });
        const delta = await nextDelta(subscription);
        assert.equal(delta.type, "files_changed");
        subscription.close();
    });
});

describe("daemon.status mailAccounts", () => {
    it("lists each mail account with its status, last error with its time, and last check", async () => {
        const accounts = createAccounts({ clock: fixedClock });
        const hub = accounts.status;
        hub.start("mail", "work", START);
        hub.report("mail", "work", { kind: "needs_sign_in", message: "token expired" });
        hub.start("mail", "home", START);
        hub.start("other", "x", START);
        const { status } = await startDaemon(accounts);
        const { mailAccounts } = await status();
        assert.deepEqual(mailAccounts, [
            {
                name: "work",
                status: "needs_sign_in",
                lastError: { message: "token expired", at: NOW.toISOString() },
                lastCheck: NOW.toISOString(),
            },
            { name: "home", status: "connecting" },
        ]);
    });

    it("reports an empty list when the daemon is given no accounts layer", async () => {
        const { status } = await startDaemon(undefined);
        assert.deepEqual((await status()).mailAccounts, []);
    });
});

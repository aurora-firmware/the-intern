/**
 * The mail account status on the instance feed and in `daemon.status` (S-002 REQ-012, REQ-014; S-009 REQ-005): the
 * mail component publishes each change of a mail account in its accounts layer as one `mail_account_status` delta in
 * the feed's sequence, and adds the accounts to the status operation, through the component API.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type AccountClock, createAccountStatusHub } from "../../src/accounts/account_status.ts";
import { type Accounts, createAccounts } from "../../src/accounts/accounts.ts";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import type { RunningDaemon, ServiceContext } from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import type { InstanceDelta } from "../../src/feed/instance_feed.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createMailComponent } from "../../src/mail/mail_component.ts";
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

/** A daemon with the mail component, which keeps its accounts in the daemon's accounts layer. */
async function startDaemon(accounts: Accounts = createAccounts({ clock: fixedClock })): Promise<Fixture> {
    const env = await createHermeticEnv();
    let captured: ServiceContext | undefined;
    const logger = createLogger({ verbose: false, stream: { write: () => true } });
    const agents = await createAgentsComponent({ logger });
    const jobs = await createJobsComponent({ agents, logger, turnEndRule: false });
    const mail = await createMailComponent({ logger, accounts });
    const daemon = runTestDaemon({
        agents,
        jobs,
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger,
        sections: agents.sections,
        operations: [...agents.operations, ...jobs.operations],
        components: [
            agents.component,
            jobs.component,
            mail.component,
            {
                name: "capture",
                start: async (ctx) => {
                    captured = ctx;
                },
            },
        ],
        accounts,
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
        assert.deepEqual(first, {
            seq: 1,
            type: "mail_account_status",
            name: "work",
            status: "connecting",
            skipped: { count: 0 },
        });
        assert.deepEqual(second, {
            seq: 2,
            type: "mail_account_status",
            name: "work",
            status: "needs_sign_in",
            lastError: { message: "token expired", at: NOW.toISOString() },
            lastCheck: NOW.toISOString(),
            skipped: { count: 0 },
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
            {
                seq: 1,
                type: "mail_account_status",
                name: "work",
                status: "connecting",
                skipped: { count: 0 },
            },
            {
                seq: 2,
                type: "mail_account_status",
                name: "home",
                status: "ready",
                lastCheck: NOW.toISOString(),
                skipped: { count: 0 },
            },
            {
                seq: 3,
                type: "mail_account_status",
                name: "work",
                status: "ready",
                lastCheck: NOW.toISOString(),
                skipped: { count: 0 },
            },
        ]);
        subscription.close();
    });

    it("publishes no mail_account_status delta for a hub that is not the mail component's accounts layer", async () => {
        const { context } = await startDaemon();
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
                skipped: { count: 0 },
            },
            { name: "home", status: "connecting", skipped: { count: 0 } },
        ]);
    });

    it("reports an empty list when the mail component's accounts layer holds no mail account", async () => {
        const { status } = await startDaemon();
        assert.deepEqual((await status()).mailAccounts, []);
    });
});

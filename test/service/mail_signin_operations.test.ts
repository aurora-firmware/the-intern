/**
 * The mail sign-in and connection test operations (T-427, S-009 REQ-003, REQ-004): what `mail.accounts.test` opens and
 * reports, which accounts `mail.accounts.signin` takes, and the account turning `ready` after the sign-in.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { MAX_RETRY_PAUSE_SECONDS } from "../../src/accounts/account_status.ts";
import { type MailRig, startMailRig } from "../support/mail_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(60_000);
const WAIT_BOUND_MS = scaled(20_000);
const OWNED_ADDRESS = "intern@example.test";
const PASSWORD = "s3cret-pw";
const CLOCK_START = Date.parse("2026-03-02T09:00:00.000Z");
// The longest retry pause of a failing account, and under the access token's life less its refresh margin: one step
// fires the retry, and the stored token is still fresh when the check uses it.
const CLOCK_STEP_MS = MAX_RETRY_PAUSE_SECONDS * 1000;
const DEVICE_POLL_STEP_MS = 10_000;

type TestResult = { imap: { ok: boolean; message?: string }; smtp?: { ok: boolean; message?: string } };
type SignInStart = { kind: string; code?: string; address: string; port?: number };

async function start(options: Parameters<typeof startMailRig>[0]): Promise<MailRig> {
    const rig = await startMailRig(options);
    return rig;
}

const configFile = (rig: MailRig): string => join(rig.env.configDir, "config.toml");
const secretFile = (rig: MailRig, name: string): string => join(rig.env.stateDir, "secrets", "mail", `${name}.json`);

async function storedAccessToken(rig: MailRig, name: string): Promise<string | undefined> {
    try {
        const secret = JSON.parse(await readFile(secretFile(rig, name), "utf8")) as { accessToken?: string };
        return secret.accessToken;
    } catch {
        return undefined;
    }
}

function accountInput(rig: MailRig, name: string, extra: Record<string, unknown>): Record<string, unknown> {
    return {
        name,
        kind: "owned",
        address: OWNED_ADDRESS,
        imap_host: "127.0.0.1",
        imap_port: rig.server.imapPort,
        imap_security: "none",
        smtp_host: "127.0.0.1",
        smtp_port: rig.server.smtpPort,
        smtp_security: "none",
        ...extra,
    };
}

type AccountView = { name: string; status: string; lastCheck?: string };

async function viewOf(rig: MailRig, name: string): Promise<AccountView | undefined> {
    const { accounts } = (await rig.process().invoke("mail.accounts.list", {})) as { accounts: AccountView[] };
    return accounts.find((account) => account.name === name);
}

/**
 * The fake server accepts the access token the daemon stored, so the test tells it the token once it exists. A check
 * that ran before then left the account failing with its retry timer set; one clock step fires the timer, after the
 * token is accepted and while it is fresh. The clock moves once for each failed check, never while a retry runs, so no
 * step outlives the token.
 */
async function waitReadyWithStoredToken(rig: MailRig, name: string): Promise<void> {
    let clock = CLOCK_START;
    let steppedFor: string | undefined;
    await until(
        `account ${name} to be ready`,
        async () => {
            const token = await storedAccessToken(rig, name);
            if (token === undefined) return false;
            rig.server.acceptToken(OWNED_ADDRESS, token);
            const view = await viewOf(rig, name);
            if (view?.status === "ready") return true;
            if (view?.status !== "failing" || view.lastCheck === steppedFor) return false;
            steppedFor = view.lastCheck;
            clock += CLOCK_STEP_MS;
            await rig.setClock(new Date(clock));
            return false;
        },
        { timeoutMs: WAIT_BOUND_MS },
    );
}

async function startWithOwnedAddress(): Promise<MailRig> {
    const rig = await start({ accounts: [] });
    rig.server.addAccount({ address: OWNED_ADDRESS, login: OWNED_ADDRESS, password: PASSWORD });
    return rig;
}

describe("mail.accounts.test", () => {
    it("reports IMAP and SMTP logged in, and sends and changes nothing (AC-1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const rig = await start({ accounts: [{ name: "intern", address: OWNED_ADDRESS, password: PASSWORD }] });
        await rig.waitForStatus("intern", "ready");
        const configBefore = await readFile(configFile(rig), "utf8");
        const inboxBefore = rig.server.mailbox(OWNED_ADDRESS, "INBOX").length;

        const result = (await rig.process().invoke("mail.accounts.test", { name: "intern" })) as TestResult;

        assert.deepEqual(result, { imap: { ok: true }, smtp: { ok: true } });
        assert.equal(rig.server.received().length, 0);
        assert.equal(rig.server.mailbox(OWNED_ADDRESS, "INBOX").length, inboxBefore);
        assert.equal(await readFile(configFile(rig), "utf8"), configBefore);
    });

    it("checks a microsoft_app account with a token from the client credentials flow (AC-5)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const rig = await start({
            accounts: [
                {
                    name: "app",
                    address: OWNED_ADDRESS,
                    password: PASSWORD,
                    microsoftApp: { clientId: "client-1", tenant: "contoso" },
                },
            ],
        });
        await until("the app token to be stored", async () => (await storedAccessToken(rig, "app")) !== undefined, {
            timeoutMs: WAIT_BOUND_MS,
        });
        const token = (await storedAccessToken(rig, "app")) as string;
        rig.server.acceptToken(OWNED_ADDRESS, token);

        const result = (await rig.process().invoke("mail.accounts.test", { name: "app" })) as TestResult;

        assert.deepEqual(result, { imap: { ok: true }, smtp: { ok: true } });
        assert.equal(rig.oauth.isValidAccessToken(token), true);
        assert.equal(
            rig.oauth.requests().some((request) => request.body.grant_type === "client_credentials"),
            true,
        );
    });
});

describe("mail.accounts.signin", () => {
    it("returns the code and address of a microsoft account, which turns ready once the code is entered (AC-2)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const rig = await startWithOwnedAddress();
        await rig
            .process()
            .invoke(
                "mail.accounts.create",
                accountInput(rig, "work", { auth: "microsoft", client_id: "client-1", tenant: "contoso" }),
            );

        const start = (await rig.process().invoke("mail.accounts.signin", { name: "work" })) as SignInStart;

        assert.equal(start.kind, "device_code");
        assert.equal(start.address, `${rig.oauth.endpoints.microsoftBase}/devicelogin`);
        rig.oauth.enterCode(start.code as string);
        await rig.setClock(new Date(CLOCK_START + DEVICE_POLL_STEP_MS));
        await waitReadyWithStoredToken(rig, "work");
    });

    it("turns a microsoft account ready on the token it first stored when the first login check ran before the server knew the token (AC-2)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const rig = await startWithOwnedAddress();
        await rig
            .process()
            .invoke(
                "mail.accounts.create",
                accountInput(rig, "work", { auth: "microsoft", client_id: "client-1", tenant: "contoso" }),
            );
        const start = (await rig.process().invoke("mail.accounts.signin", { name: "work" })) as SignInStart;
        rig.oauth.enterCode(start.code as string);
        await rig.setClock(new Date(CLOCK_START + DEVICE_POLL_STEP_MS));
        // The server is told no token yet, so the first login check fails whatever the timing.
        const firstToken = await until("the first token to be stored", () => storedAccessToken(rig, "work"), {
            timeoutMs: WAIT_BOUND_MS,
        });
        await until(
            "the account to fail its first check",
            async () => (await viewOf(rig, "work"))?.status === "failing",
            {
                timeoutMs: WAIT_BOUND_MS,
            },
        );

        await waitReadyWithStoredToken(rig, "work");

        assert.equal(await storedAccessToken(rig, "work"), firstToken);
    });

    it("turns a google account ready once the provider answers the loopback address (AC-3)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const rig = await startWithOwnedAddress();
        await rig.process().invoke(
            "mail.accounts.create",
            accountInput(rig, "gmail", {
                auth: "google",
                client_id: "client-1",
                clientSecret: "fake-oauth-client-secret",
            }),
        );

        const start = (await rig.process().invoke("mail.accounts.signin", { name: "gmail" })) as SignInStart;
        await rig.oauth.answerGoogle(start.address);

        assert.equal(start.kind, "browser");
        assert.equal(new URL(start.address).searchParams.get("scope"), "https://mail.google.com/");
        await waitReadyWithStoredToken(rig, "gmail");
    });
});

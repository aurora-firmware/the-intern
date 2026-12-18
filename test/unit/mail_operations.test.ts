/**
 * The rules of the mail operations (S-009 REQ-001 to REQ-004, REQ-013), called through `mailOperations` with the real
 * configuration store, secrets store and accounts layer over the fake mail server and fake OAuth provider, and no
 * daemon. These tests moved down from `test/service/mail_signin_operations.test.ts` and
 * `test/service/mail_account_operations.test.ts`; the service tests that stay there prove the wiring, and the
 * criteria whose Verification asks for a service test keep theirs.
 */

import assert from "node:assert/strict";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createAccountStatusHub } from "../../src/accounts/account_status.ts";
import { createSecretsStore } from "../../src/accounts/secrets_store.ts";
import { createAccountsLayer } from "../../src/accounts/sign_in.ts";
import { COMPONENT_SCHEMAS } from "../../src/cli/component_schemas.ts";
import { loadConfig } from "../../src/config/config_file.ts";
import { createConfigStore } from "../../src/config/config_writer.ts";
import { DEFAULT_TIMINGS } from "../../src/daemon/constants.ts";
import type { ServiceContext } from "../../src/daemon/daemon.ts";
import { openHostDatabase } from "../../src/host/harness_host.ts";
import { createJobStore, migrateJobStore } from "../../src/jobs/job_store.ts";
import { mailOperations } from "../../src/mail/mail_operations.ts";
import { mailAccountSection, mailSection } from "../../src/mail/mail_section.ts";
import { createFileStore } from "../../src/skills/file_store.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { startFakeMailServer } from "../support/fake_mail_server.ts";
import { startFakeOAuthProvider } from "../support/fake_oauth_provider.ts";
import { createHermeticEnv } from "../support/hermetic_env.ts";

const OWNED_ADDRESS = "intern@example.test";
const PASSWORD = "s3cret-pw";
const CLOCK_START = Date.parse("2026-03-02T09:00:00.000Z");
const ACCESS_TOKEN_SECONDS = 3600;

type TestResult = { imap: { ok: boolean; message?: string }; smtp?: { ok: boolean; message?: string } };
type Refusal = { code: string; message: string };

/** A clock that stands still: a wait on it never ends, so the sign-in's polling never runs. */
const stillClock = {
    now: () => new Date(CLOCK_START),
    wait: () => new Promise<void>(() => {}),
};

async function startWorld(options: { toml?: string } = {}) {
    const env = await createHermeticEnv();
    const server = await startFakeMailServer();
    const oauth = await startFakeOAuthProvider({ accessTokenSeconds: ACCESS_TOKEN_SECONDS });
    const file = join(env.configDir, "config.toml");
    if (options.toml !== undefined) await writeFile(file, options.toml);
    const sections = [mailSection, mailAccountSection];
    const config = createConfigStore(file, sections, await loadConfig(file, sections));
    const secrets = createSecretsStore({ secretsDir: join(env.stateDir, "secrets") });
    const accountStatus = createAccountStatusHub({ clock: stillClock });
    const accounts = createAccountsLayer({
        secrets,
        status: accountStatus,
        endpoints: oauth.endpoints,
        clock: stillClock,
    });
    const restarted: string[] = [];
    const operations = mailOperations({
        accounts,
        secrets,
        accountStatus,
        control: {
            restartAccount: async (name) => void restarted.push(name),
            stopAccount: () => {},
        },
        ensureCategoryFolders: async () => [],
        listFolders: async () => [],
    });
    // The operations record and forget an account's kind in the job store, as the daemon's context provides it.
    const db = await openHostDatabase(join(env.dataDir, "bob.sqlite"));
    deferCleanup(() => db.close());
    await migrateJobStore(db, COMPONENT_SCHEMAS);
    const jobs = createJobStore(db);
    const ctx = {
        config,
        jobs,
        timings: DEFAULT_TIMINGS,
        roles: { exists: () => true },
        files: createFileStore(),
        dirs: { dataDir: env.dataDir },
    } as unknown as ServiceContext;
    const call = async (name: string, input: Record<string, unknown>): Promise<unknown> => {
        const operation = operations.find((candidate) => candidate.name === name);
        if (operation === undefined) return assert.fail(`no operation ${name}`);
        return operation.run(ctx, operation.parse(input) as never, {} as never);
    };
    const refusal = async (name: string, input: Record<string, unknown>): Promise<Refusal> => {
        try {
            await call(name, input);
        } catch (error) {
            return error as Refusal;
        }
        return assert.fail("the call was not refused");
    };
    const accountInput = (name: string, extra: Record<string, unknown>): Record<string, unknown> => ({
        name,
        kind: "owned",
        address: OWNED_ADDRESS,
        imap_host: "127.0.0.1",
        imap_port: server.imapPort,
        imap_security: "none",
        smtp_host: "127.0.0.1",
        smtp_port: server.smtpPort,
        smtp_security: "none",
        ...extra,
    });
    return { env, file, server, oauth, secrets, accountStatus, restarted, call, refusal, accountInput };
}

async function startWithOwnedAddress() {
    const world = await startWorld();
    world.server.addAccount({ address: OWNED_ADDRESS, login: OWNED_ADDRESS, password: PASSWORD });
    return world;
}

describe("mail.accounts.test", () => {
    it("reports each server's message when a login fails (AC-1)", async () => {
        const world = await startWithOwnedAddress();
        await world.call(
            "mail.accounts.create",
            world.accountInput("wrong", { auth: "password", password: "not-the-password" }),
        );

        const result = (await world.call("mail.accounts.test", { name: "wrong" })) as TestResult;

        assert.equal(result.imap.ok, false);
        assert.notEqual(result.imap.message, undefined);
        assert.equal(result.smtp?.ok, false);
        assert.match(result.smtp?.message ?? "", /credentials/i);
        assert.equal(JSON.stringify(result).includes("not-the-password"), false);
    });

    it("leaves SMTP out of the result for a monitored account", async () => {
        const world = await startWithOwnedAddress();
        await world.call("mail.accounts.create", {
            name: "watched",
            kind: "monitored",
            address: OWNED_ADDRESS,
            imap_host: "127.0.0.1",
            imap_port: world.server.imapPort,
            imap_security: "none",
            auth: "password",
            password: PASSWORD,
        });

        const result = (await world.call("mail.accounts.test", { name: "watched" })) as TestResult;

        assert.deepEqual(result, { imap: { ok: true } });
    });

    it("reports the failure of an account that has not signed in", async () => {
        const world = await startWithOwnedAddress();
        await world.call(
            "mail.accounts.create",
            world.accountInput("work", { auth: "microsoft", client_id: "client-1", tenant: "contoso" }),
        );

        const result = (await world.call("mail.accounts.test", { name: "work" })) as TestResult;

        assert.equal(result.imap.ok, false);
        assert.match(result.imap.message ?? "", /sign in/i);
        assert.equal(result.smtp?.ok, false);
    });

    it("refuses an unknown name not_found", async () => {
        const world = await startWithOwnedAddress();

        const error = await world.refusal("mail.accounts.test", { name: "nobody" });

        assert.equal(error.code, "not_found");
    });
});

describe("mail.accounts.signin", () => {
    it("asks the provider for the scopes of the account's provider (AC-2)", async () => {
        const world = await startWithOwnedAddress();
        await world.call(
            "mail.accounts.create",
            world.accountInput("work", { auth: "microsoft", client_id: "client-1", tenant: "contoso" }),
        );

        await world.call("mail.accounts.signin", { name: "work" });

        const request = world.oauth.requests().find((entry) => entry.path.endsWith("/devicecode"));
        assert.equal(
            request?.body.scope,
            "offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send",
        );
    });

    it("refuses a password, password_command or microsoft_app account invalid_input (AC-4)", async () => {
        const world = await startWorld({
            toml: `[[mail_account]]
name = "cmd"
kind = "owned"
address = "${OWNED_ADDRESS}"
imap_host = "127.0.0.1"
imap_port = 1143
imap_security = "none"
smtp_host = "127.0.0.1"
smtp_port = 1025
smtp_security = "none"
auth = "password_command"
password_command = ["printf", "%s", "${PASSWORD}"]
`,
        });
        await world.call("mail.accounts.create", world.accountInput("plain", { auth: "password", password: PASSWORD }));
        await world.call(
            "mail.accounts.create",
            world.accountInput("app", {
                auth: "microsoft_app",
                client_id: "client-1",
                tenant: "contoso",
                clientSecret: "fake-oauth-client-secret",
            }),
        );

        for (const name of ["cmd", "plain", "app"]) {
            const error = await world.refusal("mail.accounts.signin", { name });

            assert.equal(error.code, "invalid_input", name);
        }
        assert.equal(world.oauth.requests().filter((request) => request.path.endsWith("/devicecode")).length, 0);
    });

    it("refuses an unknown name not_found (AC-4)", async () => {
        const world = await startWithOwnedAddress();

        const error = await world.refusal("mail.accounts.signin", { name: "nobody" });

        assert.equal(error.code, "not_found");
    });
});

describe("mail.accounts.signin after the tokens are stored", () => {
    it("records a failed restart on the account's status instead of leaving it unhandled", async () => {
        const reports: { owner: string; name: string; outcome: { kind: string; message?: string } }[] = [];
        let signedIn: () => void = () => assert.fail("no sign-in started");
        const account = {
            name: "work",
            kind: "owned",
            auth: "microsoft",
            login: "bob@contoso.test",
            clientId: "client-1",
            tenant: "contoso",
        };
        const operations = mailOperations({
            accounts: {
                startSignIn: async (_auth: unknown, _scopes: unknown, onSignedIn: () => void) => {
                    signedIn = onSignedIn;
                    return { kind: "device_code", code: "U1", address: "https://example.test/devicelogin" };
                },
            } as never,
            secrets: {} as never,
            accountStatus: {
                get: () => undefined,
                report: (owner: string, name: string, outcome: { kind: string; message?: string }) =>
                    reports.push({ owner, name, outcome }),
            } as never,
            control: {
                restartAccount: async () => {
                    throw new Error("the secrets store is unreadable");
                },
                stopAccount: () => {},
            },
            ensureCategoryFolders: async () => [],
            listFolders: async () => [],
        });
        const signIn = operations.find((operation) => operation.name === "mail.accounts.signin");
        const context = { config: { current: () => [account] } } as unknown as ServiceContext;
        await signIn?.run(context, { name: "work" } as never, {} as never);

        signedIn();
        await new Promise((resolve) => setImmediate(resolve));

        assert.deepEqual(reports, [
            { owner: "mail", name: "work", outcome: { kind: "failing", message: "the secrets store is unreadable" } },
        ]);
    });
});

describe("the mail account operations", () => {
    it("keeps the stored secret when a change that carries a new one is refused (AC-4)", async () => {
        const world = await startWorld();
        await world.call(
            "mail.accounts.create",
            world.accountInput("work", { address: "work@example.test", auth: "password", password: PASSWORD }),
        );
        await appendFile(world.file, "\n# a hand edit\n");

        const error = await world.refusal("mail.accounts.change", { name: "work", password: "new-pw" });

        assert.equal(error.code, "conflict");
        const stored = await readFile(join(world.env.stateDir, "secrets", "mail", "work.json"), "utf8");
        assert.match(stored, new RegExp(PASSWORD));
        assert.doesNotMatch(stored, /new-pw/);
    });
});

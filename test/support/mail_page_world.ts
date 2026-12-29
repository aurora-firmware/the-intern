/**
 * A daemon child with a network listener and the mail component for the Mail page's web tests (S-009 REQ-018): each
 * mail account has a fake mail server of its own, since a fake server serves one address, and the mail clock is fixed,
 * so the time of a skip is the clock's start.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Page } from "playwright-core";
import { launchBrowser, pageUrl } from "./browser.ts";
import { type DaemonProcess, startDaemon } from "./daemon_process.ts";
import { type FakeMailServer, startFakeMailServer, TEST_CA_FILE } from "./fake_mail_server.ts";
import { type FakeOAuthProvider, startFakeOAuthProvider } from "./fake_oauth_provider.ts";
import { createHermeticEnv, type HermeticEnv } from "./hermetic_env.ts";
import { scaled } from "./time_scale.ts";
import { until } from "./wait.ts";

export const MAIL_CLOCK_START = "2026-03-02T09:00:00.000Z";
const WAIT_MS = scaled(30_000);
const POLL_MS = 100;
const PASSWORD = "pw";
const LOOPBACK = "127.0.0.1";
const ACCESS_TOKEN_SECONDS = 3600;

export type PageAccount = {
    name: string;
    address: string;
    /** `owned` by default. */
    kind?: "owned" | "monitored";
    /** More keys of the account's section, as TOML lines. */
    toml?: string;
    /** `false` leaves the account out of `config.toml`; a test then adds it on the page, over its server. */
    configured?: boolean;
};

export type MailPageWorld = {
    env: HermeticEnv;
    daemon: DaemonProcess;
    port: number;
    oauth: FakeOAuthProvider;
    /** The fake mail server of each account, by the account's name. */
    server(account: string): FakeMailServer;
    /** The password each fake server accepts for its address. */
    password: string;
    invoke<T = unknown>(operation: string, input?: unknown): Promise<T>;
    /** Settles once `mail.accounts.list` gives the account this status. */
    waitForStatus(account: string, status: string): Promise<void>;
    /** How many times the account's intake has started to watch its inbox; it takes the mail that arrives after that. */
    intakeWatches(account: string): number;
    /** Settles once the account's intake has started to watch its inbox more than `before` times. */
    waitForIntake(account: string, before?: number): Promise<void>;
    /** Puts an email from `from` in the account's inbox. */
    deliver(account: string, from: string, subject?: string): void;
};

const sectionOf = (account: PageAccount, server: FakeMailServer): string => {
    const kind = account.kind ?? "owned";
    const smtp =
        kind === "owned" ? `smtp_host = "${LOOPBACK}"\nsmtp_port = ${server.smtpPort}\nsmtp_security = "none"\n` : "";
    return (
        `[[mail_account]]\nname = "${account.name}"\nkind = "${kind}"\naddress = "${account.address}"\n` +
        `imap_host = "${LOOPBACK}"\nimap_port = ${server.imapPort}\nimap_security = "none"\n${smtp}` +
        `auth = "password_command"\npassword_command = ["printf", "%s", "${PASSWORD}"]\n${account.toml ?? ""}\n`
    );
};

/** Starts the fake servers, writes `config.toml` and starts the daemon; `notice` is the `[mail]` section's values. */
export async function startMailPageWorld(options: {
    accounts: PageAccount[];
    notice?: { to: string; from: string };
}): Promise<MailPageWorld> {
    const env = await createHermeticEnv();
    const oauth = await startFakeOAuthProvider({ accessTokenSeconds: ACCESS_TOKEN_SECONDS });
    const servers = new Map<string, FakeMailServer>();
    for (const account of options.accounts) {
        const server = await startFakeMailServer();
        server.addAccount({ address: account.address, login: account.address, password: PASSWORD });
        servers.set(account.name, server);
    }
    const server = (account: string): FakeMailServer => {
        const found = servers.get(account);
        if (found === undefined) throw new Error(`the world has no mail server for ${account}`);
        return found;
    };
    const notice =
        options.notice === undefined
            ? ""
            : `[mail]\nnotice_to = "${options.notice.to}"\nnotice_from = "${options.notice.from}"\n\n`;
    const sections = options.accounts
        .filter((account) => account.configured !== false)
        .map((account) => sectionOf(account, server(account.name)));
    await writeFile(join(env.configDir, "config.toml"), `${notice}${sections.join("\n")}`);
    const daemon = startDaemon({
        hermetic: { ...env, env: { ...env.env, NODE_EXTRA_CA_CERTS: TEST_CA_FILE } },
        mailClock: MAIL_CLOCK_START,
        oauthEndpoints: oauth.endpoints,
        networkListener: true,
    });
    await daemon.ready;
    const invoke: MailPageWorld["invoke"] = async (operation, input = {}) =>
        (await daemon.invoke(operation, input)) as never;
    const addressOf = (name: string): string =>
        (options.accounts.find((account) => account.name === name) as PageAccount).address;
    let delivered = 0;
    const intakeWatches = (account: string): number =>
        daemon
            .stderr()
            .split("\n")
            .filter((line) => line.endsWith(`mail intake watching account=${account}`)).length;
    return {
        intakeWatches,
        waitForIntake: (account, before = 0) =>
            until(`the intake of ${account} to watch its inbox`, () => intakeWatches(account) > before, {
                timeoutMs: WAIT_MS,
                pollMs: POLL_MS,
            }).then(() => undefined),
        env,
        daemon,
        port: await daemon.networkPort(),
        oauth,
        server,
        password: PASSWORD,
        invoke,
        waitForStatus: (account, status) =>
            until(
                `account ${account} to be ${status}`,
                async () => {
                    const { accounts } = await invoke<{ accounts: { name: string; status: string }[] }>(
                        "mail.accounts.list",
                    );
                    return accounts.find((entry) => entry.name === account)?.status === status ? true : undefined;
                },
                { timeoutMs: WAIT_MS, pollMs: POLL_MS },
            ).then(() => undefined),
        deliver(account, from, subject = "Hello") {
            delivered += 1;
            server(account).deliver(
                addressOf(account),
                `From: ${from}\r\nTo: ${addressOf(account)}\r\nSubject: ${subject}\r\n` +
                    `Message-ID: <page-${delivered}@mail.example>\r\nDate: Mon, 02 Mar 2026 09:00:00 +0000\r\n\r\n` +
                    "Hello.\r\n",
            );
        },
    };
}

/** Opens `path` of the world's web interface in Chrome; `undefined` when Chrome is missing and the test is skipped. */
export async function openMailPage(t: TestContext, world: MailPageWorld, path: string): Promise<Page | undefined> {
    const browser = await launchBrowser(t, "chrome");
    if (browser === undefined) return undefined;
    const page = await browser.newPage();
    await page.goto(pageUrl(world.port, path));
    return page;
}

/**
 * The mail tools without a daemon: the tools of `createMailTools`, adapted as the daemon installs them, over real tools
 * connections to the fake mail server, called through their `execute` with a stub for the `api` pi-durable passes. It stands where a unit test
 * needs what `test/service/mail_tools_*` get from the daemon, the fake model and the seated agent.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import type { AccountStatusKind } from "../../src/accounts/account_status.ts";
import { componentToolsExtension } from "../../src/host/intern_tools.ts";
import type { MailAccount, MailKind } from "../../src/mail/mail_model.ts";
import type { MailToolsOptions } from "../../src/mail/mail_tool_support.ts";
import { createMailTools } from "../../src/mail/mail_tools.ts";
import { composeMessage } from "../../src/mail/mime.ts";
import { createToolConnections, type ToolConnections } from "../../src/mail/tool_connection.ts";
import { deferCleanup } from "./cleanup.ts";
import { type FakeMailServer, startFakeMailServer } from "./fake_mail_server.ts";

export const MAIL_PASSWORD = "s3cret";

/** What a tool call answered, as the agent sees it. */
export type Seen = { text: string; isError: boolean };

export type RigAccount = {
    name: string;
    address: string;
    kind?: MailKind;
    /** The status the account shows; `ready` when left out. */
    status?: AccountStatusKind;
    /** The server the account's mailbox is on; a new one when left out. */
    server?: FakeMailServer;
};

export type ToolApi = { conversationId?: string; callId?: string; env?: { cwd?: string } };

export async function startMailServer(address: string): Promise<FakeMailServer> {
    const server = await startFakeMailServer();
    server.addAccount({ address, login: address, password: MAIL_PASSWORD });
    return server;
}

export async function deliverMessage(
    server: FakeMailServer,
    to: string,
    input: { subject: string; text: string; attachments?: { filename: string; content: Uint8Array }[] },
): Promise<void> {
    const { raw } = await composeMessage({
        from: "ann@example.test",
        to: [to],
        subject: input.subject,
        text: input.text,
        attachments: (input.attachments ?? []).map((attachment) => ({
            ...attachment,
            contentType: "application/octet-stream",
        })),
    });
    server.deliver(to, raw);
}

/** A folder in a temporary directory, removed when the test ends. */
export async function temporaryWorkspace(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "mail-tools-"));
    deferCleanup(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

export async function startToolRig(accounts: RigAccount[]) {
    const servers = new Map<string, FakeMailServer>();
    const known = new Map<string, { account: MailAccount; status: AccountStatusKind }>();
    for (const entry of accounts) {
        const server = entry.server ?? (await startMailServer(entry.address));
        servers.set(entry.name, server);
        known.set(entry.name, {
            status: entry.status ?? "ready",
            account: {
                name: entry.name,
                kind: entry.kind ?? "owned",
                address: entry.address,
                imapHost: "127.0.0.1",
                imapPort: server.imapPort,
                imapSecurity: "none",
                smtpSecurity: "none",
                login: entry.address,
                auth: "password",
                checkIntervalSeconds: 60,
                allow: [],
                triageRole: "triage",
                blocked: [],
                trusted: [],
            },
        });
    }
    const connections: ToolConnections = createToolConnections({
        account: (name) => known.get(name)?.account,
        status: (name) => known.get(name)?.status,
        credential: async (account) => ({ user: account.login, password: MAIL_PASSWORD }),
    });
    deferCleanup(() => connections.closeAll());
    const options: MailToolsOptions = {
        connections: () => connections,
        core: () => undefined,
        outbox: () => undefined,
    };
    const tools = new Map(
        (componentToolsExtension("mail", createMailTools(options)).tools ?? []).map((tool) => [tool.name, tool]),
    );

    /** Calls a tool the way pi-durable does: its `execute` with the arguments and an `api` of the call's identity. */
    async function call(name: string, args: Record<string, unknown>, api: ToolApi = {}): Promise<Seen> {
        const tool = tools.get(name);
        assert.ok(tool, `the mail tools extension has ${name}`);
        const result = (await tool.execute(args as never, api as never, {} as never)) as ToolExecutionResult;
        return {
            text: (result.output ?? []).map((block) => (block.type === "text" ? block.text : "")).join(""),
            isError: result.isError === true,
        };
    }

    return {
        options,
        server: (name: string) => servers.get(name) as FakeMailServer,
        call,
        /** The calls in order, each with the api its entry names, as one agent's tool calls. */
        async calls(steps: { name: string; arguments: Record<string, unknown>; api?: ToolApi }[]): Promise<Seen[]> {
            const seen: Seen[] = [];
            for (const step of steps) seen.push(await call(step.name, step.arguments, step.api));
            return seen;
        },
    };
}

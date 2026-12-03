/**
 * The mail tools' connections (S-009 REQ-011): one IMAP connection per account, kept for the next call and closed after
 * an idle spell, one call after another, with a fake that stands for the IMAP connection. The quiet-socket timeout of a
 * real connection is held in `test/service/mail_tools_read.test.ts`.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ImapConnection, ImapFailure } from "../../src/mail/imap_client.ts";
import { createToolConnections, MailToolRefusal } from "../../src/mail/tool_connection.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const account = { name: "work", imapHost: "h", imapPort: 1, imapSecurity: "none", checkIntervalSeconds: 60 };

/** One macrotask: everything the fake connection does is a promise, so it has all run when this has. */
const afterPromises = () => new Promise<void>((resolve) => setImmediate(resolve));

function connections(idleMs: number, options: { inboxFails?: boolean } = {}) {
    const state = { opened: 0, loggedOut: 0, running: 0, mostRunning: 0, closed: new Set<ImapConnection>() };
    const tools = createToolConnections({
        account: () => account as never,
        status: () => "ready",
        credential: async () => ({ user: "u", password: "p" }),
        idleMs,
        open: async () => {
            state.opened += 1;
            const connection = {
                search: async () => {
                    if (options.inboxFails === true) throw new ImapFailure("protocol", "no INBOX to examine");
                    return [];
                },
                logout: async () => {
                    state.loggedOut += 1;
                    state.closed.add(connection);
                },
            } as unknown as ImapConnection;
            return connection;
        },
    });
    /** A call that holds its connection until the test releases it, so that overlapping calls show. */
    const held: (() => void)[] = [];
    const call = () =>
        tools.use("work", async () => {
            state.running += 1;
            state.mostRunning = Math.max(state.mostRunning, state.running);
            await new Promise<void>((release) => held.push(release));
            state.running -= 1;
        });
    return { state, tools, call, held };
}

describe("the mail tools' connections", () => {
    it("opens one connection at the first call and keeps it for the next", async () => {
        const { state, call, held, tools } = connections(scaled(60_000));

        const first = call();
        await until("the first call to hold its connection", () => held.length === 1);
        held[0]?.();
        await first;
        const second = call();
        await until("the second call to hold its connection", () => held.length === 2);
        held[1]?.();
        await second;

        assert.equal(state.opened, 1);
        await tools.closeAll();
        assert.equal(state.loggedOut, 1);
    });

    it("closes the connection after the idle time and opens another for the next call", async () => {
        const { state, call, held, tools } = connections(1);

        const first = call();
        await until("the first call to hold its connection", () => held.length === 1);
        held[0]?.();
        await first;
        await until("the idle connection to close", () => state.loggedOut === 1, { timeoutMs: WAIT_MS });
        const second = call();
        await until("the second call to hold its connection", () => held.length === 2);
        held[1]?.();
        await second;

        assert.equal(state.opened, 2);
        await tools.closeAll();
    });

    it("keeps the connection when a call is refused for a reason of its own", async () => {
        const { state, tools } = connections(scaled(60_000));

        await assert.rejects(
            tools.use("work", async () => {
                throw new MailToolRefusal("no such folder");
            }),
            /no such folder/,
        );
        await tools.use("work", async () => undefined);

        assert.deepEqual([state.opened, state.loggedOut], [1, 0]);
        await tools.closeAll();
    });

    it("runs a call queued behind a lost connection on a new one", async () => {
        const { state, tools } = connections(scaled(60_000));
        const lost = tools.use("work", async () => {
            throw new ImapFailure("unreachable", "the connection was lost");
        });
        const queued = tools.use("work", async (imap) => (state.closed.has(imap) ? "closed" : "open"));

        await assert.rejects(lost, /lost/);

        assert.equal(await queued, "open");
        assert.equal(state.opened, 2);
        await tools.closeAll();
    });

    it("runs the calls of one account one after another", async () => {
        const { state, call, held, tools } = connections(scaled(60_000));

        const calls = [call(), call(), call()];
        for (const index of calls.keys()) {
            await until(`call ${index + 1} to hold its connection`, () => held.length > index);
            // Had the next call been let in beside this one, it would have started by now.
            await afterPromises();
            assert.equal(held.length, index + 1);
            assert.equal(state.running, 1);
            held[index]?.();
        }
        // A call answers once the calls queued behind it are done, so they are awaited together.
        await Promise.all(calls);

        assert.equal(state.mostRunning, 1);
        await tools.closeAll();
    });

    it("logs out of a connection that can't open INBOX and refuses the call", async () => {
        const { state, call } = connections(scaled(60_000), { inboxFails: true });

        await assert.rejects(call(), /no INBOX/);

        assert.deepEqual([state.opened, state.loggedOut], [1, 1]);
    });
});

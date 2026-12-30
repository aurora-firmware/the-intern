import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { runPipedChat } from "../../src/cli/chat_command.ts";
import type { CommandIo } from "../../src/cli/command_line.ts";
import { type Client, UnreachableError } from "../../src/client/client.ts";

const DESK_ID = "desk-1";
type Entry = { id: string; kind: string; data: unknown };
type Call = { name: string; input: Record<string, unknown> };

const user = (text: string, id: string): Entry => ({ id, kind: "pi.user", data: [{ role: "user", content: text }] });
const assistant = (text: string, id: string): Entry => ({
    id,
    kind: "pi.assistant",
    data: [{ role: "assistant", content: [{ type: "text", text }] }],
});

// Pages the way the service does: `after` is an opaque cursor and `next` is present while more entries follow.
function entriesPage(entries: Entry[], after: unknown, pageSize = entries.length) {
    const start = typeof after === "string" ? Number(after) : 0;
    const end = start + Math.max(pageSize, 1);
    return { entries: entries.slice(start, end), ...(end < entries.length && { next: String(end) }) };
}

/** The entry pi-durable records for a model request that failed: the provider's message and the text written so far. */
const failedAssistant = (errorMessage: string, text: string, id: string): Entry => ({
    id,
    kind: "pi.assistant",
    data: [{ role: "assistant", content: [{ type: "text", text }], stopReason: "error", errorMessage }],
});

/** A client whose waits answer from the script in order and whose entries grow when a line is submitted. */
function scriptedClient(options: {
    /** The state each wait answers with; `no_model` is an unanswered line whose run found no model. */
    waits: string[];
    /** What the transcript gains for each line; `null` is no answer. */
    answers: (string | { error: string; text: string } | null)[];
    pageSize?: number;
    held?: boolean;
    /** The front desk's seat model; `null` is no model. Absent: the seat is left out of `desk.get`. */
    deskModel?: string | null;
    /** The `noDefaultModel` field `daemon.status` answers with. */
    noDefaultModel?: { piAgentDir: string; message: string } | null;
}) {
    const calls: Call[] = [];
    const entries: Entry[] = [];
    const preexisting = options.pageSize === undefined ? [] : [assistant("old 1", "o1"), assistant("old 2", "o2")];
    entries.push(...preexisting);
    const waits = [...options.waits];
    const answers = [...options.answers];
    let submitted = 0;
    const client: Client = {
        subscribeConversations: () => {
            throw new Error("this test never subscribes to several conversations");
        },
        async invoke(name, input) {
            const record = (input ?? {}) as Record<string, unknown>;
            calls.push({ name, input: record });
            if (name === "desk.get") {
                return {
                    conversationId: DESK_ID,
                    ...(options.deskModel !== undefined && { seat: { model: options.deskModel } }),
                };
            }
            if (name === "daemon.status") return { noDefaultModel: options.noDefaultModel ?? null };
            if (name === "conversations.submit") {
                if (options.held === true) return { held: true };
                submitted += 1;
                entries.push(user(String(record.content), `u${submitted}`));
                const answer = answers.shift();
                if (answer === null) return { submissionId: `s${submitted}` };
                entries.push(
                    typeof answer === "object"
                        ? failedAssistant(answer.error, answer.text, `a${submitted}`)
                        : assistant(answer ?? "", `a${submitted}`),
                );
                return { submissionId: `s${submitted}` };
            }
            if (name === "submissions.wait") {
                const state = waits.shift();
                return state === "no_model" ? { state: "unanswered", reason: state } : { state };
            }
            if (name === "conversations.entries") return entriesPage(entries, record.after, options.pageSize);
            throw new Error(`unexpected ${name}`);
        },
        subscribe() {
            throw new Error("not used");
        },
    };
    return { client, calls };
}

function pipedIo(lines: string[]) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let text = "";
    stdout.on("data", (chunk) => {
        text += chunk;
    });
    stdin.end(lines.map((line) => `${line}\n`).join(""));
    const stderr = new PassThrough();
    let errors = "";
    stderr.on("data", (chunk) => {
        errors += chunk;
    });
    const io: CommandIo = {
        stdout,
        stderr,
        stdin,
        env: {},
        cwd: "/work",
        homeDir: "/home",
        isStdoutTerminal: false,
        isStdinTerminal: false,
    };
    return { io, stdout: () => text, stderr: () => errors };
}

describe("runPipedChat", () => {
    it("waits a second time when the first wait ends unsettled and prints the answer once", async () => {
        const { client, calls } = scriptedClient({ waits: ["running", "done"], answers: ["two are blocked"] });
        const piped = pipedIo(["what's blocked?"]);
        const status = await runPipedChat(client, piped.io, false);
        assert.equal(status, 0);
        assert.equal(calls.filter((call) => call.name === "submissions.wait").length, 2);
        assert.equal(piped.stdout(), "two are blocked\n");
    });

    it("prints a failed request's error on standard error and only answers on standard output", async () => {
        const { client } = scriptedClient({
            waits: ["unanswered", "unanswered"],
            answers: [
                { error: "not supported \u001b[31mhere", text: "" },
                { error: "cut off", text: "half an answer" },
            ],
        });
        const piped = pipedIo(["one", "two"]);
        const status = await runPipedChat(client, piped.io, false);
        assert.equal(status, 0);
        assert.equal(piped.stdout(), "half an answer\n");
        assert.equal(piped.stderr(), "model request failed: not supported here\nmodel request failed: cut off\n");
    });

    it("submits each line as a follow-up only after the previous one settled and prints answers in order", async () => {
        const { client, calls } = scriptedClient({
            waits: ["done", "done"],
            answers: ["first answer", "second answer"],
        });
        const piped = pipedIo(["one", "two"]);
        await runPipedChat(client, piped.io, false);
        const order = calls.map((call) => call.name).filter((name) => name !== "conversations.entries");
        assert.deepEqual(order, [
            "desk.get",
            "conversations.submit",
            "submissions.wait",
            "conversations.submit",
            "submissions.wait",
        ]);
        const submits = calls.filter((call) => call.name === "conversations.submit");
        assert.deepEqual(
            submits.map((call) => [call.input.conversationId, call.input.content, call.input.busyMode]),
            [
                [DESK_ID, "one", "followUp"],
                [DESK_ID, "two", "followUp"],
            ],
        );
        assert.equal(piped.stdout(), "first answer\nsecond answer\n");
    });

    it("prints the entries answer unchanged as one JSON line in json mode", async () => {
        const { client } = scriptedClient({ waits: ["done"], answers: ["hello"] });
        const piped = pipedIo(["hi"]);
        await runPipedChat(client, piped.io, true);
        const lines = piped.stdout().trimEnd().split("\n");
        assert.equal(lines.length, 1);
        const answer = JSON.parse(lines[0] as string) as { entries: Entry[] };
        assert.deepEqual(answer.entries, [user("hi", "u1"), assistant("hello", "a1")]);
    });

    it("prints only the answer to the submitted line when the earlier entries span several pages", async () => {
        const { client } = scriptedClient({ waits: ["done"], answers: ["new answer"], pageSize: 1 });
        const piped = pipedIo(["hi"]);
        await runPipedChat(client, piped.io, false);
        assert.equal(piped.stdout(), "new answer\n");
    });

    it("prints every page it read for the line in json mode when the entries span several pages", async () => {
        const { client } = scriptedClient({ waits: ["done"], answers: ["new answer"], pageSize: 1 });
        const piped = pipedIo(["hi"]);
        await runPipedChat(client, piped.io, true);
        const pages = piped
            .stdout()
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line) as { entries: Entry[] });
        assert.deepEqual(
            pages.flatMap((page) => page.entries.map((entry) => entry.id)),
            ["o2", "u1", "a1"],
        );
    });

    it("prints the answer when the submission ends unanswered", async () => {
        const { client } = scriptedClient({ waits: ["unanswered"], answers: ["partial"] });
        const piped = pipedIo(["hi"]);
        const status = await runPipedChat(client, piped.io, false);
        assert.equal(status, 0);
        assert.equal(piped.stdout(), "partial\n");
    });

    it("exits 1 with a notice on stderr and submits no further line when the front desk holds a line", async () => {
        const { client, calls } = scriptedClient({ waits: [], answers: [], held: true });
        const piped = pipedIo(["one", "two"]);
        let notice = "";
        piped.io.stderr.on("data", (chunk) => {
            notice += chunk;
        });
        const status = await runPipedChat(client, piped.io, false);
        assert.equal(status, 1);
        assert.equal(piped.stdout(), "");
        assert.ok(notice.includes("one"), notice);
        assert.equal(calls.filter((call) => call.name === "conversations.submit").length, 1);
    });

    it("keeps trying a line with its one request id and prints one notice when the daemon is gone for two attempts", async () => {
        const scripted = scriptedClient({ waits: ["done"], answers: ["still here"] });
        let refusals = 2;
        const requestIds: unknown[] = [];
        const client: Client = {
            subscribeConversations: () => {
                throw new Error("this test never subscribes to several conversations");
            },
            subscribe: scripted.client.subscribe,
            invoke(name, input) {
                if (name === "conversations.submit") requestIds.push((input as { requestId?: unknown }).requestId);
                if (name === "conversations.submit" && refusals-- > 0) {
                    return Promise.reject(new UnreachableError("/run/bob.sock", "gone"));
                }
                return scripted.client.invoke(name, input);
            },
        };
        const piped = pipedIo(["are you there?"]);
        let notices = "";
        piped.io.stderr.on("data", (chunk) => {
            notices += chunk;
        });

        const status = await runPipedChat(client, piped.io, false);

        assert.equal(status, 0);
        assert.equal(piped.stdout(), "still here\n");
        assert.equal(notices, "The Intern isn't reachable; trying again\n");
        assert.equal(requestIds.length, 3, "two refused attempts and the one that got through");
        assert.equal(new Set(requestIds).size, 1, `one request id for every attempt: ${requestIds}`);
        assert.equal(typeof requestIds[0], "string");
    });

    describe("when a line found no model and the daemon's notice stays out", () => {
        // The front desk may have been moved, or have answered the line, by the time the wait for the notice ends.
        const NO_NOTICE_TEXT =
            "The front desk had no model it could use for the line. " +
            "Look in the front desk before you send it again: the line may wait there or have an answer by now.\n";

        for (const [what, answer, stdout] of [
            ["no answer", null, ""],
            ["an answer by then", "a late answer", "a late answer\n"],
        ] as const) {
            it(`says so on stderr and names no model, given ${what} (S-001 AC-027.12)`, async (t) => {
                t.mock.timers.enable({ apis: ["setTimeout"] });
                const { client } = scriptedClient({ waits: ["no_model"], answers: [answer], deskModel: "good/known" });
                const piped = pipedIo(["hi"]);

                let isOver = false;
                const run = runPipedChat(client, piped.io, false).finally(() => {
                    isOver = true;
                });
                // Moves the clock through the wait for the notice.
                while (!isOver) {
                    t.mock.timers.tick(1000);
                    await nextTurn();
                }
                const status = await run;

                assert.equal(status, 0);
                assert.equal(piped.stdout(), stdout);
                assert.equal(piped.stderr(), NO_NOTICE_TEXT);
            });
        }
    });

    describe("when the front desk has no model", () => {
        const MISSING = { piAgentDir: "/pi", message: "pi agent names no default model in /pi." };

        async function runWithNoModel(lines: string[], noDefaultModel: typeof MISSING | null, json = false) {
            const scripted = scriptedClient({ waits: [], answers: [], deskModel: null, noDefaultModel });
            const piped = pipedIo(lines);
            let notices = "";
            piped.io.stderr.on("data", (chunk) => {
                notices += chunk;
            });
            const status = await runPipedChat(scripted.client, piped.io, json);
            return { ...scripted, status, stdout: piped.stdout(), notices };
        }

        it("submits every line without waiting, prints the status notice once on stderr and nothing on stdout, and exits 1", async () => {
            const { status, calls, stdout, notices } = await runWithNoModel(["first", "second"], MISSING);
            assert.equal(status, 1);
            assert.equal(stdout, "");
            assert.equal(notices, `${MISSING.message}\n`);
            assert.deepEqual(
                calls.filter((call) => call.name === "conversations.submit").map((call) => call.input.content),
                ["first", "second"],
            );
            assert.equal(calls.filter((call) => call.name === "submissions.wait").length, 0);
        });

        it("prints nothing on stdout in json mode", async () => {
            const { status, stdout } = await runWithNoModel(["first"], MISSING, true);
            assert.equal(status, 1);
            assert.equal(stdout, "");
        });

        it("prints a fixed notice once when daemon.status names no missing default", async () => {
            const { status, notices } = await runWithNoModel(["first", "second"], null);
            assert.equal(status, 1);
            assert.match(notices, /^There is no default model.*\n$/);
            assert.equal(notices.trimEnd().split("\n").length, 1);
        });

        it("reads no daemon.status while the front desk has a model", async () => {
            const { client, calls } = scriptedClient({ waits: ["done"], answers: ["hi"], deskModel: "faux/faux-1" });
            const status = await runPipedChat(client, pipedIo(["hello"]).io, false);
            assert.equal(status, 0);
            assert.ok(!calls.some((call) => call.name === "daemon.status"));
        });
    });
});

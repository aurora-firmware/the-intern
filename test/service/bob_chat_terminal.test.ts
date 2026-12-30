import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createClient } from "../../src/client/client.ts";
import { nodeTransport } from "../../src/client/node_transport.ts";
import { localSocketPath } from "../../src/daemon/state_layout.ts";
import { NOTICE_KIND } from "../../src/host/model_wait.ts";
import type { DaemonStatus } from "../../src/service/status_operation.ts";
import { MODEL_ID, startFakeModelServer } from "../install/fake_model_server.ts";
import { runBob } from "../support/bob_process.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { type DaemonProcess, type FakeScript, SHORT_READ_PERIOD_MS, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { hasScript, type PtySession, runInPty } from "../support/pty.ts";
import { renderTerminal } from "../support/screen_renderer.ts";
import { scaled } from "../support/time_scale.ts";
import { until, within } from "../support/wait.ts";
import { withoutTime } from "../support/without_time.ts";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const CTRL_C = "\x03";
const CTRL_D = "\x04";
const FIRST = "what's running?";
const SECOND = "and what is blocked?";
const THIRD = "anything else?";
const LONG = "tell me everything about the running jobs please";
const WAIT_MS = scaled(20_000);
const PROMPT = "> ";
const SKIP_REASON = "util-linux `script` is missing";

type Fixture = { env: HermeticEnv; daemon: DaemonProcess };
type Entry = { kind: string; data: unknown };

async function readyDaemon(script: FakeScript): Promise<Fixture> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({ hermetic: env, script, turnEndRule: false });
    await daemon.ready;
    return { env, daemon };
}

function chat(fixture: Fixture, args: string[] = []): PtySession {
    const session = runInPty(["chat", ...args], { runtimeDir: fixture.env.runtimeDir });
    return session;
}

async function deskId(daemon: DaemonProcess): Promise<string> {
    return ((await daemon.invoke("desk.get", {})) as { conversationId: string }).conversationId;
}

async function entriesOf(daemon: DaemonProcess): Promise<Entry[]> {
    const conversationId = await deskId(daemon);
    return ((await daemon.invoke("conversations.entries", { conversationId })) as { entries: Entry[] }).entries;
}

/** Answers once the lines are written to the front desk with the piped chat, which waits for each answer. */
async function earlierMessages(fixture: Fixture, text: string): Promise<void> {
    const result = await runBob(["chat"], {
        runtimeDir: fixture.env.runtimeDir,
        env: fixture.env.env,
        stdin: `${text}\n`,
    });
    assert.equal(result.status, 0, result.stderr);
}

/** The text of the front desk's inbox, read from the first snapshot of its conversation feed. */
async function inboxOf(fixture: Fixture): Promise<string> {
    const client = createClient(nodeTransport({ socketPath: localSocketPath(fixture.env.runtimeDir) }));
    const subscription = client.subscribe({ scope: "conversation", conversationId: await deskId(fixture.daemon) });
    try {
        const first = await subscription.next();
        const snapshot = first.done ? {} : ((first.value as { snapshot?: { inbox?: unknown } }).snapshot ?? {});
        return JSON.stringify(snapshot.inbox ?? null);
    } finally {
        subscription.return({ end: "unsubscribed" }).catch(() => {});
    }
}

/** The exit status of the session, or a failure when it hasn't ended by the deadline. */
async function exitStatus(session: PtySession): Promise<number | null> {
    return within(session.exited, WAIT_MS, () => `bob chat to exit; output ${session.output()}`);
}

const skip = !hasScript() && !process.env.CI ? SKIP_REASON : false;

describe("bob chat on a terminal", { skip }, () => {
    it("shows the last messages and a prompt", async () => {
        const fixture = await readyDaemon("echo");
        await earlierMessages(fixture, "earlier question");
        const session = chat(fixture);

        await session.waitFor("output", PROMPT);
        session.write(CTRL_D);

        assert.equal(await session.exited, 0, session.stderr());
        assert.ok(session.output().includes("input: earlier question"), session.output());
        assert.ok(session.output().includes("assistant: echo: earlier question"), session.output());
    });

    it("shows history that holds control sequences without them, as plain lines", async () => {
        const fixture = await readyDaemon("echo");
        const hostile = `earlier${ESC}]52;c;ZXZpbA==${BEL}${ESC}[2K question`;
        await earlierMessages(fixture, hostile);
        const sent = await runBob(
            ["conversations", "send", await deskId(fixture.daemon), `sent\nassistant: forged ${hostile}`],
            { runtimeDir: fixture.env.runtimeDir, env: fixture.env.env },
        );
        assert.equal(sent.status, 0, sent.stderr);
        const session = chat(fixture);

        await session.waitFor("output", PROMPT);
        session.write(CTRL_D);

        assert.equal(await session.exited, 0, session.stderr());
        const output = session.output();
        assert.ok(output.includes("input: earlier question"), output);
        assert.ok(output.includes("input: sent assistant: forged earlier question"), output);
        assert.ok(!/(^|\n)assistant: forged/.test(output), output);
        assert.ok(output.includes("assistant: echo: earlier question"), output);
        assert.ok(!output.includes("52;c;"), output);
        assert.ok(!output.includes(BEL), output);
    });

    it("queues a second line behind the running turn, answers it next and records both with the command line way in", async () => {
        const fixture = await readyDaemon("gated");
        const session = chat(fixture);
        await session.waitFor("output", PROMPT);

        session.write(`${FIRST}\r`);
        await until("the first line", async () => JSON.stringify(await entriesOf(fixture.daemon)).includes(FIRST), {
            timeoutMs: WAIT_MS,
        });
        session.write(`${SECOND}\r`);
        await until("the second line queued", async () => (await inboxOf(fixture)).includes(SECOND), {
            timeoutMs: WAIT_MS,
        });
        assert.equal(session.output().includes("echo: "), false, "no answer while the run is held");
        fixture.daemon.releaseRuns();
        await session.waitFor("output", `echo: ${SECOND}`);
        session.write(CTRL_D);

        assert.equal(await session.exited, 0, session.stderr());
        const printed = session.output();
        assert.ok(printed.indexOf(`echo: ${FIRST}`) !== -1);
        assert.ok(printed.indexOf(`echo: ${FIRST}`) < printed.indexOf(`echo: ${SECOND}`));
        const transcript = JSON.stringify(await entriesOf(fixture.daemon));
        assert.ok(transcript.includes('"wayIn":"command line"'), transcript);
    });

    it("stops the turn on Ctrl-C, names the queued line as dropped, and answers a later line before Ctrl-D exits 0", async () => {
        const fixture = await readyDaemon("gated");
        const session = chat(fixture);
        await session.waitFor("output", PROMPT);

        session.write(`${FIRST}\r`);
        session.write(`${SECOND}\r`);
        session.write(CTRL_C);
        await session.waitFor("stderr", SECOND);
        assert.equal(session.output().includes(`echo: ${SECOND}`), false);

        fixture.daemon.releaseRuns();
        session.write(`${THIRD}\r`);
        await session.waitFor("output", `echo: ${THIRD}`);
        session.write(CTRL_D);

        assert.equal(await session.exited, 0, session.stderr());
        assert.ok(session.stderr().includes(`Dropped, not answered: ${SECOND}`), session.stderr());
        assert.ok(session.stderr().includes(`Dropped, not answered: ${FIRST}`), session.stderr());
        assert.equal(session.output().includes(`echo: ${SECOND}`), false);
    });

    it("keeps the front desk's conversation and its entries and empties the next context with --reset", async () => {
        const fixture = await readyDaemon("echo");
        await earlierMessages(fixture, "before the reset");
        const idBefore = await deskId(fixture.daemon);
        const session = chat(fixture, ["--reset"]);

        await session.waitFor("output", PROMPT);
        session.write(`${FIRST}\r`);
        await session.waitFor("output", `echo: ${FIRST}`);
        session.write(CTRL_D);

        assert.equal(await session.exited, 0, session.stderr());
        assert.equal(await deskId(fixture.daemon), idBefore);
        const kinds = (await entriesOf(fixture.daemon)).map((entry) => entry.kind);
        assert.ok(kinds.includes("pi.reset"));
        const context = (await fixture.daemon.invoke("conversations.context", { conversationId: idBefore })) as Entry[];
        assert.equal(JSON.stringify(context).includes("before the reset"), false);
        assert.ok(JSON.stringify(context).includes(FIRST));
    });

    it("prints the desk answer, the history answers and the feed snapshot and deltas as JSON lines with --json", async () => {
        const fixture = await readyDaemon("echo");
        await earlierMessages(fixture, "earlier question");
        const session = chat(fixture, ["--json"]);

        await session.waitFor("stderr", PROMPT);
        session.write(`${FIRST}\r`);
        await session.waitFor("output", `echo: ${FIRST}`);
        session.write(CTRL_D);

        assert.equal(await session.exited, 0, session.stderr());
        const values = session
            .output()
            .split(/\r?\n/)
            .filter((line) => line.startsWith("{"))
            .map((line) => JSON.parse(line) as Record<string, unknown>);
        assert.equal(values[0]?.conversationId, await deskId(fixture.daemon));
        assert.ok(Array.isArray(values[1]?.entries), "the history answer follows the desk answer");
        assert.ok(
            values.some((value) => "live" in value),
            "a feed snapshot",
        );
        assert.ok(
            values.some((value) => "seq" in value && "view" in value),
            "a feed delta",
        );
        assert.ok(JSON.stringify(values).includes(`echo: ${FIRST}`));
    });
});

/** The rows a terminal shows of what `bob chat` wrote, so a test reads the screen and not the bytes behind it. */
function screenRows(session: PtySession): string[] {
    return renderTerminal(session.output()).rows;
}

async function assistantEntryCount(daemon: DaemonProcess): Promise<number> {
    return (await entriesOf(daemon)).filter((entry) => entry.kind === "pi.assistant").length;
}

describe("bob chat streaming an answer", { skip }, () => {
    it("prints the first part of the answer before the turn ends and the rest after, each once", async () => {
        const fixture = await readyDaemon("streaming-gated");
        const session = chat(fixture);
        await session.waitFor("output", PROMPT);

        session.write(`${LONG}\r`);
        await session.waitFor("output", "echo: tell");
        assert.equal(await assistantEntryCount(fixture.daemon), 0, "the turn is still running");
        assert.equal(session.output().includes(`echo: ${LONG}`), false, "only the first part is on screen");
        fixture.daemon.releaseRuns();
        await session.waitFor("output", `echo: ${LONG}`);
        session.write(CTRL_D);

        assert.equal(await exitStatus(session), 0, session.stderr());
        const rows = screenRows(session);
        assert.equal(rows.filter((row) => row === `echo: ${LONG}`).length, 1, rows.join("\n"));
        assert.equal(
            rows.filter((row) => row.includes("echo: tell") && row !== `echo: ${LONG}`).length,
            0,
            rows.join("\n"),
        );
    });

    it("keeps the part already printed once, and ends its line, when Ctrl-C cuts the answer off", async () => {
        const fixture = await readyDaemon("streaming-gated");
        const session = chat(fixture);
        await session.waitFor("output", PROMPT);
        session.write(`${LONG}\r`);
        await session.waitFor("output", "echo: tell");

        session.write(CTRL_C);
        await until("the aborted answer entry", async () => (await assistantEntryCount(fixture.daemon)) === 1, {
            timeoutMs: WAIT_MS,
        });
        fixture.daemon.releaseRuns();
        session.write(`${THIRD}\r`);
        await session.waitFor("output", `echo: ${THIRD}`);
        session.write(CTRL_D);

        assert.equal(await exitStatus(session), 0, session.stderr());
        const rows = screenRows(session);
        assert.equal(rows.filter((row) => row.includes("echo: tell")).length, 1, rows.join("\n"));
        assert.equal(session.output().includes(`echo: ${LONG}`), false, "the cut-off answer was not completed");
        assert.ok(
            rows.some((row) => row.startsWith("echo: tell") && !row.includes(">")),
            `the cut-off part ends its line: ${rows.join("\n")}`,
        );
        assert.ok(rows.includes(`echo: ${THIRD}`), `the next answer starts its own line: ${rows.join("\n")}`);
    });

    it("keeps the streamed part whole on screen while the team member types and erases a character", async () => {
        const fixture = await readyDaemon("streaming-gated");
        const session = chat(fixture);
        await session.waitFor("output", PROMPT);
        session.write(`${LONG}\r`);
        await session.waitFor("output", "echo: tell");

        session.write("abc\x7f");
        await session.waitFor("output", "> ab");

        const rows = screenRows(session);
        assert.ok(
            rows.some((row) => row.startsWith("echo: tell") && !row.includes("abc")),
            rows.join("\n"),
        );
        assert.equal(rows.at(-1), "> ab", rows.join("\n"));
        session.write("\x7f\x7f");
        fixture.daemon.releaseRuns();
        await session.waitFor("output", `echo: ${LONG}`);
        session.write(CTRL_D);
        assert.equal(await exitStatus(session), 0, session.stderr());
    });

    it("keeps a second line typed while the answer streams out of the answer, and answers it next", async () => {
        const fixture = await readyDaemon("streaming-gated");
        const session = chat(fixture);
        await session.waitFor("output", PROMPT);
        session.write(`${LONG}\r`);
        await session.waitFor("output", "echo: tell");

        session.write(`${SECOND}\r`);
        await until("the second line queued", async () => (await inboxOf(fixture)).includes(SECOND), {
            timeoutMs: WAIT_MS,
        });
        await until("the second line on the screen", () => screenRows(session).includes(`> ${SECOND}`), {
            timeoutMs: WAIT_MS,
        });
        const whileStreaming = screenRows(session);
        fixture.daemon.releaseRuns();
        await session.waitFor("output", `echo: ${SECOND}`);
        session.write(CTRL_D);

        assert.equal(await exitStatus(session), 0, session.stderr());
        assert.ok(whileStreaming.includes(`> ${SECOND}`), whileStreaming.join("\n"));
        assert.equal(whileStreaming.filter((row) => row.includes("echo: tell")).length, 1, whileStreaming.join("\n"));
        const rows = screenRows(session);
        assert.equal(rows.filter((row) => row === `echo: ${LONG}`).length, 1, rows.join("\n"));
        assert.equal(rows.filter((row) => row === `echo: ${SECOND}`).length, 1, rows.join("\n"));
        assert.equal(rows.filter((row) => row.includes(`> ${SECOND}`)).length, 1, rows.join("\n"));
    });
});

describe("bob chat leaving while a turn is running", { skip }, () => {
    it("prints the answer and exits 0 when Ctrl-D comes before the answer", async () => {
        const fixture = await readyDaemon("gated");
        const session = chat(fixture);
        await session.waitFor("output", PROMPT);
        session.write(`${FIRST}\r`);
        await until("the first line", async () => JSON.stringify(await entriesOf(fixture.daemon)).includes(FIRST), {
            timeoutMs: WAIT_MS,
        });

        session.write(CTRL_D);
        fixture.daemon.releaseRuns();

        assert.equal(await exitStatus(session), 0, session.stderr());
        assert.ok(session.output().includes(`echo: ${FIRST}`), session.output());
        assert.equal(session.stderr(), "");
    });

    it("exits 0 and names the dropped line when Ctrl-C is followed at once by Ctrl-D", async () => {
        const fixture = await readyDaemon("gated");
        const session = chat(fixture);
        await session.waitFor("output", PROMPT);
        session.write(`${FIRST}\r`);
        await until("the first line", async () => JSON.stringify(await entriesOf(fixture.daemon)).includes(FIRST), {
            timeoutMs: WAIT_MS,
        });

        session.write(`${CTRL_C}${CTRL_D}`);

        assert.equal(await exitStatus(session), 0, session.stderr());
        assert.equal(session.stderr(), `Dropped, not answered: ${FIRST}\n`);
    });
});

describe("bob chat with standard output redirected", { skip }, () => {
    it("reads lines from the terminal with no prompt and writes only the answer to the file", async () => {
        const fixture = await readyDaemon("echo");
        await earlierMessages(fixture, "earlier question");
        const session = runInPty(["chat"], { runtimeDir: fixture.env.runtimeDir, redirectStdout: true });

        session.write(`${FIRST}\r`);
        await session.waitFor("stdout", `echo: ${FIRST}`);
        session.write(CTRL_D);

        assert.equal(await session.exited, 0, session.stderr());
        assert.equal(session.stdout(), `echo: ${FIRST}\n`);
    });
});

describe("bob chat --reset without a terminal", () => {
    it("empties the front desk's next context and keeps its conversation", async () => {
        const fixture = await readyDaemon("echo");
        await earlierMessages(fixture, "before the reset");
        const idBefore = await deskId(fixture.daemon);

        const result = await runBob(["chat", "--reset"], {
            runtimeDir: fixture.env.runtimeDir,
            env: fixture.env.env,
            stdin: `${FIRST}\n`,
        });

        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, `echo: ${FIRST}\n`);
        assert.equal(await deskId(fixture.daemon), idBefore);
        const context = JSON.stringify(
            await fixture.daemon.invoke("conversations.context", { conversationId: idBefore }),
        );
        assert.equal(context.includes("before the reset"), false);
        assert.ok(context.includes(FIRST));
    });
});

const LOOPBACK_DEFAULT = JSON.stringify({ defaultProvider: "loopback", defaultModel: MODEL_ID });
const echoLastLine = (transcript: readonly { role: string; text: string }[]) =>
    `echo: ${transcript.findLast((message) => message.role === "user")?.text}`;

/**
 * A daemon whose isolated pi agent folder names no default model, so the front desk has none. The model that answers
 * once a default is named is the folder's own `models.json` model on a loopback server.
 */
async function noModelDaemon(): Promise<Fixture> {
    const env = await createHermeticEnv();
    const server = await startFakeModelServer(echoLastLine);
    deferCleanup(() => server.close());
    const models = {
        providers: {
            loopback: {
                baseUrl: server.baseUrl,
                api: "openai-completions",
                apiKey: "not-a-real-key",
                models: [{ id: MODEL_ID, reasoning: false }],
            },
        },
    };
    await writeFile(join(env.piAgentDir, "models.json"), JSON.stringify(models));
    await writeFile(join(env.piAgentDir, "settings.json"), "{}");
    // The tests name a default model while the daemon runs, so it reads the pi agent folder with a short period.
    const daemon = startDaemon({
        hermetic: env,
        realModels: true,
        turnEndRule: false,
        timings: { piAgentReadPeriodMs: SHORT_READ_PERIOD_MS },
    });
    await daemon.ready;
    return { env, daemon };
}

async function untilNoticeEntry(daemon: DaemonProcess): Promise<void> {
    await until("the notice entry", async () => (await entriesOf(daemon)).some((entry) => entry.kind === NOTICE_KIND), {
        timeoutMs: WAIT_MS,
    });
}

describe("bob chat on a terminal when the front desk has no model", { skip }, () => {
    it("shows the notice, stays open, records the line with the command line way in, and streams its answer once a model is named (AC-009.4)", async () => {
        const fixture = await noModelDaemon();
        const status = (await fixture.daemon.invoke("daemon.status", {})) as DaemonStatus;
        assert.notEqual(status.noDefaultModel, null);
        const session = chat(fixture);

        await session.waitFor("stderr", status.noDefaultModel?.message ?? "");
        await session.waitFor("output", PROMPT);
        session.write(`${FIRST}\r`);
        await untilNoticeEntry(fixture.daemon);

        const steer = (await entriesOf(fixture.daemon)).find((entry) => entry.kind === "intern.steer");
        assert.deepEqual(withoutTime(steer?.data as object), {
            actor: { kind: "team_member", wayIn: "command line" },
            mode: "followUp",
            content: FIRST,
        });
        await writeFile(join(fixture.env.piAgentDir, "settings.json"), LOOPBACK_DEFAULT);
        await until(
            "the daemon to see the default model",
            async () => ((await fixture.daemon.invoke("daemon.status", {})) as DaemonStatus).noDefaultModel === null,
            { timeoutMs: WAIT_MS },
        );
        await session.waitFor("output", `echo: ${FIRST}`);
        session.write(CTRL_D);

        assert.equal(await exitStatus(session), 0, session.stderr());
        assert.equal(session.stderr().includes("Dropped"), false, session.stderr());
    });

    it("prints the notice entry the feed brings, once the first line makes the front desk wait", async () => {
        const fixture = await noModelDaemon();
        const session = chat(fixture);
        await session.waitFor("output", PROMPT);

        session.write(`${FIRST}\r`);
        await untilNoticeEntry(fixture.daemon);

        await session.waitFor("output", "notice: There is no default model");
        session.write(CTRL_D);
        assert.equal(await exitStatus(session), 0, session.stderr());
    });

    it("names the unknown model it waits for when it opens and in the feed's notice (AC-009.4)", async () => {
        const fixture = await noModelDaemon();
        const unknown = JSON.stringify({ defaultProvider: "loopback", defaultModel: "not-there" });
        await writeFile(join(fixture.env.piAgentDir, "settings.json"), unknown);
        await until(
            "the pi agent error",
            async () => ((await fixture.daemon.invoke("daemon.status", {})) as DaemonStatus).modelErrors.length === 1,
            { timeoutMs: WAIT_MS },
        );
        const session = chat(fixture);
        await session.waitFor("stderr", "The Intern doesn't know the model loopback/not-there");
        await session.waitFor("output", PROMPT);

        session.write(`${FIRST}\r`);

        await session.waitFor("output", "notice: The Intern doesn't know the model loopback/not-there");
        await writeFile(join(fixture.env.piAgentDir, "settings.json"), LOOPBACK_DEFAULT);
        await session.waitFor("output", `echo: ${FIRST}`);
        session.write(CTRL_D);
        assert.equal(await exitStatus(session), 0, session.stderr());
    });

    it("names every line waiting for a model as dropped on Ctrl-C and stays open", async () => {
        const fixture = await noModelDaemon();
        const session = chat(fixture);
        await session.waitFor("output", PROMPT);
        session.write(`${FIRST}\r`);
        await untilNoticeEntry(fixture.daemon);
        session.write(`${SECOND}\r`);
        await until("the second line", async () => JSON.stringify(await entriesOf(fixture.daemon)).includes(SECOND), {
            timeoutMs: WAIT_MS,
        });

        session.write(CTRL_C);
        await session.waitFor("stderr", `Dropped, not answered: ${SECOND}`);
        await session.waitFor("stderr", `Dropped, not answered: ${FIRST}`);
        session.write(CTRL_D);

        assert.equal(await exitStatus(session), 0, session.stderr());
    });

    it("does not name a line as dropped on Ctrl-C once the model answered it", async () => {
        const fixture = await noModelDaemon();
        const session = chat(fixture);
        await session.waitFor("output", PROMPT);
        session.write(`${FIRST}\r`);
        await untilNoticeEntry(fixture.daemon);
        await writeFile(join(fixture.env.piAgentDir, "settings.json"), LOOPBACK_DEFAULT);
        await session.waitFor("output", `echo: ${FIRST}`);

        session.write(CTRL_C);
        session.write(`${THIRD}\r`);
        await session.waitFor("output", `echo: ${THIRD}`);
        session.write(CTRL_D);

        assert.equal(await exitStatus(session), 0, session.stderr());
        assert.equal(session.stderr().includes("Dropped"), false, session.stderr());
    });

    it("names no line as dropped on Ctrl-C when one answer follows both lines that waited for a model", async () => {
        const fixture = await noModelDaemon();
        const session = chat(fixture);
        await session.waitFor("output", PROMPT);
        session.write(`${FIRST}\r`);
        await untilNoticeEntry(fixture.daemon);
        session.write(`${SECOND}\r`);
        await until("the second line", async () => JSON.stringify(await entriesOf(fixture.daemon)).includes(SECOND), {
            timeoutMs: WAIT_MS,
        });
        await writeFile(join(fixture.env.piAgentDir, "settings.json"), LOOPBACK_DEFAULT);
        await session.waitFor("output", `echo: ${SECOND}`);

        session.write(CTRL_C);
        session.write(`${THIRD}\r`);
        await session.waitFor("output", `echo: ${THIRD}`);
        session.write(CTRL_D);

        assert.equal(await exitStatus(session), 0, session.stderr());
        assert.equal(session.stderr().includes("Dropped"), false, session.stderr());
    });

    it("exits 0 on Ctrl-D while a submitted line waits for a model", async () => {
        const fixture = await noModelDaemon();
        const session = chat(fixture);
        await session.waitFor("output", PROMPT);
        session.write(`${FIRST}\r`);
        await untilNoticeEntry(fixture.daemon);

        session.write(CTRL_D);

        assert.equal(await exitStatus(session), 0, session.stderr());
    });
});

describe("bob chat --json on a terminal when the front desk has no model", { skip }, () => {
    it("prints the notice on standard error, only JSON on standard output, and stays open", async () => {
        const fixture = await noModelDaemon();
        const status = (await fixture.daemon.invoke("daemon.status", {})) as DaemonStatus;
        assert.notEqual(status.noDefaultModel, null);
        const message = status.noDefaultModel?.message ?? "";
        const session = chat(fixture, ["--json"]);

        await session.waitFor("stderr", message);
        await session.waitFor("output", '"inbox"');

        const lines = session
            .output()
            .split(/\r?\n/)
            .filter((line) => line.trim() !== "");
        for (const line of lines) assert.doesNotThrow(() => JSON.parse(line), `not JSON: ${line}`);
        assert.equal(session.output().includes(message), false, session.output());
        session.write(CTRL_D);
        assert.equal(await exitStatus(session), 0, session.stderr());
    });

    it("names a line waiting for a model as dropped on Ctrl-C and stays open", async () => {
        const fixture = await noModelDaemon();
        const session = chat(fixture, ["--json"]);
        await session.waitFor("stderr", PROMPT);
        session.write(`${FIRST}\r`);
        await untilNoticeEntry(fixture.daemon);

        session.write(CTRL_C);
        await session.waitFor("stderr", `Dropped, not answered: ${FIRST}`);
        session.write(CTRL_D);

        assert.equal(await exitStatus(session), 0, session.stderr());
    });

    it("does not name a line as dropped on Ctrl-C once the model answered it", async () => {
        const fixture = await noModelDaemon();
        const session = chat(fixture, ["--json"]);
        await session.waitFor("stderr", PROMPT);
        session.write(`${FIRST}\r`);
        await untilNoticeEntry(fixture.daemon);
        await writeFile(join(fixture.env.piAgentDir, "settings.json"), LOOPBACK_DEFAULT);
        await session.waitFor("output", `echo: ${FIRST}`);

        session.write(CTRL_C);
        session.write(`${THIRD}\r`);
        await session.waitFor("output", `echo: ${THIRD}`);
        session.write(CTRL_D);

        assert.equal(await exitStatus(session), 0, session.stderr());
        assert.equal(session.stderr().includes("Dropped"), false, session.stderr());
    });
});

import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { afterEach, describe, it } from "node:test";
import { runPipedChat } from "../../src/cli/chat_command.ts";
import type { Client } from "../../src/client/client.ts";
import { NOTICE_KIND } from "../../src/host/model_wait.ts";
import type { DaemonStatus } from "../../src/service/status_operation.ts";
import { type FakeModelServer, MODEL_ID, startFakeModelServer } from "../install/fake_model_server.ts";
import { runBob, spawnBob } from "../support/bob_process.ts";
import { type DaemonProcess, SHORT_READ_PERIOD_MS, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";
import { withoutTime } from "../support/without_time.ts";

const QUESTION = "what's blocked?";
const WAIT_MS = scaled(20_000);
const BLOCKED_REASON = "which build is failing?";
const ESCAPE = String.fromCharCode(27);

type Fixture = { env: HermeticEnv; daemon: DaemonProcess };

afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
});

async function readyDaemon(): Promise<Fixture> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({ hermetic: env, script: "echo", turnEndRule: false });
    await daemon.ready;
    return { env, daemon };
}

const LOOPBACK_DEFAULT = JSON.stringify({ defaultProvider: "loopback", defaultModel: MODEL_ID });
const servers: FakeModelServer[] = [];

// The model that answers is the folder's own `models.json` model on a loopback server, so a test can take it away.
const echoLastLine = (transcript: readonly { role: string; text: string }[]) =>
    `echo: ${transcript.findLast((message) => message.role === "user")?.text}`;

/** A daemon whose isolated pi agent folder names no default model, so the front desk has none. */
async function noModelDaemon(configToml = ""): Promise<Fixture> {
    const env = await createHermeticEnv();
    await writeFile(join(env.configDir, "config.toml"), configToml);
    const server = await startFakeModelServer(echoLastLine);
    servers.push(server);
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

// A line a team member submits is recorded with its way in as a steer entry.
const STEER_KIND = "intern.steer";

type DeskEntry = { kind: string; data: unknown };

async function deskEntries(daemon: DaemonProcess): Promise<DeskEntry[]> {
    const { conversationId } = (await daemon.invoke("desk.get", {})) as { conversationId: string };
    const page = (await daemon.invoke("conversations.entries", { conversationId, limit: 100 })) as {
        entries: DeskEntry[];
    };
    return page.entries;
}

async function untilState(check: () => Promise<boolean>, description: string): Promise<void> {
    await until(`${description}`, async () => await check(), { timeoutMs: scaled(30_000) });
}

async function blockedJob(daemon: DaemonProcess, text: string): Promise<void> {
    const created = (await daemon.invoke("jobs.create", { text })) as { id: string };
    await until(
        `${created.id} to start`,
        async () =>
            ((await daemon.invoke("jobs.get", { job: created.id })) as { status: string }).status === "in_progress",
        { timeoutMs: WAIT_MS },
    );
    await daemon.invoke("test.blockJob", { job: created.id, reason: BLOCKED_REASON });
}

const chat = (fixture: Fixture, args: string[], stdin: string) =>
    runBob(["chat", ...args], { runtimeDir: fixture.env.runtimeDir, env: fixture.env.env, stdin });

describe("bob chat without a terminal", () => {
    it("prints the front desk's answer and nothing else, and exits 0, with two jobs Blocked", async () => {
        const fixture = await readyDaemon();
        await blockedJob(fixture.daemon, "first blocked job");
        await blockedJob(fixture.daemon, "second blocked job");
        const blocked = (await fixture.daemon.invoke("jobs.list", { status: "blocked" })) as { jobs: unknown[] };
        assert.equal(blocked.jobs.length, 2);
        const result = await chat(fixture, [], `${QUESTION}\n`);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, `echo: ${QUESTION}\n`);
    });

    it("prints no prompt, history or terminal control sequence across several lines", async () => {
        const fixture = await readyDaemon();
        const result = await chat(fixture, [], "first\nsecond\n");
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, "echo: first\necho: second\n");
        assert.ok(!result.stdout.includes(ESCAPE));
    });

    it("prints each entries answer unchanged, one JSON value per line, with --json", async () => {
        const fixture = await readyDaemon();
        const result = await chat(fixture, ["--json"], `${QUESTION}\n`);
        assert.equal(result.status, 0, result.stderr);
        const lines = result.stdout.trimEnd().split("\n");
        assert.equal(lines.length, 1);
        const answer = JSON.parse(lines[0] as string) as { entries: { kind: string }[] };
        assert.ok(answer.entries.some((entry) => entry.kind === "pi.assistant"));
        assert.ok(JSON.stringify(answer).includes(`echo: ${QUESTION}`));
    });

    it("exits 3 at once when no daemon runs in the runtime directory", async () => {
        const env = await createHermeticEnv();
        const result = await runBob(["chat"], { runtimeDir: env.runtimeDir, env: env.env, stdin: `${QUESTION}\n` });
        assert.equal(result.status, 3, result.stderr);
        assert.equal(result.stdout, "");
    });
});

describe("bob chat without a terminal when the front desk has no model", () => {
    it("submits every line, prints the notice once on stderr and nothing on stdout, exits 1, and has the lines answered once a model is named (AC-010.4)", async () => {
        const { env, daemon } = await noModelDaemon();
        const status = (await daemon.invoke("daemon.status", {})) as DaemonStatus;
        assert.notEqual(status.noDefaultModel, null);

        const result = await chat({ env, daemon }, [], "first\nsecond\n");

        assert.equal(result.status, 1, result.stderr);
        assert.equal(result.stdout, "");
        assert.equal(result.stderr, `${status.noDefaultModel?.message}\n`);
        await untilState(
            async () => (await deskEntries(daemon)).some((entry) => entry.kind === NOTICE_KIND),
            "the front desk's notice",
        );
        const waiting = (await deskEntries(daemon)).filter(
            (entry) => entry.kind === STEER_KIND || entry.kind === NOTICE_KIND,
        );
        assert.deepEqual(
            waiting.map((entry) => entry.kind),
            [STEER_KIND, NOTICE_KIND, STEER_KIND],
        );
        for (const [entry, content] of [
            [waiting[0], "first"],
            [waiting[2], "second"],
        ] as const) {
            assert.deepEqual(withoutTime(entry?.data as object), {
                actor: { kind: "team_member", wayIn: "command line" },
                mode: "followUp",
                content,
            });
        }

        await writeFile(join(env.piAgentDir, "settings.json"), LOOPBACK_DEFAULT);
        await untilState(
            async () => ((await daemon.invoke("daemon.status", {})) as DaemonStatus).noDefaultModel === null,
            "the daemon to see the default model",
        );
        await untilState(
            async () => (await deskEntries(daemon)).some((entry) => entry.kind === "pi.assistant"),
            "the front desk's answer",
        );
        // The release is one run from the transcript: the model sees both lines, in order, and no line is sent again.
        const [request, ...later] = servers[0]?.requests() ?? [];
        assert.deepEqual(
            request?.map((message) => [message.role, message.text]),
            [
                ["user", "first"],
                ["user", "second"],
            ],
        );
        assert.deepEqual(later, []);
        assert.equal((await deskEntries(daemon)).filter((entry) => entry.kind === STEER_KIND).length, 2);
    });
});

describe("bob chat without a terminal when the front desk's model is unknown", () => {
    const UNKNOWN_MODEL = "loopback/not-there";
    const [defaultProvider, defaultModel] = UNKNOWN_MODEL.split("/");

    it("names the desk role's own model it waits for, and not the missing default (AC-010.4)", async () => {
        const fixture = await noModelDaemon(`[roles.desk]\nmodel = "${UNKNOWN_MODEL}"\n`);

        const result = await chat(fixture, [], "first\n");

        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /^The Intern doesn't know the model loopback\/not-there.*\n$/);
    });

    it("names the default model it waits for once on stderr only and exits 1 (AC-010.4)", async () => {
        const fixture = await noModelDaemon();
        await writeFile(
            join(fixture.env.piAgentDir, "settings.json"),
            JSON.stringify({ defaultProvider, defaultModel }),
        );
        await untilState(
            async () => ((await fixture.daemon.invoke("daemon.status", {})) as DaemonStatus).modelErrors.length === 1,
            "the pi agent error",
        );

        const result = await chat(fixture, [], "first\nsecond\n");

        assert.equal(result.status, 1, result.stderr);
        assert.equal(result.stdout, "");
        assert.equal(result.stderr.split(UNKNOWN_MODEL).length - 1, 1, result.stderr);
        assert.match(result.stderr, /^The Intern doesn't know the model loopback\/not-there.*\n$/);
    });

    for (const args of [[], ["--json"]]) {
        it(`prints a notice on stderr for each unanswered line, given [${args}] (S-001 AC-027.12)`, async () => {
            const fixture = await noModelDaemon();
            const { conversationId } = (await fixture.daemon.invoke("desk.get", {})) as { conversationId: string };
            const model = `loopback/${MODEL_ID}`;
            await fixture.daemon.invoke("conversations.seat", { conversationId, role: "desk", model });
            await rm(join(fixture.env.piAgentDir, "models.json"));
            await untilState(
                async () =>
                    ((await fixture.daemon.invoke("daemon.status", {})) as DaemonStatus).modelErrors.length === 1,
                "the pi agent error",
            );

            const result = await chat(fixture, args, "first\nsecond\n");

            assert.equal(result.status, 0, result.stderr);
            const notices = result.stderr.trimEnd().split("\n");
            assert.equal(notices.length, 2, result.stderr);
            for (const notice of notices) {
                assert.match(notice, /^notice: The Intern doesn't know the model loopback\/plain-model.*not answered/);
            }
            if (args.length === 0) assert.equal(result.stdout, "");
        });
    }
});

describe("a piped line that is not answered for want of a model while its notice stays out", () => {
    const MODEL = "ghost/unknown";

    /** Pipes one line to a service that settles it `no_model` and shows no notice; the seat's model is then `after`. */
    async function pipeLine(after: string | null) {
        let isSubmitted = false;
        const answers: Record<string, () => unknown> = {
            "desk.get": () => ({
                conversationId: "desk-1",
                seat: { role: "desk", model: isSubmitted ? after : MODEL },
            }),
            "conversations.entries": () => ({ entries: [] }),
            "conversations.submit": () => {
                isSubmitted = true;
                return { submissionId: "s1" };
            },
            "submissions.wait": () => ({ state: "unanswered", reason: "no_model" }),
            "daemon.status": () => ({ noDefaultModel: null, modelErrors: [] }),
        };
        const unused = () => {
            throw new Error("this test subscribes to nothing");
        };
        const client: Client = {
            invoke: async (name) => {
                const answer = answers[name];
                if (answer === undefined) throw new Error(`unexpected ${name}`);
                return answer();
            },
            subscribe: unused,
            subscribeConversations: unused,
        };
        const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()];
        stdin.end("first\n");
        const terminal = { isStdinTerminal: false, isStdoutTerminal: false };
        const io = { stdin, stdout, stderr, env: {}, cwd: "/work", homeDir: "/home", ...terminal };
        const status = await runPipedChat(client, io, false);
        stdout.end();
        stderr.end();
        return { status, stdout: await text(stdout), stderr: await text(stderr) };
    }

    it("says on stderr that the unknown model left the line unanswered (S-001 AC-027.12)", async () => {
        const result = await pipeLine(MODEL);

        assert.deepEqual([result.status, result.stdout], [0, ""]);
        assert.match(result.stderr, /^The Intern doesn't know the model ghost\/unknown.*not answered.*\n$/);
    });

    it("says on stderr that the line waits once the front desk has no model (S-001 AC-027.12)", async () => {
        const result = await pipeLine(null);

        assert.deepEqual([result.status, result.stdout], [0, ""]);
        assert.match(result.stderr, /^There is no default model.*wait.*\n$/);
    });
});

describe("bob chat without a terminal when the reader of its output goes away", () => {
    it("exits 0 with no error output when standard output is closed before the answer", async () => {
        const fixture = await readyDaemon();
        const child = spawnBob(["chat"], {
            runtimeDir: fixture.env.runtimeDir,
            env: fixture.env.env,
            deadlineMs: WAIT_MS,
        });

        // Standard input stays open, as in `(echo a; sleep 1) | bob chat | true`.
        child.write(`${QUESTION}\n`);
        child.closeStdout();

        assert.equal(await child.exited, 0, child.stderr());
        assert.equal(child.stderr(), "");
    });
});

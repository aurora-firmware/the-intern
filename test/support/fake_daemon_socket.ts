/**
 * A fake daemon on a local socket, for unit tests of the `bob` commands: `main(argv, io)` runs in the test process
 * against it, so no daemon and no `bob` child starts.
 *
 * The test scripts the answer, or the refusal, of each operation by name, and the fake records the input of every call
 * it gets. An operation nobody scripted is answered with the code `unscripted`, so the command exits 1 naming it.
 *
 * To keep the fake honest, pass the product's operations as `operations`: each input then goes through the real
 * operation's `parse`, by the daemon's own catalogue, before the scripted answer, so an input the daemon would refuse is
 * refused `invalid_input` here too, with the daemon's message. With `operations`, only an operation among them can be
 * scripted.
 *
 * Answers and refusals go out as the daemon sends them: `{"result": …}` with status 200, `{"error": {code, message}}`
 * with the status of the code. The fake registers its own cleanup with `deferCleanup`.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { main } from "../../src/cli/bob.ts";
import type { CommandIo } from "../../src/cli/command_line.ts";
import { localSocketPath } from "../../src/daemon/state_layout.ts";
import { STATUS_BY_CODE } from "../../src/listeners/http_front.ts";
import {
    type Caller,
    createCatalogue,
    defineOperation,
    type OperationKind,
    ServiceError,
    type ServiceErrorCode,
} from "../../src/service/operations.ts";
import { deferCleanup } from "./cleanup.ts";

/** The part of a product operation the fake uses: its name, its kind and its parser. */
export type ParsingOperation = { name: string; kind: OperationKind; parse(raw: unknown): unknown };

/** Turns a call's input into its answer; throwing a `ServiceError` refuses the call. */
export type AnswerOf = (input: unknown) => unknown;

export type RecordedCall = { name: string; input: unknown };

export type FakeDaemonSocketOptions = { operations?: readonly ParsingOperation[] };

export type FakeDaemonSocket = {
    /** The runtime directory holding the fake's `bob.sock`, for `--runtime-dir`. */
    runtimeDir: string;
    /** Answers every call of `name` with `result`. */
    answer(name: string, result: unknown): void;
    /** Answers each call of `name` with what `answerOf(input)` returns, or refuses it with what it throws. */
    answerWith(name: string, answerOf: AnswerOf): void;
    /** Refuses every call of `name` with this code and message. */
    refuse(name: string, code: ServiceErrorCode, message: string): void;
    /** Refuses the feed route with this code and message. */
    refuseFeed(code: ServiceErrorCode, message: string): void;
    /** Every operation call so far, in the order the fake got them. */
    calls(): RecordedCall[];
    /** The inputs of the calls of `name`, in order. */
    inputsOf(name: string): unknown[];
};

/** The code of the fake's answer to an operation nobody scripted; no code of the daemon's. */
export const UNSCRIPTED_CODE = "unscripted";
const UNSCRIPTED = UNSCRIPTED_CODE as ServiceErrorCode;

const OPERATION_ROUTE = /^\/operations\/([^/]+)$/;
const FEED_PATH = "/feed";
const CALLER: Caller = { actor: { kind: "team_member", wayIn: "command line" } };
const SILENT_LOGGER = { error() {}, info() {}, debug() {} };

function send(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(text),
    });
    res.end(text);
}

// A code of the fake's own, such as `unscripted`, has no status of the daemon's and goes out as 500.
function sendRefusal(res: ServerResponse, error: ServiceError): void {
    send(res, STATUS_BY_CODE[error.code] ?? 500, { error: { code: error.code, message: error.message } });
}

async function bodyOf(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    return text === "" ? undefined : JSON.parse(text);
}

/** Starts the fake on `bob.sock` in a new temporary runtime directory. */
export async function startFakeDaemonSocket(options: FakeDaemonSocketOptions = {}): Promise<FakeDaemonSocket> {
    const parsers = options.operations;
    const answers = new Map<string, AnswerOf>();
    const recorded: RecordedCall[] = [];
    let feedRefusal: ServiceError | undefined;
    const PARSED = Symbol("parsed");
    // The daemon's own catalogue parses each input and words a parse failure, so the fake refuses as the daemon does.
    const catalogue =
        parsers &&
        createCatalogue(
            parsers.map(({ name, kind, parse }) => defineOperation({ name, kind, parse, run: async () => PARSED })),
            { context: undefined, phase: () => "ready", logger: SILENT_LOGGER },
        );

    async function answerCall(name: string, input: unknown): Promise<unknown> {
        if (catalogue && parsers?.some((operation) => operation.name === name)) {
            await catalogue.invoke(name, input, CALLER);
        }
        const scripted = answers.get(name);
        if (scripted === undefined) {
            throw new ServiceError(UNSCRIPTED, `The fake daemon has no answer for ${name}`);
        }
        return scripted(input);
    }

    async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const url = new URL(req.url ?? "/", "http://fake");
        const operation = OPERATION_ROUTE.exec(url.pathname);
        if (req.method === "GET" && url.pathname === FEED_PATH) {
            sendRefusal(res, feedRefusal ?? new ServiceError(UNSCRIPTED, "The fake daemon has no feed"));
            return;
        }
        if (req.method !== "POST" || operation === null) {
            send(res, 404, { error: { code: "not_found", message: `The fake daemon has no route ${req.url}` } });
            return;
        }
        const name = decodeURIComponent(operation[1] as string);
        const input = await bodyOf(req);
        recorded.push({ name, input });
        try {
            send(res, 200, { result: await answerCall(name, input) });
        } catch (error) {
            if (!(error instanceof ServiceError)) throw error;
            sendRefusal(res, error);
        }
    }

    const runtimeDir = await mkdtemp(join(tmpdir(), "bob-fake-daemon-"));
    const server = createServer((req, res) => {
        handle(req, res).catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            send(res, 500, { error: { code: "internal", message: `The fake daemon failed: ${message}` } });
        });
    });
    await new Promise<void>((resolve) => server.listen(localSocketPath(runtimeDir), resolve));
    deferCleanup(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(runtimeDir, { recursive: true, force: true });
    });

    function script(name: string, answerOf: AnswerOf): void {
        if (parsers && !parsers.some((operation) => operation.name === name)) {
            throw new Error(`No parser for ${name}: pass its product operation in the fake's operations`);
        }
        answers.set(name, answerOf);
    }

    return {
        runtimeDir,
        answer: (name, result) => script(name, () => result),
        answerWith: script,
        refuse(name, code, message) {
            script(name, () => {
                throw new ServiceError(code, message);
            });
        },
        refuseFeed(code, message) {
            feedRefusal = new ServiceError(code, message);
        },
        calls: () => recorded.map((call) => ({ ...call })),
        inputsOf: (name) => recorded.filter((call) => call.name === name).map((call) => call.input),
    };
}

export type MemoryIo = { io: CommandIo; stdout: () => string; stderr: () => string };

/** A `CommandIo` whose standard output and error are collected in memory, with no terminal and an empty environment. */
export function memoryIo(overrides: Partial<CommandIo> = {}): MemoryIo {
    const out = new PassThrough();
    const err = new PassThrough();
    let outText = "";
    let errText = "";
    out.on("data", (chunk) => {
        outText += chunk;
    });
    err.on("data", (chunk) => {
        errText += chunk;
    });
    const io: CommandIo = {
        stdout: out,
        stderr: err,
        stdin: new PassThrough(),
        env: {},
        cwd: "/work",
        homeDir: "/home/member",
        isStdoutTerminal: false,
        isStdinTerminal: false,
        ...overrides,
    };
    return { io, stdout: () => outText, stderr: () => errText };
}

export type MainResult = { status: number; stdout: string; stderr: string };

/**
 * Runs `bob` in-process as `main(argv, io)`, with `--runtime-dir` naming the fake's directory when one is given, and
 * collects its status and output: the in-process counterpart of `runBob`.
 */
export async function runMain(
    args: readonly string[],
    fake?: Pick<FakeDaemonSocket, "runtimeDir">,
): Promise<MainResult> {
    const memory = memoryIo();
    const runtimeArgs = fake === undefined ? [] : ["--runtime-dir", fake.runtimeDir];
    const status = await main([...args, ...runtimeArgs], memory.io);
    return { status, stdout: memory.stdout(), stderr: memory.stderr() };
}

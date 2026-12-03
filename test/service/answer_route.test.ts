/**
 * The answer file route `GET /jobs/<job>/answer/<n>` of the network listener (S-003 REQ-017, AC-017.1, AC-017.2;
 * REQ-010): the kept copy of one file of a Done job's answer, sent as an attachment, on a loopback port and the fake
 * model.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { type IncomingMessage, request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { type FauxProviderRegistration, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAgentsComponent } from "../../src/agents/agents_component.ts";
import {
    type DaemonComponent,
    type DaemonOptions,
    type RunningDaemon,
    runDaemon,
    type ServiceContext,
    type StopBoundTimer,
} from "../../src/daemon/daemon.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { createJobsComponent } from "../../src/jobs/jobs_component.ts";
import { createLocalSocketComponent } from "../../src/listeners/local_socket.ts";
import { createNetworkListenerComponent } from "../../src/listeners/network_listener.ts";
import { networkSection } from "../../src/listeners/network_section.ts";
import { localSocketPath } from "../../src/listeners/socket_path.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";

const WAIT_MS = scaled(20_000);
const POLL_MS = 10;
const LOOPBACK = "127.0.0.1";
const NETWORK_CONFIG = `[network]\naddress = "${LOOPBACK}"\nport = 8080\n`;
const KEPT_PATH = "/work/report.pdf";
const BIG_CHUNK_BYTES = 1024 * 1024;
const BIG_CHUNK_COUNT = 48;
const daemonAuthor = { kind: "daemon" } as const;

const envs: HermeticEnv[] = [];
const daemons: RunningDaemon[] = [];
const fakes: FauxProviderRegistration[] = [];

afterEach(async () => {
    for (const daemon of daemons.splice(0)) await daemon.stop();
    for (const fake of fakes.splice(0)) fake.unregister();
    for (const env of envs.splice(0)) await env.dispose();
});

type Target = { socketPath: string } | { host: string; port: number };
type Answer = { status: number; headers: IncomingMessage["headers"]; body: Buffer };

async function waitFor(check: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (!check()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
}

function get(target: Target, path: string): Promise<Answer> {
    return new Promise((resolve, reject) => {
        const call = request({ ...target, method: "GET", path });
        call.once("error", reject);
        call.once("response", (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk: Buffer) => chunks.push(chunk));
            response.once("end", () =>
                resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }),
            );
            response.once("error", reject);
        });
        call.end();
    });
}

type Fixture = {
    env: HermeticEnv;
    lines: string[];
    daemon: RunningDaemon;
    target: { host: string; port: number };
    socket: { socketPath: string };
    ctx(): ServiceContext;
};

type ExtraOptions = Pick<DaemonOptions, "startStopBound">;

async function startDaemon(extra: DaemonComponent[] = [], options: ExtraOptions = {}): Promise<Fixture> {
    const env = await createHermeticEnv();
    envs.push(env);
    await writeFile(join(env.configDir, "config.toml"), NETWORK_CONFIG);
    const fake = registerFauxProvider({ models: [{ id: "model-one", reasoning: true }] });
    fakes.push(fake);
    const answer = async () => {
        fake.appendResponses([answer]);
        return fauxAssistantMessage("done");
    };
    fake.setResponses([answer]);
    const provider = fake.getModel().provider;
    await writeFile(
        join(env.piAgentDir, "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: "model-one" }),
    );
    const lines: string[] = [];
    const logger = createLogger({ verbose: true, stream: { write: (chunk) => lines.push(String(chunk)) } });
    const agents = await createAgentsComponent({ logger });
    const jobs = await createJobsComponent({ agents, logger, turnEndRule: false });
    const listener = createNetworkListenerComponent({ freePort: true });
    let captured: ServiceContext | undefined;
    const probe: DaemonComponent = {
        name: "probe",
        start: async (ctx) => {
            captured = ctx;
        },
    };
    const daemon = runDaemon({
        flags: { configDir: env.configDir, stateDir: env.stateDir, dataDir: env.dataDir, runtimeDir: env.runtimeDir },
        env: env.env,
        homeDir: env.root,
        logger,
        sections: [...agents.sections, networkSection],
        components: [agents.component, jobs.component, createLocalSocketComponent(), listener, probe, ...extra],
        ...options,
        operations: [...agents.operations, ...jobs.operations],
        prepareModels: (runtime) => {
            const implementation = getApiProvider(fake.api);
            if (!implementation) throw new Error("the fake model's api is not registered");
            runtime.models.registerNativeProvider(
                createProvider({
                    id: provider,
                    auth: { apiKey: { name: "Fake", resolve: async () => ({ auth: {} }) } },
                    models: fake.models,
                    api: { stream: implementation.stream, streamSimple: implementation.streamSimple },
                }),
            );
            return runtime.models;
        },
    });
    daemons.push(daemon);
    return {
        env,
        lines,
        daemon,
        get target() {
            const bound = listener.address();
            assert.ok(bound, "the network listener is running");
            return bound;
        },
        socket: { socketPath: localSocketPath(env.runtimeDir) },
        ctx: () => captured as ServiceContext,
    };
}

async function readyDaemon(extra: DaemonComponent[] = [], options: ExtraOptions = {}): Promise<Fixture> {
    const fixture = await startDaemon(extra, options);
    await waitFor(() => fixture.daemon.phase() === "ready", "the daemon to be ready");
    return fixture;
}

/** A Done job whose answer keeps one file per entry of `files`, each given as the chunks it is stored in. */
async function doneJobWith(
    fixture: Fixture,
    files: { path: string; chunks: Uint8Array[] }[],
): Promise<{ id: string; number: string }> {
    const { jobStore } = fixture.ctx();
    const { job } = await jobStore.insertJob({
        letter: "C",
        requestText: "make the report",
        origin: { kind: "request", wayIn: "command line" },
        leadStart: {},
    });
    await jobStore.applyAction(job.id, "start", {}, daemonAuthor);
    await jobStore.updateFields(job.id, { definitionOfDone: "reported" }, daemonAuthor);
    const stagedFiles: string[] = [];
    for (const file of files) {
        const id = await jobStore.stageAnswerFile(job.id, file.path);
        for (const chunk of file.chunks) await jobStore.appendAnswerChunk(id, chunk);
        stagedFiles.push(id);
    }
    await jobStore.applyAction(
        job.id,
        "complete",
        { justification: "done", answer: { text: "see the files", stagedFiles } },
        daemonAuthor,
    );
    return { id: job.id, number: job.number };
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

describe("GET /jobs/<job>/answer/<n> on the network listener", () => {
    it("sends the kept file as an attachment named for it and logs the download", async () => {
        const fixture = await readyDaemon();
        const { number } = await doneJobWith(fixture, [
            { path: KEPT_PATH, chunks: [text("first part, "), text("second part")] },
        ]);

        const answer = await get(fixture.target, `/jobs/${encodeURIComponent(number)}/answer/1`);

        assert.equal(answer.status, 200);
        assert.equal(answer.body.toString(), "first part, second part");
        assert.equal(answer.headers["content-type"], "application/octet-stream");
        assert.equal(answer.headers["content-length"], String(answer.body.length));
        assert.equal(answer.headers["cache-control"], "no-store");
        assert.equal(
            answer.headers["content-disposition"],
            `attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`,
        );
        const logged = fixture.lines.find((line) => line.includes("answer file download"));
        assert.ok(logged, "the daemon logs the download");
        assert.match(logged, /wayIn="web interface"/);
        assert.match(logged, new RegExp(`remoteAddress=${LOOPBACK}`));
        assert.match(logged, /remotePort=\d+/);
        assert.ok(logged.includes(number), "the line holds the job's number");
        assert.ok(logged.includes("report.pdf"), "the line holds the file's name");
    });

    it("logs the job's short number when the request names the job by its ID", async () => {
        const fixture = await readyDaemon();
        const { id, number } = await doneJobWith(fixture, [{ path: KEPT_PATH, chunks: [text("x")] }]);

        const answer = await get(fixture.target, `/jobs/${encodeURIComponent(id)}/answer/1`);

        assert.equal(answer.status, 200);
        const logged = fixture.lines.find((line) => line.includes("answer file download"));
        assert.ok(logged, "the daemon logs the download");
        assert.ok(logged.includes(number), `the line holds ${number}`);
        assert.ok(!logged.includes(id), "the line does not hold the ID");
    });

    it("sends the file at position 2 when the answer keeps two", async () => {
        const fixture = await readyDaemon();
        const { number } = await doneJobWith(fixture, [
            { path: "/work/a.txt", chunks: [text("A")] },
            { path: "/work/b.txt", chunks: [text("B")] },
        ]);

        const answer = await get(fixture.target, `/jobs/${number}/answer/2`);

        assert.equal(answer.body.toString(), "B");
        assert.match(String(answer.headers["content-disposition"]), /filename="b\.txt"/);
    });

    it("replaces each character outside the ASCII set in filename and percent-encodes filename*", async () => {
        const fixture = await readyDaemon();
        const { number } = await doneJobWith(fixture, [{ path: "/work/año 'x'\";é.txt", chunks: [text("x")] }]);

        const answer = await get(fixture.target, `/jobs/${number}/answer/1`);

        assert.equal(
            answer.headers["content-disposition"],
            `attachment; filename="a_o _x____.txt"; filename*=UTF-8''a%C3%B1o%20%27x%27%22%3B%C3%A9.txt`,
        );
    });

    it("answers 404 not_found for a job that does not exist, a file the answer lacks and an n that is not from 1", async () => {
        const fixture = await readyDaemon();
        const { number } = await doneJobWith(fixture, [{ path: KEPT_PATH, chunks: [text("x")] }]);
        const paths = [
            "/jobs/C-999/answer/1",
            `/jobs/${number}/answer/2`,
            `/jobs/${number}/answer/0`,
            `/jobs/${number}/answer/-1`,
            `/jobs/${number}/answer/1.5`,
            `/jobs/${number}/answer/one`,
            `/jobs/${number}/answer/`,
        ];

        for (const path of paths) {
            const answer = await get(fixture.target, path);

            assert.equal(answer.status, 404, path);
            assert.equal(JSON.parse(answer.body.toString()).error.code, "not_found", path);
            assert.equal(answer.headers["content-type"], "application/json; charset=utf-8", path);
        }
    });

    it("answers 404 on the local socket", async () => {
        const fixture = await readyDaemon();
        const { number } = await doneJobWith(fixture, [{ path: KEPT_PATH, chunks: [text("x")] }]);

        const answer = await get(fixture.socket, `/jobs/${number}/answer/1`);

        assert.equal(answer.status, 404);
    });

    it("answers 503 unavailable while the daemon is starting", async () => {
        const startGate = Promise.withResolvers<void>();
        const slow: DaemonComponent = { name: "slow start", start: () => startGate.promise };
        const fixture = await startDaemon([slow]);
        await waitFor(() => {
            try {
                return fixture.daemon.phase() === "starting" && fixture.target.port > 0;
            } catch {
                return false;
            }
        }, "the listener to be up");

        const answer = await get(fixture.target, "/jobs/C-1/answer/1");

        assert.equal(answer.status, 503);
        assert.equal(JSON.parse(answer.body.toString()).error.code, "unavailable");
        startGate.resolve();
    });

    it("answers 503 unavailable while the daemon is stopping", async () => {
        const stopGate = Promise.withResolvers<void>();
        const slow: DaemonComponent = { name: "slow stop", stop: () => stopGate.promise };
        const fixture = await readyDaemon([slow]);
        const stopped = fixture.daemon.stop();
        await waitFor(() => fixture.daemon.phase() === "stopping", "the daemon to be stopping");

        const answer = await get(fixture.target, "/jobs/C-1/answer/1");

        assert.equal(answer.status, 503);
        assert.equal(JSON.parse(answer.body.toString()).error.code, "unavailable");
        stopGate.resolve();
        await stopped;
    });

    it("closes the connection short of its length when the daemon stops during a download", async () => {
        // The stop bound passes only when the test's wait runs out, so a stop that waited for the download would end
        // with status 1 instead of hanging.
        let hasBoundPassed = false;
        const startStopBound: StopBoundTimer = (onPassed) => {
            const timer = setTimeout(() => {
                hasBoundPassed = true;
                onPassed();
            }, WAIT_MS);
            return () => clearTimeout(timer);
        };
        const fixture = await readyDaemon([], { startStopBound });
        const chunk = new Uint8Array(BIG_CHUNK_BYTES).fill(7);
        const { number } = await doneJobWith(fixture, [
            { path: "/work/big.bin", chunks: Array.from({ length: BIG_CHUNK_COUNT }, () => chunk) },
        ]);
        const target = fixture.target;
        const ended = Promise.withResolvers<{ received: number; isComplete: boolean; length: number }>();
        const started = Promise.withResolvers<void>();
        const call = request({ ...target, method: "GET", path: `/jobs/${number}/answer/1` });
        call.once("error", () => {});
        call.once("response", (response) => {
            let received = 0;
            response.pause();
            response.on("data", (part: Buffer) => {
                received += part.length;
            });
            response.once("error", () => {});
            response.once("close", () =>
                ended.resolve({
                    received,
                    isComplete: response.complete,
                    length: Number(response.headers["content-length"]),
                }),
            );
            started.resolve();
        });
        call.end();
        await started.promise;

        const status = await fixture.daemon.stop();
        call.destroy();
        const result = await ended.promise;

        assert.equal(result.isComplete, false);
        assert.ok(result.received < result.length, `${result.received} of ${result.length} bytes arrived`);
        assert.equal(status, 0, "the stop ended by its bound");
        assert.equal(hasBoundPassed, false);
    });
});

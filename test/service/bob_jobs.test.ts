/**
 * `bob jobs` as a child process against a test daemon (S-005 REQ-004): the tests that need the daemon's own behaviour,
 * the origin letter and way in the local socket records (AC-003.1), the service resolving a job in any letter case
 * (AC-004.1), the changes `jobs.get` then shows (AC-004.2) and the parser's own refusal (AC-003.2), and the real
 * `--json` round trip of `jobs.create`. The text, option mapping and exit codes are unit tests over a fake daemon socket
 * in `test/unit/jobs_commands.test.ts`.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runBob } from "../support/bob_process.ts";
import { type DaemonProcess, startDaemon } from "../support/daemon_process.ts";
import { createHermeticEnv, type HermeticEnv } from "../support/hermetic_env.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);

type JobView = {
    id: string;
    number: string;
    title: string;
    status: string;
    definitionOfDone: string;
    resolution?: { kind: string; justification: string };
    related: string[];
    request: { origin: { kind: string; wayIn?: string } };
};

async function readyDaemon(): Promise<{ env: HermeticEnv; daemon: DaemonProcess }> {
    const env = await createHermeticEnv();
    const daemon = startDaemon({ hermetic: env, turnEndRule: false });
    await daemon.ready;
    return { env, daemon };
}

const getJob = async (daemon: DaemonProcess, job: string) => (await daemon.invoke("jobs.get", { job })) as JobView;

async function waitForStatus(daemon: DaemonProcess, job: string, status: string): Promise<void> {
    await until(`${job} to be ${status}`, async () => (await getJob(daemon, job)).status === status, {
        timeoutMs: WAIT_MS,
    });
}

async function startedJob(daemon: DaemonProcess, text: string, definitionOfDone?: string): Promise<JobView> {
    const created = (await daemon.invoke("jobs.create", { text })) as JobView;
    if (definitionOfDone !== undefined) {
        await daemon.invoke("jobs.update", { job: created.id, definitionOfDone });
    }
    await waitForStatus(daemon, created.id, "in_progress");
    return getJob(daemon, created.id);
}

async function bob(fixture: { env: HermeticEnv }, args: string[]) {
    return runBob(args, { runtimeDir: fixture.env.runtimeDir, env: fixture.env.env });
}

describe("bob jobs create", () => {
    it("prints exactly the job jobs.create returns with --json, with origin letter C", async () => {
        const fixture = await readyDaemon();

        const result = await bob(fixture, ["jobs", "create", "Check why the nightly build is slow", "--json"]);

        assert.equal(result.status, 0, result.stderr);
        const printed = JSON.parse(result.stdout) as JobView;
        assert.match(printed.number, /^C-\d+$/);
        assert.equal(printed.request.origin.wayIn, "command line");
        const stored = await getJob(fixture.daemon, printed.id);
        assert.equal(stored.number, printed.number);
        assert.equal(stored.id, printed.id);
    });
});

describe("bob jobs list and show", () => {
    it("prints the definition of done, status, worklog and history of a job named in lower case", async () => {
        const fixture = await readyDaemon();
        const job = await startedJob(fixture.daemon, "show me", "The build takes under ten minutes");
        await fixture.daemon.invoke("jobs.worklog.add", { job: job.id, text: "Found the slow step" });

        const result = await bob(fixture, ["jobs", "show", job.number.toLowerCase()]);

        assert.equal(result.status, 0, result.stderr);
        assert.ok(result.stdout.includes("The build takes under ten minutes"), result.stdout);
        assert.match(result.stdout, /In progress/);
        assert.ok(result.stdout.includes("Found the slow step"), result.stdout);
        assert.match(result.stdout, /definitionOfDone/);
    });
});

describe("bob jobs update, relate, complete and cancel", () => {
    it("prints each changed job and leaves jobs.get showing the same changes", async () => {
        const fixture = await readyDaemon();
        const first = await startedJob(fixture.daemon, "first", "It is done when it is done");
        const second = await startedJob(fixture.daemon, "second");

        const updated = await bob(fixture, ["jobs", "update", first.number, "--title", "Renamed job"]);
        const related = await bob(fixture, ["jobs", "relate", first.number, second.number]);
        const completed = await bob(fixture, ["jobs", "complete", first.number, "Checked and finished"]);
        const cancelled = await bob(fixture, ["jobs", "cancel", second.number, "No longer needed"]);

        for (const result of [updated, related, completed, cancelled]) {
            assert.equal(result.status, 0, result.stderr);
        }
        assert.ok(updated.stdout.includes("Renamed job"), updated.stdout);
        assert.ok(related.stdout.includes(first.number) && related.stdout.includes(second.number), related.stdout);
        assert.match(completed.stdout, /Done/);
        assert.match(cancelled.stdout, /Done/);
        const storedFirst = await getJob(fixture.daemon, first.id);
        const storedSecond = await getJob(fixture.daemon, second.id);
        assert.equal(storedFirst.title, "Renamed job");
        assert.deepEqual(storedFirst.related, [second.number]);
        assert.deepEqual(storedFirst.resolution, { kind: "completed", justification: "Checked and finished" });
        assert.deepEqual(storedSecond.resolution, { kind: "cancelled", justification: "No longer needed" });
    });

    it("prints the service's invalid_input on standard error and exits 1 for an empty justification", async () => {
        const fixture = await readyDaemon();
        const job = await startedJob(fixture.daemon, "to finish", "Finished when checked");

        const result = await bob(fixture, ["jobs", "complete", job.number, ""]);

        assert.equal(result.status, 1);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /^invalid_input: .*justification/);
    });
});

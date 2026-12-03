/**
 * The `bob jobs` commands in the test process (S-005 REQ-001, REQ-004): `main(argv, io)` against a fake daemon socket
 * that answers with what a real daemon answered. Each input goes through the real operation's parser, and the tests
 * assert the operation and input each command sends. `test/service/bob_jobs.test.ts` keeps the tests that need the
 * daemon's own behaviour and a real `--json` round trip.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { jobActionOperations } from "../../src/service/job_action_operations.ts";
import { createJobOperation } from "../../src/service/job_operations.ts";
import { jobRecordOperations } from "../../src/service/job_record_operations.ts";
import { type FakeDaemonSocket, runMain, startFakeDaemonSocket } from "../support/fake_daemon_socket.ts";

// The parsers only: the operations are never run, so they get no component.
const NO_COMPONENT = {} as Parameters<typeof jobRecordOperations>[0];
const JOB_OPERATIONS = [
    createJobOperation(NO_COMPONENT),
    ...jobRecordOperations(NO_COMPONENT),
    ...jobActionOperations(NO_COMPONENT),
];

const BLOCKED_REASON = "which build is failing?";
const ENTRY_LIMIT = 500;

// Answers a test daemon gave on 2026-12-03, over the local socket, in the scenarios of test/service/bob_jobs.test.ts.
const CREATED = {
    id: "ced5b1c1-9c6d-4627-a90f-a1d369ff026f",
    number: "C-1",
    createdAt: "2026-12-03T17:52:47.129Z",
    updatedAt: "2026-12-03T17:52:47.129Z",
    request: { text: "Check why the nightly build is slow", origin: { kind: "request", wayIn: "command line" } },
    title: "",
    description: "",
    definitionOfDone: "",
    status: "to_do",
    related: [],
    leadConversation: "14",
};
const CREATED_WITH_TITLE = {
    id: "076e4950-2e42-4db0-802a-c9672fc28ae0",
    number: "C-2",
    createdAt: "2026-12-03T17:52:47.167Z",
    updatedAt: "2026-12-03T17:52:47.167Z",
    request: { text: "Look into it", origin: { kind: "request", wayIn: "command line" } },
    title: "A named job",
    description: "",
    definitionOfDone: "",
    status: "to_do",
    related: [],
    leadConversation: "25",
};
const BLOCKED_LIST = {
    jobs: [
        {
            id: "d90cd75b-1547-4868-9189-9b43d3d78cc6",
            number: "C-3",
            createdAt: "2026-12-03T17:52:47.179Z",
            updatedAt: "2026-12-03T17:52:47.350Z",
            request: { text: "blocked one", origin: { kind: "request", wayIn: "command line" } },
            title: "Slow nightly build",
            description: "",
            definitionOfDone: "",
            status: "blocked",
            related: [],
            blockedReason: BLOCKED_REASON,
        },
    ],
};
// The runs of "nightly" (S-1) and "weekly" (S-2), and a job created directly (C-1); jobs.list kept only S-1.
const NIGHTLY_RUN = "S-1";
const WEEKLY_RUN = "S-2";
const PLAIN_JOB = "C-1";
const NIGHTLY_LIST = {
    jobs: [
        {
            id: "b20e743e-da2a-4776-bf12-cd1964833c0c",
            number: NIGHTLY_RUN,
            createdAt: "2026-12-03T17:52:47.416Z",
            updatedAt: "2026-12-03T17:52:47.416Z",
            request: {
                text: "Run nightly.",
                origin: {
                    kind: "schedule",
                    entry: "nightly",
                    fireTime: "2026-12-03T18:52:47.415+01:00",
                    onDemand: { wayIn: "command line" },
                },
            },
            title: "",
            description: "",
            definitionOfDone: "",
            status: "to_do",
            related: [],
        },
    ],
};
const WORKLOG_ENTRY = {
    at: "2026-12-03T17:52:47.585Z",
    author: { kind: "team_member", wayIn: "command line" },
    text: "Found the slow step",
};
const HISTORY = {
    entries: [
        {
            at: "2026-12-03T17:52:47.463Z",
            author: { kind: "team_member", wayIn: "command line" },
            field: "definitionOfDone",
            old: "",
            new: "The build takes under ten minutes",
        },
        {
            at: "2026-12-03T17:52:47.569Z",
            author: { kind: "daemon" },
            field: "status",
            old: "to_do",
            new: "in_progress",
        },
    ],
};
const SHOWN_JOB = {
    id: "8c79b9fe-708c-45c5-8bde-2d778caafffb",
    number: "C-5",
    createdAt: "2026-12-03T17:52:47.453Z",
    updatedAt: "2026-12-03T17:52:47.569Z",
    request: { text: "show me", origin: { kind: "request", wayIn: "command line" } },
    title: "",
    description: "",
    definitionOfDone: "The build takes under ten minutes",
    status: "in_progress",
    related: [],
    leadConversation: "88",
    worklog: [WORKLOG_ENTRY],
    history: HISTORY.entries,
};
const jobPair = (related: boolean, updatedAt: string) => ({
    a: {
        id: "3678e9da-e1ec-40c6-9dea-4313e3b5de5a",
        number: "C-6",
        createdAt: "2026-12-03T17:52:47.614Z",
        updatedAt,
        request: { text: "first", origin: { kind: "request", wayIn: "command line" } },
        title: "",
        description: "",
        definitionOfDone: "",
        status: "in_progress",
        related: related ? ["C-7"] : [],
    },
    b: {
        id: "70bc0319-28df-4bbf-b488-63bfb60cda15",
        number: "C-7",
        createdAt: "2026-12-03T17:52:47.700Z",
        updatedAt,
        request: { text: "second", origin: { kind: "request", wayIn: "command line" } },
        title: "",
        description: "",
        definitionOfDone: "",
        status: "in_progress",
        related: related ? ["C-6"] : [],
    },
});

/** The cursor the store gives after `after` entries, as `jobs.worklog.list` returned it with a limit of 1. */
const cursorAfter = (after: number) => Buffer.from(JSON.stringify({ after })).toString("base64url");

const fakeDaemon = () => startFakeDaemonSocket({ operations: JOB_OPERATIONS });

describe("bob jobs usage", () => {
    it("prints the jobs usage for bob jobs --help and exits 0", async () => {
        const result = await runMain(["jobs", "--help"]);

        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /Usage: bob jobs <command>/);
        assert.match(result.stdout, /create/);
        assert.match(result.stdout, /cancel/);
    });

    it("prints the usage of bob jobs list for bob jobs list --help and exits 0", async () => {
        const result = await runMain(["jobs", "list", "--help"]);

        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /Usage: bob jobs list/);
        assert.match(result.stdout, /--status/);
        assert.match(result.stdout, /--cursor/);
    });

    it("prints the jobs usage on standard error and exits 2 for an unknown flag, with no daemon to call", async () => {
        const fake = await fakeDaemon();

        const result = await runMain(["jobs", "list", "--bogus"], fake);

        assert.equal(result.status, 2);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /Usage: bob jobs <command>/);
        assert.deepEqual(fake.calls(), []);
    });

    it("prints the jobs usage on standard error and exits 2 for bob jobs show with no job", async () => {
        const fake = await fakeDaemon();

        const result = await runMain(["jobs", "show"], fake);

        assert.equal(result.status, 2);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /Usage: bob jobs <command>/);
        assert.deepEqual(fake.calls(), []);
    });
});

describe("bob jobs create", () => {
    it("prints the new job's number and status and exits 0", async () => {
        const fake = await fakeDaemon();
        fake.answer("jobs.create", CREATED);

        const result = await runMain(["jobs", "create", "Check why the nightly build is slow"], fake);

        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /^C-\d+ created \(To do\)\n$/);
        assert.deepEqual(fake.calls(), [
            { name: "jobs.create", input: { text: "Check why the nightly build is slow" } },
        ]);
    });

    it("passes the title to jobs.create", async () => {
        const fake = await fakeDaemon();
        fake.answer("jobs.create", CREATED_WITH_TITLE);

        const result = await runMain(["jobs", "create", "Look into it", "--title", "A named job", "--json"], fake);

        assert.equal(result.status, 0, result.stderr);
        assert.equal((JSON.parse(result.stdout) as { title: string }).title, "A named job");
        assert.deepEqual(fake.inputsOf("jobs.create"), [{ text: "Look into it", title: "A named job" }]);
    });
});

describe("bob jobs list and show", () => {
    it("prints one line per Blocked job with its number, status, title and Blocked reason", async () => {
        const fake = await fakeDaemon();
        fake.answer("jobs.list", BLOCKED_LIST);
        const blocked = BLOCKED_LIST.jobs[0] as { number: string };

        const result = await runMain(["jobs", "list", "--status", "blocked"], fake);

        assert.equal(result.status, 0, result.stderr);
        const lines = result.stdout.trim().split("\n");
        assert.equal(lines.length, 1, result.stdout);
        assert.ok(lines[0]?.includes(blocked.number), lines[0]);
        assert.match(lines[0] ?? "", /Blocked/);
        assert.ok(lines[0]?.includes("Slow nightly build"), lines[0]);
        assert.ok(lines[0]?.includes(BLOCKED_REASON), lines[0]);
        assert.deepEqual(fake.calls(), [{ name: "jobs.list", input: { status: "blocked" } }]);
    });

    describe("with the schedule filter", () => {
        it("lists only the scheduled runs of the entry named by --schedule", async () => {
            const fake = await fakeDaemon();
            fake.answer("jobs.list", NIGHTLY_LIST);

            const result = await runMain(["jobs", "list", "--schedule", "nightly"], fake);

            assert.equal(result.status, 0, result.stderr);
            assert.ok(result.stdout.includes(NIGHTLY_RUN), result.stdout);
            assert.ok(!result.stdout.includes(WEEKLY_RUN), result.stdout);
            assert.ok(!result.stdout.includes(PLAIN_JOB), result.stdout);
            assert.deepEqual(fake.calls(), [{ name: "jobs.list", input: { schedule: "nightly" } }]);
        });

        it("prints the answer of jobs.list unchanged with --json", async () => {
            const fake = await fakeDaemon();
            fake.answer("jobs.list", NIGHTLY_LIST);

            const result = await runMain(["jobs", "list", "--schedule", "nightly", "--json"], fake);

            assert.equal(result.status, 0, result.stderr);
            assert.deepEqual(JSON.parse(result.stdout), NIGHTLY_LIST);
            assert.deepEqual(fake.inputsOf("jobs.list"), [{ schedule: "nightly" }]);
        });
    });

    it("prints the latest worklog entries of a job with more entries than one page", async () => {
        const fake = await fakeDaemon();
        const entryCount = 501;
        const entries = Array.from({ length: entryCount }, (_, n) => ({
            ...WORKLOG_ENTRY,
            text: `entry number ${n + 1}`,
        }));
        fake.answer("jobs.get", SHOWN_JOB);
        fake.answerWith("jobs.worklog.list", (input) =>
            (input as { cursor?: string }).cursor === undefined
                ? { entries: entries.slice(0, ENTRY_LIMIT), cursor: cursorAfter(ENTRY_LIMIT) }
                : { entries: entries.slice(ENTRY_LIMIT) },
        );
        fake.answer("jobs.history.list", HISTORY);

        const result = await runMain(["jobs", "show", SHOWN_JOB.number], fake);

        assert.equal(result.status, 0, result.stderr);
        assert.ok(result.stdout.includes(`entry number ${entryCount}`), "the newest entry is missing");
        assert.ok(!result.stdout.includes("entry number 491"), "an entry older than the latest ten is shown");
        assert.deepEqual(fake.inputsOf("jobs.worklog.list"), [
            { job: SHOWN_JOB.number, limit: ENTRY_LIMIT },
            { job: SHOWN_JOB.number, limit: ENTRY_LIMIT, cursor: cursorAfter(ENTRY_LIMIT) },
        ]);
    });

    it("prints one object keyed by the three operation names with --json", async () => {
        const fake = await fakeDaemon();
        const worklog = { entries: [WORKLOG_ENTRY] };
        fake.answer("jobs.get", SHOWN_JOB);
        fake.answer("jobs.worklog.list", worklog);
        fake.answer("jobs.history.list", HISTORY);

        const result = await runMain(["jobs", "show", SHOWN_JOB.number, "--json"], fake);

        assert.equal(result.status, 0, result.stderr);
        const printed = JSON.parse(result.stdout) as Record<string, unknown>;
        assert.deepEqual(Object.keys(printed), ["jobs.get", "jobs.worklog.list", "jobs.history.list"]);
        assert.deepEqual(printed["jobs.get"], SHOWN_JOB);
        assert.deepEqual(printed["jobs.worklog.list"], worklog);
        assert.deepEqual(fake.calls(), [
            { name: "jobs.get", input: { job: SHOWN_JOB.number } },
            { name: "jobs.worklog.list", input: { job: SHOWN_JOB.number, limit: ENTRY_LIMIT } },
            { name: "jobs.history.list", input: { job: SHOWN_JOB.number, limit: ENTRY_LIMIT } },
        ]);
    });
});

describe("bob jobs update, relate, complete and cancel", () => {
    function pairDaemon(fake: FakeDaemonSocket): void {
        fake.answer("jobs.relate", jobPair(true, "2026-12-03T17:52:47.807Z"));
        fake.answer("jobs.unrelate", jobPair(false, "2026-12-03T17:52:47.810Z"));
    }

    it("removes the relation with unrelate", async () => {
        const fake = await fakeDaemon();
        pairDaemon(fake);
        await runMain(["jobs", "relate", "C-6", "C-7"], fake);

        const result = await runMain(["jobs", "unrelate", "C-6", "C-7"], fake);

        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(fake.calls(), [
            { name: "jobs.relate", input: { job: "C-6", other: "C-7" } },
            { name: "jobs.unrelate", input: { job: "C-6", other: "C-7" } },
        ]);
    });
});

/**
 * Watching the front desk's jobs and catching up (S-005 REQ-009, REQ-010, REQ-015, S-006 REQ-008, REQ-014, ADR-016
 * decision 6), with a fake `invoke` over a few jobs.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createNoticeWatcher, isFrontDeskOrigin, noticesOfJob } from "../../src/client/desk_notices.ts";

type Entry = { at: string; field: string; old: unknown; new: unknown };
type FakeJob = {
    number: string;
    status: string;
    updatedAt: string;
    history: Entry[];
    request: { text: string; origin: Record<string, unknown> };
    resolution?: { kind: string; justification: string };
};

const T1 = "2026-12-01T10:00:00.000Z";
const T2 = "2026-12-01T11:00:00.000Z";
const T3 = "2026-12-01T12:00:00.000Z";
const T4 = "2026-12-01T13:00:00.000Z";
const T5 = "2026-12-01T14:00:00.000Z";

const DESK = { kind: "request", wayIn: "web", frontDesk: "c-1" };

function block(job: FakeJob, at: string, why: string): void {
    job.history.push(
        { at, field: "status", old: "in_progress", new: "blocked" },
        { at, field: "blockedReason", old: null, new: why },
    );
    job.status = "blocked";
    job.updatedAt = at;
}

function complete(job: FakeJob, at: string): void {
    job.history.push({ at, field: "status", old: "in_progress", new: "done" });
    job.status = "done";
    job.resolution = { kind: "completed", justification: "ok" };
    job.updatedAt = at;
}

function makeJob(number: string, status: string, updatedAt: string, origin: Record<string, unknown> = DESK): FakeJob {
    return { number, status, updatedAt, history: [], request: { text: "a request", origin } };
}

/** `jobs` newest first, two to a page. */
function fakeWorld(jobs: FakeJob[]) {
    const calls: { name: string; input: Record<string, unknown> }[] = [];
    const invoke = async (name: string, input: unknown): Promise<unknown> => {
        const record = input as Record<string, unknown>;
        calls.push({ name, input: record });
        if (name === "jobs.get") return structuredClone(jobs.find((entry) => entry.number === record.job));
        assert.equal(name, "jobs.list");
        assert.equal(record.frontDesk, true);
        const matching = jobs.filter(
            (entry) =>
                isFrontDeskOrigin(entry.request.origin) &&
                (record.status === undefined || entry.status === record.status),
        );
        const from = record.cursor === undefined ? 0 : Number(record.cursor);
        const page = matching
            .slice(from, from + 2)
            .map((entry) => ({ number: entry.number, updatedAt: entry.updatedAt }));
        return { jobs: page, ...(from + 2 < matching.length && { cursor: String(from + 2) }) };
    };
    const gets = () => calls.filter((call) => call.name === "jobs.get").map((call) => call.input.job);
    return { invoke, calls, gets };
}

const DESK_RUN = { kind: "schedule", entry: "daily", fireTime: T1, onDemand: { wayIn: "web", frontDesk: "c-1" } };
const MEMBER_RUN = { kind: "schedule", entry: "daily", fireTime: T1, onDemand: { wayIn: "web" } };
const FIRED_RUN = { kind: "schedule", entry: "daily", fireTime: T1 };

const statusDelta = (number: string, to: string) => ({
    type: "job_status_changed",
    number,
    old: "in_progress",
    new: to,
});
const doneDelta = (number: string) => ({ type: "job_done", number });
const summary = (notices: { number: string; kind: string }[]) => notices.map((n) => `${n.number} ${n.kind}`);

describe("createNoticeWatcher delta", () => {
    it("returns a Blocked notice and then a Done notice, each once", async () => {
        const job = makeJob("J-1", "in_progress", T1);
        const { invoke } = fakeWorld([job]);
        const watcher = createNoticeWatcher(invoke);
        await watcher.start();

        block(job, T2, "Which account?");
        const blocked = await watcher.delta(statusDelta("J-1", "blocked"));
        complete(job, T3);
        const done = await watcher.delta(doneDelta("J-1"));

        assert.deepEqual(summary(blocked), ["J-1 blocked"]);
        assert.equal(blocked[0]?.reason, "Which account?");
        assert.deepEqual(summary(done), ["J-1 done"]);
    });

    it("does not track a job created directly or a schedule run, and returns no notice for it", async () => {
        const direct = makeJob("J-2", "to_do", T2, { kind: "request", wayIn: "cli" });
        const run = makeJob("J-3", "to_do", T2, { kind: "schedule", entry: "daily" });
        const { invoke, gets } = fakeWorld([run, direct]);
        const watcher = createNoticeWatcher(invoke);
        await watcher.start();

        const created = [
            await watcher.delta({ type: "job_created", job: direct }),
            await watcher.delta({ type: "job_created", job: run }),
        ];
        block(direct, T3, "x");
        block(run, T3, "y");
        const changed = [
            await watcher.delta(statusDelta("J-2", "blocked")),
            await watcher.delta(statusDelta("J-3", "blocked")),
        ];

        assert.deepEqual(created, [[], []]);
        assert.deepEqual(changed, [[], []]);
        assert.deepEqual(gets(), []);
    });

    it("returns Blocked and Done notices for a scheduled run the front desk started, each once (ac_1)", async () => {
        const created = makeJob("S-1", "to_do", T2, DESK_RUN);
        const jobs: FakeJob[] = [];
        const { invoke } = fakeWorld(jobs);
        const watcher = createNoticeWatcher(invoke);
        await watcher.start();
        jobs.push(created);
        await watcher.delta({ type: "job_created", job: created });

        block(created, T3, "Which folder?");
        const blocked = await watcher.delta(statusDelta("S-1", "blocked"));
        complete(created, T4);
        const done = await watcher.delta(doneDelta("S-1"));

        assert.deepEqual(summary(blocked), ["S-1 blocked"]);
        assert.equal(blocked[0]?.reason, "Which folder?");
        assert.deepEqual(summary(done), ["S-1 done"]);
    });

    it("returns no notice for a run a team member started or the schedule fired (ac_2)", async () => {
        const member = makeJob("S-2", "to_do", T2, MEMBER_RUN);
        const fired = makeJob("S-3", "to_do", T2, FIRED_RUN);
        const { invoke, gets } = fakeWorld([fired, member]);
        const watcher = createNoticeWatcher(invoke);
        await watcher.start();

        await watcher.delta({ type: "job_created", job: member });
        await watcher.delta({ type: "job_created", job: fired });
        block(member, T3, "x");
        block(fired, T3, "y");
        const blocked = [
            await watcher.delta(statusDelta("S-2", "blocked")),
            await watcher.delta(statusDelta("S-3", "blocked")),
        ];
        complete(member, T4);
        complete(fired, T4);
        const done = [await watcher.delta(doneDelta("S-2")), await watcher.delta(doneDelta("S-3"))];

        assert.deepEqual(blocked, [[], []]);
        assert.deepEqual(done, [[], []]);
        assert.deepEqual(gets(), []);
    });

    it("tracks a job a job_created delta names with a front desk origin", async () => {
        const created = makeJob("J-4", "to_do", T2);
        const jobs: FakeJob[] = [];
        const { invoke } = fakeWorld(jobs);
        const watcher = createNoticeWatcher(invoke);
        await watcher.start();
        jobs.push(created);
        await watcher.delta({ type: "job_created", job: created });

        block(created, T3, "Why?");

        assert.deepEqual(summary(await watcher.delta(statusDelta("J-4", "blocked"))), ["J-4 blocked"]);
    });

    it("returns only the Done notice for a job blocked before start", async () => {
        const job = makeJob("J-5", "in_progress", T1);
        block(job, T2, "old question");
        const { invoke } = fakeWorld([job]);
        const watcher = createNoticeWatcher(invoke);
        await watcher.start();

        job.history.push({ at: T3, field: "status", old: "blocked", new: "in_progress" });
        complete(job, T4);
        const notices = await watcher.delta(doneDelta("J-5"));

        assert.deepEqual(summary(notices), ["J-5 done"]);
    });

    it("stops tracking a job at its job_done delta", async () => {
        const job = makeJob("J-6", "in_progress", T1);
        const { invoke, gets } = fakeWorld([job]);
        const watcher = createNoticeWatcher(invoke);
        await watcher.start();
        complete(job, T2);
        await watcher.delta(doneDelta("J-6"));

        assert.deepEqual(await watcher.delta(doneDelta("J-6")), []);
        assert.deepEqual(gets(), ["J-6"]);
    });
});

describe("createNoticeWatcher start", () => {
    it("follows the cursor of each open status and gives each tracked job its updatedAt as baseline", async () => {
        const secondPage = makeJob("J-1", "in_progress", T1);
        block(secondPage, T2, "asked before start");
        secondPage.history.push({ at: T3, field: "status", old: "blocked", new: "in_progress" });
        secondPage.status = "in_progress";
        secondPage.updatedAt = T3;
        const jobs = [makeJob("J-6", "in_progress", T1), makeJob("J-5", "in_progress", T1), secondPage];
        const world = fakeWorld(jobs);
        const watcher = createNoticeWatcher(world.invoke);

        await watcher.start();

        const lists = world.calls.filter((c) => c.name === "jobs.list");
        const cursors = (status: string | undefined) =>
            lists.filter((c) => c.input.status === status).map((c) => c.input.cursor);
        assert.deepEqual(cursors("blocked"), [undefined]);
        assert.deepEqual(cursors("in_progress"), [undefined, "2"]);
        assert.deepEqual(cursors("to_do"), [undefined]);
        complete(secondPage, T4);
        assert.deepEqual(summary(await watcher.delta(doneDelta("J-1"))), ["J-1 done"]);
    });

    it("reads the first page only of the read with no status", async () => {
        const jobs = [5, 4, 3, 2, 1].map((n) => makeJob(`J-${n}`, "done", T1));
        const world = fakeWorld(jobs);

        await createNoticeWatcher(world.invoke).start();

        const unfiltered = world.calls.filter((c) => c.name === "jobs.list" && c.input.status === undefined);
        assert.deepEqual(
            unfiltered.map((c) => c.input.cursor),
            [undefined],
        );
    });
});

describe("createNoticeWatcher catchUp", () => {
    it("returns the Done and the Blocked notice once each, and none already returned or marked shown", async () => {
        const finished = makeJob("J-1", "in_progress", T1);
        const asking = makeJob("J-2", "in_progress", T1);
        const shownAlready = makeJob("J-3", "in_progress", T1);
        const { invoke } = fakeWorld([shownAlready, asking, finished]);
        const watcher = createNoticeWatcher(invoke);
        await watcher.start();

        block(shownAlready, T2, "seen");
        const seen = await watcher.delta(statusDelta("J-3", "blocked"));
        complete(finished, T3);
        block(asking, T4, "Which month?");
        const caught = await watcher.catchUp();
        const again = await watcher.catchUp();

        assert.deepEqual(summary(seen), ["J-3 blocked"]);
        assert.deepEqual(summary(caught).sort(), ["J-1 done", "J-2 blocked"]);
        assert.deepEqual(again, []);
    });

    it("leaves out a notice the caller marked shown", async () => {
        const world = [makeJob("J-1", "done", T1)];
        const { invoke } = fakeWorld(world);
        const watcher = createNoticeWatcher(invoke);
        await watcher.start();
        const created = makeJob("J-2", "in_progress", T2);
        block(created, T3, "q");
        world.unshift(created);
        const [blocked] = noticesOfJob(created);
        assert.ok(blocked);

        watcher.markShown([blocked]);

        assert.deepEqual(await watcher.catchUp(), []);
    });

    it("finds a job created while no delta came, with no baseline, and tracks it", async () => {
        const known = makeJob("J-1", "done", T1);
        const found = makeJob("J-2", "in_progress", T2);
        const world = [found, known];
        const { invoke, gets } = fakeWorld(world);
        const watcher = createNoticeWatcher(invoke);
        await watcher.start();
        world.unshift(makeJob("J-3", "in_progress", T2));
        block(world[0] as FakeJob, T3, "new job asks");

        const notices = await watcher.catchUp();

        assert.deepEqual(summary(notices), ["J-3 blocked"]);
        assert.deepEqual(gets().sort(), ["J-2", "J-3"].sort());
    });

    it("calls jobs.get for no job that was Done before start when no job was created since", async () => {
        const doneBefore = makeJob("J-1", "in_progress", T1);
        complete(doneBefore, T2);
        const running = makeJob("J-2", "in_progress", T2);
        const { invoke, gets } = fakeWorld([running, doneBefore]);
        const watcher = createNoticeWatcher(invoke);
        await watcher.start();

        await watcher.catchUp();

        assert.deepEqual(gets(), ["J-2"]);
    });

    it("reads the next page until it meets a job it knows", async () => {
        const oldest = makeJob("J-1", "done", T1);
        const world = [oldest];
        const { invoke, gets } = fakeWorld(world);
        const watcher = createNoticeWatcher(invoke);
        await watcher.start();
        for (const number of ["J-2", "J-3", "J-4"]) world.unshift(makeJob(number, "in_progress", T5));

        await watcher.catchUp();

        assert.deepEqual(gets().sort(), ["J-2", "J-3", "J-4"]);
    });
});

describe("isFrontDeskOrigin", () => {
    it("is true for a request with frontDesk and a run whose onDemand has frontDesk, false for the rest (ac_3)", () => {
        assert.deepEqual(
            [
                DESK,
                DESK_RUN,
                { kind: "request", wayIn: "web" },
                MEMBER_RUN,
                FIRED_RUN,
                { kind: "follow_up", jobId: "J-1", conversationId: "c-1" },
            ].map(isFrontDeskOrigin),
            [true, true, false, false, false, false],
        );
    });
});

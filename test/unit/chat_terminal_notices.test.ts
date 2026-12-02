/**
 * The front desk notices of `bob chat` after its instance feed ends `lagging` (S-005 REQ-015, AC-015.4): once it has
 * subscribed again it shows the notices it missed, once each, and none it showed before.
 */
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { runTerminalChat } from "../../src/cli/chat_terminal.ts";
import type { CommandIo } from "../../src/cli/command_line.ts";
import type { Client } from "../../src/client/client.ts";
import { scaled } from "../support/time_scale.ts";

const DESK_ID = "desk-1";
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const isoAt = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const ANSWER = { text: "It is attached.", files: [] };

type DeskJob = {
    number: string;
    status: string;
    updatedAt: string;
    history: { at: string; field: string; old: string | null; new: string }[];
    resolution?: { kind: string; justification: string };
    answer?: { text: string; files: { path: string; size: number }[] };
};

function job(number: string, minutes: number, status: string): DeskJob {
    const at = isoAt(minutes);
    return { number, status, updatedAt: at, history: [{ at, field: "status", old: "to_do", new: status }] };
}

const openStdins: PassThrough[] = [];
afterEach(() => {
    for (const stdin of openStdins.splice(0)) stdin.end();
});

/** A chat whose instance feed the test controls: it ends `lagging` on demand and subscribes again on demand. */
function chatWithLaggingFeed(jobs: DeskJob[]) {
    // The watcher's start ends with the unfiltered `jobs.list` that finds the newest job.
    let hasListedNewest = false;
    const subscriptions: { push(item: unknown): void; end(): void }[] = [];
    const client: Client = {
        subscribeConversations: () => {
            throw new Error("this test never subscribes to several conversations");
        },
        async invoke(name, input) {
            if (name === "desk.get") return { conversationId: DESK_ID };
            if (name === "jobs.list") {
                const { status } = input as { status?: string };
                if (status === undefined) hasListedNewest = true;
                const listed = jobs.filter((one) => status === undefined || one.status === status);
                return { jobs: listed.map(({ number, updatedAt }) => ({ number, updatedAt })).reverse() };
            }
            if (name === "jobs.get")
                return structuredClone(jobs.find((one) => one.number === (input as { job: string }).job));
            return { entries: [] };
        },
        subscribe: async function* (scope) {
            if (scope.scope === "conversation") {
                yield { snapshot: { entries: [], live: {} } };
                await new Promise<never>(() => {});
            }
            const queue: unknown[] = [];
            let isEnded = false;
            let wake = () => {};
            subscriptions.push({
                push(item) {
                    queue.push(item);
                    wake();
                },
                end() {
                    isEnded = true;
                    wake();
                },
            });
            for (;;) {
                while (queue.length > 0) yield queue.shift() as never;
                if (isEnded) return { end: "lagging" };
                await new Promise<void>((resolve) => {
                    wake = resolve;
                });
            }
        },
    };
    const io: CommandIo = {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: new PassThrough(),
        env: {},
        cwd: "/",
        homeDir: "/",
        isStdoutTerminal: true,
        isStdinTerminal: true,
    };
    Object.assign(io.stdout, { columns: 80, rows: 10 });
    let screen = "";
    io.stdout.on("data", (chunk) => {
        screen += chunk;
    });
    openStdins.push(io.stdin as PassThrough);
    const finished = runTerminalChat(() => client, io, { reset: false, json: false });
    return {
        screen: () => screen,
        /** The feed of the first subscription, which is the one the test ends. */
        first: () => subscriptions[0],
        second: () => subscriptions[1],
        async subscribed(count: number) {
            const deadline = Date.now() + scaled(5000);
            while (subscriptions.length < count) {
                assert.ok(Date.now() < deadline, `timed out waiting for subscription ${count}`);
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
        },
        /** Sends the first instance snapshot and waits until the watcher it starts has listed the jobs. */
        async startWatcher() {
            // Reading the history lists jobs too, before any snapshot: only a list after the snapshot counts.
            hasListedNewest = false;
            subscriptions[0]?.push({ snapshot: { jobs: [] } });
            const deadline = Date.now() + scaled(5000);
            while (!hasListedNewest) {
                assert.ok(Date.now() < deadline, "timed out waiting for the watcher to list the newest job");
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
        },
        async see(text: string) {
            const deadline = Date.now() + scaled(5000);
            while (!screen.includes(text)) {
                assert.ok(Date.now() < deadline, `timed out waiting for ${JSON.stringify(text)} in ${screen}`);
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
        },
        async leave() {
            (io.stdin as PassThrough).end();
            assert.equal(await finished, 0);
        },
    };
}

const occurrences = (text: string, part: string) => text.split(part).length - 1;

describe("runTerminalChat when the instance feed ends lagging", () => {
    it("shows_the_missed_done_and_blocked_notices_once_each_and_none_it_showed_before", async () => {
        const jobs = [job("C-1", 1, "in_progress"), job("C-2", 2, "in_progress"), job("C-3", 3, "in_progress")];
        const chat = chatWithLaggingFeed(jobs);
        await chat.subscribed(1);
        await chat.startWatcher();
        // A notice shown before the feed ends.
        const [one, two, three] = jobs as [DeskJob, DeskJob, DeskJob];
        const blockedAt = isoAt(10);
        one.status = "blocked";
        one.updatedAt = blockedAt;
        one.history.push(
            { at: blockedAt, field: "status", old: "in_progress", new: "blocked" },
            { at: blockedAt, field: "blockedReason", old: null, new: "need the key" },
        );
        chat.first()?.push({
            seq: 1,
            delta: { type: "job_status_changed", number: "C-1", old: "in_progress", new: "blocked" },
        });
        await chat.see("C-1 blocked: need the key");

        chat.first()?.end();
        // While the feed is down: C-2 completes with an answer and C-3 is blocked.
        const doneAt = isoAt(20);
        two.status = "done";
        two.updatedAt = doneAt;
        two.history.push({ at: doneAt, field: "status", old: "in_progress", new: "done" });
        two.resolution = { kind: "completed", justification: "j" };
        two.answer = ANSWER;
        const secondBlockAt = isoAt(21);
        three.status = "blocked";
        three.updatedAt = secondBlockAt;
        three.history.push(
            { at: secondBlockAt, field: "status", old: "in_progress", new: "blocked" },
            { at: secondBlockAt, field: "blockedReason", old: null, new: "need a decision" },
        );
        await chat.subscribed(2);
        chat.second()?.push({ snapshot: { jobs: [] } });
        await chat.see("C-3 blocked: need a decision");
        await chat.see("Answer: It is attached.");
        const shown = chat.screen();
        await chat.leave();

        assert.ok(shown.includes("C-2 completed"), `the Done notice in ${shown}`);
        assert.equal(occurrences(shown, "C-2 completed"), 1);
        assert.equal(occurrences(shown, "Answer: It is attached."), 1);
        assert.equal(occurrences(shown, "C-3 blocked: need a decision"), 1);
        assert.equal(occurrences(shown, "C-1 blocked: need the key"), 1);
    });
});

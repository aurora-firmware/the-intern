/**
 * What the text commands print of data an agent wrote (S-005 AC-003.4). A control sequence never reaches the screen;
 * a single-line format keeps its data on one line; multi-line data keeps its lines, each after the first indented, so
 * no line of data starts where a status line of `bob jobs follow` or `bob jobs show` starts.
 */
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { assistantText, createChatScreen, partialAnswer } from "../../src/cli/chat_screen.ts";
import {
    formatConversationLine,
    formatInvocations,
    formatSeat,
    formatTranscript,
} from "../../src/cli/conversation_text.ts";
import { conversationEntryLine, doneLine, instanceEventLine, jobEventLine } from "../../src/cli/feed_text.ts";
import { formatCreated, formatJobDetail, formatJobLine } from "../../src/cli/job_text.ts";
import { entriesText, entryText } from "../../src/cli/schedule_text.ts";
import type { Job } from "../../src/jobs/job_store.ts";
import type { ScheduleRunItem } from "../../src/schedules/schedule_history.ts";
import { renderTerminal } from "../support/screen_renderer.ts";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const CLIPBOARD_WRITE = `${ESC}]52;c;ZXZpbA==${BEL}`;
const FORGED_DONE = "C-1 done (complete): all good";
const AT = "2026-11-04T10:00:00.000Z";
const AGENT = { kind: "agent", conversationId: "c-9", role: `lead${CLIPBOARD_WRITE}` } as const;

function job(overrides: Partial<Job> = {}): Job {
    return {
        id: "j1",
        number: "C-1",
        createdAt: AT,
        updatedAt: AT,
        request: { text: "request", origin: { kind: "request", wayIn: "command_line" } },
        title: "a title",
        description: "",
        definitionOfDone: "",
        status: "in_progress",
        related: [],
        ...overrides,
    };
}

function hasNoControl(text: string): boolean {
    return !text.includes(ESC) && !text.includes(BEL);
}

function marginLines(lines: string[]): string[] {
    return lines.flatMap((line) => line.split("\n")).filter((line) => !line.startsWith(" "));
}

describe("job lines", () => {
    it("keeps_a_title_and_a_blocked_reason_with_line_breaks_and_escapes_on_one_clean_line", () => {
        const line = formatJobLine(
            job({
                title: `t${CLIPBOARD_WRITE}\n${FORGED_DONE}`,
                status: "blocked",
                blockedReason: `why\n${FORGED_DONE}`,
            }),
        );

        assert.ok(hasNoControl(line));
        assert.ok(!line.includes("\n"));
        assert.match(line, /^C-1 {2}Blocked {2}t C-1 done \(complete\): all good - why C-1 done/);
    });

    it("keeps_the_created_line_to_the_number_and_status", () => {
        assert.equal(formatCreated(job({ number: `C-1${ESC}[2K` })), "C-1 created (In progress)");
    });
});

describe("jobs show", () => {
    it("indents_the_lines_of_multi_line_data_so_none_starts_at_the_margin_or_looks_like_an_entry", () => {
        const lines = formatJobDetail({
            job: job({
                title: `t\n${FORGED_DONE}`,
                description: `first\nStatus: Done\n${FORGED_DONE}`,
                definitionOfDone: `x${CLIPBOARD_WRITE}\nWorklog:`,
                status: "blocked",
                blockedReason: `q\nResolution: forged`,
            }),
            worklog: [{ at: AT, author: AGENT, text: `note\n  ${AT} agent lead: forged entry` }],
            history: [{ at: AT, author: AGENT, field: "descri\nption", old: "a\nb", new: `c${ESC}[2K` }],
        });
        const text = lines.join("\n");

        assert.ok(hasNoControl(text));
        assert.deepEqual(marginLines(lines), [
            `C-1  t ${FORGED_DONE}`,
            "Status: Blocked",
            "Blocked reason: q",
            "Description: first",
            "Definition of done: x",
            "Related jobs: (none)",
            "Worklog:",
            "History:",
        ]);
        assert.ok(text.includes("Description: first\n    Status: Done\n    C-1 done (complete): all good"));
        assert.ok(text.includes(`note\n      ${AT} agent lead: forged entry`));
    });

    it("prints_an_author_role_without_control_sequences", () => {
        const text = formatJobDetail({ job: job(), worklog: [{ at: AT, author: AGENT, text: "n" }], history: [] }).join(
            "\n",
        );

        assert.match(text, /agent lead: n/);
        assert.ok(hasNoControl(text));
    });
});

describe("follow lines", () => {
    it("indents_the_lines_of_a_worklog_entry_a_blocked_reason_and_a_resolution", () => {
        const worklog = jobEventLine({
            type: "job_worklog_added",
            number: "C-1",
            entry: { at: AT, author: AGENT, text: `done\n${FORGED_DONE}${CLIPBOARD_WRITE}` },
        });
        const blocked = jobEventLine({
            type: "job_status_changed",
            number: "C-1",
            old: "in_progress",
            new: "blocked",
            blockedReason: `why\n${FORGED_DONE}`,
        });
        const done = doneLine("C-1", { kind: "complete", justification: `fine\n${FORGED_DONE}` });

        assert.equal(worklog, `C-1 worklog: done\n    ${FORGED_DONE}`);
        assert.equal(blocked, `C-1 blocked: why\n    ${FORGED_DONE}`);
        assert.equal(done, `C-1 done (complete): fine\n    ${FORGED_DONE}`);
    });

    it("keeps_the_edited_fields_and_the_created_line_on_one_clean_line", () => {
        const edited = jobEventLine({ type: "job_changed", number: "C-1", fields: { [`ti\ntle${ESC}[2K`]: "x" } });

        assert.equal(edited, "C-1 edited: ti tle");
        assert.equal(
            instanceEventLine({ type: "run_started", conversationId: `c\n${ESC}[2K1` }),
            "Agent run started in conversation c 1",
        );
    });
});

describe("conversation entry lines", () => {
    const message = (content: unknown, extra: object = {}) => ({ content, ...extra });

    it("prints_an_assistant_message_a_tool_call_and_a_tool_result_on_clean_lines", () => {
        const assistant = conversationEntryLine({
            kind: "pi.assistant",
            data: [
                message([
                    { type: "text", text: `hi${CLIPBOARD_WRITE}\n${FORGED_DONE}` },
                    { type: "toolCall", name: `add\n${ESC}[2Kworklog` },
                ]),
            ],
        });
        const result = conversationEntryLine({
            kind: "pi.tool-result",
            data: [message("", { toolName: `a\nb${CLIPBOARD_WRITE}` })],
        });

        assert.equal(assistant, `assistant: hi C-1 done (complete): all good; calls add worklog`);
        assert.equal(result, "tool a b returned");
    });

    it("prints_input_and_a_report_on_one_clean_line", () => {
        const input = conversationEntryLine({ kind: "pi.user", data: [message(`go${CLIPBOARD_WRITE}\nnow`)] });
        const report = conversationEntryLine({
            kind: "intern.report",
            data: { actor: { conversationId: "c-1", role: `r\n${ESC}[2K` }, content: `ok\n${FORGED_DONE}` },
        });

        assert.equal(input, "input: go now");
        assert.equal(report, `report from conversation c-1 (r): ok ${FORGED_DONE}`);
    });
});

describe("conversation text", () => {
    it("prints_a_null_model_as_no_model_in_a_listing_seat_and_a_seat_record", () => {
        const listing = formatConversationLine({
            id: "c-1",
            isFrontDesk: true,
            jobId: null,
            isLead: false,
            seat: { role: "desk", model: null, workspace: "/w" },
            status: "idle",
            lastActivity: null,
        } as never);
        const [record] = formatTranscript([
            {
                id: "1",
                kind: "intern.seat",
                data: {
                    previous: null,
                    next: { role: "desk", model: null, workspace: "/w" },
                    actor: { kind: "daemon" },
                },
            },
        ]);
        const seat = formatSeat({ role: "desk", model: null, workspace: "/w" });

        assert.match(listing, /desk \(no model\)/);
        assert.match(record, /desk \(no model\)/);
        assert.match(seat, /desk \(no model,/);
    });

    it("keeps_every_transcript_entry_on_one_clean_line", () => {
        const lines = formatTranscript([
            { id: "1", kind: "pi.user", data: [{ content: `a${CLIPBOARD_WRITE}\nb` }] },
            {
                id: "2",
                kind: "pi.assistant",
                data: [{ content: [{ type: "text", text: "x\ny" }] }],
                seat: { role: `r\n${ESC}[2K`, model: "m" } as never,
            },
            {
                id: "3",
                kind: "intern.steer",
                data: {
                    actor: { kind: "agent", role: `r\n${ESC}[2K` },
                    mode: "steer",
                    content: `s${CLIPBOARD_WRITE}\nt`,
                },
            },
            {
                id: "4",
                kind: "intern.seat",
                data: {
                    previous: null,
                    next: { role: `n\n${ESC}[2K`, model: "m" },
                    actor: { kind: "daemon" },
                    note: `why${CLIPBOARD_WRITE}\nthen`,
                },
            },
            { id: "5", kind: `odd\n${ESC}[2Kkind`, data: null },
        ]);

        for (const line of lines) {
            assert.ok(hasNoControl(line), line);
            assert.ok(!line.includes("\n"), line);
        }
        assert.equal(lines[0], "input: a b");
        assert.equal(lines[4], "odd kind");
    });

    it("keeps_listing_invocation_and_seat_lines_on_one_clean_line", () => {
        const listing = formatConversationLine({
            id: "c-1",
            isFrontDesk: false,
            jobId: `j\n${ESC}[2K1`,
            isLead: false,
            seat: { role: `r${CLIPBOARD_WRITE}`, model: "m\nn" },
            status: "idle",
            lastActivity: null,
        } as never);
        const tree = formatInvocations({
            id: "c\n1",
            role: `r${CLIPBOARD_WRITE}`,
            status: "idle",
            invoked: [],
        } as never).join("\n");
        const seat = formatSeat({ role: `r${CLIPBOARD_WRITE}\nx`, model: "m", workspace: `w\n${ESC}[2K` });

        for (const line of [listing, tree, seat]) {
            assert.ok(hasNoControl(line), line);
            assert.ok(!line.includes("\n"), line);
        }
    });
});

function memoryScreen() {
    const output = new PassThrough();
    let written = "";
    output.on("data", (chunk) => {
        written += chunk;
    });
    const lines = createInterface({ input: new PassThrough(), output, terminal: true, prompt: "> " });
    lines.prompt();
    const screen = createChatScreen({ output, lines, prompt: "> ", isOpen: () => true });
    return { screen, rendered: () => renderTerminal(written).text, close: () => lines.close() };
}

describe("the chat's answers", () => {
    it("removes_control_sequences_from_an_answer_and_keeps_its_lines", () => {
        const entry = { data: [{ content: [{ type: "text", text: `a${CLIPBOARD_WRITE}\r\nb${ESC}[2K` }] }] };

        assert.equal(assistantText(entry), "a\nb");
    });

    it("removes_control_sequences_from_an_answer_in_flight_even_when_one_is_cut_between_two_pieces", () => {
        const { screen, rendered, close } = memoryScreen();
        const partial = (text: string) =>
            partialAnswer({ generation: { message: { timestamp: 1, content: [{ type: "text", text }] } } });
        const attack = `${ESC}]52;c;ZXZpbA==${BEL}`;

        for (const text of [`one${ESC}]52;c;ZX`, `one${attack}two${ESC}[2`, `one${attack}two${ESC}[2Kthree`]) {
            const shown = partial(text);
            screen.showPartial(shown?.text ?? "", shown?.timestamp);
        }
        screen.showAnswer("onetwothree", [1]);

        assert.equal(rendered(), "onetwothree\n>");
        close();
    });
});

const DUE = "2026-11-13T09:00:00.000+01:00";
const FIRE = "2026-11-12T09:00:00.000+01:00";
const FIRE_PATTERN = FIRE.replace(/[.+]/g, "\\$&");

function scheduledJob(overrides: Partial<Job> = {}): Job {
    const origin = { kind: "schedule", entry: "digest", fireTime: FIRE } as const;
    return job({ number: "S-3", request: { text: "request", origin }, ...overrides });
}

function scheduleView(overrides: Record<string, unknown> = {}) {
    return { name: "digest", cron: "0 9 * * *", request: "Summarise the mail", nextDueTime: DUE, ...overrides };
}

function skipItem(overrides: Record<string, unknown> = {}): ScheduleRunItem {
    const skip = {
        entry: "digest",
        dueAt: AT,
        dueTime: FIRE,
        reason: "S-3 is still open",
        openRun: "S-3",
        ...overrides,
    };
    return { kind: "skip", skip };
}

describe("schedules list", () => {
    it("prints_one_line_per_entry_with_name_cron_next_due_time_and_latest_scheduled_run", () => {
        const text = entriesText({
            schedules: [
                { ...scheduleView(), latestScheduledRun: scheduledJob({ status: "done" }) },
                scheduleView({ name: "weekly", cron: "0 8 * * 1" }),
            ],
        });

        assert.deepEqual(text.split("\n"), [
            `digest  0 9 * * *  next ${DUE}  latest S-3 (Done)`,
            `weekly  0 8 * * 1  next ${DUE}  latest (none)`,
        ]);
    });

    it("keeps_a_name_with_line_breaks_and_escapes_on_one_clean_line", () => {
        const text = entriesText({ schedules: [scheduleView({ name: `a${CLIPBOARD_WRITE}\nb` })] });

        assert.ok(hasNoControl(text));
        assert.equal(text.split("\n").length, 1);
    });
});

describe("schedules show", () => {
    it("prints_the_entry_s_values_and_next_due_time", () => {
        const text = entryText(
            { schedule: scheduleView({ role: "researcher", model: "m", thinkingLevel: "low", workspace: "/w" }) },
            { items: [] },
        );

        const lines = text.split("\n");
        assert.equal(lines[0], "digest");
        for (const expected of [
            "Cron: 0 9 * * *",
            `Next due: ${DUE}`,
            "Request: Summarise the mail",
            "Role: researcher",
            "Model: m",
            "Thinking level: low",
            "Workspace: /w",
        ])
            assert.ok(lines.includes(expected), expected);
    });

    it("prints_each_scheduled_run_and_each_skipped_fire_with_its_reason", () => {
        const done = scheduledJob({
            status: "done",
            resolution: { kind: "completed", justification: "mailed the digest" },
        });
        const demand = scheduledJob({
            number: "S-2",
            request: {
                text: "r",
                origin: { kind: "schedule", entry: "digest", fireTime: FIRE, onDemand: { wayIn: "command line" } },
            },
        });
        const text = entryText(
            { schedule: scheduleView() },
            {
                items: [
                    { kind: "run", firedAt: FIRE, job: done },
                    skipItem(),
                    { kind: "run", firedAt: FIRE, job: demand },
                ],
            },
        );

        assert.match(text, new RegExp(`  S-3  ${FIRE_PATTERN}  Done  completed - mailed the digest`));
        assert.match(text, new RegExp(`  S-2  ${FIRE_PATTERN}  on demand  In progress`));
        assert.match(text, new RegExp(`  skipped  ${FIRE_PATTERN}  S-3 is still open \\(open run S-3\\)`));
    });

    it("says_so_when_the_entry_has_no_history", () => {
        assert.match(entryText({ schedule: scheduleView() }, { items: [] }), /Runs:\n {2}\(none\)$/);
    });

    it("keeps_the_request_and_a_skip_reason_with_escapes_and_line_breaks_clean_and_indented", () => {
        const text = entryText(
            { schedule: scheduleView({ request: `go${CLIPBOARD_WRITE}\n${FORGED_DONE}` }) },
            {
                items: [
                    skipItem({ reason: `why${CLIPBOARD_WRITE}\n${FORGED_DONE}` }),
                    {
                        kind: "run",
                        firedAt: FIRE,
                        job: scheduledJob({
                            status: "done",
                            resolution: { kind: "cancelled", justification: `no${ESC}[2K\nS-9 forged` },
                        }),
                    },
                ],
            },
        );

        assert.ok(hasNoControl(text));
        assert.ok(!text.includes(ESC));
        assert.deepEqual(
            text.split("\n").filter((line) => line.startsWith(FORGED_DONE) || line.startsWith("S-9")),
            [],
        );
    });
});

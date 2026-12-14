/**
 * The lead's duty in its system prompt (S-004 REQ-008, AC-008.9; S-008 REQ-007): the text of the job-lifecycle
 * instructions' `lead.md` is the `intern-lead-duty` section of every lead's system prompt, read before each model
 * request, and is left out of the prompt of a conversation that isn't a job's lead.
 */
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { start as startCompactionRig } from "../support/compaction_rig.ts";
import { type SkillsRig, startSkillsRig } from "../support/skills_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const WAIT_MS = scaled(20_000);
const SHIPPED_LEAD = join(import.meta.dirname, "../../src/shipped/instructions/job-lifecycle/lead.md");
const leadFileOf = (rig: SkillsRig): string => join(rig.dirs.dataDir, "instructions", "job-lifecycle", "lead.md");

async function startJob(rig: SkillsRig, text: string): Promise<string> {
    const job = (await rig.invoke("jobs.create", { text, role: "bob" })) as { leadConversation: string };
    await waitForRequests(rig, job.leadConversation, 1);
    return job.leadConversation;
}

async function waitForRequests(rig: SkillsRig, conversationId: string, count: number): Promise<void> {
    await until(
        `${count} model request(s) of ${conversationId}`,
        async () => (await rig.systemPrompts(conversationId)).length >= count,
        { timeoutMs: WAIT_MS },
    );
}

async function say(rig: SkillsRig, conversationId: string, content: string): Promise<string> {
    const before = (await rig.systemPrompts(conversationId)).length;
    await rig.invoke("conversations.submit", { conversationId, content, requestId: `request-${content}` });
    await waitForRequests(rig, conversationId, before + 1);
    return (await rig.systemPrompts(conversationId)).at(-1) as string;
}

describe("the lead's system prompt holds lead.md", () => {
    it("holds the shipped lead.md text, after the role's section, for a lead of any role (AC-008.9, AC-1)", async () => {
        const rig = await startSkillsRig();
        const shipped = (await readFile(SHIPPED_LEAD, "utf8")).trim();
        const lead = await startJob(rig, "first job");

        const [prompt] = await rig.systemPrompts(lead);

        assert.ok(prompt?.includes(shipped), "the lead's prompt holds the shipped lead.md");
        assert.ok(
            (prompt as string).indexOf("<intern-role>") < (prompt as string).indexOf("<intern-lead-duty>"),
            "the lead duty follows the role's section",
        );
    });

    it("holds a hand edit of lead.md in the lead's next request, without a seat change (AC-2)", async () => {
        const rig = await startSkillsRig();
        const lead = await startJob(rig, "edited job");

        await writeFile(leadFileOf(rig), "EDITED LEAD TEXT\n");
        const next = await say(rig, lead, "again");

        assert.ok(next.includes("EDITED LEAD TEXT"));
        assert.ok(!(await rig.systemPrompts(lead))[0]?.includes("EDITED LEAD TEXT"));
    });

    it("leaves the section out and runs the lead when lead.md is missing or empty (AC-3)", async () => {
        const rig = await startSkillsRig();
        const shipped = (await readFile(SHIPPED_LEAD, "utf8")).trim();

        await rm(leadFileOf(rig));
        const missing = await startJob(rig, "missing job");
        await writeFile(leadFileOf(rig), "  \n");
        const empty = await startJob(rig, "empty job");

        for (const lead of [missing, empty]) {
            const [prompt] = await rig.systemPrompts(lead);
            assert.ok(!prompt?.includes("<intern-lead-duty>"));
            assert.ok(!prompt?.includes(shipped));
            assert.ok(prompt?.includes("<intern-role>"), "the lead ran with the rest of its prompt");
        }
    });

    it("leaves the section out of a conversation that is not a job's lead (AC-4)", async () => {
        const rig = await startSkillsRig();
        const { conversationId } = (await rig.invoke("desk.get")) as { conversationId: string };

        const prompt = await say(rig, conversationId, "hello");

        assert.ok(prompt.includes("<intern-role>"));
        assert.ok(!prompt.includes("<intern-lead-duty>"));
    });

    it("holds the lead.md text in a request after a compaction as in the first (AC-1)", async () => {
        const ref: { releaseSummary?: () => void } = {};
        const step = { name: "update_job", args: { definitionOfDone: "the work is stopped" } };
        const rig = await startCompactionRig([step, step, { ...step, before: async () => ref.releaseSummary?.() }]);
        ref.releaseSummary = rig.releaseSummary;
        const shipped = (await readFile(SHIPPED_LEAD, "utf8")).trim();
        const job = await rig.createJob();

        await until(
            "a model request after the compaction was placed",
            async () => {
                const kinds = await rig.kinds(job.leadConversation);
                const placedAt = kinds.indexOf("pi.compaction");
                return placedAt >= 0 && kinds.slice(placedAt).includes("pi.assistant");
            },
            { timeoutMs: WAIT_MS },
        );

        const last = rig.requestPrompts.at(-1);
        assert.ok(rig.requestPrompts.length >= 4, "the lead made a request after the three steps");
        assert.ok(rig.requestPrompts[0]?.includes(shipped), "the first request holds lead.md");
        assert.ok(last?.includes(shipped), "the request after the compaction holds lead.md");
    });
});

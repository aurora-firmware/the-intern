/**
 * The account section of a triage lead's system prompt and its place among the instruction files (S-009 REQ-026:
 * AC-026.2; S-008 REQ-009: AC-009.2), on the fake model, reading the prompt sections in force for each model request.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { scaled } from "../support/time_scale.ts";
import {
    call,
    commandReply,
    type ModelRequest,
    startTriageWorld,
    type TriageWorld,
    type WorldAccount,
    type WorldJob,
} from "../support/triage_world.ts";

const TEST_TIMEOUT_MS = scaled(90_000);
const CATEGORIES_TOML = [
    "[[mail_account.categories]]",
    'name = "Orders"',
    'description = "A customer orders goods."',
    'action = "hand_off"',
    "[[mail_account.categories]]",
    'name = "Circulars"',
    'description = "Mail sent to many."',
    'action = "discard"',
    "",
].join("\n");
const INTERN: WorldAccount = { name: "intern", address: "intern@example.com", toml: CATEGORIES_TOML };
const SECTION_HEADING = "# This mail account";
const TRIAGE_OPENING = "You are `triage`. You lead a triage job.";
const commandLine = { actor: { kind: "team_member", wayIn: "command line" } } as const;

type Listed = { files: { kind: string; path: string }[] };

const start = async (): Promise<TriageWorld> => {
    const world = await startTriageWorld({ accounts: [INTERN], reply: commandReply });
    await world.invoke("mail.accounts.change", { name: "intern", instructions: "Orders above 500 euros go to Ana.\n" });
    return world;
};

/** The model requests whose newest user message holds the marker, oldest first. */
const requestsFor = (world: TriageWorld, marker: string): ModelRequest[] =>
    world.requests.filter((request) =>
        request.transcript.findLast((message) => message.role === "user")?.text.includes(marker),
    );

const waitForRequest = (world: TriageWorld, marker: string, count = 1): Promise<ModelRequest> =>
    world.until(`model request ${count} after "${marker}"`, () => requestsFor(world, marker)[count - 1]);

async function triageLead(world: TriageWorld, subject: string): Promise<WorldJob & { leadConversation: string }> {
    world.deliver("intern", { subject });
    await waitForRequest(world, `Subject: ${subject}`);
    const [job] = await world.waitForJobs(1, (candidate) => candidate.leadConversation !== undefined);
    assert.ok(job?.leadConversation);
    return job as WorldJob & { leadConversation: string };
}

describe("the triage lead's prompt (S-009 AC-026.2)", () => {
    it("holds the account's section for the triage role, the edited text with no restart, and none for another role", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await start();
        await world.invoke("roles.create", { name: "helper", instructions: "You help.", tools: ["read"], skills: [] });

        const lead = await triageLead(world, "An order");
        const first = (await waitForRequest(world, "Subject: An order")).sections;
        await writeFile(
            join(world.env.dataDir, "instructions", "accounts", "intern.md"),
            "Orders above 900 euros go to Bo.\n",
        );
        await world.submit(lead.leadConversation, "look again");
        const second = (await waitForRequest(world, "look again")).sections;
        await world.submit(
            lead.leadConversation,
            `pass it on\n${call("handoff", { role: "helper", contextMode: "full" })}`,
        );
        const asHelper = (await waitForRequest(world, "pass it on", 2)).sections;
        await world.invoke(
            "conversations.seat",
            { conversationId: lead.leadConversation, role: "triage" },
            commandLine,
        );
        await world.submit(lead.leadConversation, "back to triage");
        const seatedAgain = (await waitForRequest(world, "back to triage")).sections;

        const [roleKey, accountKey, dutyKey] = ["intern-role", "intern-mail-account", "intern-lead-duty"];
        const section = first.get(accountKey) ?? "";
        const keys = [...first.keys()];
        assert.ok(section.includes(SECTION_HEADING), "the first request holds the account's section");
        assert.ok(first.get(roleKey)?.includes(TRIAGE_OPENING), "the first request holds the role's instructions");
        assert.equal(keys.indexOf(accountKey), keys.indexOf(roleKey) + 1, "the section follows the role's file");
        assert.equal(keys.indexOf(dutyKey), keys.indexOf(accountKey) + 1);
        assert.ok(section.includes("`intern`"));
        assert.ok(section.includes("Orders above 500 euros go to Ana."));
        assert.ok(section.includes("**Orders**: A customer orders goods."));
        assert.ok(section.includes("**Circulars**: Mail sent to many."));
        assert.ok(second.get(accountKey)?.includes("Orders above 900 euros go to Bo."));
        assert.equal(second.get(accountKey)?.includes("Orders above 500 euros go to Ana."), false);
        assert.ok(second.get(accountKey)?.includes("**Orders**: A customer orders goods."));
        assert.ok(asHelper.get(roleKey)?.includes("You help."), "the request after the handoff is helper's");
        assert.equal(asHelper.has(accountKey), false);
        assert.equal([...asHelper.values()].join("\n").includes(SECTION_HEADING), false);
        assert.ok(asHelper.has(dutyKey));
        assert.ok(seatedAgain.get(roleKey)?.includes(TRIAGE_OPENING));
        assert.equal(seatedAgain.get(accountKey), second.get(accountKey));
    });
});

describe("a triage lead's instruction files (S-008 AC-009.2)", () => {
    it("lists the account's file after the role's for the triage lead only, and not after a handoff", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await start();
        const lead = await triageLead(world, "An order");
        const bobJob = await world.invoke<WorldJob>("jobs.create", { text: "Renew it" }, commandLine);
        await waitForRequest(world, "Renew it");
        const bobLead = (await world.job(bobJob.id)).leadConversation as string;
        const list = async (input: Record<string, string>) =>
            (await world.invoke<Listed>("instructions.list", input)).files;
        const accountFile = join(world.env.dataDir, "instructions", "accounts", "intern.md");

        const forTriageLead = await list({ conversation: lead.leadConversation });
        const forRole = await list({ role: "triage" });
        const forBobLead = await list({ conversation: bobLead });
        await world.submit(lead.leadConversation, call("handoff", { role: "bob", contextMode: "full" }));
        const afterHandoff = await list({ conversation: lead.leadConversation });

        assert.deepEqual(
            forTriageLead.map((file) => file.kind),
            ["common", "role", "account", "job-lifecycle"],
        );
        assert.ok(forTriageLead[1]?.path.endsWith(join("roles", "triage.md")), forTriageLead[1]?.path);
        assert.equal(forTriageLead[2]?.path, accountFile);
        assert.ok(forTriageLead[3]?.path.endsWith("lead.md"), forTriageLead[3]?.path);
        for (const files of [forRole, forBobLead, afterHandoff]) {
            assert.deepEqual(
                files.filter((file) => file.kind === "account" || file.path === accountFile),
                [],
            );
        }
        assert.ok(afterHandoff.some((file) => file.path.endsWith(join("roles", "bob.md"))));
    });
});

/**
 * The request mark and the mail category of a triage job (S-009 REQ-008, REQ-028: AC-008.3, AC-028.3; S-004 REQ-013,
 * REQ-014: AC-013.5, AC-014.3): which lead may set the mark, what `set_category` records and refuses, and the mail
 * category filter of `jobs.list`, on the fake model against the fake mail server.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { scaled } from "../support/time_scale.ts";
import {
    call,
    commandReply,
    startTriageWorld,
    type TriageWorld,
    type WorldAccount,
    type WorldJob,
} from "../support/triage_world.ts";

const TEST_TIMEOUT_MS = scaled(90_000);
const INTERN: WorldAccount = { name: "intern", address: "intern@example.com" };
const SUPPORT: WorldAccount = { name: "support", address: "help@example.com", kind: "monitored" };
const OPS = "ops@example.com";
const ANA = "ana@example.com";
const OWNED_DEFAULTS = ["Spam and automatic mail", "For information", "Request", "Missing information"];
const commandLine = { actor: { kind: "team_member", wayIn: "command line" } } as const;

type Category = { name: string; description: string; action: string };
type Shown = WorldJob & {
    mailCategory?: string;
    requestMark?: string;
    history: { field: string; old: unknown; new: unknown; author: { kind: string; role?: string } }[];
};

const setCategory = (category: string | null): string => call("set_category", { category });
const mark = (marked: boolean): string => call("mark_request", { marked });
const shown = (world: TriageWorld, id: string): Promise<Shown> => world.invoke<Shown>("jobs.get", { job: id });
const subjectOf = (job: WorldJob): string =>
    /Subject: (.*)/.exec((job.request as { text: string }).text)?.[1]?.trim() ?? "";

/** Delivers one email and settles with its job once its lead got the results of the calls its text makes. */
async function triaged(
    world: TriageWorld,
    account: string,
    message: { from?: string; subject: string; calls: string[] },
): Promise<{ job: WorldJob; results: string[] }> {
    world.deliver(account, { from: message.from, subject: message.subject, text: message.calls.join("\n") });
    const results = await world.waitForResults(`Subject: ${message.subject}`, message.calls.length);
    const job = (await world.jobs()).find((candidate) => subjectOf(candidate) === message.subject);
    assert.ok(job, `a job for the email "${message.subject}"`);
    return { job, results };
}

describe("the request mark and the sender (S-009 AC-008.3)", () => {
    it("marks a trusted sender's and the notice address's job, refuses an untrusted sender's and a monitored job's, and clears each", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await startTriageWorld({
            accounts: [
                { ...INTERN, toml: `trusted = ["${ANA}"]\n` },
                { ...SUPPORT, toml: "triage = true\n" },
            ],
            notice: { to: OPS, from: "intern" },
            reply: commandReply,
        });
        const calls = [mark(true), mark(false)];

        const ana = await triaged(world, "intern", { from: ANA, subject: "from ana", calls });
        const bo = await triaged(world, "intern", { from: "bo@other.org", subject: "from bo", calls });
        const ops = await triaged(world, "intern", { from: OPS, subject: "from ops", calls });
        const monitored = await triaged(world, "support", { from: ANA, subject: "to support", calls });

        const marksOf = async (id: string) =>
            (await shown(world, id)).history.filter((entry) => entry.field === "requestMark").map((entry) => entry.new);
        for (const trusted of [ana, ops]) {
            assert.match(trusted.results[0] ?? "", /The request mark of E-\d+ is true\./);
            assert.match(trusted.results[1] ?? "", /The request mark of E-\d+ is false\./);
            assert.deepEqual(await marksOf(trusted.job.id), ["true", "false"]);
        }
        assert.match(bo.results[0] ?? "", /mark_request was refused: .*bo@other\.org.*trusted/);
        assert.match(monitored.results[0] ?? "", /mark_request was refused: .*monitored/);
        for (const refused of [bo, monitored]) {
            assert.doesNotMatch(refused.results[1] ?? "", /refused/);
            assert.deepEqual(await marksOf(refused.job.id), []);
            assert.notEqual((await shown(world, refused.job.id)).requestMark, "true");
        }
    });
});

describe("recording the mail category (S-009 AC-028.3, S-004 AC-013.5)", () => {
    it("records a name of the set, refuses another name, a command-line job and an invoked agent, and keeps the name after a rename", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await startTriageWorld({ accounts: [INTERN], reply: commandReply });
        // A team role with no `mail` among its tools: the job tools reach a lead of any role.
        await world.invoke("roles.create", { name: "sorter", instructions: "You sort.", tools: ["read"], skills: [] });
        await world.invoke("mail.accounts.change", { name: "intern", triage_role: "sorter" });
        const subscription = world.context().instanceFeed.subscribe();
        const deltas: { type: string; number?: string; fields?: Record<string, unknown> }[] = [];
        const reading = (async () => {
            for (;;) {
                const result = await subscription.next();
                if (!("delta" in result)) return;
                deltas.push(result.delta as (typeof deltas)[number]);
            }
        })();

        const email = await triaged(world, "intern", {
            subject: "an order",
            calls: [setCategory("Request"), setCategory("Invoices"), setCategory(null), setCategory("For information")],
        });
        const commandLineJob = await world.invoke<WorldJob>(
            "jobs.create",
            { text: `Renew it\n${setCategory("Request")}` },
            commandLine,
        );
        const [inCommandLineJob] = await world.waitForResults("Renew it", 1);
        const invoked = await world.seatInvoked(email.job.id);
        const [fromInvoked] = await world.submit(invoked, setCategory("Request"));

        const [request, invoices, cleared, information] = email.results;
        assert.doesNotMatch(request ?? "", /refused/);
        assert.match(invoices ?? "", /set_category was refused/);
        for (const name of OWNED_DEFAULTS) assert.ok(invoices?.includes(name), `${name}: ${invoices}`);
        assert.doesNotMatch(cleared ?? "", /refused/);
        assert.doesNotMatch(information ?? "", /refused/);
        assert.match(inCommandLineJob ?? "", /set_category was refused: the job did not come by email/);
        assert.match(fromInvoked ?? "", /set_category was refused: .*lead/);

        const job = await shown(world, email.job.id);
        assert.equal(job.mailCategory, "For information");
        assert.match(job.number, /^E-/);
        const changes = job.history.filter((entry) => entry.field === "mailCategory");
        assert.deepEqual(
            changes.map((entry) => [entry.old, entry.new, entry.author.kind, entry.author.role]),
            [
                [null, "Request", "agent", "sorter"],
                ["Request", null, "agent", "sorter"],
                [null, "For information", "agent", "sorter"],
            ],
        );
        const other = await shown(world, commandLineJob.id);
        assert.equal("mailCategory" in other, false);
        assert.deepEqual(
            other.history.filter((entry) => entry.field === "mailCategory"),
            [],
        );
        const categoryDeltas = () =>
            deltas.filter((delta) => delta.type === "job_changed" && "mailCategory" in (delta.fields ?? {}));
        await world.until("the third delta of the category", () => (categoryDeltas().length >= 3 ? true : undefined));
        assert.deepEqual(
            categoryDeltas().map((delta) => [delta.number, delta.fields]),
            [
                [job.number, { mailCategory: "Request" }],
                [job.number, { mailCategory: null }],
                [job.number, { mailCategory: "For information" }],
            ],
        );

        const { account } = await world.invoke<{ account: { categories: Category[] } }>("mail.accounts.get", {
            name: "intern",
        });
        const renamed = account.categories.map((category) =>
            category.name === "For information" ? { ...category, name: "FYI" } : category,
        );
        await world.invoke("mail.accounts.change", { name: "intern", categories: renamed });

        assert.equal((await shown(world, email.job.id)).mailCategory, "For information");
        subscription.close();
        await reading;
    });
});

describe("filtering jobs by mail category (S-004 AC-014.3)", () => {
    it("lists the jobs of a category newest first, narrows them by mail account, and matches the name exactly", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const request =
            '[[mail_account.categories]]\nname = "Request"\ndescription = "Asks for work."\naction = "record"\n';
        const world = await startTriageWorld({
            accounts: [INTERN, { ...SUPPORT, toml: `triage = true\n${request}` }],
            reply: commandReply,
        });
        const first = await triaged(world, "intern", { subject: "one", calls: [setCategory("Request")] });
        const second = await triaged(world, "intern", { subject: "two", calls: [setCategory("Request")] });
        const third = await triaged(world, "support", { subject: "three", calls: [setCategory("Request")] });
        await triaged(world, "intern", { subject: "four", calls: [setCategory("For information")] });
        await world.invoke("jobs.create", { text: "No email" }, commandLine);
        const list = async (filter: Record<string, unknown>) =>
            (await world.invoke<{ jobs: (WorldJob & { mailCategory?: string })[] }>("jobs.list", filter)).jobs;

        const byCategory = await list({ mailCategory: "Request" });
        const byAccount = await list({ mailCategory: "Request", mailAccount: "intern" });
        const otherCase = await list({ mailCategory: "request" });

        assert.deepEqual(
            byCategory.map((job) => [job.number, job.mailCategory]),
            [third, second, first].map(({ job }) => [job.number, "Request"]),
        );
        assert.deepEqual(
            byAccount.map((job) => job.number),
            [second.job.number, first.job.number],
        );
        assert.deepEqual(otherCase, []);
    });
});

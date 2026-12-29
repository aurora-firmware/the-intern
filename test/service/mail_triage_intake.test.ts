/**
 * Intake under the triage settings (S-009 REQ-003, REQ-007, REQ-009, REQ-010, REQ-027, REQ-030: AC-003.11, AC-007.3,
 * AC-009.4, AC-009.5, AC-010.3, AC-010.4, AC-027.1, AC-030.3): the blocked senders, the trusted senders at a reply, the
 * triage of a monitored account, and a reminder email in an inbox that blocks its sender, on the fake model against one
 * fake mail server for each account.
 */
import assert from "node:assert/strict";
import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { InstanceDelta } from "../../src/feed/instance_feed.ts";
import { readConversationMeta } from "../../src/host/seating.ts";
import { parseMessage } from "../../src/mail/mime.ts";
import { deferCleanup } from "../support/cleanup.ts";
import {
    accountToml,
    INTERN as INTERN_ADDRESS,
    internToml,
    startReminderRig,
    startServerOf,
} from "../support/reminder_rig.ts";
import { scaled } from "../support/time_scale.ts";
import {
    call,
    commandReply,
    startTriageWorld,
    type TriageWorld,
    type WorldAccount,
    type WorldJob,
    worldConfig,
} from "../support/triage_world.ts";
import { within } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(90_000);
const INTERN: WorldAccount = { name: "intern", address: "intern@example.com" };
const OLD: WorldAccount = { name: "old", address: "old@example.com" };
const SUPPORT: WorldAccount = { name: "support", address: "help@example.com", kind: "monitored" };
const SUPPORT_ON: WorldAccount = { ...SUPPORT, toml: "triage = true\n" };
const OPS = "ops@example.com";
const ANA = "ana@example.com";
const BO = "bo@example.org";
const SPAMMER = "x@spam.example";
const NOTICE = { to: OPS, from: "intern" };
const commandLine = { actor: { kind: "team_member", wayIn: "command line" } } as const;

type Steer = { kind: string; data: { actor: unknown; content: string } };
type Detail = { skipped: { count: number; lastAt?: string } };

const block = (mailText: string): string => call("block_job", { reason: "Internal: waiting for an answer", mailText });
const complete = (answer: string): string =>
    [
        call("update_job", { definitionOfDone: "A decision is taken about this email." }),
        call("complete_job", { justification: "Internal: sorted", answer }),
    ].join("\n");
const subjectOf = (job: WorldJob): string =>
    /Subject: (.*)/.exec((job.request as { text: string }).text)?.[1]?.trim() ?? "";
/** Completes a job as a team member; a job needs a definition of done to be completed. */
async function completeJob(world: TriageWorld, id: string): Promise<void> {
    await world.invoke("jobs.update", { job: id, definitionOfDone: "A decision is taken about this email." });
    await world.invoke("jobs.complete", { job: id, justification: "Sorted.", answer: "Nothing to do." });
}
const bySubject = (jobs: WorldJob[], subject: string): WorldJob => {
    const found = jobs.find((job) => subjectOf(job) === subject);
    assert.ok(found, `a job for the email "${subject}"`);
    return found;
};

async function steersOf(world: TriageWorld, jobId: string): Promise<Steer[]> {
    const { leadConversation } = await world.job(jobId);
    const read = await world.invoke<{ entries: Steer[] }>("conversations.entries", {
        conversationId: leadConversation,
        limit: 500,
    });
    return read.entries.filter((entry) => entry.kind === "intern.steer");
}

const historyOf = async (world: TriageWorld, jobId: string) =>
    (await world.context().jobStore.listHistory(jobId, { limit: 200 })).entries;

const savedCount = async (world: TriageWorld): Promise<number> =>
    (
        (await world
            .context()
            .jobStore.read((tx) => tx.get<{ n: number }>("SELECT count(*) AS n FROM intern_mail_messages"))) as {
            n: number;
        }
    ).n;

/** Settles with the mail the account's SMTP server received, once there are `count`. */
const receivedBy = (world: TriageWorld, account: string, count: number) =>
    world.until(`${count} emails sent through ${account}`, () => {
        const mails = world.servers.get(account)?.received() ?? [];
        return mails.length >= count ? mails : undefined;
    });

describe("the blocked senders at intake (S-009 AC-027.1)", () => {
    it("skips and counts a blocked sender's new email and its replies to an open, a Done and a held job", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await startTriageWorld({ accounts: [INTERN, OLD], reply: commandReply });
        const open = world.deliver("intern", { from: SPAMMER, subject: "open" });
        const done = world.deliver("intern", { from: SPAMMER, subject: "done" });
        const held = world.deliver("old", { from: SPAMMER, subject: "held" });
        const jobs = await world.waitForJobs(3, (job) => job.status === "in_progress");
        const [openJob, doneJob, heldJob] = ["open", "done", "held"].map((subject) => bySubject(jobs, subject));
        assert.ok(openJob && doneJob && heldJob);
        await completeJob(world, doneJob.id);
        // The held job's account is removed, and its lead's question is then held for the removed account.
        await world.invoke("mail.accounts.remove", { name: "old" });
        await world.submit(heldJob.leadConversation as string, block("Which order do you mean?"));
        const heldNow = await world.job(heldJob.id);
        assert.equal(heldNow.status, "blocked");
        assert.ok(heldNow.hold, "the job holds its question for the removed account");
        await world.waitForIntake("intern");

        await world.invoke("mail.accounts.change", { name: "intern", blocked: ["@spam.example"] });
        const requestsBefore = world.requests.length;
        const historyBefore = await Promise.all(jobs.map((job) => historyOf(world, job.id)));
        const savedBefore = await savedCount(world);
        world.deliver("intern", { from: SPAMMER, subject: "new" });
        for (const inReplyTo of [open, done, held])
            world.deliver("intern", { from: SPAMMER, subject: "Re", inReplyTo });

        const account = await world.until("four skipped emails", async () => {
            const read = await world.invoke<{ account: Detail }>("mail.accounts.get", { name: "intern" });
            return read.account.skipped.count === 4 ? read.account : undefined;
        });
        await world.waitForIntake("intern");
        assert.ok(account.skipped.lastAt);
        assert.ok(!Number.isNaN(Date.parse(account.skipped.lastAt)));
        const listed = await world.invoke<{ accounts: (Detail & { name: string })[] }>("mail.accounts.list");
        assert.equal(listed.accounts.find((entry) => entry.name === "intern")?.skipped.count, 4);
        assert.equal((await world.jobs()).length, 3);
        assert.equal(world.requests.length, requestsBefore);
        for (const job of jobs) assert.deepEqual(await steersOf(world, job.id), [], job.number);
        assert.equal(await savedCount(world), savedBefore);
        assert.deepEqual(await Promise.all(jobs.map((job) => historyOf(world, job.id))), historyBefore);
        const inbox = world.servers.get("intern")?.mailbox(INTERN.address, "INBOX") ?? [];
        assert.equal(inbox.length, 6);
        assert.deepEqual(
            inbox.slice(2).map((message) => message.flags),
            [[], [], [], []],
        );
    });

    it("starts an account created again under a removed one's name at no skips, in the status and the feed", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const blocking = { ...INTERN, toml: 'blocked = ["@spam.example"]\n' };
        const world = await startTriageWorld({ accounts: [blocking] });
        world.deliver("intern", { from: SPAMMER, subject: "spam" });
        await world.until("one skipped email", async () => {
            const read = await world.invoke<{ account: Detail }>("mail.accounts.get", { name: "intern" });
            return read.account.skipped.count === 1 ? true : undefined;
        });
        await world.invoke("mail.accounts.remove", { name: "intern" });
        const feed = world.context().instanceFeed.subscribe();
        deferCleanup(() => feed.close());

        await world.invoke("mail.accounts.create", world.accountInput(INTERN));
        await world.waitForStatus("intern", "ready");

        const status = await world.invoke<{ mailAccounts: { name: string; skipped: unknown }[] }>("daemon.status");
        assert.deepEqual(status.mailAccounts.find((entry) => entry.name === "intern")?.skipped, { count: 0 });
        let ready: InstanceDelta | undefined;
        while (ready === undefined) {
            const next = await within(feed.next(), scaled(10_000), "the account's ready delta");
            assert.ok("delta" in next, "the subscription stays open");
            const { delta } = next;
            if (delta.type === "mail_account_status" && delta.name === "intern" && delta.status === "ready")
                ready = delta;
        }
        assert.deepEqual(ready.type === "mail_account_status" && ready.skipped, { count: 0 });
    });
});

describe("a monitored account's triage job (S-009 AC-007.3)", () => {
    it("starts one job whose origin names the account and the sender and no team member, led by the triage role", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await startTriageWorld({ accounts: [SUPPORT_ON] });
        world.deliver("support", { from: `Bo <${BO}>`, subject: "Printer" });

        const [job] = await world.waitForJobs(1, (candidate) => candidate.leadConversation !== undefined);
        assert.ok(job);
        await world.waitForIntake("support");
        assert.equal((await world.jobs()).length, 1);
        assert.match(job.number, /^E-\d+$/);
        const request = job.request as { text: string; origin: Record<string, unknown> };
        assert.deepEqual(request.origin, { kind: "mail_triage", account: "support", sender: BO });
        const meta = await readConversationMeta(world.context().host, job.leadConversation as string);
        assert.equal(meta?.seat.role, "triage");
        assert.deepEqual(meta?.origin, { kind: "mail_triage", account: "support", sender: BO });
        const history = await historyOf(world, job.id);
        assert.deepEqual(
            history.filter((entry) => entry.author.kind === "team_member"),
            [],
        );
        // The lead's first input names the saved message, and the file is there to read.
        const firstRequest = await world.until("the lead's first model request", () => world.requests[0]);
        const firstInput = firstRequest.transcript[0]?.text ?? "";
        const { email } = (await world.job(job.id)) as unknown as { email: { message: { path: string } } };
        assert.ok(firstInput.includes(email.message.path), firstInput);
        assert.ok((await stat(email.message.path)).isFile());
        assert.equal(firstInput.includes("team member"), false);
    });
});

describe("replies under the trusted senders (S-009 AC-009.4)", () => {
    it("makes an untrusted sender's reply a new related job, and gives the notice address's reply to the Blocked job", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await startTriageWorld({
            accounts: [{ ...INTERN, toml: `trusted = ["${ANA}"]\n` }],
            notice: NOTICE,
            reply: commandReply,
        });
        const first = world.deliver("intern", { from: ANA, subject: "Order" });
        const [triage] = await world.waitForJobs(1, (job) => job.status === "in_progress");
        assert.ok(triage);
        const asked = await world.invoke<WorldJob>(
            "jobs.create",
            { text: `Find the invoice\n${block("Which invoice do you mean?")}` },
            commandLine,
        );
        const [question] = await receivedBy(world, "intern", 1);
        assert.ok(question);
        assert.deepEqual(question.envelope.to, [OPS]);
        const questionId = (await parseMessage(question.raw)).messageId as string;
        assert.equal((await world.job(asked.id)).status, "blocked");

        world.deliver("intern", { from: "bo@other.org", subject: "Me too", inReplyTo: first });
        world.deliver("intern", { from: OPS, subject: "Answer", text: "The March one.", inReplyTo: questionId });

        const jobs = await world.waitForJobs(3);
        const related = bySubject(jobs, "Me too");
        assert.deepEqual(related.related, [triage.number]);
        assert.match(related.number, /^E-/);
        const resumed = await world.until("the Blocked job to resume", async () => {
            const job = await world.job(asked.id);
            return job.status === "in_progress" ? job : undefined;
        });
        const [steer] = await steersOf(world, resumed.id);
        assert.ok(steer?.data.content.includes(`From: ${OPS}`), steer?.data.content);
        assert.ok(steer?.data.content.includes("The March one."));
        await world.waitForIntake("intern");
        assert.deepEqual(await steersOf(world, triage.id), []);
        assert.equal((await world.jobs()).length, 3);
    });
});

describe("a reply in a monitored account's thread (S-009 AC-009.5)", () => {
    it("makes each reply a new job related to the Done job and to the In progress job, giving no lead input", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await startTriageWorld({ accounts: [SUPPORT_ON] });
        const doneMail = world.deliver("support", { from: BO, subject: "first" });
        const openMail = world.deliver("support", { from: BO, subject: "second" });
        const jobs = await world.waitForJobs(2, (job) => job.status === "in_progress");
        const [done, open] = [bySubject(jobs, "first"), bySubject(jobs, "second")];
        await completeJob(world, done.id);

        world.deliver("support", { from: BO, subject: "re first", inReplyTo: doneMail });
        world.deliver("support", { from: BO, subject: "re second", inReplyTo: openMail });

        const all = await world.waitForJobs(4);
        await world.waitForIntake("support");
        assert.deepEqual(bySubject(all, "re first").related, [done.number]);
        assert.deepEqual(bySubject(all, "re second").related, [open.number]);
        assert.deepEqual(await steersOf(world, open.id), []);
        assert.equal((await world.jobs()).length, 4);
        for (const job of all) {
            assert.equal((job.request as { origin: { kind: string } }).origin.kind, "mail_triage", job.number);
        }
    });
});

describe("the triage switch of a monitored account (S-009 AC-010.3)", () => {
    it("takes in only the mail that arrives while the switch is on", { timeout: TEST_TIMEOUT_MS }, async () => {
        const world = await startTriageWorld({ accounts: [SUPPORT] });
        await world.waitForStatus("support", "ready");
        for (const subject of ["old 1", "old 2", "old 3"]) world.deliver("support", { from: BO, subject });
        const switchTo = async (triage: boolean) => {
            await world.invoke("mail.accounts.change", { name: "support", triage });
            if (triage) await world.waitForIntake("support");
        };

        await switchTo(true);
        world.deliver("support", { from: BO, subject: "while on" });
        await world.waitForJobs(1);
        await world.waitForIntake("support");
        await switchTo(false);
        world.deliver("support", { from: BO, subject: "while off" });
        await switchTo(true);
        world.deliver("support", { from: BO, subject: "on again" });

        const jobs = await world.waitForJobs(2);
        await world.waitForIntake("support");
        assert.deepEqual((await world.jobs()).map(subjectOf).toSorted(), ["on again", "while on"]);
        assert.equal(jobs.length, 2);
    });
});

describe("the mail of a monitored account's job (S-009 AC-010.4)", () => {
    it("sends its question to the notice address, resumes on the answer and sends nothing at its completion", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await startTriageWorld({ accounts: [INTERN, SUPPORT_ON], notice: NOTICE, reply: commandReply });
        world.deliver("support", { from: BO, subject: "Refund", text: block("May I draft a refund offer?") });

        const [question] = await receivedBy(world, "intern", 1);
        assert.ok(question);
        assert.deepEqual(question.envelope, { from: INTERN.address, to: [OPS] });
        const [job] = await world.waitForJobs(1, (candidate) => candidate.status === "blocked");
        assert.ok(job);
        const questionId = (await parseMessage(question.raw)).messageId as string;

        world.deliver("intern", {
            from: OPS,
            subject: "Re",
            text: `Yes.\n${complete("A refund request.")}`,
            inReplyTo: questionId,
        });

        await world.waitForJobs(1, (candidate) => candidate.status === "done");
        const [steer] = await steersOf(world, job.id);
        assert.ok(steer?.data.content.includes(`From: ${OPS}`), steer?.data.content);
        await world.waitForIntake("intern");
        const sent = world.servers.get("intern")?.received() ?? [];
        assert.equal(sent.length, 1);
        assert.equal(sent.flatMap((mail) => mail.envelope.to).includes(BO), false);
        assert.deepEqual(world.servers.get("support")?.received(), []);
        assert.equal((await world.jobs()).length, 1);
    });
});

describe("removing a monitored account (S-009 AC-003.11)", () => {
    it("names no job and holds nothing, and a later question still goes to the notice address", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await startTriageWorld({ accounts: [INTERN, SUPPORT_ON], notice: NOTICE, reply: commandReply });
        world.deliver("support", { from: BO, subject: "asks", text: block("Is this customer known?") });
        world.deliver("support", { from: BO, subject: "waits" });
        const jobs = await world.until("one Blocked and one In progress job", async () => {
            const found = await world.jobs();
            const statuses = found.map((job) => job.status).toSorted();
            return statuses.join() === "blocked,in_progress" ? found : undefined;
        });
        await receivedBy(world, "intern", 1);
        const [blocked, open] = [bySubject(jobs, "asks"), bySubject(jobs, "waits")];
        const reasonBefore = (await world.job(blocked.id)).blockedReason;

        const removal = await world.invoke<{ heldResultReplies: string[] }>("mail.accounts.remove", {
            name: "support",
        });
        await world.submit(open.leadConversation as string, block("And this one?"));

        assert.deepEqual(removal.heldResultReplies, []);
        const [blockedNow, openNow] = [await world.job(blocked.id), await world.job(open.id)];
        assert.equal("hold" in blockedNow, false);
        assert.equal("hold" in openNow, false);
        assert.equal(blockedNow.blockedReason, reasonBefore);
        assert.equal(openNow.status, "blocked");
        const sent = await receivedBy(world, "intern", 2);
        assert.deepEqual(
            sent.map((mail) => mail.envelope),
            [
                { from: INTERN.address, to: [OPS] },
                { from: INTERN.address, to: [OPS] },
            ],
        );
        const removed = await world.context().jobStore.read((tx) => tx.all("SELECT job FROM intern_mail_removed_jobs"));
        assert.deepEqual(removed, []);
    });

    it("holds none of its open jobs after a restart, removed by the operation", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const options = { accounts: [INTERN, SUPPORT_ON], notice: NOTICE, reply: commandReply };
        const world = await startTriageWorld(options);
        const job = await openTriageJob(world);
        await world.invoke("mail.accounts.remove", { name: "support" });
        await world.stopDaemon();

        const again = await startTriageWorld(
            { ...options, accounts: [INTERN, { ...SUPPORT_ON, configured: false }] },
            world,
        );

        await expectQuestionToNotice(again, job);
    });

    it("holds none of its open jobs at the second restart after it is removed from the file by hand", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const options = { accounts: [INTERN, SUPPORT_ON], notice: NOTICE, reply: commandReply };
        const world = await startTriageWorld(options);
        const job = await openTriageJob(world);
        await world.stopDaemon();
        const handEdit = { ...options, accounts: [INTERN, { ...SUPPORT_ON, configured: false }] };
        await writeFile(join(world.env.configDir, "config.toml"), worldConfig(handEdit, world.servers));
        const first = await startTriageWorld(handEdit, world);
        await first.stopDaemon();

        const second = await startTriageWorld(handEdit, world);

        await expectQuestionToNotice(second, job);
    });
});

/** Starts one In progress triage job of `support` from BO. */
async function openTriageJob(world: TriageWorld): Promise<WorldJob> {
    world.deliver("support", { from: BO, subject: "waits" });
    const [job] = await world.waitForJobs(1, (candidate) => candidate.status === "in_progress");
    assert.ok(job);
    return job;
}

/** The lead of a removed monitored account's job blocks with a question, which goes to the notice address unheld. */
async function expectQuestionToNotice(world: TriageWorld, job: WorldJob): Promise<void> {
    await world.submit(job.leadConversation as string, block("Is this customer known?"));

    const blocked = await world.job(job.id);
    assert.equal(blocked.status, "blocked");
    assert.equal("hold" in blocked, false);
    const removed = await world.context().jobStore.read((tx) => tx.all("SELECT job FROM intern_mail_removed_jobs"));
    assert.deepEqual(removed, []);
    const sent = await receivedBy(world, "intern", 1);
    assert.deepEqual(
        sent.map((mail) => mail.envelope),
        [{ from: INTERN.address, to: [OPS] }],
    );
}

describe("a reminder email in an inbox that blocks its sender (S-009 AC-030.3)", () => {
    const NOTICES = "notices@intern.example";
    const SUPPORT_ADDRESS = "support@example.com";
    const BLOCKED = 'blocked = ["@intern.example"]';
    /** The account's section with more keys of its own. */
    const withKeys = (section: string, ...keys: string[]): string => `${section.trimEnd()}\n${keys.join("\n")}\n\n`;
    /** A local time on Friday 13 November 2026. */
    const at = (hour: number, minute = 0) => new Date(2026, 10, 13, hour, minute);

    it("starts no job, reaches no lead, keeps its flags and adds no skip, in a monitored and an owned inbox", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const [notices, support] = [await startServerOf(NOTICES), await startServerOf(SUPPORT_ADDRESS)];
        const rig = await startReminderRig({
            clockStart: at(8, 50),
            configToml: (own) =>
                `[mail]\nnotice_to = "${OPS}"\nnotice_from = "notices"\n\n` +
                withKeys(internToml(own), BLOCKED) +
                accountToml({ name: "notices", address: NOTICES, server: notices, allow: [SUPPORT_ADDRESS] }) +
                withKeys(
                    accountToml({ name: "support", address: SUPPORT_ADDRESS, server: support, kind: "monitored" }),
                    "triage = true",
                    BLOCKED,
                ),
        });
        for (const name of ["intern", "notices", "support"]) {
            await rig.untilStatus(name, "ready");
            await rig.untilWatching(name);
        }
        const toSupport = { server: support, address: SUPPORT_ADDRESS };
        const job = await rig.emailJob(
            { from: "x@other.org", subject: "Order", messageId: "<order@other.org>" },
            toSupport,
        );
        const [set] = await rig.askLead(job, {
            name: "set_email_reminder",
            arguments: { text: "Check the order.", date: "2026-11-13", senderAsked: true },
        });
        assert.equal(set?.isError, false, set?.text);
        await rig.moveClock(at(9));
        const [sent] = notices.received();
        assert.ok(sent, "the reminder's email went out from the notice account");
        assert.deepEqual(sent.envelope.to, [SUPPORT_ADDRESS]);
        const entriesOf = async () =>
            await rig.invoke("conversations.entries", {
                conversationId: await rig.ctx.jobs.leadConversation(job.id),
                limit: 500,
            });
        const leadBefore = await entriesOf();

        // It arrives in support's inbox, and a mail rule brings it to the owned inbox too; an ordinary email follows it
        // in each, and intake takes an inbox's mail in order, so its job says that the reminder was passed.
        support.deliver(SUPPORT_ADDRESS, sent.raw);
        rig.server.deliver(INTERN_ADDRESS, sent.raw);
        await rig.emailJob({ from: BO, subject: "After", messageId: "<after@example.org>" }, toSupport);
        await rig.emailJob({ from: BO, subject: "After", messageId: "<after-2@example.org>" });

        const jobs = (await rig.invoke("jobs.list")) as { jobs: unknown[] };
        assert.equal(jobs.jobs.length, 3);
        assert.deepEqual(await entriesOf(), leadBefore);
        for (const [name, server, address] of [
            ["support", support, SUPPORT_ADDRESS],
            ["intern", rig.server, INTERN_ADDRESS],
        ] as const) {
            const read = (await rig.invoke("mail.accounts.get", { name })) as { account: Detail };
            assert.equal(read.account.skipped.count, 0, name);
            const reminder = server.mailbox(address, "INBOX").find((message) => message.raw.equals(sent.raw));
            assert.deepEqual(reminder?.flags, [], name);
        }
    });
});

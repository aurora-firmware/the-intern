/**
 * The triage settings of a mail account through the account operations (S-009 REQ-001, REQ-013, REQ-026 to REQ-029:
 * AC-001.2, AC-013.2, AC-026.1, AC-027.3, AC-028.1, AC-029.1 to AC-029.3): the roles an account uses, the notice
 * pairings from either side, the instruction file, the default categories and the category folders.
 */
import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { scaled } from "../support/time_scale.ts";
import { startTriageWorld, type TriageWorld, type WorldAccount, worldConfig } from "../support/triage_world.ts";

const TEST_TIMEOUT_MS = scaled(90_000);
const INTERN: WorldAccount = { name: "intern", address: "intern@example.com" };
const SALES: WorldAccount = { name: "sales", address: "sales@example.com" };
const SUPPORT: WorldAccount = { name: "support", address: "help@example.com", kind: "monitored" };
const OPS = "ops@example.com";
const OWNED_DEFAULTS = ["Spam and automatic mail", "For information", "Request", "Missing information"];
const MONITORED_DEFAULTS = ["Spam and automatic mail", "For information", "Needs a reply"];

type Category = { name: string; description: string; action: string; role?: string; folder?: string };
type Detail = {
    name: string;
    status: string;
    lastError?: { message: string };
    triage?: boolean;
    triageRole: string;
    categoryCount: number;
    categories: Category[];
    categoriesDefault: boolean;
    instructions?: string;
    instructionsVersion?: string;
    skipped: { count: number; lastAt?: string };
};
type Written = { account: Detail; folders?: { folder: string; result: string; message?: string }[] };

const get = async (world: TriageWorld, name: string): Promise<Detail> =>
    (await world.invoke<{ account: Detail }>("mail.accounts.get", { name })).account;
const namesOf = (detail: Detail): string[] => detail.categories.map((category) => category.name);
const instructionFile = (world: TriageWorld, name: string): string =>
    join(world.env.dataDir, "instructions", "accounts", `${name}.md`);
const newRole = (world: TriageWorld, name: string) =>
    world.invoke("roles.create", { name, instructions: `You are ${name}.`, tools: ["read"], skills: [] });
const invoices = (folder: string): Category => ({
    name: "Invoices",
    description: "Invoices from suppliers.",
    action: "record",
    folder,
});

describe("the roles a mail account uses (S-009 AC-001.2)", () => {
    it("refuses a taken name, and the removal of a triage role of either kind and of a category's role, conflict", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const unconfigured = [INTERN, SUPPORT].map((account) => ({ ...account, configured: false }));
        const world = await startTriageWorld({ accounts: unconfigured });
        for (const role of ["sorter", "accounts", "reader"]) await newRole(world, role);
        const handOff = { name: "Bills", description: "Invoices.", action: "hand_off", role: "accounts" };
        await world.invoke(
            "mail.accounts.create",
            world.accountInput(INTERN, { triage_role: "sorter", categories: [handOff] }),
        );
        await world.invoke("mail.accounts.create", world.accountInput(SUPPORT, { triage_role: "reader" }));
        const before = await world.configText();

        const taken = await world.refusal("mail.accounts.create", world.accountInput(INTERN));
        assert.equal(taken.code, "conflict");
        assert.match(taken.message, /intern/);
        for (const [role, account] of [
            ["sorter", "intern"],
            ["accounts", "intern"],
            ["reader", "support"],
        ] as const) {
            const refused = await world.refusal("roles.remove", { name: role });
            assert.equal(refused.code, "conflict", role);
            assert.ok(refused.message.includes(account), `${role}: ${refused.message}`);
        }
        assert.equal(await world.configText(), before);
        const { roles } = await world.invoke<{ roles: { name: string }[] }>("roles.list");
        for (const role of ["sorter", "accounts", "reader"]) {
            assert.ok(
                roles.some((candidate) => candidate.name === role),
                role,
            );
        }
    });
});

describe("the notice address and the inboxes with intake (S-009 AC-013.2)", () => {
    it("refuses the pairing from either side, lets a monitored inbox with its triage off take notices, and stops a start", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const options = { accounts: [INTERN, SUPPORT] };
        const world = await startTriageWorld(options);

        const ownedInbox = await world.refusal("mail.notices.set", { to: INTERN.address, from: "intern" });
        assert.equal(ownedInbox.code, "invalid_input");
        assert.match(ownedInbox.message, /notice_to/);

        await world.invoke("mail.notices.set", { to: SUPPORT.address, from: "intern" });
        assert.equal((await get(world, "support")).triage, false);
        const switchedOn = await world.refusal("mail.accounts.change", { name: "support", triage: true });
        assert.equal(switchedOn.code, "invalid_input");
        assert.match(switchedOn.message, /^triage: /);
        assert.equal((await get(world, "support")).triage, false);
        assert.deepEqual((await world.invoke<{ notice: unknown }>("mail.notices.get")).notice, {
            to: SUPPORT.address,
            from: "intern",
        });
        await world.stopDaemon();

        // A hand edit sets the notice address to the owned account's own address.
        const file = join(world.env.configDir, "config.toml");
        const toOwned = { ...options, notice: { to: INTERN.address, from: "intern" } };
        await writeFile(file, worldConfig(toOwned, world.servers));
        const first = await startTriageWorld(options, world);
        assert.equal(await first.daemon.exited, 1);
        assert.match(first.logs(), /startup failed step=6/);
        assert.match(first.logs(), /mail\.notice_to/);

        // Another turns the monitored account's triage on with the notice address at its inbox.
        const triageOn = {
            accounts: [INTERN, { ...SUPPORT, toml: "triage = true\n" }],
            notice: { to: SUPPORT.address, from: "intern" },
        };
        await writeFile(file, worldConfig(triageOn, world.servers));
        const second = await startTriageWorld(options, world);
        assert.equal(await second.daemon.exited, 1);
        assert.match(second.logs(), /startup failed step=6/);
        assert.match(second.logs(), /mail\.notice_to/);
        assert.match(second.logs(), /support/);
    });
});

describe("the instructions of a mail account (S-009 AC-026.1)", () => {
    it("writes the file on create and change, refuses a stale token conflict, and deletes the file with the account", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await startTriageWorld({ accounts: [{ ...INTERN, configured: false }] });
        const file = instructionFile(world, "intern");
        const inConfig = async (text: string) => (await world.configText()).includes(text);

        const created = await world.invoke<Written>(
            "mail.accounts.create",
            world.accountInput(INTERN, { instructions: "This mailbox takes orders.\n" }),
        );
        assert.equal(await readFile(file, "utf8"), "This mailbox takes orders.\n");
        assert.equal(created.account.instructions, "This mailbox takes orders.\n");
        assert.equal(await inConfig("takes orders"), false);

        const read = await get(world, "intern");
        assert.equal(read.instructions, "This mailbox takes orders.\n");
        assert.ok(read.instructionsVersion);
        const listed = await world.invoke<{ accounts: Record<string, unknown>[] }>("mail.accounts.list");
        assert.equal("instructions" in (listed.accounts[0] ?? {}), false);

        const changed = await world.invoke<Written>("mail.accounts.change", {
            name: "intern",
            instructions: "Orders and returns.\n",
            instructionsVersion: read.instructionsVersion,
        });
        assert.equal(await readFile(file, "utf8"), "Orders and returns.\n");
        assert.notEqual(changed.account.instructionsVersion, read.instructionsVersion);
        assert.equal(await inConfig("Orders and returns"), false);

        await writeFile(file, "Edited by hand.\n");
        const stale = await world.refusal("mail.accounts.change", {
            name: "intern",
            instructions: "Overwrites the hand edit.\n",
            instructionsVersion: changed.account.instructionsVersion,
        });
        assert.equal(stale.code, "conflict");
        assert.equal(await readFile(file, "utf8"), "Edited by hand.\n");
        const untokened = await world.refusal("mail.accounts.change", { name: "intern", instructions: "No token.\n" });
        assert.equal(untokened.code, "invalid_input");
        assert.equal(await readFile(file, "utf8"), "Edited by hand.\n");

        const afterEdit = await get(world, "intern");
        assert.equal(afterEdit.instructions, "Edited by hand.\n");
        await world.invoke("mail.accounts.change", {
            name: "intern",
            instructions: "",
            instructionsVersion: afterEdit.instructionsVersion,
        });
        assert.equal(await readFile(file, "utf8"), "");
        const emptied = await get(world, "intern");
        assert.equal("instructions" in emptied, false);
        assert.ok(emptied.instructionsVersion);

        await world.invoke("mail.accounts.remove", { name: "intern" });
        await assert.rejects(stat(file), { code: "ENOENT" });
    });

    it("leaves the file as it was when the change that carries instructions is refused for a setting", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await startTriageWorld({ accounts: [INTERN] });
        const file = instructionFile(world, "intern");

        const refused = await world.refusal("mail.accounts.change", {
            name: "intern",
            triage_role: "no-such-role",
            instructions: "Never written.\n",
        });

        assert.equal(refused.code, "invalid_input");
        await assert.rejects(stat(file), { code: "ENOENT" });
    });
});

describe("the notice address and the blocked senders (S-009 AC-027.3)", () => {
    it("refuses a blocked entry that matches the notice address, the notice address a list matches, and such a file", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const options = { accounts: [INTERN, SUPPORT], notice: { to: OPS, from: "intern" } };
        const world = await startTriageWorld(options);

        for (const entry of [OPS, "@example.com"]) {
            const refused = await world.refusal("mail.accounts.change", { name: "intern", blocked: [entry] });
            assert.equal(refused.code, "invalid_input", entry);
            assert.match(refused.message, /^blocked: /, entry);
        }
        assert.deepEqual(
            (await world.invoke<{ accounts: { blocked: string[] }[] }>("mail.accounts.list")).accounts[0]?.blocked,
            [],
        );

        await world.invoke("mail.notices.set", {});
        await world.invoke("mail.accounts.change", { name: "support", blocked: ["@example.com"] });
        const notice = await world.refusal("mail.notices.set", { to: OPS, from: "intern" });
        assert.equal(notice.code, "invalid_input");
        assert.match(notice.message, /notice_to/);
        assert.match(notice.message, /support/);
        assert.deepEqual((await world.invoke<{ notice: unknown }>("mail.notices.get")).notice, {});
        await world.stopDaemon();

        const handEdit = {
            accounts: [INTERN, { ...SUPPORT, toml: 'blocked = ["@example.com"]\n' }],
            notice: options.notice,
        };
        await writeFile(join(world.env.configDir, "config.toml"), worldConfig(handEdit, world.servers));
        const restarted = await startTriageWorld(options, world);
        assert.equal(await restarted.daemon.exited, 1);
        assert.match(restarted.logs(), /startup failed step=6/);
        assert.match(restarted.logs(), /mail\.notice_to/);
    });
});

describe("the categories of a mail account (S-009 AC-028.1)", () => {
    it("gives each kind its default set, writes the whole list at the first change, and refuses every name of an empty list", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const setCategory = { toolCall: { name: "set_category", arguments: { category: "For information" } } };
        const world = await startTriageWorld({
            accounts: [INTERN, SALES, { ...SUPPORT, toml: "triage = true\n" }],
            reply: (transcript) => (transcript.length === 1 ? setCategory : "done"),
        });

        const [intern, sales, support] = [
            await get(world, "intern"),
            await get(world, "sales"),
            await get(world, "support"),
        ];
        assert.deepEqual(namesOf(intern), OWNED_DEFAULTS);
        assert.deepEqual(namesOf(sales), OWNED_DEFAULTS);
        assert.deepEqual(namesOf(support), MONITORED_DEFAULTS);
        assert.deepEqual(
            [intern, sales, support].map((account) => account.categoriesDefault),
            [true, true, true],
        );
        assert.deepEqual(
            [intern, sales, support].map((account) => account.categoryCount),
            [4, 4, 3],
        );
        assert.equal((await world.configText()).includes("categories"), false);

        const renamed = intern.categories.map((category) =>
            category.name === "Request" ? { ...category, name: "Work request" } : category,
        );
        await world.invoke("mail.accounts.change", { name: "intern", categories: renamed });

        const file = await world.configText();
        for (const name of ["Spam and automatic mail", "For information", "Work request", "Missing information"]) {
            assert.ok(file.includes(`name = "${name}"`), name);
        }
        assert.equal(file.match(/\[\[mail_account\.categories\]\]/g)?.length, 4);
        const after = [await get(world, "intern"), await get(world, "sales"), await get(world, "support")];
        assert.deepEqual(
            after.map((account) => account.categoriesDefault),
            [false, true, true],
        );
        assert.deepEqual(namesOf(after[0] as Detail), [
            "Spam and automatic mail",
            "For information",
            "Work request",
            "Missing information",
        ]);
        assert.deepEqual(namesOf(after[1] as Detail), OWNED_DEFAULTS);

        await world.invoke("mail.accounts.change", { name: "support", categories: [] });
        const empty = await get(world, "support");
        assert.deepEqual([empty.categories, empty.categoriesDefault, empty.categoryCount], [[], false, 0]);
        world.deliver("support", { subject: "Sort me" });
        const [job] = await world.waitForJobs(1);
        const result = await world.until("the lead to get the set category result", () =>
            world.requests
                .flatMap((request) => request.transcript)
                .find((message) => message.role === "toolResult" && message.text.includes("set_category")),
        );
        assert.match(result.text, /set_category was refused/);
        assert.match(result.text, /has no categories/);
        for (const name of MONITORED_DEFAULTS) assert.equal(result.text.includes(name), false, name);
        assert.equal("mailCategory" in (await world.job((job as { id: string }).id)), false);
    });
});

describe("the category folders (S-009 REQ-029)", () => {
    it("creates a missing folder at the save for a ready account and at the next connection for another (AC-029.1)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await startTriageWorld({ accounts: [INTERN, { ...SALES, configured: false }] });
        await world.waitForStatus("intern", "ready");
        // `sales` isn't ready: its server doesn't answer until it is resumed.
        const salesServer = world.servers.get("sales");
        assert.ok(salesServer);
        salesServer.pause();
        await world.invoke(
            "mail.accounts.create",
            world.accountInput(SALES, { categories: [invoices("Invoices/2027")] }),
        );

        const saved = await world.invoke<Written>("mail.accounts.change", {
            name: "intern",
            categories: [invoices("Invoices/2027")],
        });
        assert.deepEqual(saved.folders, [{ folder: "Invoices/2027", result: "created" }]);
        assert.ok(world.servers.get("intern")?.folders(INTERN.address).includes("Invoices/2027"));

        await world.waitForStatus("intern", "ready");
        const again = await world.invoke<Written>("mail.accounts.change", {
            name: "intern",
            categories: [invoices("Invoices/2027")],
        });
        assert.equal("folders" in again, false);

        assert.equal(salesServer.folders(SALES.address).includes("Invoices/2027"), false);
        salesServer.resume();
        await world.waitForStatus("sales", "ready");
        await world.until("the folder of sales to be created", () =>
            salesServer.folders(SALES.address).includes("Invoices/2027") ? true : undefined,
        );
    });

    it("saves the category, reports the refused folder and keeps the account ready with a last error (AC-029.2)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const world = await startTriageWorld({ accounts: [INTERN] });
        await world.waitForStatus("intern", "ready");
        world.servers.get("intern")?.refuseCreate("Archive", "[CANNOT] Archive is reserved");

        const saved = await world.invoke<Written>("mail.accounts.change", {
            name: "intern",
            categories: [invoices("Archive")],
        });

        assert.equal(saved.folders?.length, 1);
        assert.equal(saved.folders?.[0]?.folder, "Archive");
        assert.equal(saved.folders?.[0]?.result, "refused");
        assert.match(saved.folders?.[0]?.message ?? "", /Archive is reserved/);
        assert.deepEqual(namesOf(saved.account), ["Invoices"]);
        assert.ok((await world.configText()).includes('folder = "Archive"'));
        const settled = await world.until("the account to be ready with its last error", async () => {
            const account = await get(world, "intern");
            return account.status === "ready" && account.lastError !== undefined ? account : undefined;
        });
        assert.match(settled.lastError?.message ?? "", /Archive/);
        assert.equal(world.servers.get("intern")?.folders(INTERN.address).includes("Archive"), false);
    });

    it("lists a ready account's folders, and refuses an account that isn't ready and an unknown one (AC-029.3)", {
        timeout: TEST_TIMEOUT_MS,
    }, async () => {
        const needsSignIn = { ...SALES, configured: false };
        const world = await startTriageWorld({ accounts: [INTERN, needsSignIn] });
        world.servers.get("intern")?.createFolder(INTERN.address, "Archive");
        const { password_command: _command, ...withoutSecret } = world.accountInput(SALES, { auth: "password" });
        await world.invoke("mail.accounts.create", withoutSecret);
        await world.waitForStatus("intern", "ready");
        await world.waitForStatus("sales", "needs_sign_in");

        const { folders } = await world.invoke<{ folders: string[] }>("mail.accounts.folders", { name: "intern" });
        assert.deepEqual(folders.toSorted(), ["Archive", "Drafts", "INBOX", "Sent", "Trash"]);

        const notReady = await world.refusal("mail.accounts.folders", { name: "sales" });
        assert.equal(notReady.code, "invalid_input");
        assert.match(notReady.message, /needs_sign_in/);
        const unknown = await world.refusal("mail.accounts.folders", { name: "nobody" });
        assert.equal(unknown.code, "not_found");
    });
});

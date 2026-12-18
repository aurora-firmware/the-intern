/**
 * The triage settings in the `bob mail` commands against a daemon with the fake mail server (CR-013, S-009 REQ-017,
 * AC-017.1): `create` and `change` take the triage switch, the sender lists, the instructions and, for `change`, the
 * whole list of categories from a file or from standard input; `list` prints the triage summary; `show` prints the
 * instructions, the categories, both sender lists, the allowlist and the skip count; `--json` gives the same data; a
 * refused call exits with S-005's code; and a change prints the category folders it tried to create.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type BobResult, runBob } from "../support/bob_process.ts";
import { type MailRig, startMailRig } from "../support/mail_rig.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

const TEST_TIMEOUT_MS = scaled(120_000);
const WAIT_MS = scaled(20_000);
const ADDRESS = "intern@example.test";
const PASSWORD = "s3cret-pw";
const INSTRUCTIONS = "This is the invoices mailbox.\nReminders about a paid invoice are information only.";
const WATCHING = "mail intake watching";

type Category = { name: string; description: string; action: string; role?: string; folder?: string };
type Shown = {
    account: {
        triage?: boolean;
        triageRole: string;
        allow: string[];
        blocked: string[];
        trusted: string[];
        skipped: { count: number; lastAt?: string };
        categories: Category[];
        categoriesDefault: boolean;
        instructions?: string;
    };
};
type Written = Shown & { folders?: { folder: string; result: string; message?: string }[] };

const scenario = (name: string, run: () => Promise<void>) => it(name, { timeout: TEST_TIMEOUT_MS }, run);

async function emptyRig(): Promise<MailRig> {
    const rig = await startMailRig({ accounts: [] });
    rig.server.addAccount({ address: ADDRESS, login: ADDRESS, password: PASSWORD });
    return rig;
}

function bob(rig: MailRig, args: string[], stdin?: string): Promise<BobResult> {
    return runBob(args, { runtimeDir: rig.env.runtimeDir, env: rig.env.env, ...(stdin !== undefined && { stdin }) });
}

const imapFlags = (rig: MailRig): string[] => [
    "--address",
    ADDRESS,
    "--imap-host",
    "127.0.0.1",
    "--imap-port",
    String(rig.server.imapPort),
    "--imap-security",
    "none",
];

const ownedArgs = (rig: MailRig): string[] => [
    "mail",
    "create",
    "intern",
    "--kind",
    "owned",
    ...imapFlags(rig),
    "--smtp-host",
    "127.0.0.1",
    "--smtp-port",
    String(rig.server.smtpPort),
    "--smtp-security",
    "none",
    "--auth",
    "password",
    "--secret-stdin",
];

const monitoredArgs = (rig: MailRig): string[] => [
    "mail",
    "create",
    "shared",
    "--kind",
    "monitored",
    ...imapFlags(rig),
    "--auth",
    "password",
    "--secret-stdin",
];

/** Creates the owned account `intern` with more flags and waits until it is `ready`. */
async function createOwned(rig: MailRig, more: string[] = []): Promise<BobResult> {
    const created = await bob(rig, [...ownedArgs(rig), ...more], PASSWORD);
    assert.equal(created.status, 0, created.stderr);
    await rig.waitForStatus("intern", "ready");
    return created;
}

async function shown(rig: MailRig, name = "intern"): Promise<Shown["account"]> {
    const result = await bob(rig, ["mail", "show", name, "--json"]);
    assert.equal(result.status, 0, result.stderr);
    return (JSON.parse(result.stdout) as Shown).account;
}

const linesOf = (result: BobResult): string[] => result.stdout.split("\n");

describe("bob mail with the triage settings", () => {
    scenario("runs the commands of a team member who sets an account's triage up, ac_017_1", async () => {
        const rig = await emptyRig();

        const created = await createOwned(rig, ["--block", "@spam.example", "--instructions", INSTRUCTIONS]);
        // Intake takes the mail that arrives after its first check, so the email is delivered once it watches.
        await until("intake to watch the inbox", () => rig.process().stderr().includes(WATCHING) || undefined, {
            timeoutMs: WAIT_MS,
        });
        rig.deliver(ADDRESS, "From: ads@spam.example\r\nSubject: Buy now\r\n\r\nA bargain.");
        await until("the blocked sender's email to be skipped", async () => (await shown(rig)).skipped.count === 1, {
            timeoutMs: WAIT_MS,
        });
        const listed = await bob(rig, ["mail", "list"]);
        const text = await bob(rig, ["mail", "show", "intern"]);
        const first = await shown(rig);
        const tested = await bob(rig, ["mail", "test", "intern"]);

        assert.ok(linesOf(created).includes("Blocked senders: @spam.example"), created.stdout);
        assert.match(
            listed.stdout,
            new RegExp(`^intern  ${ADDRESS}  owned  ready  checked 20\\S+  triage on, role triage, 4 categories\n$`),
        );
        assert.equal(text.status, 0, text.stderr);
        const lines = linesOf(text);
        for (const line of [
            "Triage: on",
            "Triage role: triage",
            "Blocked senders: @spam.example",
            "Trusted senders: (none)",
            "Allowlist: (none)",
            "Categories (the default set):",
            "Instructions:",
            "    This is the invoices mailbox.",
            "    Reminders about a paid invoice are information only.",
        ]) {
            assert.ok(lines.includes(line), `"${line}" is a line of ${text.stdout}`);
        }
        assert.match(text.stdout, /^Skipped emails: 1, the last at 20\S+$/m);
        assert.match(text.stdout, /^ {2}3\. Request \(hand_off\): \S/m);
        assert.equal(first.instructions, INSTRUCTIONS);
        assert.deepEqual(first.blocked, ["@spam.example"]);
        assert.equal(first.skipped.count, 1);
        assert.ok(!Number.isNaN(Date.parse(first.skipped.lastAt ?? "")));
        assert.equal(first.categoriesDefault, true);
        assert.equal(first.categories.length, 4);
        assert.equal(tested.stdout, "IMAP: ok\nSMTP: ok\n");

        const changed = await bob(rig, [
            "mail",
            "change",
            "intern",
            "--allow",
            "@example.com",
            "--trust",
            "ana@example.com",
            "--unblock",
            "@spam.example",
        ]);
        const second = await shown(rig);

        assert.equal(changed.status, 0, changed.stderr);
        assert.ok(linesOf(changed).includes("Trusted senders: ana@example.com"), changed.stdout);
        assert.deepEqual(second.allow, ["@example.com"]);
        assert.deepEqual(second.trusted, ["ana@example.com"]);
        assert.deepEqual(second.blocked, []);

        const renamed = second.categories.map((category, index) =>
            index === 2 ? { ...category, name: "Work for us" } : category,
        );
        const fromStdin = await bob(rig, ["mail", "change", "intern", "--categories", "-"], JSON.stringify(renamed));
        const third = await shown(rig);
        const afterRename = await bob(rig, ["mail", "show", "intern"]);

        assert.equal(fromStdin.status, 0, fromStdin.stderr);
        assert.deepEqual(third.categories, renamed);
        assert.equal(third.categoriesDefault, false);
        assert.ok(linesOf(afterRename).includes("Categories:"), afterRename.stdout);
        assert.match(afterRename.stdout, /^ {2}3\. Work for us \(hand_off\): \S/m);

        const file = join(rig.env.root, "categories.json");
        await writeFile(file, JSON.stringify([{ name: "Answers", description: "Mail to answer.", action: "draft" }]));
        const refused = await bob(rig, ["mail", "change", "intern", "--categories", file]);
        const refusedJson = await bob(rig, ["mail", "change", "intern", "--categories", file, "--json"]);

        for (const result of [refused, refusedJson]) {
            assert.equal(result.status, 1, result.stderr);
            assert.equal(result.stdout, "");
            assert.match(result.stderr, /invalid_input/);
            assert.match(result.stderr, /category "Answers": action/);
        }
        assert.deepEqual((await shown(rig)).categories, renamed);

        const notices = await bob(rig, ["mail", "notices", "set", "--to", "ann@example.net", "--from", "intern"]);
        const jobs = await bob(rig, ["jobs", "list", "--mail", "intern", "--category", "Request"]);
        const cleared = await bob(rig, ["mail", "notices", "clear"]);
        const removed = await bob(rig, ["mail", "remove", "intern"]);

        assert.equal(notices.status, 0, notices.stderr);
        assert.equal(jobs.status, 0, jobs.stderr);
        assert.equal(jobs.stdout, "");
        assert.equal(cleared.status, 0, cleared.stderr);
        assert.equal(removed.stdout, "intern removed\n");
        const all = [created, listed, text, tested, changed, fromStdin, afterRename, refused, refusedJson, removed];
        assert.ok(!all.some((result) => (result.stdout + result.stderr).includes(PASSWORD)));
    });

    scenario("sets the triage switch of a monitored account with --triage, at create and at change", async () => {
        const rig = await emptyRig();

        const created = await bob(rig, [...monitoredArgs(rig), "--triage", "on", "--json"], PASSWORD);
        const listed = await bob(rig, ["mail", "list"]);
        const off = await bob(rig, ["mail", "change", "shared", "--triage", "off"]);
        const after = await shown(rig, "shared");

        assert.equal(created.status, 0, created.stderr);
        assert.equal((JSON.parse(created.stdout) as Written).account.triage, true);
        assert.match(listed.stdout, /^shared .* triage on, role triage, 3 categories\n$/);
        assert.equal(off.status, 0, off.stderr);
        assert.ok(linesOf(off).includes("Triage: off"), off.stdout);
        assert.equal(after.triage, false);
    });

    scenario("exits 2 for a --triage that is not on or off, and 1 when the service refuses the switch", async () => {
        const rig = await emptyRig();
        await createOwned(rig);

        const unknown = await bob(rig, ["mail", "change", "intern", "--triage", "maybe"]);
        const owned = await bob(rig, ["mail", "change", "intern", "--triage", "off"]);

        assert.equal(unknown.status, 2, unknown.stderr);
        assert.match(unknown.stderr, /--triage must be on or off/);
        assert.equal(owned.status, 1, owned.stderr);
        assert.match(owned.stderr, /invalid_input.*triage/);
    });

    scenario("replaces the instructions over the file an earlier change wrote, and empties them", async () => {
        const rig = await emptyRig();
        await createOwned(rig);

        const first = await bob(rig, ["mail", "change", "intern", "--instructions", "Invoices only."]);
        const second = await bob(rig, ["mail", "change", "intern", "--instructions", "Invoices and receipts."]);
        const replaced = (await shown(rig)).instructions;
        const emptied = await bob(rig, ["mail", "change", "intern", "--instructions", ""]);

        assert.equal(first.status, 0, first.stderr);
        assert.equal(second.status, 0, second.stderr);
        assert.ok(linesOf(second).includes("    Invoices and receipts."), second.stdout);
        assert.equal(replaced, "Invoices and receipts.");
        assert.equal(emptied.status, 0, emptied.stderr);
        assert.ok(linesOf(emptied).includes("Instructions: (none)"), emptied.stdout);
        assert.equal((await shown(rig)).instructions, undefined);
    });

    scenario("adds and removes the entries of both sender lists, keeping the others", async () => {
        const rig = await emptyRig();
        await createOwned(rig, ["--block", "@spam.example", "--block", "x@example.org", "--trust", "ana@example.com"]);

        const changed = await bob(rig, [
            "mail",
            "change",
            "intern",
            "--unblock",
            "x@example.org",
            "--block",
            "@ads.example",
            "--untrust",
            "ana@example.com",
            "--trust",
            "@example.net",
        ]);
        const after = await shown(rig);

        assert.equal(changed.status, 0, changed.stderr);
        assert.deepEqual(after.blocked, ["@spam.example", "@ads.example"]);
        assert.deepEqual(after.trusted, ["@example.net"]);
    });

    scenario("prints the folders a change of the categories created and the one the server refused", async () => {
        const rig = await emptyRig();
        await createOwned(rig);
        rig.server.refuseCreate("Locked", "NO not allowed here");
        const category = (name: string, folder: string): Category => ({
            name,
            description: `Mail about ${name}.`,
            action: "record",
            folder,
        });
        const file = join(rig.env.root, "categories.json");
        await writeFile(file, JSON.stringify([category("Invoices", "Invoices"), category("Locked", "Locked")]));

        const text = await bob(rig, ["mail", "change", "intern", "--categories", file]);
        await writeFile(file, JSON.stringify([category("Receipts", "Receipts")]));
        const json = await bob(rig, ["mail", "change", "intern", "--categories", file, "--json"]);

        assert.equal(text.status, 0, text.stderr);
        assert.ok(linesOf(text).includes("Folder Invoices: created"), text.stdout);
        assert.match(text.stdout, /^Folder Locked: refused - .*not allowed here/m);
        assert.match(text.stdout, /^ {2}1\. Invoices \(record, folder Invoices\): Mail about Invoices\.$/m);
        assert.equal(json.status, 0, json.stderr);
        assert.deepEqual((JSON.parse(json.stdout) as Written).folders, [{ folder: "Receipts", result: "created" }]);
    });

    scenario("leaves an account with no categories for an empty list", async () => {
        const rig = await emptyRig();
        await createOwned(rig);

        const result = await bob(rig, ["mail", "change", "intern", "--categories", "-"], "[]");

        assert.equal(result.status, 0, result.stderr);
        assert.ok(linesOf(result).includes("Categories: (none)"), result.stdout);
        assert.deepEqual((await shown(rig)).categories, []);
    });

    scenario("exits 2, changing nothing, for categories that can't be read or aren't one JSON list", async () => {
        const rig = await emptyRig();
        await createOwned(rig);
        const change = ["mail", "change", "intern", "--categories"];

        const missing = await bob(rig, [...change, join(rig.env.root, "no-such-file.json")]);
        const notJson = await bob(rig, [...change, "-"], "name = Invoices");
        const notList = await bob(rig, [...change, "-"], JSON.stringify({ categories: [] }));
        const twoReaders = await bob(rig, [...change, "-", "--new-secret", "--secret-stdin"], "[]");

        assert.equal(missing.status, 2, missing.stderr);
        assert.match(missing.stderr, /--categories: can't read .*no-such-file\.json/);
        assert.equal(notJson.status, 2, notJson.stderr);
        assert.match(notJson.stderr, /standard input doesn't hold JSON/);
        assert.equal(notList.status, 2, notList.stderr);
        assert.match(notList.stderr, /one JSON list of categories/);
        assert.equal(twoReaders.status, 2, twoReaders.stderr);
        assert.match(twoReaders.stderr, /both read standard input/);
        assert.equal((await shown(rig)).categoriesDefault, true);
    });

    scenario("names the triage flags in the usage of create and change", async () => {
        const rig = await emptyRig();

        const create = await bob(rig, ["mail", "create", "--help"]);
        const change = await bob(rig, ["mail", "change", "--help"]);

        for (const flag of ["--triage", "--block", "--trust", "--instructions"]) {
            assert.ok(create.stdout.includes(flag), `${flag} is in ${create.stdout}`);
            assert.ok(change.stdout.includes(flag), `${flag} is in ${change.stdout}`);
        }
        for (const flag of ["--unblock", "--untrust", "--categories"]) {
            assert.ok(change.stdout.includes(flag), `${flag} is in ${change.stdout}`);
            assert.ok(!create.stdout.includes(flag), `${flag} is not in ${create.stdout}`);
        }
    });
});

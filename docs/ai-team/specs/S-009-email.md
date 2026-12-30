---
id: S-009
title: Email
version: '0.16'
status: approved  # draft | review | approved | superseded
created: '2026-11-17'
author: planner
---

# Email

## Purpose

This spec covers S-000's **Email** component. Today a team member reaches The Intern only through the command line and
the web interface: nobody can hand it a job or answer a blocked job by email, and it can't read the mailboxes where
much of a team's work arrives (S-000 use cases 2, 4 and 6, pain point 6). The job record already waits for this spec:
S-004 reserves the origin letter `E` and lets an email answer resume a blocked job, and S-005 reserves the `bob mail`
group. When it is done, a team member sets up any number of mail accounts, each either **owned** by The Intern, where
every email that arrives becomes a job unless the account blocks its sender and The Intern may send, or **monitored**,
where agents read, sort and draft but never send and no email becomes a job unless the team switches the account's
triage on. Each account has its own triage instructions and categories, and its sender lists limit who reaches The
Intern and who asks it for work (CR-013). Success is an email request that becomes a job, is worked, and is answered in
its thread, with no email lost, doubled or sent twice.

## Definitions

This spec uses the Definitions of S-001 to S-008 (team member, job, short number, origin, request, status, resolution,
answer, role, seat, tool set, handoff, workspace, front desk, service operation, observation feed, page, way in) and
the shared vocabulary of `docs/system_overview.html`. It adds these terms:

| Term | Meaning in this spec |
|---|---|
| Mail account | One mailbox The Intern can reach, with a name, an address, a kind and a sign-in (REQ-001). |
| Owned account | A mail account that belongs to The Intern. It is a way in for every sender its blocked list doesn't name, and The Intern may send from it (REQ-006, REQ-027). |
| Monitored account | Someone else's mailbox, a person's own or a shared one. Agents read, sort and draft in it; The Intern never sends from it, and no email in it becomes a job unless its triage switch is on (REQ-010). |
| Triage switch | A monitored account's setting, off by default. While it is on, each new email in the account's inbox starts a triage job, by the team's standing request (REQ-010). An owned account has none: its intake is always on. |
| Inbox | The account's main incoming folder, `INBOX` in IMAP. |
| Intake | The daemon taking a new email from the inbox of an owned account, or of a monitored account whose triage switch is on, into a job (REQ-006). |
| Triage job | The job intake creates for a new email. Its first lead decides what the email is (REQ-008); for a monitored account's email it sorts, drafts and summarises (REQ-010). |
| Triage role | The role of a triage job's first lead, set per account, owned or monitored; the shipped `triage` role by default (REQ-001, REQ-008, REQ-019). |
| Account instructions | An account's triage instructions: free text a team member writes, kept in the account's instruction file (S-008) and read by the lead of the account's triage jobs after its role's instructions. Where the two differ, the account's instructions win for that account (REQ-026). |
| Category | One of an account's ordered triage categories: a name, a description of the mail that belongs to it, an action, and where the action allows, a role and a folder. The triage lead records the one it picks on the job (REQ-028, REQ-029). |
| Default set | The categories The Intern ships for each kind of account, used by an account whose configuration names none (REQ-028). |
| Sender | The first address of an email's `From` header. An email with no `From` address has no sender and matches no list (REQ-027). |
| Blocked senders | An account's list of senders whose email the daemon skips: nothing is saved, no job starts and no lead gets it (REQ-027). |
| Trusted senders | An account's list of the senders who may ask The Intern for work. When it names anyone, only their email can get the request mark; the notice address always counts as trusted (REQ-027). |
| Skip count | The number of emails an account skipped because its blocked list names their sender, with the time of the last one (REQ-027). |
| Request mark | A flag on a job that came by email, set by its lead when the email asks The Intern for something. It decides whether a result reply goes out (REQ-008, REQ-015). It is refused for a monitored account's job, and for a sender a non-empty trusted list doesn't name (REQ-008). |
| Mail text | The text a lead writes for the person a blocked question is mailed to, apart from the Blocked reason it writes for the team (REQ-014). The result reply's text is the job's answer (S-004 REQ-025; REQ-015). Only mail texts, answers and the texts of reminders (REQ-030) are mailed. |
| Job thread | The emails linked to a job: the one that started it, the replies it received and every email The Intern sent from it (REQ-009). |
| Allowlist | The recipient addresses and domains an owned account may send to. Empty means anyone (REQ-012). |
| Notice address | The one address The Intern writes to about its own work: held-back mail, refused mail, pi agent errors and blocked questions that have no email sender to ask. It also gets the reminders S-011 REQ-005 sends to it (REQ-013, REQ-030). |
| Mail tools | The agent tools of REQ-011, offered to a role whose tool set names `mail`. The mark request and set category tools are job tools, not mail tools (REQ-008, REQ-028). |
| Account status | `connecting`, `ready`, `needs_sign_in` or `failing`, with the last error and its time (REQ-005). |
| Check interval | How often the daemon looks for new mail in an account with intake when the server can't tell it at once; 60 seconds by default (REQ-023). |

## Users and Journeys

| Actor | Goal |
|---|---|
| Team member | Sets up accounts; gives The Intern work by email; answers its questions by email; asks it to read, sort and draft in a monitored mailbox; has a mailbox of their own triaged; tailors triage per account; limits who reaches The Intern by email. |
| Person outside the team | Anyone who writes to an owned address. Reaching the address makes them a team member (ADR-002 decision 1), unless the account's blocked list names them; they ask The Intern for work only when the account's trusted list is empty or names them (REQ-027). Whom The Intern may write back to is limited by the allowlist. The sender of an email in a monitored account is no team member and asks The Intern for nothing (REQ-010). |
| Triage agent | Decides what each new email is, picks one of the account's categories or none, and moves the job on. |
| Front desk agent | Advises team members on mail settings and changes them when a team member asks, through its mail settings tools; it never takes a password or client secret and never starts a sign-in (S-001 REQ-022). |
| Agent in any job | Reads, sorts, drafts and, from an owned account, sends mail with the mail tools. |
| Mail servers | Google, Microsoft and any standard IMAP and SMTP host. |
| Developer | Tests every path against an in-process fake mail server and a fake model. |

Journeys, in priority order:

1. **Set up an account.** A team member adds an account from `bob mail create` or the Mail page, choosing its kind and
   either server settings with a password or a sign-in with Google or Microsoft. They set its triage role, and for an
   owned account its allowlist. The account shows `ready`. Delivered by REQ-001 to REQ-005, REQ-017, REQ-018.
2. **Email The Intern a request.** An email arrives in an owned account. The daemon saves it with its attachments and
   creates a triage job. The triage agent marks it as a request, rewrites the job and hands it off; the work is done;
   the sender gets one reply in their thread saying what was done, with the files the lead attached to the job's
   answer, if any. Delivered by REQ-006 to REQ-009, REQ-015, REQ-016.
3. **Answer a blocked job by email.** When a job blocks, its question goes to the sender in the job's thread, or to the
   notice address. A reply in the thread resumes the job, unless its account was removed and its mail is held
   (REQ-003). Delivered by REQ-009, REQ-013, REQ-014.
4. **Mail that needs no answer.** Notifications, newsletters, auto-replies and delivery failures become triage jobs
   that the agent records, relates or discards. Nothing is sent back. Delivered by REQ-008, REQ-015.
5. **Use a monitored mailbox.** A job or a schedule asks an agent to summarise, sort or draft replies in a monitored
   account. Nothing is sent, and no email there becomes a job unless the account's triage is on (journey 8); the agent
   may still create follow-up jobs. Delivered by REQ-010, REQ-011.
6. **Tailor triage per account.** A team member writes an account's triage instructions, which say what the mailbox is
   for, and its categories, each with what to do with its mail and the folder to move it to, on the Mail page, with
   `bob mail`, through the front desk or by editing the instruction file. The triage lead follows them, and they win
   over the role's instructions. Instructions and skills of the triage role still apply to every account that names
   it. Delivered by REQ-008, REQ-017, REQ-018, REQ-019, REQ-026, REQ-028, REQ-029.
7. **Notice when something goes wrong.** An expired sign-in, an unreachable server or held-back mail shows on the
   account and reaches the notice address. Delivered by REQ-005, REQ-012, REQ-013.
8. **Have a monitored mailbox triaged.** A team member switches a monitored account's triage on. Each email that
   arrives from then on starts a triage job, which moves the email to its category's folder, saves a draft answer when
   the category says so and completes with a short summary of the email; nothing is sent, and mail already in the
   inbox starts nothing. Delivered by REQ-006, REQ-007, REQ-009, REQ-010, REQ-028, REQ-029.
9. **Limit who reaches The Intern by email.** A team member lists the senders and domains to block, whose email the
   daemon skips and counts, and the trusted senders who alone may ask The Intern for work. Delivered by REQ-008,
   REQ-009, REQ-027.

## Exclusions

- **POP3, the Gmail API, Microsoft Graph and JMAP.** IMAP and SMTP reach every provider the team named. POP3 has no
  folders, flags or drafts, so neither sorting nor drafting would work.
- **Sending from a monitored account,** saved drafts included. A person sends a draft themselves.
- **Deleting for good, in any account.** Moving to Trash is allowed; emptying Trash and expunging are not.
- **Any filter but the sender lists.** Intake skips only the email of a sender the account's blocked list names
  (REQ-027). There is no spam filter and no content filter: the triage agent decides (product owner ruling, narrowed
  by CR-013). A team that wants more filtering does it on its mail server.
- **Mail that was there before.** Mail already in an inbox when intake starts for it, at an owned account's first
  connection or when a monitored account's triage is switched on, and mail in the account's other folders, never
  becomes a job. Agents can still read it with the mail tools.
- **Mail from a monitored account becoming a job, unless its triage is on.** Product owner ruling: a monitored mailbox
  is not addressed to The Intern. A team member who switches its triage on asks for its new mail to be triaged
  (REQ-010, CR-013).
- **PGP and S/MIME.** Encrypted mail is saved as it arrives, and The Intern neither signs nor encrypts.
- **HTML composition.** What The Intern writes is plain text with attachments.
- **Calendar actions.** A `.ics` file is an attachment like any other.
- **Contacts and address books, server-side rules (Sieve), creating folders other than a category's folder, and
  changing account settings on the server.** The Intern creates a folder only when a category names one the mailbox
  lacks (REQ-029); agents create none (REQ-011).
- **A shared OAuth app shipped with The Intern, and Google's app verification.** Each team registers its own app with
  Google or Microsoft.
- **Mail to the front desk and mail starting jobs by event.** Mail never reaches the front desk (S-001). An email to an
  owned account is a team member's request through the `email` way in, not an event (REQ-006), so S-007 REQ-014 keeps
  its rule with one sentence that says so. A monitored account's triage job is the team's standing request, made when
  a team member switched its triage on, as a schedule entry's fires are, not an event either (REQ-007). Mail in a
  monitored account whose triage is off starts nothing.
- **Two instances sharing one owned account.**
- **Notices in other channels.** The notice address is the only one.
- **Deleting saved mail on its own.** Saved mail lives as long as its job, as the rest of the job record does.
- **A "try it" check of triage.** The Mail page offers no way to run an account's triage on a sample email; it is
  left for a later request (CR-013).
- **Reminders about an email** are S-011's. A monitored account's triage job creates no follow-up job (CR-013
  decision 7); its lead may set a reminder, which goes to the mailbox's own address and never to the email's sender
  (S-011 REQ-004, REQ-005).
- **Front desk tools for roles, workspaces, skills and models.** The front desk gains mail settings tools only
  (CR-013 decision 10). That it can't change roles, workspaces, skills or models is a known gap, left for a later
  request.
- **A daemon rule that refuses a monitored job's handoff or new job.** The shipped `triage` instructions and the
  account's section of its lead's prompt say that such a job creates no follow-up job and hands off to no role;
  nothing enforces it (REQ-010; CR-013 decision 16).
- **Changing the default categories of every account at once.** Each account has its own copy of the default set
  (CR-013 decision 17), and a change to one account's categories changes no other's (REQ-028).

## Alternatives Considered

- **The daemon handles intake only, and agents use `bob mail` commands from `bash`, taught by a skill.** Rejected: the
  rules for monitored accounts and the allowlist would sit in commands an agent calls through a shell instead of in
  the tools it is given, and every action would mean parsing text again.
- **Copy monitored mailboxes into a local store that agents search.** Rejected: a sync engine, a copy of other people's
  mail, and views that go stale, for much more scope.
- **Accept requests only from listed senders.** First rejected by the product owner: every email to an owned account
  was a job, the triage agent decided, and the mail server limited who could write. CR-013 reverses that rejection
  (product owner, 2026-12-18): an account's trusted list, when it names anyone, limits who asks The Intern for work,
  and its blocked list limits who reaches it at all (REQ-027).
- **Categories on a role.** Rejected (CR-013 decision 5): a role says how to triage in general and serves every
  account that names it; categories say what one mailbox's mail is, so they belong to the account only.
- **A monitored email as its sender's request through the `email` way in.** Rejected (CR-013 decision 11): the
  sender writes to someone else's mailbox, not to The Intern, and is no team member. The team's standing request,
  made by switching triage on, starts the job; its origin names the account and the sender and no team member.
- **Giving a reply in a monitored inbox to the open job's lead, as an owned inbox does.** Rejected (CR-013 decision
  12): the reply would reach a lead as input from someone who is no team member. It always becomes a new triage job,
  Related to the earlier job.
- **Letting any sender in a thread steer the lead.** Rejected (CR-013 decision 13): with a trusted list, a person
  copied into a thread could steer the job by replying. A reply from a sender the list doesn't name becomes a new
  triage job Related to the open job.
- **Allowing a blocked entry that matches the notice address.** Rejected (CR-013 decision 14): it would let a team
  member cut off the answers to The Intern's own questions.
- **Every lead of the job reading the account's instructions.** Rejected (CR-013 decision 15): only the lead seated
  with the role the triage job started with reads them. After a handoff the job is work for another role, which the
  account's triage instructions were not written for.
- **The daemon refusing a monitored job's handoff and new jobs.** Rejected (CR-013 decision 16): the shipped
  `triage` instructions and the account's prompt section say it, every lead keeps the coordination and job tools
  (S-001 REQ-003, S-004 REQ-013), and the request mark stays refused, so nothing is mailed to the sender.
- **Turn every email into a work job directly, or sort mail with an agent before any job exists.** Rejected by the
  product owner in favour of the triage job, which keeps every email visible as a job and lets the team add triage
  rules per topic.
- **A short triage job that creates a separate job for each request.** Rejected: it splits one email thread across two
  jobs and adds a job to the board for every email.
- **Drop auto-replies and delivery failures in code.** Rejected by the product owner: an agent decides, and it may want
  to tell someone that a mail could not be delivered.
- **Mail every finished job's result to its sender.** Rejected by the product owner: only a completed request gets a
  result reply; a notification gets nothing back.
- **Put the job number in the subject so replies always find their job.** Rejected by the product owner: mail never
  shows The Intern's internals. A reply that lost its thread headers becomes a new triage job.
- **Keep mail credentials only in the operating system's keyring.** Rejected: on macOS the login keychain is locked
  when the service starts at boot with nobody logged in.
- **Only a command that prints the secret.** Rejected as the only way: OAuth tokens change as they are refreshed, so
  The Intern has to keep them itself.

## Interfaces

### Exposed: the configuration file

**Contract** (the sections that `config.toml` gains, S-002 REQ-021; one `[[mail_account]]` section per account, in any
order):

```toml
[mail]
notice_to = "ops@example.com"         # optional; the notice address (REQ-013)
notice_from = "intern"                # required with notice_to; an owned account with SMTP

[[mail_account]]
name = "intern"                       # required, unique
kind = "owned"                        # required: "owned" or "monitored"
address = "intern@example.com"        # required
imap_host = "imap.example.com"        # required
imap_port = 993                       # optional; default 993, or 143 with "starttls" or "none"
imap_security = "tls"                 # optional: "tls", "starttls" or "none"; default "tls"
smtp_host = "smtp.example.com"        # optional, owned only; none means the account sends nothing
smtp_port = 465                       # optional; default 465, or 587 with "starttls" or "none"
smtp_security = "tls"                 # optional: "tls", "starttls" or "none"; default "tls"
login = "intern@example.com"          # optional; default the address
auth = "password"                     # required: "password", "password_command", "google",
                                      # "microsoft" or "microsoft_app"
password_command = ["pass", "show", "mail/intern"]   # required for "password_command" only
client_id = "..."                     # required for "google", "microsoft" and "microsoft_app"
tenant = "organizations"              # "microsoft": a tenant ID, "organizations", "consumers" or "common";
                                      # "microsoft_app": a tenant ID
check_interval_seconds = 60           # optional; 10 to 3600, default 60
triage_role = "triage"                # optional, both kinds; default "triage"
allow = ["ana@example.com", "@example.com"]          # optional, owned only; missing or empty means anyone
triage = true                         # optional, monitored only; default false
blocked = ["@spam.example", "x@y.z"]  # optional; missing or empty blocks nobody
trusted = ["ana@example.com"]         # optional; missing or empty trusts everyone

[[mail_account.categories]]           # optional; a missing key is the default set, [] is no categories
name = "Invoices"                     # required, unique in the account without regard to letter case
description = "Bills from suppliers"  # required
action = "hand_off"                   # required: "discard", "record", "hand_off", "ask_sender" (owned) or
                                      # "discard", "record", "draft" (monitored)
role = "accounts"                     # optional, with "hand_off" only; none means the role the lead chooses
folder = "Invoices/2027"              # optional; created when missing (REQ-029)
```

Unknown keys are refused, as for the rest of the file. REQ-001, REQ-012, REQ-027 and REQ-028 give each key's rules.
Passwords, client secrets and tokens are never keys of this file (REQ-002), and neither are an account's triage
instructions, which are its instruction file (REQ-026). The `[[mail_account.categories]]` sub-tables belong to the
`[[mail_account]]` section above them, in their order.

### Exposed: service operations

All are reachable through both listeners at `POST /operations/<name>` (S-003 REQ-003), and the client library gains
them with no listener change. Each returns S-002's errors. An account is named by its `name`. No operation returns a
secret.

| Operation | Kind | Input | Result | Requirement |
|---|---|---|---|---|
| `mail.accounts.list` | read | none | every account with its settings, status, last error and last check, its triage summary (the triage switch, the triage role and the number of categories in force) and `skipped`, the skip count and the time of the last skip; no instructions | REQ-005, REQ-027, REQ-028 |
| `mail.accounts.get` | read | `name` | the account as listed, with its instructions and their version token, the categories in force, and whether they are the default set; `not_found` | REQ-005, REQ-026, REQ-028 |
| `mail.accounts.create` | control | the keys of a `[[mail_account]]` section, the instructions, and `password` or `clientSecret` where its `auth` needs one | the account, and the category folders it tried to create, each created or refused with the server's message; `invalid_input`, `conflict` | REQ-001, REQ-003, REQ-026, REQ-029 |
| `mail.accounts.change` | control | `name` and the values to change, a new `password` or `clientSecret` included, a list (the categories, the blocked, trusted and allow lists) as a whole list, and the instructions with their version token | the account, and the category folders it tried to create, as for create; `not_found`, `invalid_input`, `conflict` | REQ-001, REQ-003, REQ-026, REQ-029 |
| `mail.accounts.remove` | control | `name` | the short numbers of the Done jobs whose result reply it held; `not_found`, `conflict` | REQ-003 |
| `mail.accounts.folders` | read | `name` | the folder names of the account's mailbox; `not_found`, and `invalid_input` naming the status for an account that isn't `ready` | REQ-029 |
| `mail.accounts.signin` | control | `name` | for `microsoft`, the code and the address to enter it at; for `google`, the address to open; `not_found`, `invalid_input` | REQ-004 |
| `mail.accounts.test` | control | `name` | whether IMAP, and SMTP for an owned account, connected and logged in, with the server's message on failure; `not_found` | REQ-003 |
| `mail.notices.get` | read | none | the notice address and its sending account | REQ-013 |
| `mail.notices.set` | control | `to`, `from`, or neither to clear them | the notice settings; `invalid_input`, also for a notice address an account's blocked list matches or that is the address of a monitored account whose triage is on | REQ-013, REQ-027 |

`jobs.get` gains a job's email details: the account, the sender, the subject, the saved message and attachments, the
job thread, the request mark and the category (REQ-007, REQ-008, REQ-009, REQ-028). `jobs.list` gains a filter by
account and a filter by category (REQ-028). `jobs.complete`'s optional `answer` (S-004 REQ-025) is the result reply
of a job with the request mark (REQ-015). A team member's or an agent's `jobs.create` still can't name an email origin
or a monitored account's triage origin (S-002 AC-012.5).

### Exposed: feed events

The instance scope of the observation feed (S-002 REQ-014) carries:

| Delta | Carries |
|---|---|
| `settings_changed` (existing, S-002 REQ-022) | that mail accounts or the notice settings changed |
| `files_changed` (existing, S-008 REQ-010) | that an account's instruction file changed, with the kind `account` (REQ-026) |
| job created (existing, S-004 REQ-015) | a triage job, with its origin |
| job changed (existing, S-004 REQ-015) | a change of a job's category (REQ-028) |
| `mail_account_status` | the account name, its status, the last error with its time, and the skip count with the time of the last skip (REQ-027) |

The job scope carries a `mail` entry in the job's history for each email received into the job, each email sent from it,
each email held back by the allowlist, each email that may not have gone out, each result reply not sent for lack of an
answer, each email the mail server permanently refused, each result reply the daemon refused as too large to store, and
each email held, or never sent, because its account was removed (REQ-003, REQ-009, REQ-012, REQ-015, REQ-022; the kinds
are listed in S-004's history entry Contract). It also carries one history entry for each change of the job's category
(REQ-028; S-004 REQ-011). A skipped email (REQ-027) belongs to no job and has no history entry.

### Exposed: the `bob mail` commands

These follow S-005's conventions: `--json`, exit codes, and short numbers in any letter case. A password or client
secret is read from the terminal without echo, or from standard input with `--secret-stdin`, never from a flag.

| Command | Operations called | Requirement |
|---|---|---|
| `bob mail list` | `mail.accounts.list` | REQ-017 |
| `bob mail show <name>` | `mail.accounts.get` | REQ-017 |
| `bob mail create <name>` | `mail.accounts.create`, with `--kind`, `--address`, `--imap-host`, `--imap-port`, `--imap-security`, `--smtp-host`, `--smtp-port`, `--smtp-security`, `--login`, `--auth`, `--password-command`, `--client-id`, `--tenant`, `--check-interval`, `--triage-role`, `--allow`, `--triage on\|off`, `--block <entry>`, `--trust <entry>`, `--instructions <text>` | REQ-017 |
| `bob mail change <name>` | `mail.accounts.change`, with the same flags, `--disallow <entry>`, `--unblock <entry>`, `--untrust <entry>`, `--categories <file>`, and `--new-secret`; with `--instructions`, `mail.accounts.get` first, for the instructions' version token | REQ-017 |
| `bob mail signin <name>` | `mail.accounts.signin`, then waits for the account to turn `ready` | REQ-017 |
| `bob mail test <name>` | `mail.accounts.test` | REQ-017 |
| `bob mail remove <name>` | `mail.accounts.remove` | REQ-017 |
| `bob mail notices`, `bob mail notices set --to <address> --from <account>`, `bob mail notices clear` | `mail.notices.get`, `mail.notices.set` | REQ-017 |
| `bob jobs list --mail <name>` | `jobs.list` with the account filter | REQ-017 |
| `bob jobs list --category <name>` | `jobs.list` with the category filter | REQ-017, REQ-028 |

`--block`, `--trust` and `--allow` each add one entry and may be repeated; `--unblock`, `--untrust` and `--disallow`
each remove one. `--categories <file>` takes the account's whole ordered list of categories as one JSON list, in the
shape `bob mail show <name> --json` prints it, from the file, or from standard input when the file is `-`: a team
member prints the list, edits it and gives it back. There are no commands for one category.

### Exposed: the Mail page and the Job page

A new page in S-006's sidebar at `/ui/#/mail` (REQ-018). S-006's Users row lets later specs add pages, so adding the
page changes no S-006 requirement; the email section of the Job page amends S-006 REQ-003, which lists the Job page's
contents, and the Board's search of a job's category amends S-006 REQ-002. The Mail page has these addresses, so a tab
can be linked and the browser's back button works (REQ-018):

| Address | Shows |
|---|---|
| `/ui/#/mail` | the list of accounts, "Add an account" and the notice settings |
| `/ui/#/mail/new` | the add sequence |
| `/ui/#/mail/<name>/<tab>` | an account's page, with the tab `triage`, `senders`, `sending` (owned accounts) or `connection` |

The pages call only these:

| Page | Reads and feed | Actions |
|---|---|---|
| Mail | `mail.accounts.list`, `mail.accounts.get`, `mail.accounts.folders`, `mail.notices.get`, `roles.list`, the instance feed | `mail.accounts.create`, `mail.accounts.change`, `mail.accounts.remove`, `mail.accounts.signin`, `mail.accounts.test`, `mail.notices.set` |
| Job page | `mail.accounts.list`, for a job held for a removed account (REQ-003) | `jobs.resume` with `mailAccount` (S-004 REQ-006) |

The Job page of a job that came by email shows the account, the sender, the subject, the saved message, the name and
size of each attachment, the job thread, the request mark and the category (REQ-018, REQ-028). No attachment is sent
to the browser.

### Exposed: tools

A role whose tool set names `mail` is offered the mail tools (REQ-011). Every mail tool names the account it acts on.

| Tool | Owned account | Monitored account | Does |
|---|---|---|---|
| list folders | yes | yes | the account's folders |
| search messages | yes | yes | messages in a folder matching sender, recipient, subject, text, date range and flags, newest first, with a limit |
| read message | yes | yes | headers, the text, and the list of attachments; the text of the HTML part when there is no plain text |
| save attachments | yes | yes | writes a message's attachments to a folder the agent names |
| move messages | yes | yes | to an existing folder, Trash included |
| set flags | yes | yes | sets or clears seen, flagged and answered |
| save draft | yes | yes | a plain-text draft with recipients, subject, attachments and an optional message it replies to, in the account's Drafts folder |
| send | yes, allowlist checked | refused | sends a plain-text email with recipients, subject, attachments and an optional message it replies to |

S-004's job tools change for jobs that came by email, whatever the role's tool set (REQ-008, REQ-014, REQ-015,
REQ-028):

| Job tool | Change |
|---|---|
| mark request | new; offered to the lead of a job that came by email; sets or clears the request mark; setting it is refused, with the reason, for a monitored account's job and for a sender the account's non-empty trusted list doesn't name, the notice address excepted; clearing it is never refused (REQ-008) |
| set category | new; offered and refused as mark request is; sets or clears the job's category; a name that isn't one of the account's categories in force is refused, with a reason that lists them; clearing it is never refused (REQ-028) |
| block job | gains `mailText`, the question as the person asked by email reads it; required whenever the question will be mailed (REQ-014) |
| complete job | its answer, which S-004 REQ-025 requires for every job, is the result reply of a job with the request mark, with the files the answer attaches (REQ-015) |

Tool names and parameter layouts are not contract; the tasks fix them, as in S-004.

The front desk's mail settings tools, which act as the `mail.*` operations and take no secret, are S-001's (S-001
REQ-022). They are no mail tools: the front desk still can't read, move, draft or send mail.

### Exposed: the mail The Intern sends

| Mail | To | When | Body | Requirement |
|---|---|---|---|---|
| Blocked question | the job's sender, in the job thread, when the job came by email and the sender is allowed; otherwise the notice address, in a thread of its own for the job | the lead blocks the job with a mail text that differs from the last one mailed for the job | the lead's mail text | REQ-014 |
| Result reply | the job's sender, in the job thread | a job with the request mark is completed with an answer | the job's answer, with the kept copy of each file it attaches, each under its file name only | REQ-015 |
| Held-back notice | the notice address | the allowlist holds back an email | what was held back and for whom, in the daemon's own words | REQ-012 |
| Refused-mail notice | the notice address | the mail server permanently refuses an email that didn't go to the notice address, or the daemon refuses a result reply too large to store | what was refused, for whom, and the server's message or the daemon's reason, in the daemon's own words | REQ-015, REQ-022 |
| Pi agent error notice | the notice address | a pi agent error starts (S-002 REQ-024) | the model, the message, since when and what to do, in the daemon's own words apart from the message | REQ-013, REQ-016 |
| Reminder | the email's sender, the notice address, the monitored mailbox's own address, or the address a team member named (S-011 REQ-005) | a reminder's due time | the reminder's text, its due time and what it names of the original email (S-011 REQ-008) | REQ-030 |

Each is plain text from the account that the job came through, or from the notice account. A Blocked reason or
completion justification is never mailed, and an attached file's original path never shows (REQ-016).

### Consumed

- S-001: the tool set (REQ-003), handoff (REQ-006), seat records and actors (REQ-007), the lead conversation a job
  source starts (REQ-012), the front desk's mail settings tools (REQ-022) and closed conversations (REQ-026).
- S-002: the configuration file and its settings operations (REQ-021, REQ-022), the origin built from the caller
  (REQ-012), idempotency keys (REQ-013), the observation feed (REQ-014), owner-only files (REQ-006) and the status
  operation (REQ-011).
- S-003: the routes for every operation (REQ-003); `email` as a way in that a listener never stamps (REQ-007).
- S-004: `jobs.create` with an email origin or a monitored account's triage origin and the letter `E` (REQ-002,
  REQ-003), blocking and resuming (REQ-006), completing (REQ-007), related jobs (REQ-009), the history (REQ-011), the
  job tools (REQ-013), the category on the job and its filter (REQ-014, REQ-021), job deltas (REQ-015) and the export
  (REQ-016).
- S-005: the `mail` group name it held for this spec, and the conventions of every group.
- S-006: the sidebar, the Job page, the style, and the rules for refusals, lost connections and browsers.
- S-008: the internal folder that carries shipped instructions and the accounts' instruction files (REQ-001,
  REQ-002), the read before each model request (REQ-007), file editing through the service (REQ-010, REQ-013) and the
  stable prompt (REQ-015).
- The mail servers: IMAP and SMTP with TLS, STARTTLS or no encryption, and password or OAuth login; Google's and
  Microsoft's OAuth endpoints.

## Workflow

```text
Team member adds an account: command, page, front desk or hand edit + restart              REQ-001 to REQ-003
  (invalid → refused, nothing changes; hand edit invalid → the next start stops)          REQ-001, REQ-002
  (instructions → the account's instruction file; a stale version token → conflict)       REQ-026
  (category folder missing → created now if ready, else at the next connection;           REQ-029
   refused by the server → in the result and the last error, the account stays ready)
  OAuth → sign-in: Microsoft code, Google browser address, or app access                 REQ-004
First successful connection → mail already in the inbox is left alone                     REQ-006
  (login refused, server down → needs_sign_in or failing, retried; others go on)          REQ-005
Monitored account's triage switched on → mail already in the inbox is left alone          REQ-006, REQ-010
  (switched off → intake stops; on again → starts afresh)                                 REQ-010
New email in an owned inbox, or a monitored inbox with triage on                          REQ-006, REQ-023
  (sender on the blocked list → skipped and counted: nothing saved, no job, no input)     REQ-027
  (owned: reply in an open job's thread → input to that job's lead; Blocked → resumes)    REQ-009
  (owned: that reply from a sender a non-empty trusted list doesn't name, the notice      REQ-009, REQ-027
   address excepted → new triage job related to the open job; the lead gets nothing)
  (owned: reply in a Done job's thread → new triage job related to the old one)           REQ-009
  (owned: reply in a held job's thread → new triage job related to it)                    REQ-003, REQ-009
  (monitored: names a job of the account → new triage job related to it; never input)    REQ-009, REQ-010
Message and attachments saved; triage job E-n created with the account's triage role      REQ-007, REQ-008
  (monitored: the team's standing request; the origin names the account and the sender)  REQ-007
  (triage seat has no model → created all the same; its lead waits for a model)           REQ-007
  (crash and restart → still one job, or one skip, for that email)                        REQ-021
Triage lead reads the account's instructions and categories after its role's              REQ-026
  (after a handoff, another role's lead doesn't; seated again with the starting role → does)
Triage agent picks one category or none, records it, moves the email to its folder        REQ-028, REQ-029
Triage agent decides                                                                      REQ-008
  discard / information only → completes with an answer; nothing is sent                 REQ-008, REQ-015, REQ-019
  request → request mark, new title and definition of done, handoff                       REQ-008
    (monitored job, or a sender a non-empty trusted list doesn't name → mark refused;     REQ-008, REQ-027
     the notice address counts as trusted; the lead falls back to information)
  missing information → blocks                                                            REQ-008
  monitored job → sorts, saves a draft if the category says so, completes with a summary; REQ-010
                  no mark, no follow-up job, no handoff (by its instructions)
Lead blocks a job with a mail text → question by email                                   REQ-014
  (sender allowed → in the job thread; otherwise → notice address; none → not mailed)     REQ-013, REQ-014
  (same mail text as the last one mailed, or a block by the daemon → not mailed)          REQ-014
Reply arrives in the thread → the job resumes                                             REQ-009
Request job completed with an answer → one result reply in the thread, its files attached REQ-015
  (crash after the job write, before sending began → sent after the restart, files too)  REQ-022
  (recipient not allowed → held back, notice to the notice address)                       REQ-012
  (crash or lost connection while sending → not sent again, shown as maybe not gone out)  REQ-022
Agents in any job use the mail tools; monitored accounts refuse send, and feed triage     REQ-010, REQ-011
  jobs only while their triage is on
```

## Behavioral Requirements

### REQ-001 — A mail account

A mail account SHALL have the values of the `[[mail_account]]` contract, and the daemon SHALL refuse an account that
breaks any rule, with a message naming the account, the key and the reason:

- `name`: required and unique in the instance, 1 to 64 characters of letters, digits and hyphens, starting with a
  letter or digit; compared case-sensitively; it can't be changed.
- `kind`: required, `owned` or `monitored`. It can't be changed; a team member removes the account and adds it again.
- `address`: required, one email address.
- `imap_host`, `smtp_host`: host names; `imap_port`, `smtp_port`: 1 to 65535. A monitored account SHALL NOT name an
  SMTP host.
- `imap_security`, `smtp_security`: optional, `tls`, `starttls` or `none`; `tls` when missing. The daemon SHALL connect
  as the account says: `none` sends the login and the mail unencrypted, which is the team's choice, for example for a
  mail server on a local machine. With `tls` or `starttls`, a server whose certificate doesn't verify SHALL set the
  account `failing` with the reason.
- `auth`: required, one of the five values. `password_command` is required with `password_command` and refused
  otherwise; `client_id` is required with `google`, `microsoft` and `microsoft_app`; `tenant` is required with
  `microsoft` and `microsoft_app`, and `microsoft_app` takes a tenant ID only.
- `check_interval_seconds`: optional, a whole number from 10 to 3600; 60 when missing.
- `triage_role`: optional, either kind, an existing role; `triage` when missing.
- `allow`: optional, owned only, a list of email addresses and `@domain` entries (REQ-012).
- `triage`: optional, monitored only, `true` or `false`; `false` when missing (REQ-010).
- `blocked`, `trusted`: optional, each a list of email addresses and `@domain` entries, written as the allowlist's
  (REQ-012, REQ-027); missing means an empty list. A blocked entry that matches the notice address SHALL be refused
  (REQ-027).
- `categories`: optional, an ordered list of categories (REQ-028). Each category's `name` is required and unique in
  the account, compared without regard to letter case; its `description` is required; its `action` is required and
  one the account's kind allows: `discard`, `record`, `hand_off` or `ask_sender` for an owned account, and `discard`,
  `record` or `draft` for a monitored one; its `role` is allowed only with `hand_off`, and names an existing role; its
  `folder` is optional text, a folder name. A missing key means the default set of the account's kind; an empty list
  means no categories (REQ-028).

A refusal of a category SHALL name the category and the key as well as the account. A taken name SHALL be refused
`conflict`, and every other broken rule `invalid_input`. Removing a role that an account of either kind names as its
triage role, or that one of an account's categories names, SHALL be refused `conflict`, naming the account, as S-007
does for schedule entries.

#### AC-001.1 — Refused values

- **Given:** a running daemon with no accounts
- **When:** a team member calls `mail.accounts.create` with, in turn, a name with a space, `kind = "shared"`, two
  addresses, a monitored account with an SMTP host, `auth = "google"` without a client ID, `auth = "password_command"`
  without a command, `check_interval_seconds = 5`, an unknown triage role, an `allow` entry `example`, an owned account
  with `triage = true`, two categories named `Invoices` and `invoices`, a monitored account's category with action
  `hand_off`, a category with action `record` and a role, a category with action `hand_off` and an unknown role, and a
  `blocked` entry `example`
- **Then:** each call is refused `invalid_input` naming the key, and for a category the category too; the file is
  unchanged, and no account exists

**Verification:** test — a service test of the account operations.

#### AC-001.2 — A taken name and a role in use

- **Given:** an owned account `intern` whose triage role is the team role `sorter` and one of whose categories hands
  off to the team role `accounts`, and a monitored account `support` whose triage role is the team role `reader`
- **When:** a team member creates another account named `intern`, then removes the roles `sorter`, `accounts` and
  `reader`
- **Then:** each call is refused `conflict`, the removals naming the account that uses the role, and nothing changes

**Verification:** test — a service test of the account operations.

### REQ-002 — Accounts live in the configuration file; secrets don't

The configuration file SHALL hold mail accounts as `[[mail_account]]` sections and the notice settings in `[mail]`
(Interfaces). It stays the single source of truth for them (S-002 REQ-022). A hand edit SHALL take effect at the next
restart, and an invalid section SHALL stop startup with an error naming the file, the account and the reason (S-002
REQ-021). An account's triage instructions SHALL NOT be in the configuration file: they are the account's instruction
file in the internal folder (REQ-026; S-008 REQ-002), and a hand edit of that file takes effect at the next model
request with no restart.

Passwords, client secrets and OAuth tokens SHALL be kept in the instance's secrets store, apart from the configuration
file. The store holds the secrets of every kind of account The Intern connects to; mail accounts are its only users
today, and a later spec, such as one for calendars and contacts, keeps its secrets there too. The store is owner-only
(S-002 REQ-006), written atomically, written only by the account operations and by sign-in and token refresh, and never
shown back. An account whose `auth` needs a secret the store doesn't hold SHALL start with status `needs_sign_in`
(REQ-005), not stop startup. Removing an account SHALL remove its secrets, and at startup the daemon SHALL remove the
secrets of any account the configuration file no longer holds.

#### AC-002.1 — A hand edit at the next restart

- **Given:** a stopped daemon and a hand-written valid `[[mail_account]]` section with `auth = "password_command"`
- **When:** the daemon starts
- **Then:** `mail.accounts.list` shows the account, and it connects with the command's output

**Verification:** test — a service test against the fake mail server.

#### AC-002.2 — A bad hand edit stops startup; a missing secret doesn't

- **Given:** in turn, a `[[mail_account]]` section with an unknown key, and a valid section with `auth = "password"`
  whose password was never given
- **When:** the daemon starts
- **Then:** the first start stops with an error naming the account and the key; the second reports ready with the
  account `needs_sign_in`

**Verification:** test — a service test of the account operations.

### REQ-003 — Adding, changing, testing and removing accounts

A valid `mail.accounts.create`, `mail.accounts.change`, `mail.accounts.remove` or `mail.notices.set` SHALL be written
to the configuration file first, atomically and owner-only, and apply at once, as S-002 REQ-022 states for settings; a
secret it carries SHALL go to the secrets store in the same step. If the file changed on disk since the daemon last
read it, the call SHALL be refused `conflict`, naming the file, and nothing changes.

A create or change that gives instructions SHALL write the account's instruction file; a change SHALL give them with
the version token `mail.accounts.get` returned, and SHALL be refused `conflict` when the file changed since (REQ-026).
Removing an account SHALL delete its instruction file. A create or change whose categories name a folder the mailbox
lacks SHALL report in its result each folder it tried to create (REQ-029). A change that turns a monitored account's
triage switch on or off SHALL start or stop its intake (REQ-010).

A change to `imap_host`, `login` or `address` SHALL start the account afresh: mail in its inbox at the next successful
connection is left alone (REQ-006). Removing an account SHALL stop its intake and tools, leave its jobs, their saved
mail and their history in place, and leave running jobs to carry on; mail tools that name it are refused from then on.
When a job that came by the account's mail needs to send mail through it, a result reply (REQ-015), a question
(REQ-014) or an owed email, the daemon SHALL hold the mail as written, with the history entry "not sent: account
removed", and block the job with a hold (S-004 Interfaces) whose line names the account and the mail the job owes. A
lead's complete or block, or a team member's `jobs.complete`, of a job that already holds mail SHALL be held too.
Adding an account SHALL NOT resume a held job. It SHALL stay Blocked until a team member names, through `jobs.resume`,
an owned account that can send; the daemon SHALL then send each held mail, once, as written, from that account, and
the job's mail account SHALL become it. Mail the account owed at removal SHALL be held at once; a Blocked job's reason
SHALL then gain the account line, an In progress job SHALL block at its lead's next turn end, and a Done job SHALL stay
Done, its reply never sent and named in the removal's result. Mail the account owes for a job that didn't come by its
mail SHALL never be sent, with the history entry "not sent: account removed". The same rules SHALL apply to a removal
the daemon finds at startup, before work resumes, which SHALL log a warning naming each Done job whose reply it held.
Removing the account the notice settings name SHALL be refused `conflict`.

The holds of this requirement apply to the jobs of an owned account only. Removing a monitored account SHALL hold
nothing: its jobs owe no mail through it, its triage jobs' questions keep going to the notice address (REQ-014), and
its removal names no job (product owner, 2026-12-18, CR-013).

A removal and the jobs that came by the account's mail (product owner, 2026-12-13, CR-011):

- **Nothing blocks at once.** Jobs that came by the account's mail and are To do, In progress or Blocked keep their
  status and their work: a running lead goes on, and a To do job starts as usual. The daemon records on each such job,
  outside the model's context, that its mail account was removed. A job that never needs to send through the account
  is never blocked by its removal: it completes, blocks and is cancelled as any job. The mail tools that name the
  removed account stay refused; the agent sees the error result and decides what to do.
- **Owed mail at removal.** An owed email is one the job owed through the account when it was removed and that wasn't
  sent yet. Of a Blocked job, such as its mailed question, the job's Blocked reason gains the account line at once,
  since it already waits on a team member. Of an In progress job, such as the mailed question of a block it was
  resumed from before the question went out, the job blocks at its lead's next turn end, before the reminder rule
  (S-004 REQ-008), so the running work isn't stopped. Of a Done job, a result reply owed at completion: Done is final
  (S-004 REQ-005), so the job doesn't block; the reply stays held and is never sent, with the history entry, and the
  removal's result names the job, so the team member knows the reply went unsent.
- **The Blocked reason.** It names the account and what the job owes, written for the team, for example: "The mail
  account intern was removed. This job owes the result reply to ana@example.com. Tell it which owned account to send
  from, or cancel the job." A held question is the lead's own block: the lead is its author, and the Blocked reason is
  the lead's reason, a blank line, and the account line, so a team member reads both. A held completion is a block by
  the daemon, with the account line as its reason. So are the block at a lead's turn end for a held owed email, and
  the account line a removal adds to a Blocked job's reason.
- **A held completion has the block's guard.** While an invoked conversation of the job still runs or is awaited, the
  lead's complete job tool returns an error result naming the running invocation, as S-004 AC-006.3 states for a
  block, and the job stays In progress; a team member's `jobs.complete` is refused `invalid_input` the same way.
  Otherwise the complete tool still ends the lead's run at that call, and the lead parks as after a block; a held
  `jobs.complete` parks the lead the same way and ends its run if it runs. The job's answer and justification are kept
  to complete the job later; the job has no `answer` until it is Done.
- **Naming an account.** `jobs.get` and `jobs.list` show the hold on the job (S-004 Interfaces, `hold`), so the Job
  page and `bob` know to ask for an account. Adding the account again doesn't resume the job, whatever its name and
  address: the team member names the account. A job whose account was removed and then added again under the same
  name, before the job needed to send, still blocks when it needs to send and asks which account to use. The account
  named may be the same account added again, or any other owned account that can send. Naming a `monitored` account
  (REQ-010), or an account that is removed, unknown or can't send, SHALL be refused `invalid_input`, and the job stays
  Blocked. A team member names it with `bob jobs answer --mail-account` (S-005 REQ-005) or the Job page's answer form
  (S-006 REQ-004); `jobs.resume`'s checks are S-004 REQ-006's.
- **The release.** The daemon sends each held mail once (REQ-022) from the named account, as a reply in the job
  thread, and records it in the history. The named account's allowlist applies as to any mail it sends (REQ-012): a
  sender it doesn't allow is held back, with its notice. The job's mail account becomes the named one, so the sender's
  reply reaches the job (REQ-009) and later mail goes from it. The job then goes on according to what was held:
  - a held completion: the job completes with the answer and justification given when the job was completed, with no
    model turn, as if the reply had been sent then. The history holds the team member's resume and then the complete,
    with the author of the held completion;
  - a held question, a lead's block held with an owed email, or a Blocked job held at removal: the job stays Blocked
    with the reason it had before the hold, waiting for the sender's reply in the job thread (REQ-009), or a team
    member's answer, as after any block;
  - an owed email held at a turn end: the job resumes and the lead continues, with the team member's text if they
    gave one.
- **No other input while held.** Until an account is named, every other input to the lead of a held job is refused,
  naming the held mail and the removed account, and the job stays Blocked: a team member's message
  (`conversations.submit`, `bob jobs answer` without `--mail-account`) and `jobs.resume` without `mailAccount` are
  refused `conflict`; an agent's `steer` tool and the front desk's steering tool return an error result, and the
  caller's run goes on (S-001 REQ-020, REQ-022). An email in the job thread doesn't reach its lead (REQ-009).
  `jobs.cancel` ends a held job as any Blocked job; its held mail is never sent.
- **Changing an account's kind.** Removing an `owned` account changes nothing for its jobs until one needs to send, as
  above; adding it again as `monitored` doesn't unblock them, because a monitored account can't send (REQ-010).

Mail the removed account owes for a job that didn't come by its mail keeps the rule above: it is never sent, gets the
history entry "not sent: account removed", and blocks nothing. That covers an email another job sent through the
account, and a question or notice it owed as the notice account when a team member cleared the notice settings and
then removed it. Mail an earlier version already marked "not sent: account removed" stays unsent for good, and its
jobs aren't held.

`mail.accounts.test` SHALL connect and log in to IMAP, and to SMTP for an owned account with an SMTP host, send
nothing, change nothing, and report each result with the server's message on failure.

#### AC-003.1 — Create, test, change, remove

- **Given:** a running daemon and the fake mail server
- **When:** a team member creates an owned account with a password, tests it, adds `@example.com` to its allowlist and
  removes it
- **Then:** the file holds the section after the create and the change, the test reports IMAP and SMTP logged in, the
  password is in no response and not in the file, and after the removal the section and its secrets are gone

**Verification:** test — a service test against the fake mail server.

#### AC-003.2 — A hand edit is never overwritten

- **Given:** the configuration file changed on disk after the daemon read it
- **When:** a team member calls `mail.accounts.change`
- **Then:** the call is refused `conflict` naming the file, and the file keeps the hand edit

**Verification:** test — a service test of the account operations.

#### AC-003.3 — Jobs go on until they need to send

- **Given:** account `intern` removed, with a running request job, a job without the request mark, a To do job and
  another request job of `intern`
- **When:** the running request job goes on and its lead calls `complete_job`; the job without the request mark is
  completed; the To do job starts; a team member calls `jobs.complete` with an answer on the other request job
- **Then:** the running request job is Blocked with the account's line as its reason, the daemon as author and no
  `answer`; the job without the request mark completes and sends nothing; the To do job starts and runs; the team
  member's `jobs.complete` is held the same way as the lead's

**Verification:** test — a service test on the fake model against the fake mail server, in
`test/service/mail_account_removal.test.ts`.

#### AC-003.4 — Naming an account sends the held reply

- **Given:** the job of AC-003.3 Blocked by its lead's held `complete_job`
- **When:** `intern` is added again; `jobs.resume` names a `monitored` account; `jobs.resume` names `intern` with a
  `text`; `jobs.resume` names `intern`, or another owned account
- **Then:** the job stays Blocked after `intern` is added again; naming the `monitored` account, and naming `intern`
  with a `text`, are refused `invalid_input` and the job stays Blocked; naming `intern`, or the other owned account,
  sends the held reply once from it, as written, and the job completes with the lead's answer and justification; the
  fake model gets no further request after the resume

**Verification:** test — a service test on the fake model against the fake mail server, in
`test/service/mail_account_removal.test.ts`.

#### AC-003.5 — A removal found at startup

- **Given:** a Blocked job of `intern` whose question was owed, a Done job whose result reply was owed, and a running
  request job of `intern`
- **When:** the daemon is stopped, `intern` is removed from the configuration file by hand, and the daemon starts
- **Then:** the Blocked job has the account line in its reason; the Done job stays Done with the history entry and
  the daemon's log names it; the running request job blocks when its lead first completes it

**Verification:** test — a service test that stops the daemon, removes the account from `config.toml`, starts it
again, and runs on the fake model against the fake mail server.

#### AC-003.6 — Owed mail is held at removal

- **Given:** account `intern` with a Blocked job's question, an In progress job's owed question and a Done job's result
  reply owed
- **When:** a team member removes `intern`
- **Then:** all three are held; the Blocked job's reason gains the account line; the In progress job blocks at its
  lead's turn end with no reminder; the Done job stays Done; and `mail.accounts.remove` returns the Done job's short
  number

**Verification:** test — a service test on the fake model against the fake mail server, in
`test/service/mail_account_removal.test.ts`.

#### AC-003.7 — A held job takes no other input

- **Given:** a job held for the removed account `intern`, and another job of `intern` whose account is removed and
  added again under the same name before it needs to send
- **When:** a team member calls `conversations.submit` to the held job's lead and `jobs.resume` without an account; an
  agent's `steer` and the front desk's steering tool are aimed at its lead; a team member then cancels it; the other
  job's lead completes it
- **Then:** the submit and the resume are refused `conflict`; the `steer` and the steering tool return an error result
  and their runs go on; the job stays Blocked and its lead's transcript gains nothing; `jobs.cancel` ends it and its
  held mail is never sent; the other job is held when it needs to send

**Verification:** test — a service test on the fake model against the fake mail server, in
`test/service/mail_account_removal.test.ts`.

#### AC-003.8 — A held completion has the block's guard, and a held job holds the rest

- **Given:** `intern` removed
- **When:** a request job's lead calls `complete_job` while an invoked agent still runs; an In progress job holding
  an owed email has its lead call `block_job`, and a team member names an account; a second such job, without the
  request mark, has its lead call `complete_job`, and a team member names an account; a team member calls
  `jobs.complete` with an answer on a request job of `intern` while an invoked agent still runs, and again once the
  invoked agent has ended
- **Then:** the first lead gets an error result naming the invocation and the job stays In progress; the `block_job`
  is held with the lead's reason and the account line, and naming an account sends the owed email and the question and
  leaves the job Blocked with the lead's reason; the second job's `complete_job` is held, and naming an account sends
  the owed email and completes the job; the first `jobs.complete` is refused `invalid_input` and the job stays In
  progress; the second is held, the lead's run ends, and the fake model gets no further request

**Verification:** test — a service test on the fake model against the fake mail server, in
`test/service/mail_account_removal.test.ts`.

#### AC-003.9 — An earlier version's removals stay

- **Given:** a database file from the release before this change, with a job whose mail is marked "not sent: account
  removed"
- **When:** the daemon opens it
- **Then:** the job is not held and the mail is still unsent

**Verification:** test — a service test that opens a file prepared at the earlier job and Email schema versions.

#### AC-003.10 — A held lead's run is aborted at startup

- **Given:** a running request job of the removed account `intern`
- **When:** a team member's `jobs.complete` with an answer is held, and the daemon stops at the crash point between
  the held `jobs.complete` and the abort of the lead's run, then starts again
- **Then:** the lead's unfinished run is aborted before work resumes, the job is still Blocked with its hold, and the
  fake model gets no further request for the lead

**Verification:** test — a crash-point service test, through the crash points the S-004 REQ-018 tests use, on the
fake model against the fake mail server.

#### AC-003.11 — Removing a monitored account holds nothing

- **Given:** a notice address `ops@example.com` sent from the owned account `intern`, and a monitored account `support`
  with triage on and two open triage jobs, one Blocked with its question mailed to the notice address and one In
  progress
- **When:** a team member removes `support`, and then the In progress job's lead blocks it with a mail text
- **Then:** the removal's result names no job; neither job has a hold, and the Blocked job's reason is unchanged; the
  second question goes to `ops@example.com` from `intern`

**Verification:** test — a service test on the fake model against the fake mail server.

### REQ-004 — Sign-in

The daemon SHALL log in to each account by its `auth`:

- `password`: the password the team member gave, from the secrets store. App passwords are passwords.
- `password_command`: the standard output of the command, run as the service account each time a login needs the
  secret, with its trailing line end removed. A command that fails or prints nothing SHALL set the account `failing`
  with the command's exit status, never its output.
- `microsoft`: OAuth with the team's client ID and tenant. `mail.accounts.signin` SHALL return a code and the address
  to enter it at, which a team member uses from any device; when they finish, the account turns `ready`.
- `google`: OAuth with the team's client ID and client secret of a Google "Desktop app" client. `mail.accounts.signin`
  SHALL return an address to open in a browser and the loopback port Google's answer returns to. The daemon SHALL
  listen for that answer on `127.0.0.1` only, on a free port it picks for this sign-in, for at most 10 minutes, and
  accept nothing there but the answer; it is not an S-003 listener and carries no operations. A team member on another
  machine forwards that port, as the manual explains (REQ-025). If no answer arrives in time, the account stays
  `needs_sign_in`.
- `microsoft_app`: app-only access with the team's client ID, tenant ID and client secret, granted to the mailbox by
  the organisation's Microsoft 365 administrator. No person signs in.

The daemon SHALL refresh OAuth access tokens before they expire, with nobody present, and SHALL keep the newest refresh
token each refresh returns (REQ-020). When a provider refuses the refresh token, or no sign-in has happened yet, the
account SHALL turn `needs_sign_in` (REQ-005). `mail.accounts.signin` SHALL be refused `invalid_input` for `password`,
`password_command` and `microsoft_app` accounts; `mail.accounts.test` checks a `microsoft_app` account's access.

#### AC-004.1 — Device code sign-in

- **Given:** an owned account with `auth = "microsoft"` and a fake OAuth provider
- **When:** a team member calls `mail.accounts.signin` and the provider reports the code entered
- **Then:** the call returned a code and an address, the account turns `ready`, and intake starts

**Verification:** test — a service test against the fake mail server and fake OAuth provider.

#### AC-004.2 — Refresh with nobody present

- **Given:** a signed-in OAuth account whose access token expires every few minutes, and a provider that returns a new
  refresh token each time
- **When:** the account works for longer than several token lifetimes, and the daemon restarts in between
- **Then:** the account stays `ready`, and after the restart it uses the newest refresh token

**Verification:** test — a service test against the fake OAuth provider.

#### AC-004.3 — A revoked sign-in

- **Given:** a signed-in OAuth account
- **When:** the provider revokes its refresh token
- **Then:** the account turns `needs_sign_in` with the provider's message, intake for it pauses, and other accounts go
  on

**Verification:** test — a service test against the fake OAuth provider.

### REQ-005 — Account status

Each account SHALL have a status, reported by `mail.accounts.list`, `mail.accounts.get`, the status operation and the
`mail_account_status` delta:

- `connecting`: not checked yet since it was added, changed or the daemon started. Nobody needs to act; the first
  connection turns it into one of the other three.
- `ready`: its last connection and login succeeded.
- `needs_sign_in`: it has no usable secret or token, or the provider refused its sign-in.
- `failing`: anything else stops it, such as an unreachable server, a refused password or a failed password command.

The status SHALL carry the last error and its time, and the time of the last check. A `failing` account SHALL be
retried, first after its check interval and then at doubling pauses of at most 30 minutes, until it connects; a
`needs_sign_in` account SHALL wait for `mail.accounts.signin` or a changed secret. One account's state SHALL NOT stop
or slow another's.

#### AC-005.1 — An outage and its recovery

- **Given:** two owned accounts on the fake mail server
- **When:** the first one's server stops answering for an hour of test time, then answers again
- **Then:** the first shows `failing` with the error, its retries are spaced by growing pauses no longer than 30
  minutes, the second keeps taking in mail, and the first returns to `ready`

**Verification:** test — a service test against the fake mail server under the test clock, with the mail clients'
connection timeout shortened so that no step waits for a length of time.

#### AC-005.2 — A new account connects

- **Given:** a running daemon and the fake mail server, set to answer slowly
- **When:** a team member creates an owned account, and later restarts the daemon
- **Then:** after the create and after the restart, the account shows `connecting` until its first connection ends,
  then `ready`, and both changes reach the feed

**Verification:** test — a service test against the fake mail server.

### REQ-006 — Intake: every new email becomes a job unless its sender is blocked

For each owned account, and each monitored account whose triage switch is on (REQ-010), the daemon SHALL take in every
email, except a reminder email The Intern sent (REQ-030), that arrives in its inbox after intake starts: for an owned
account, its first successful connection, or a change that starts it afresh (REQ-003); for a monitored account, its
triage switch turned on. An email whose sender the account's blocked list names SHALL be skipped (REQ-027). Every other
such email SHALL either reach, in an owned inbox, the open job of its thread (REQ-009), or become exactly one new triage
job (REQ-007). Apart from the reminder emails REQ-030 leaves alone, the blocked list SHALL be intake's only filter:
intake SHALL NOT filter on content, other headers or auto-reply markers. An owned account's email from a sender not
blocked is a team member's request through the `email` way in, since reaching the address makes a team member (ADR-002
decision 1); a monitored account's email is the team's standing request, made when a team member switched its triage on
(REQ-007). Neither is an event (S-007 REQ-014).

Mail already in the inbox when intake starts, and mail in any other folder, SHALL NOT become a job. Intake SHALL NOT
move, flag or delete the email on the server, a skipped one included; agents sort it with the mail tools. A monitored
account whose triage switch is off SHALL have no intake (REQ-010).

#### AC-006.1 — An existing inbox is left alone

- **Given:** an owned account whose inbox on the fake server holds 5,000 messages
- **When:** the account connects for the first time, and then one new email arrives
- **Then:** no job exists for the 5,000, and exactly one triage job exists for the new email

**Verification:** test — a service test against the fake mail server.

#### AC-006.2 — No filter but the blocked list

- **Given:** an owned account with an empty blocked list
- **When:** an ordinary email, an out-of-office reply, a delivery failure report and a mailing-list message arrive
- **Then:** each becomes one triage job, and nothing is sent

**Verification:** test — a service test against the fake mail server.

### REQ-007 — Saving the email and creating the triage job

Before creating the job, the daemon SHALL save the email: the message exactly as received, its text, and each
attachment as a file, byte for byte. Then it SHALL create the job through `jobs.create` with:

- the request: the sender, the subject, the date, the text, and where the saved message and attachments are
- the origin: for an owned account, way in `email`, with the account name, the message's `Message-ID` and the sender,
  which the daemon observes (S-004 REQ-003); for a monitored account whose triage is on, the triage of that account,
  a job source started by the team's standing request, naming the account and the sender and no team member (S-004
  REQ-003; product owner, 2026-12-18, CR-013)
- the account's triage role as the lead's role, with that role's defaults

Either way the job takes the letter `E` (S-004 REQ-002), its email details hold the saved message and its
`Message-ID` (REQ-009), and it is a job that came by email wherever this spec and S-004 say so: its lead is offered
the mark request and set category tools (REQ-008, REQ-028).

The job's agents SHALL be able to read the saved message and attachments as files. An email without a `Message-ID`
SHALL still become a job.

Intake SHALL NOT change when the triage role's seat has no model (S-001 REQ-003): the email is saved and the triage
job is created as above, and its lead waits for a model like a team member's job, with the no-model notice in its
transcript (S-001 REQ-027; S-004 REQ-023). It runs once a model is available (product owner, 2026-11-24, CR-002). A
reply that reaches an open job's lead (REQ-009) waits the same way when that lead has no model.

#### AC-007.1 — The saved email

- **Given:** an owned account
- **When:** an email with a 10 kB PDF and a text attachment arrives
- **Then:** the triage job `E-n` has origin `email` with the account, the `Message-ID` and the sender; its lead is the
  account's triage role; and the lead reads the saved message and both attachments, identical to what was sent

**Verification:** test — a service test against the fake mail server.

#### AC-007.2 — A new email with no model

- **Given:** an owned account whose triage role has no configured model, and pi agent settings that name no default
  model
- **When:** an email arrives, and later the settings name the fake model as the default while the daemon runs
- **Then:** the email is saved and the triage job `E-n` is created, To do, with its lead holding the first input
  followed by the no-model notice and making no model request; after the change, at the daemon's next reading of the
  pi agent folder (S-001 REQ-027) and without a restart, the lead runs on that input

**Verification:** test — a service test against the fake mail server on the fake model, changing the isolated pi agent
folder while the daemon runs.

#### AC-007.3 — A monitored account's triage job

- **Given:** a monitored account `support` with triage on and its triage role `triage`
- **When:** an email from `bo@example.org` arrives in its inbox
- **Then:** one job `E-n` exists; its origin is the triage of `support`, naming the account and `bo@example.org`, and
  names no team member; its lead is seated with `triage`; and the lead reads the saved message

**Verification:** test — a service test against the fake mail server.

### REQ-008 — The triage job

The shipped triage instructions (REQ-019) SHALL give a triage job's definition of done as "a decision is taken about
this email", which the lead writes as its first duty under the job-lifecycle instructions' `lead.md` (S-004 REQ-008).
They SHALL direct it then to read the account's instructions and categories (REQ-026, REQ-028), to pick exactly one
of the account's categories, or none when no category fits, and record it (REQ-028), and to take one of these
decisions, the one the category's action leads to when it picked one:

- **Discard** (spam, auto-replies, delivery failures and the like): complete the job with a justification saying why.
- **Information only:** record what matters, relate the job to others where useful, and complete it.
- **Request:** set the request mark, rewrite the title, description and definition of done (S-004 REQ-004), and hand
  the job off to the role that should do the work (S-001 REQ-006). The job stays one job with one thread.
- **Missing information:** block the job with its question and a mail text for the sender (REQ-014).

The triage job of a monitored account's email takes none of the request decisions: REQ-010 states what it does.

The mark request tool SHALL be a job tool (amending S-004's job tools and REQ-013), offered to the lead of a job that
came by email whatever its role's tool set, and refused for any other agent or job. It sets or clears the request mark
until the job is Done; `jobs.get` and the Job page show the mark. Setting the mark SHALL be refused, with the reason,
for the job of a monitored account's email (REQ-010), and for a job whose sender the account's trusted list doesn't
name while that list is non-empty, unless the sender is the notice address, which always counts as trusted (REQ-027).
The lead then falls back to information only, also when the category it picked hands off. Clearing the mark SHALL
never be refused.

Team members add triage rules as the account's instructions and categories (REQ-026, REQ-028), and for every account
that names a role as instructions and skills of that triage role (S-008). Categories are no rules the daemon
evaluates: the lead picks the category, and the daemon evaluates only the sender lists (REQ-027).

#### AC-008.1 — The mark only on email jobs

- **Given:** a triage job `E-3` whose lead's role names no `mail`, a command-line job `C-4`, and a team role `helper`
- **When:** each lead calls mark request, and then an invoked `helper` agent in `E-3` calls it
- **Then:** `E-3` is marked, and the calls in `C-4` and from the invoked agent are refused with a reason

**Verification:** test — a service test with the fake model.

#### AC-008.2 — Triage decisions with a real model

- **Given:** the shipped `triage` role on a real low-cost model and an owned account with the default set of
  categories
- **When:** a request, a newsletter and an out-of-office reply arrive
- **Then:** each job's definition of done was written by its lead, and each job records one category of the default
  set; the request is marked and handed off with a rewritten definition of done; the other two are completed with a
  justification; only the request gets a reply, after its job is completed

**Verification:** test — a live check over the pi agent login (`npm run test:live:mail`).

#### AC-008.3 — The mark and the sender

- **Given:** an owned account `intern` with `trusted = ["ana@example.com"]`, the notice address `ops@example.com`, a
  triage job from each of `ana@example.com`, `bo@other.org` and `ops@example.com`, and a triage job of a monitored
  account `support` whose triage is on
- **When:** each lead calls mark request to set the mark, and then to clear it
- **Then:** the jobs from `ana@example.com` and `ops@example.com` are marked; the calls for `bo@other.org` and for the
  monitored account's job return an error result with the reason and leave the job unmarked; every call that clears
  the mark succeeds

**Verification:** test — a service test on the fake model against the fake mail server.

### REQ-009 — Job threads

The daemon SHALL record, for each job, the `Message-ID` of every email in its job thread: the one that started it,
every email received into it, and every email The Intern sends from it, by itself or through the send tool. An email
whose sender the arriving account's blocked list names SHALL be skipped before any of what follows, whatever the
job's status (REQ-027). An email arriving in an owned inbox, except a reminder email The Intern sent (REQ-030), whose
`In-Reply-To` or `References` names a recorded `Message-ID` SHALL be saved as in REQ-007 and then:

- when the job isn't Done, reach the job's lead conversation as a follow-up from the sender, with way in `email`
  (S-001 REQ-020, ADR-004), which resumes a Blocked job (S-004 REQ-006); but when the arriving account's trusted list
  is non-empty, doesn't name the sender, and the sender isn't the notice address, become a new triage job related to
  the job instead, reaching no lead (REQ-027; product owner, 2026-12-18, CR-013)
- when the job is Done, become a new triage job related to it (S-004 REQ-009)
- when the job is held for a removed account (REQ-003), become a new triage job related to it, as for a Done job
  (product owner, 2026-12-13, CR-011); once the job is no longer held, replies reach its lead again

An email arriving in the inbox of a monitored account whose triage is on, except a reminder email The Intern sent
(REQ-030), SHALL always become a new triage job and never reach a lead as input. When its `In-Reply-To` or `References` names a recorded `Message-ID` of a job of the same
account, the new job SHALL be related to that job, whatever its status (REQ-010; product owner, 2026-12-18, CR-013).

An email that names no recorded `Message-ID` SHALL become a new triage job, except a reminder email The Intern sent
(REQ-030). Linking SHALL use only these headers and
the daemon's own record, never anything visible in the subject or body (REQ-016).

#### AC-009.1 — Replies reach the open job

- **Given:** triage job `E-5` from `ana@example.com`, Blocked with a question sent to her
- **When:** she replies to the question, and later replies again while the job is In progress
- **Then:** both replies reach `E-5`'s lead as input from her; the first resumed the job; no new job exists

**Verification:** test — a service test against the fake mail server.

#### AC-009.2 — A reply to a Done job, and a reply without headers

- **Given:** a Done job `E-6`
- **When:** a reply in its thread arrives, then an email that quotes it but has no `In-Reply-To` or `References`
- **Then:** the first becomes a new triage job related to `E-6`, the second a new triage job related to nothing, and
  `E-6` is unchanged

**Verification:** test — a service test against the fake mail server.

#### AC-009.3 — A reply to a held job

- **Given:** job `E-7`, held for the removed account `intern`
- **When:** a reply in its thread arrives in another owned account
- **Then:** the reply becomes a new triage job related to `E-7`, and `E-7` stays Blocked with its lead's transcript
  unchanged

**Verification:** test — a service test against the fake mail server.

#### AC-009.4 — A reply from an untrusted sender, and the notice address's reply

- **Given:** an owned account `intern` with `trusted = ["ana@example.com"]` that also sends to the notice address
  `ops@example.com`; triage job `E-8` from `ana@example.com`, In progress; and job `C-9`, Blocked with its question
  mailed to `ops@example.com`
- **When:** `bo@other.org`, copied into `E-8`'s thread, replies in it, and `ops@example.com` replies to `C-9`'s
  question
- **Then:** `bo@other.org`'s reply becomes a new triage job related to `E-8`, and `E-8`'s lead's transcript gains
  nothing; `ops@example.com`'s reply resumes `C-9` as input from `ops@example.com`

**Verification:** test — a service test on the fake model against the fake mail server.

#### AC-009.5 — A reply in a monitored thread

- **Given:** a monitored account `support` with triage on, its Done triage job `E-10` and its In progress triage job
  `E-11`
- **When:** a reply to `E-10`'s email and a reply to `E-11`'s email arrive in `support`'s inbox
- **Then:** each becomes a new triage job, related to `E-10` and to `E-11` in turn, and `E-11`'s lead's transcript
  gains nothing

**Verification:** test — a service test against the fake mail server.

### REQ-010 — Monitored accounts: triage only while switched on, and never send

The daemon SHALL never create a job, or give input to a job, from an email in a monitored account whose triage switch is
off. While the switch is on, the daemon SHALL take in each email that arrives in the account's inbox after the switch
was turned on (REQ-006), start one triage job for it unless its sender is blocked (REQ-027) or it is a reminder email
The Intern sent (REQ-030), and never give it to a lead as input (REQ-009). Turning the switch off SHALL stop intake.
Turning it on again SHALL start afresh, so mail that arrived while it was off starts nothing. The switch is the team's
standing request: a team member asked for these jobs by switching triage on, as a team member asks for scheduled runs by
adding a schedule entry (REQ-007; product owner, 2026-12-18, CR-013).

The triage job of a monitored account's email SHALL NOT take the request mark (REQ-008), so it owes no result reply
(REQ-015). Its shipped instructions and the account's section of its lead's prompt (REQ-019, REQ-026) direct its lead
to move the email to its category's folder, to save a draft answer when the category says so, and to complete the job
with a short summary of the email as its answer, which, with the category on the Done job, tells the front desk and
other agents what is in the mailbox without reading it; and to create no follow-up job and hand off to no role. The
daemon doesn't enforce that last direction: nothing refuses a handoff or a new job for that lead (CR-013 decision 16).
A question that lead blocks with goes to the notice address (REQ-014), and the answer from the notice address arrives
in the notice account, an owned account, and resumes the job there (REQ-009).

No operation or tool of The Intern SHALL send from a monitored account, and the send tool SHALL be refused there before
anything reaches the server. An agent that reads a monitored account may still create a follow-up job (S-004 REQ-003);
its origin names the agent's conversation, not email.

This holds for The Intern's own paths. An agent whose role's tool set names `bash` acts with the service account's
access, as ADR-002 decision 4 states; this spec puts no limit on it and adds no instruction about it (product owner
ruling).

#### AC-010.1 — Send refused, nothing reaches the server

- **Given:** a monitored account whose triage is off on the fake server, and a job whose lead has the mail tools
- **When:** the lead calls send on it, and a reply to one of its messages arrives in that mailbox
- **Then:** the send is refused with a reason, the fake server's SMTP side received nothing, and no job and no input
  came from the reply

**Verification:** test — a service test against the fake mail server.

#### AC-010.2 — Sort and draft a monitored mailbox

- **Given:** a monitored account `support` whose triage is off, with ten messages, and a scheduled job whose lead has
  the mail tools
- **When:** the lead moves three to an existing folder, flags two and saves two drafts replying to messages
- **Then:** the fake server shows the moves, the flags and the two drafts in the Drafts folder, nothing was sent, and
  no job came from the account's mail

**Verification:** test — a service test against the fake mail server.

#### AC-010.3 — The triage switch

- **Given:** a monitored account `support` whose triage is off, with three messages in its inbox
- **When:** a team member turns its triage on and an email arrives; turns it off and a second email arrives; turns it
  on again and a third email arrives
- **Then:** the three earlier messages start nothing; the first and the third email each start one triage job; the
  second starts nothing, also after the switch is on again

**Verification:** test — a service test against the fake mail server.

#### AC-010.4 — A monitored job sends nothing, and its question goes to the notice address

- **Given:** a monitored account `support` with triage on, a notice address `ops@example.com` sent from the owned
  account `intern`, and a triage job of `support` from `bo@example.org`
- **When:** its lead blocks the job with a mail text, `ops@example.com` replies to the question, and the lead completes
  the job with an answer
- **Then:** the question went to `ops@example.com` from `intern`, and nothing went to `bo@example.org`; the reply
  resumed the job as input from `ops@example.com`; the completion sent nothing; nothing was sent from `support`

**Verification:** test — a service test on the fake model against the fake mail server.

### REQ-011 — The mail tools

A role SHALL be able to name `mail` in its tool set (amending S-001 REQ-003), and an agent of such a role SHALL be
offered the mail tools of Interfaces in a job's conversation. The front desk SHALL NOT be offered them. The mark
request tool is a job tool (REQ-008), not one of them. Every tool
names an account and SHALL be refused with a reason for an unknown account, an account that isn't `ready`, a folder
that doesn't exist, or a file it can't read. In addition:

- move messages SHALL accept only existing folders, and no tool SHALL delete for good, empty a folder or expunge
- save draft SHALL put the draft in the account's Drafts folder and send nothing
- send SHALL be offered for owned accounts with an SMTP host only, check every recipient (REQ-012), put one copy in
  the account's Sent folder, and join the job thread (REQ-009)
- save attachments SHALL write files byte for byte, and refuse to overwrite an existing file

A tool call with the same tool call id SHALL act once, as for S-004's job tools.

#### AC-011.1 — The tools only where the tool set names them

- **Given:** a role `reader` whose tool set is `read` and `mail`, and `bob`, whose tool set doesn't name `mail`
- **When:** an agent of each is seated in a job, and the front desk is listed
- **Then:** only the `reader` agent is offered the mail tools

**Verification:** test — a service test with the fake model.

#### AC-011.2 — No permanent deletion

- **Given:** an owned account and an agent with the mail tools
- **When:** it moves a message to Trash, and asks to move one to a folder that doesn't exist
- **Then:** the first is in Trash on the fake server and not expunged, and the second is refused with a reason

**Verification:** test — a service test against the fake mail server.

### REQ-012 — The allowlist

Every email The Intern sends from an owned account, by itself or through the send tool, SHALL go only to recipients
the account's allowlist allows. An entry is a full address, matched without regard to letter case, or `@domain`,
matching every address at that domain and not its subdomains. An empty or missing list allows anyone. The notice
address is always allowed.

When any recipient of an email isn't allowed, the daemon SHALL send none of it, tell the agent why when the send tool
asked, record the held-back email in the job's history, and send one held-back notice to the notice address naming
the account, the recipients that weren't allowed and the subject (REQ-013).

#### AC-012.1 — Held back

- **Given:** an owned account with `allow = ["@example.com"]` and a notice address
- **When:** an agent sends to `ana@example.com` and `bo@other.org` in one call
- **Then:** nothing reaches either, the agent is told `bo@other.org` isn't allowed, the job's history records the
  held-back email, and the notice address receives one notice

**Verification:** test — a service test against the fake mail server.

#### AC-012.2 — Matching

- **Given:** `allow = ["Ana@Example.com", "@team.org"]`
- **When:** the rules are checked for `ana@example.com`, `x@team.org`, `x@dev.team.org` and `ana@example.org`
- **Then:** the first two are allowed and the last two are not

**Verification:** test — a unit test.

### REQ-013 — The notice address

The notice settings SHALL name one address and one owned account with an SMTP host to send from; `mail.notices.set`
SHALL refuse any other account `invalid_input`. The notice address SHALL NOT be the address of any owned account, nor
of any monitored account whose triage switch is on, compared without regard to letter case as in REQ-012, because the
notice mail would land in an inbox with intake and start another job, and so on. No account's blocked list SHALL match
it either, so no team member can cut off the answers to The Intern's questions (REQ-027). `mail.notices.set`,
`mail.accounts.create`, `mail.accounts.change` and loading the configuration file SHALL refuse each of these pairings
`invalid_input`, from either side: turning a monitored account's triage on, or adding a blocked entry, is refused as
setting the notice address is. The notice address SHALL receive:

- a held-back notice for each email the allowlist holds back (REQ-012)
- a refused-mail notice for each email the mail server permanently refuses, unless that email went to the notice
  address itself (REQ-022), and for each result reply the daemon refuses as too large to store (REQ-015)
- the blocked question of any job that has no allowed email sender to ask (REQ-014), in a thread of its own for that
  job, which joins the job thread (REQ-009)
- each reminder S-011 REQ-005 sends to it (REQ-030)
- one pi agent error notice each time a pi agent error starts (S-002 REQ-024), with the model, the message, since when
  and what to do. A later failure while the error lasts sends none. Sending it needs no model (product owner,
  2026-12-30, CR-014)

When no notice address is set, the notices and the blocked questions are not mailed, and a due reminder for the notice
address waits (S-011 REQ-009); held-back emails and blocked questions are still in the job's
history, on the Job page and in `bob`.

#### AC-013.1 — A command-line job's question

- **Given:** a notice address `ops@example.com` sent from `intern`, and a job `C-7` created from the command line
- **When:** `C-7`'s lead blocks it with a mail text, and `ops@example.com` replies to the question
- **Then:** the mail text went to `ops@example.com` from `intern`, and the reply resumed `C-7` as input from
  `ops@example.com`

**Verification:** test — a service test against the fake mail server.

#### AC-013.2 — A notice address at an inbox with intake

- **Given:** an owned account `intern@example.com`, and a monitored account `support` at `help@example.com` whose
  triage is off
- **When:** a team member sets the notice address to `intern@example.com`; sets it to `help@example.com` and then
  turns `support`'s triage on; and, before a restart, a hand edit sets the notice address to `intern@example.com`, and
  another turns `support`'s triage on with the notice address `help@example.com`
- **Then:** the first call and the triage change are refused `invalid_input`, the notice address `help@example.com`
  is set while `support`'s triage is off, and each start stops with an error naming the key

**Verification:** test — a service test of the account operations.

#### AC-013.3 — A pi agent error notice

- **Given:** a notice address `ops@example.com` sent from `intern`, and a daemon whose model requests end in a model
  error; in a second case, no notice address
- **When:** two leads have a request fail on the same model; the error then clears, and a third request fails on that
  model
- **Then:** `ops@example.com` gets one email for the first two failures and one more for the third, each with the model,
  the message, since when and what to do; in the second case no email is sent, and `daemon.status` reports the error all
  the same

**Verification:** test — a service test on the fake model and the fake mail server.

### REQ-014 — The blocked question by email

When a lead blocks its job (S-004 REQ-006) and the question can be mailed, the block job tool SHALL require a mail
text, and the daemon SHALL send that mail text:

- to the job's sender, as a reply in the job thread, from the account the job came through, when the job came by email,
  the account can send, and the allowlist allows the sender
- otherwise, to the notice address, from the notice account, in a thread of its own for the job, when one is set

When the job came by email through a removed owned account, the question SHALL be held as REQ-003 states, in place of
going to the notice address (CR-011). The question of a monitored account's triage job goes to the notice address, since
a monitored account can't send (REQ-010), also after that account is removed (CR-013). The question can be mailed when
one of these two destinations exists. A mail text equal to the last one mailed for the job SHALL NOT be mailed again, so
an auto-reply that resumes the job can't start a loop. A block the daemon makes itself (S-004 REQ-008) SHALL NOT be
mailed. The subject SHALL be the subject of the email that started the job, or, for a job that didn't come by email, the
first line of the mail text, never the job's title. A reply resumes the job (REQ-009), unless the job is held (REQ-003).
The Blocked reason SHALL wait on the Job page and in `bob` whether or not a question was mailed.

#### AC-014.1 — To the sender

- **Given:** a triage job from `ana@example.com` through `intern`, with `ana@example.com` allowed
- **When:** its lead blocks it with the reason "Ana's request names no server; see C-2" and the mail text "Which
  server do you mean?"
- **Then:** Ana receives one email, a reply in her thread with the mail text only, and the job's history records it

**Verification:** test — a service test against the fake mail server.

#### AC-014.2 — No loop, no daemon blocks

- **Given:** the job of AC-014.1, Blocked with its question mailed
- **When:** an out-of-office reply resumes it and the lead blocks again with the same mail text; later the reminder rule
  blocks it (S-004 REQ-008)
- **Then:** no further email is sent, and both blocks are in the job's history

**Verification:** test — a service test against the fake mail server.

#### AC-014.3 — A mail text is required

- **Given:** the job of AC-014.1
- **When:** its lead calls block job with a reason and no mail text
- **Then:** the call is refused with a reason, and the job stays In progress

**Verification:** test — a service test with the fake model.

### REQ-015 — The result reply

When a job that came by email, with the request mark set, is completed (resolution `completed`), the daemon SHALL send
the job's answer (S-004 REQ-025) to the job's sender as a reply in the job thread, from the account the job came
through, when that account can send and the allowlist allows the sender; when the account was removed, the reply is
held and the job blocked as REQ-003 states, also for a team member's `jobs.complete` with an answer (CR-011). The reply
SHALL attach the kept copy of each
file the answer attaches, each under its file name only, never its original path (REQ-016). So a request that asks for
a file gets one email, the result reply, and not the agent's own send and then the result reply (product owner,
2026-12-01, CR-004). The complete job tool requires an answer for every job (S-004 REQ-013). A team member's
`jobs.complete` MAY give one, as text with no files, through `bob jobs complete --answer` or the Job page's complete
action; without it, no reply is sent and the history records "result reply not sent: no answer". A job without the
mark, or a cancelled job, SHALL send nothing. The justification is never mailed.

The daemon stores each email it sends before sending it, and one stored email holds at most 1,000,000,000 bytes. A
result reply whose message would be larger SHALL NOT be stored or sent: the daemon refuses it itself, as a mail server's
permanent refusal is handled (REQ-022), recording a `refused` history entry with its own reason in place of a server's
message (S-004 Interfaces) and sending one refused-mail notice to the notice address when one is set (REQ-013, REQ-022).
The job's answer and its kept files are unchanged, and the files stay downloadable from the Job page (S-006 REQ-003;
ADR-016 decision 5).

#### AC-015.1 — Only a completed request answers

- **Given:** three triage jobs from allowed senders: one marked and completed with an answer, one unmarked and
  completed with an answer, one marked and cancelled by a team member
- **When:** each reaches Done
- **Then:** only the first sender receives a reply, in their thread, with the answer and not the justification

**Verification:** test — a service test against the fake mail server.

#### AC-015.2 — One email with the attached file

- **Given:** a marked triage job from an allowed sender whose lead wrote `out/report.pdf` in its workspace
- **When:** the lead completes the job with an answer attaching `out/report.pdf`, and the workspace file is then deleted
  before the reply goes out
- **Then:** the sender receives exactly one email from the job, the result reply in their thread, whose text is the
  answer and whose one attachment is named `report.pdf` and is identical to the file at completion; no part of the
  email holds the file's path

**Verification:** test — a service test against the fake mail server on the fake model, holding the send until the
file is deleted.

#### AC-015.3 — A result reply too large to store

- **Given:** a marked triage job from an allowed sender, a notice address, and a test bound on a stored email lowered
  below the size of the reply its answer's file makes
- **When:** the lead completes the job with an answer attaching that file
- **Then:** the fake server receives no reply; the job's history holds a `refused` entry with the daemon's reason; the
  notice address receives one refused-mail notice; and `jobs.answer.read` still returns the kept file

**Verification:** test — a service test against the fake mail server on the fake model, with the stored email's bound
lowered for the test.

### REQ-016 — No internals in mail

What the daemon itself puts in an email (the headers, the `Message-ID`, the held-back, refused-mail and pi agent error
notices) SHALL contain no short number, job, conversation or request ID, role name, tool name or path of saved mail, and
the daemon SHALL add no header beyond the standard ones and, on a reminder email, `Auto-Submitted` (REQ-030; S-011
REQ-008). A file the result reply attaches SHALL carry its file name only, never its original path. The daemon SHALL
never mail a Blocked reason or completion justification, which are written for the team; only a lead's mail text, a
job's answer and a reminder's text are mailed (REQ-014, REQ-015, REQ-030).

The shipped common prompt SHALL tell agents that mail they send or draft shows none of these, and the job-lifecycle
instructions' `lead.md` and the shipped triage instructions (REQ-019; S-008 REQ-001) SHALL tell them that mail texts and
answers show none of these, and an answer no file path either, unless the person they write to asked for one. This
holds for the answer of every job, whatever its origin, mailed or not (S-004 REQ-025).

#### AC-016.1 — What the daemon adds is clean

- **Given:** every email the service tests of this spec cause The Intern to send, with leads whose reasons and
  justifications hold short numbers and paths, and a command-line job titled "Fix the C-7 regression" whose question
  goes to the notice address; the pi agent error notices are among them
- **When:** a check scans subjects, bodies and headers
- **Then:** no email holds a reason, a justification or a job title, and nothing the daemon added holds a short
  number, an ID, a role or tool name, a saved-mail path, or an attached file's path

**Verification:** test — a check run over the sent mail of the service tests.

#### AC-016.2 — Agent-written mail

- **Given:** the shipped instructions on a real low-cost model
- **When:** a request job is worked, blocked with a question and completed, and its agent writes to the sender with the
  send tool
- **Then:** no mail text, answer or sent email names a job number or internal name

**Verification:** test — a live check over the pi agent login (`npm run test:live:mail`).

### REQ-017 — The `bob mail` commands

The `mail` group SHALL leave S-005's reserved groups and hold the commands of Interfaces. `bob mail list` SHALL print
each account's name, address, kind, status, last check and triage summary; `bob mail show` its settings, the triage
switch and triage role, the instructions, the categories in force and whether they are the default set, the blocked,
trusted and allow lists, the skip count with the time of the last skip, the status and the last error, never a secret;
`bob mail signin` SHALL print the code and address, or the address to open, and wait until the account is `ready` or the
sign-in fails. A secret SHALL be read without echo or from standard input, never from a flag or the environment.
`bob mail create` and `bob mail change` SHALL take every setting of REQ-001 and the instructions as the flags of
Interfaces.
`bob mail change --categories <file>` SHALL send the file's JSON list, or standard input's for `-`, as the account's
whole list of categories in one change, to which REQ-001's rules apply as for any caller. `bob jobs list --mail` SHALL
filter by account, and `bob jobs list --category` by category (REQ-028). `bob mail remove` SHALL print the short numbers
of the Done jobs whose result reply the removal held (REQ-003; CR-011).

#### AC-017.1 — The commands

- **Given:** a running daemon and the fake mail server
- **When:** a team member runs `bob mail create intern --kind owned ... --block @spam.example --instructions "..."`
  typing the password, then `list`, `show`, `test`, `change --allow @example.com --trust ana@example.com --unblock
  @spam.example`, `change intern --categories -` given the categories `show intern --json` printed with one renamed,
  `change intern --categories` with a file holding a category whose action is `draft`, `notices set`, `bob jobs list
  --mail intern --category Request` and `remove`
- **Then:** each prints what this requirement names, `show` printing the instructions, the categories, both sender
  lists, the allowlist and the skip count; the renamed category is in force; the file with `draft` is refused
  `invalid_input` naming the category and the key; `--json` gives the same data, no output holds the password, and a
  refused call exits with S-005's code for it

**Verification:** test — a command-line service test.

#### AC-017.2 — The numbers a removal held

- **Given:** account `intern` with a Done job's result reply owed
- **When:** a team member runs `bob mail remove intern`
- **Then:** the command prints that job's number, and `--json` gives the same data

**Verification:** test — a command-line service test.

### REQ-018 — The Mail page and email on the Job page

The Mail page SHALL list the accounts, one row each with its name, kind, address, status and a one-line summary of
its triage (on or off, the triage role, the number of categories and the mail skipped), updated from the feed, with
"Add an account" and the notice settings on the same page. It SHALL let a team member do what the `bob mail` commands
do: create, change, test, sign in, remove, and set the notice settings.

- **Adding an account** SHALL be a sequence of steps: the kind; then the provider and the address, with the server
  values filled in for known providers; then the sign-in or the password; then a connection test.
- **The account page** SHALL have four tabs. *Triage*: the triage switch of a monitored account, the triage role, the
  instructions editor, and the categories as an ordered list a team member adds to, edits, reorders and removes from,
  with buttons that work from the keyboard; editing a category shows its name, description, action and folder, and
  the folder field suggests the mailbox's folders of a `ready` account (REQ-029) and says when the name typed is a new
  folder that will be created. *Senders*: the blocked and trusted senders, each a list of entries with one box to add
  an address or a domain and one sentence above it that says what the list does, and the skip count with the time of
  the last skip, updated from the feed without a reload (REQ-027). *Sending*, for an owned account: the allowlist,
  edited the same way, and whether the account can send. *Connection*: the servers, the sign-in, the check interval,
  the test and the removal.
- **Addresses.** The list, the add sequence and each tab of an account SHALL have their own address under
  `/ui/#/mail` (Interfaces), so a tab can be linked and the browser's back button works.
- **Saving.** Each tab SHALL save on its own and say what it saved. A refused entry SHALL be shown next to the box that
  holds it. The instructions editor SHALL keep the typed text when the file changed on disk and offer the text on
  disk, as S-008 REQ-013's file editing does (REQ-026).

Sign-in SHALL show the Microsoft code and address, or a link to Google's sign-in. A secret field SHALL never be filled
from the service. The Job page of a job that came by email SHALL show the account, sender, subject, saved message, the
name and size of each attachment, the job thread, the request mark and the category (REQ-028). It SHALL offer no
download of an attachment: only the job's agents read attachments, as files (REQ-007). After a removal, the Mail page
SHALL show the short numbers of the Done jobs whose result reply it held (REQ-003); the Job page's answer form of a held
job asks for an owned account, as S-006 REQ-004 states (CR-011).

#### AC-018.1 — The page

- **Given:** a browser on the Mail page and the fake mail server
- **When:** a team member creates an owned account, tests it, signs in a `microsoft` account against the fake provider
  and opens the Job page of a triage job whose lead recorded a category
- **Then:** the account appears in the list `ready` without a reload, with its kind, address and triage summary; the
  code and address show during sign-in; and the Job page shows the email, each attachment's name and size with no
  download link, the request mark and the category

**Verification:** test — a web test.

#### AC-018.2 — The numbers a removal held, on the Mail page

- **Given:** a browser on the Mail page, and account `intern` with a Done job's result reply owed
- **When:** a team member removes `intern` on the page
- **Then:** the page shows that job's number

**Verification:** test — a web test.

#### AC-018.3 — The add sequence

- **Given:** a browser on the Mail page and the fake mail server
- **When:** a team member opens "Add an account", picks an owned account and then Microsoft with an address; starts
  again, picks an owned account on the fake server's host with a password, and runs the connection test
- **Then:** the sequence opens at its own address; the step after Microsoft is picked shows Microsoft's server values
  filled in; the second sequence ends with the test reporting IMAP and SMTP logged in, and the account is in the list

**Verification:** test — a web test.

#### AC-018.4 — The Triage tab

- **Given:** a browser at the Triage tab's address of a `ready` monitored account `support` whose triage is off, with
  the default set and a folder `Receipts` in its mailbox, and a team role `sorter`
- **When:** a team member turns triage on and sets the triage role to `sorter`; types instructions while a hand edit
  changes the account's instruction file, and saves; then, using only the keyboard, adds a category, types `Rec` in
  its folder field and picks `Receipts`, adds another with the folder `Receipts/2027`, moves it up and saves
- **Then:** the tab says what it saved; the switch and the role are saved; the instructions save keeps the typed text
  and offers the text on disk; the folder field suggests `Receipts`, and says that `Receipts/2027` is a new folder that
  will be created; `mail.accounts.get` returns the categories in the new order; and after the team member opens the
  Senders tab, the browser's back button returns to the Triage tab

**Verification:** test — a web test.

#### AC-018.5 — The Senders and Sending tabs

- **Given:** a browser on the Senders tab of an owned account `intern`, the notice address `ops@example.com`, and the
  fake mail server
- **When:** a team member adds `@spam.example` to the blocked senders, adds `ana@example.com` to the trusted senders
  and removes it again, and adds `ops@example.com` to the blocked senders; adds `@example.com` to the allowlist on the
  Sending tab; and an email from `x@spam.example` arrives
- **Then:** each saved entry shows in its list and the tab says what it saved; the `ops@example.com` entry is refused,
  with the message beside the blocked senders' box; the skip count shows 1 with the time of the email, without a
  reload; the allowlist holds `@example.com`

**Verification:** test — a web test.

### REQ-019 — The shipped `triage` role

The Intern SHALL ship a `triage` role (amending S-001 REQ-001 and S-008 REQ-001), whose tool set is `read` and `mail`,
whose default skills are `about-the-intern`, and whose instructions direct the agent to:

- read the saved email and its attachments, the duty to write a definition of done first coming from the
  job-lifecycle instructions' `lead.md` (S-004 REQ-008)
- follow the account's instructions, which win over the role's where they differ (REQ-026)
- pick one of the account's categories, or none when none fits, record it with the set category tool, and move the
  email to the category's folder when it names one (REQ-028, REQ-029)
- take one of the decisions of REQ-008, and set the request mark only when the email asks The Intern for something
- for a monitored account's job, sort the email, save a draft answer when the category says so and complete with a
  short summary of the email as its answer; set no request mark, create no follow-up job and hand off to no role
  (REQ-010)
- write mail texts and answers for the person who will read them
- close a discarded or information-only email with a short answer, though no one is mailed it (REQ-015; S-004
  REQ-025), the general completion rule coming from `lead.md`
- for a request, rewrite the job so that its definition of done states the work, and hand off to a suitable role
- show no internals in any mail it writes (REQ-016)
- follow the team's own triage instructions and skills

A team member SHALL be able to change the role's instructions, tool set and defaults like any shipped role's (S-001
REQ-003, S-008).

#### AC-019.1 — The shipped instructions match

- **Given:** the shipped `triage` instruction file
- **When:** a reviewer reads it against this requirement
- **Then:** it covers reading, the account's instructions winning over the role's, picking and recording one
  category or none, the move to the category's folder, the four decisions, the request mark, a monitored account's job
  that sorts, drafts and summarises with no mark, no follow-up job and no handoff, mail texts and answers, a short
  answer that closes a discarded or information-only email, the rewrite and handoff, no internals, and the team's own
  rules

**Verification:** inspection — the shipped instruction file; a unit test checks the role's tool set.

### REQ-026 — Account instructions

Each mail account, owned or monitored, SHALL have triage instructions: free text a team member writes, kept as the
account's instruction file in the internal folder (S-008 REQ-002), apart from the configuration file (REQ-002). A team
member SHALL read and change them on the Mail page (REQ-018), with `bob mail` (REQ-017), through the front desk (S-001
REQ-022) and by editing the file. A create or change that gives them SHALL write the file. A change SHALL give them with
the version token `mail.accounts.get` returned, and SHALL be refused `conflict` when the file changed since, so a hand
edit is never overwritten, as for a role's instructions (S-008 REQ-007). Empty text leaves the account with no
instructions. Removing an account SHALL delete its file. An account removed from the configuration file by hand leaves
its file behind, and nothing SHALL read that file until an account of the same name exists again (REQ-025).

The lead of a triage job SHALL get the account's instructions and categories (REQ-028) in its system prompt, in a
section of its own after its role's instructions, which says that where the two differ the account's instructions win
for that account (S-008 REQ-007). The daemon SHALL read the file again before each model request, so a hand edit
reaches the lead's next model request with no restart. Only a lead seated with the role the triage job started with
SHALL get the section: after a handoff the next lead doesn't, and a lead seated again with the starting role gets it
again (product owner, 2026-12-18, CR-013 decision 15). A missing or empty file SHALL leave the instructions out of the
section, with no diagnostic, and the account then triages as it did with no instructions.

The account keeps its triage role (REQ-001): the role says how to triage in general, and the account's instructions
say what this mailbox is for. A role has no categories.

#### AC-026.1 — Create, change and remove the instructions

- **Given:** a running daemon
- **When:** a team member creates an owned account `intern` with instructions; reads it with `mail.accounts.get`;
  changes the instructions with the version token it returned; edits the file by hand and changes them again with the
  token read before the edit; changes them to empty text; and removes the account
- **Then:** the file holds each saved text and the configuration file holds none of it; the change with the old token
  is refused `conflict` and the file keeps the hand edit; after the empty change `mail.accounts.get` returns no
  instructions; after the removal the file is gone

**Verification:** test — a service test of the account operations.

#### AC-026.2 — The triage lead's prompt

- **Given:** an owned account `intern` with instructions and two categories, its triage role `triage`, and a team role
  `helper`
- **When:** an email arrives and its triage lead makes a model request; the instruction file is edited by hand and the
  lead makes another; the lead hands off to `helper`, which makes one; and a team member seats `triage` again in the
  lead conversation, which makes one
- **Then:** the first request's system prompt holds the account's section, with the instructions and both
  categories, after the role's instructions; the second holds the edited text, with no restart; `helper`'s request
  holds no account section; the request after `triage` is seated again holds it

**Verification:** test — a service test on the fake model, reading the system prompt of each model request.

### REQ-027 — Sender lists

Each mail account SHALL have two sender lists, the blocked senders and the trusted senders (REQ-001). They act at
intake, so only on an owned account and on a monitored account whose triage switch is on; the refusal of a blocked
entry that matches the notice address holds for every account. Their entries SHALL be written and matched as the
allowlist's are (REQ-012): a full address, matched without regard to letter case, or `@domain`, which matches every
address at that domain and not its subdomains. The sender SHALL be the first address of the email's `From` header. An
email with no `From` address SHALL match no list, and a sender on both lists SHALL be blocked.

- **Blocked senders.** An email whose sender the account's blocked list matches SHALL be skipped: the daemon SHALL NOT
  save it, start a job from it or give it to a lead, whatever thread it belongs to, a reply to an open, Done or held job
  included, and intake SHALL NOT move, flag or delete it on the server, where an agent with the mail tools can still
  find it. The block has no exception but a reminder email The Intern sent, which intake leaves alone before it reads
  the lists and doesn't count (REQ-030). The daemon SHALL count the skipped emails per account and keep the time of the
  last one, counting each skipped email once (REQ-021). `mail.accounts.list`, `mail.accounts.get`, `bob mail show` and
  the Mail page SHALL show the count and the time, and the `mail_account_status` delta SHALL carry them, so the Mail
  page updates them without a reload. A blocked entry that matches the notice address SHALL be refused `invalid_input`,
  and so SHALL a notice address that an account's blocked list matches (REQ-013).
- **Trusted senders.** When an owned account's trusted list is non-empty, only an email whose sender it names, or whose
  sender is the notice address, SHALL be able to get the request mark (REQ-008), and a reply from any other sender in
  the thread of an open job SHALL become a new triage job related to that job (REQ-009). The list read is the one of the
  account the email arrives in. A reminder that a sender the list doesn't name asked for goes to the notice address
  (S-011 REQ-005). An empty or missing list lets any sender ask, as before CR-013. On a monitored account the trusted
  list has no effect: its jobs take no request mark, and replies in its threads always become new jobs (REQ-010).

The lists match a header that a sender can forge: they filter mail and prove nothing about who sent it, as the manual
says (REQ-025). The daemon evaluates these lists and no other rule about mail (REQ-008).

#### AC-027.1 — Blocked mail is skipped and counted

- **Given:** an owned account `intern` with `blocked = ["@spam.example"]`, and three jobs whose email came from
  `x@spam.example` before that entry was added: `E-1` In progress, `E-2` Done and `E-3` held for a removed account
- **When:** a new email from `x@spam.example` arrives in `intern`'s inbox, and then a reply from it in each of the
  three jobs' threads
- **Then:** no job is created, no lead's transcript gains anything, no email is saved and no job's history changes;
  the four messages are still in the inbox on the fake server, not moved and not flagged; and `mail.accounts.get`
  returns a skip count of 4 with the time of the last one

**Verification:** test — a service test against the fake mail server.

#### AC-027.2 — Matching the sender

- **Given:** `blocked = ["@spam.example"]` and `trusted = ["Ana@Example.com", "@spam.example"]`
- **When:** the rules are checked for an email whose `From` header is `Ana <ana@example.com>, x@spam.example`, one from
  `x@spam.example`, one from `bo@dev.spam.example`, and one with no `From` address
- **Then:** the first's sender is `ana@example.com`, trusted and not blocked; the second is blocked although trusted;
  the third is neither; the fourth matches neither list

**Verification:** test — a unit test.

#### AC-027.3 — The notice address can't be blocked

- **Given:** the notice address `ops@example.com` sent from the owned account `intern`, and a monitored account
  `support`
- **When:** a team member adds `ops@example.com`, and then `@example.com`, to `intern`'s blocked senders; clears the
  notice settings, adds `@example.com` to `support`'s blocked senders and sets the notice address to
  `ops@example.com` again; and, before a restart, a hand edit writes that pairing into the configuration file
- **Then:** both blocked entries are refused `invalid_input` naming the key; setting the notice address is refused
  `invalid_input`; the start stops with an error naming the key

**Verification:** test — a service test of the account operations.

### REQ-028 — Triage categories

Each mail account SHALL have an ordered list of triage categories (REQ-001). A category has a name, a description of
the mail that belongs to it, and what to do with it:

- an owned account's actions: discard, record as information, hand off as a request (to the role the category names,
  or to the role the lead chooses when it names none), or ask the sender for missing information;
- a monitored account's actions: discard, record as information, or record and save a draft answer;
- for either kind, in addition: move the email to the category's folder, when it names one (REQ-029).

The four decisions of REQ-008 are what an owned account's actions lead to. A category that hands off stays under the
trusted list: for a sender the list doesn't name, the mark is refused and the lead falls back to information (REQ-027).

The Intern SHALL ship a default set of categories for each kind, matching the decisions triage takes without
categories. For an owned account: "Spam and automatic mail" (discard), "For information" (record), "Request" (hand off
to the role the lead chooses) and "Missing information" (ask the sender). For a monitored account: "Spam and automatic
mail" (discard), "For information" (record) and "Needs a reply" (record and save a draft answer). Every account starts
with the default set of its kind. An account whose configuration names no categories SHALL use the default set of its
kind in the running version, so an upgrade that changes the set reaches it. The first change of an account's
categories, through any operation, SHALL write the whole list into the account's configuration. Changing one account's
categories SHALL change no other account's (CR-013 decision 17). An account whose list is written empty SHALL triage
with no categories, by its instructions alone.

The lead of a triage job SHALL record the category it picks with the set category job tool. The tool SHALL be offered
to the lead of a job that came by email, whatever its role's tool set, and refused to any other agent or job, as the
mark request tool is (REQ-008). It sets or clears the category until the job is Done. A name that isn't one of the
account's categories in force SHALL be refused, with a reason that lists them, so an account whose list is empty
refuses every name; clearing SHALL never be refused. No operation SHALL let a team member set the category.

The job SHALL keep the category's name as text, so a category renamed or removed later leaves the jobs it named as
they are. Each change of it SHALL get a history entry, and the "job changed" delta SHALL carry it (S-004 REQ-011,
REQ-015). `jobs.get`, `bob jobs show` and the Job page SHALL show it; `jobs.list`, `bob jobs list --category` and the
front desk's list jobs tool SHALL filter by it; and the Board's search SHALL match it (S-004 REQ-014, REQ-021; S-005
REQ-004; S-006 REQ-002, REQ-003).

Removing a role that a category names is refused `conflict`, naming the account (REQ-001).

#### AC-028.1 — The default set, the first change and an empty list

- **Given:** owned accounts `intern` and `sales` and a monitored account `support`, none of which names categories
- **When:** `mail.accounts.get` reads each; a team member renames `intern`'s "Request" to "Work request"; reads all
  three again; writes `support`'s categories as an empty list; and the lead of a `support` triage job calls set
  category with "For information"
- **Then:** `intern` and `sales` first return the owned default set and `support` the monitored one, each marked as the
  default set; after the rename the configuration file holds `intern`'s whole list with "Work request", and `intern`
  is no longer marked as the default set, while `sales` and `support` still are; the set category call is refused,
  with a reason that names no category

**Verification:** test — a service test of the account operations on the fake model.

#### AC-028.2 — The category rules

- **Given:** an owned account and a monitored account
- **When:** the rules are checked for two categories named `Invoices` and `invoices`, a category with no description,
  a monitored account's category with action `hand_off`, an owned account's category with action `draft`, a category
  with action `record` and a role, a category with action `hand_off` and no role, and a category with the folder
  `Invoices/2027`
- **Then:** the duplicate name is refused naming the category and `name`; the missing description, the two actions
  and the role with `record` are each refused naming the category and the key; the hand-off with no role and the
  folder are accepted

**Verification:** test — a unit test.

#### AC-028.3 — Recording the category

- **Given:** an owned account `intern` with the default set; its triage job `E-4`, whose lead's role names no `mail`;
  a command-line job `C-5`; and a subscriber to the instance feed
- **When:** `E-4`'s lead sets the category "Request", then "Invoices", then clears it, then sets "For information";
  `C-5`'s lead and an agent invoked in `E-4` call set category; and a team member renames `intern`'s "For
  information" to "FYI"
- **Then:** "Request" and "For information" are recorded and the clearing succeeds; "Invoices" is refused with a reason
  that lists the four names of the default set; the calls in `C-5` and from the invoked agent are refused; each change
  of the category has one history entry with the lead as author, and one "job changed" delta that carries it; after
  the rename `jobs.get` still shows "For information" on `E-4`

**Verification:** test — a service test on the fake model.

### REQ-029 — Category folders

When a category names a folder the account's mailbox doesn't have, The Intern SHALL create it: when the category is
saved, if the account is `ready`, and otherwise at the account's next successful connection. A folder the mailbox has
SHALL NOT be created again. A folder the server refuses to create SHALL be reported in the result of the operation
that saved the category, and in the account's last error, which leaves the account `ready`. This is the only case in
which The Intern creates a folder; agents still can't (REQ-011).

For an account that is `ready`, `mail.accounts.folders` SHALL return the folder names of its mailbox, which the Mail
page offers as suggestions under the folder field (REQ-018). For an account that isn't `ready`, it SHALL be refused
`invalid_input`, naming the status, and the field takes text with no suggestions; for an unknown account it is
`not_found`.

The lead moves the email to its category's folder with the mail tools' move (REQ-011), as the category and the shipped
`triage` instructions direct it (REQ-019). The daemon moves no email. A triage role whose tool set doesn't name `mail`
can't move it, as the manual says (REQ-025).

#### AC-029.1 — A missing folder is created

- **Given:** an owned account `intern` that is `ready`, and an owned account `sales` that is `failing` because its
  server doesn't answer, neither with a folder `Invoices/2027`
- **When:** a team member saves a category with the folder `Invoices/2027` on each; saves `intern`'s categories again;
  and `sales`'s server answers again
- **Then:** after the save `intern`'s mailbox has the folder and the result names it created; the second save creates
  nothing; `sales`'s mailbox has the folder after its next successful connection

**Verification:** test — a service test against the fake mail server.

#### AC-029.2 — A folder the server refuses

- **Given:** an owned account `intern` that is `ready`, and the fake mail server set to refuse creating the folder
  `Archive`
- **When:** a team member saves a category with the folder `Archive`
- **Then:** the category is saved; the result reports `Archive` refused with the server's message; the account's last
  error names it; and the account stays `ready`

**Verification:** test — a service test against the fake mail server.

#### AC-029.3 — The folder list

- **Given:** an owned account `intern` that is `ready` with the folders `INBOX`, `Sent`, `Drafts` and `Archive`, and an
  account `sales` that is `needs_sign_in`
- **When:** `mail.accounts.folders` is called for `intern`, for `sales` and for `nobody`, which doesn't exist
- **Then:** the first returns the four folder names; the second is refused `invalid_input` naming `needs_sign_in`; the
  third is refused `not_found`

**Verification:** test — a service test against the fake mail server.

### REQ-030 — Reminder emails

The Intern SHALL send a reminder's email (S-011) from an owned account, with no job behind it. S-011 states whom it goes
to, from which account and what it says. These rules of this spec apply to it as to any mail The Intern sends: the
allowlist's matching (REQ-012), no internals (REQ-016), at most one send (REQ-022) and retries while a server only fails
for now (REQ-005). In three points it differs, because it belongs to no job:

- What happened to it is recorded on the reminder, and no job's history changes. It joins no job thread.
- A recipient the allowlist doesn't allow is replaced as S-011 REQ-005 states, with no held-back notice.
- Removing a mail account holds and drops no reminder; REQ-003's hold is for a job's mail. The reminder goes out from
  the account S-011 REQ-005 names then.

When the mail server permanently refuses it, the notice address SHALL get one refused-mail notice, unless the reminder
was itself for the notice address, as REQ-022 states.

Intake SHALL leave a reminder email alone in every inbox it reads: an email whose own `Message-ID` The Intern recorded
for a reminder it sent SHALL start no job, reach no lead and stay in the mailbox unchanged. Intake SHALL recognise a
reminder email before it reads the account's sender lists, in an owned account and in a monitored account whose triage
switch is on, so it is never skipped and adds nothing to the skip count (REQ-027). This is an exception to REQ-006,
REQ-009, REQ-010, REQ-021 and REQ-027. Any other email, a reply to a reminder included, follows those requirements. A
reply to a reminder sent in a job's thread names that thread's emails too, so REQ-009 finds its job.

Whether a saved email came through a monitored account SHALL be kept with it, also after that account is removed, so
that a reminder set from it never goes to its sender (S-011 REQ-005).

#### AC-030.1 — Sent with no job, and not held by a removal

- **Given:** a reminder set from the email of a Done job `E-3`, for its sender through the owned account `intern`, and a
  notice account `notices`
- **When:** a team member removes `intern`, and the reminder comes due
- **Then:** the removal's result doesn't name `E-3` for it; the fake server receives one email for the sender, from
  `notices`; and `E-3`, its history included, is unchanged

**Verification:** test — a service test against the fake mail server under the test clock.

#### AC-030.2 — Its own reminder in an inbox, and a reply to it

- **Given:** a reminder sent in the thread of a Done job `E-4`, and a person's mail rule that forwards it, with its
  `Message-ID` unchanged, to an owned account's inbox
- **When:** the forwarded reminder arrives there, then a person's reply to the reminder
- **Then:** the first starts no job, reaches no lead and stays in the inbox with its flags unchanged; the second becomes
  one triage job related to `E-4`

**Verification:** test — a service test against the fake mail server.

#### AC-030.3 — A reminder in a monitored inbox that blocks its sender

- **Given:** a monitored account `support@example.com` with triage on and `blocked = ["@intern.example"]`, the
  notice address `ops@example.com` sent from the owned account `notices@intern.example`, whose allowlist allows
  `support@example.com`, and a waiting reminder set from one of `support`'s emails
- **When:** the reminder comes due, and its email arrives in `support`'s inbox
- **Then:** it starts no job, reaches no lead and stays in the inbox with its flags unchanged, and
  `mail.accounts.get` for `support` returns a skip count of 0

**Verification:** test — a service test against the fake mail server under the test clock.

## Quality Requirements

### REQ-020 — Secrets stay secret

Passwords, client secrets and OAuth tokens SHALL appear in none of: the database, the export, logs, the feed, operation
results, command output, web pages, error messages, job history, or any model context or tool result. Each refreshed
token SHALL be written to the secrets store before it is used, atomically, so a crash never loses the newest one.

ADR-002 decision 5 and S-002 REQ-018 say that no credential is copied into the instance; this spec amends them so that
the instance keeps the account secrets a team member gives it, and the tokens it obtains, in its owner-only secrets
store.
The service account can read that store, as it can read every credential it acts with (ADR-002 decision 4).

This requirement covers the secrets a team member gives through the secret fields of the operations, `bob mail` and
the Mail page, and through sign-in. Text a team member types into a conversation is outside it: it goes to the model's
provider and stays in the transcript, as the manual says (REQ-025). No tool of the front desk takes a password or a
client secret or starts a sign-in (S-001 REQ-022; product owner, 2026-12-18, CR-013).

#### AC-020.1 — Nowhere but the store

- **Given:** an account set up with a password and another with OAuth, after intake, sending, a refresh and an export
- **When:** a check searches the database, the export, the logs, the recorded feed, command output and the model
  requests the fake model received for each secret
- **Then:** no secret is found

**Verification:** test — a service test.

### REQ-021 — No email lost or doubled

Every email that arrives in an owned inbox, or in the inbox of a monitored account whose triage is on, after the
account's starting point, except a reminder email The Intern sent (REQ-030), SHALL be taken in exactly once, whatever
crashes, restarts, server outages or sign-in pauses happen in between; an email skipped for a blocked sender (REQ-027)
SHALL be counted exactly once under the same conditions. The email stays on the server, so intake that was interrupted
resumes at the next connection. If the server can no longer tell old mail from new, the daemon SHALL take in none of
the mail present at that moment, and the account's last error SHALL say so. The guarantee holds within one database's
history: a rollback (S-010 REQ-009) or an import of an older copy (S-004 REQ-017) can take in again mail that arrived
after the copy was taken. The record this needs amends ADR-001 decision 4 and S-004 REQ-018 (Assumptions and
Dependencies).

#### AC-021.1 — Kill and restart

- **Given:** an owned account receiving 20 emails, 5 of them from a sender its blocked list names
- **When:** the daemon is killed at random points during intake and restarted each time, and the server is down for a
  while
- **Then:** exactly 15 triage jobs or thread inputs exist, one per email from a sender not blocked, and the skip count
  is 5, so jobs, thread inputs and skipped emails add up to 20

**Verification:** test — a service test that kills the daemon.

### REQ-022 — Sending at most once

Each email The Intern sends SHALL go out at most once. A blocked question or result reply SHALL be recorded as owed in
the same step as the job change that causes it, so a crash between the two leaves neither. After a restart, an owed
email whose sending never began SHALL be sent. When it is unknown whether an email that began sending went out, the
daemon SHALL NOT send it again, and SHALL record in the job's history that it may not have gone out. That is so when the
daemon crashed or stopped before the sending ended, or when the connection was lost or timed out with no answer once the
email had begun to go to the server. An owed result reply sent after a restart SHALL carry the answer's kept files as
one sent at once does (S-004 REQ-025). The guarantee holds within one database's history: a rollback (S-010 REQ-009) or
an import of an older copy (S-004 REQ-017) can send again an email the copy still records as owed.

When the mail server permanently refuses an email The Intern sends, such as an address that doesn't exist, the daemon
SHALL NOT try it again, SHALL record "refused by the server" with the server's message in the job's history, and SHALL
send one notice about it to the notice address (REQ-013), unless the refused email was itself addressed to the notice
address. A server that only fails for now, or can't be reached, is retried as REQ-005 states.

A pi agent error notice belongs to no job (CR-014). When the server refuses it, or it is unknown whether it went out,
the daemon SHALL log that instead of writing it to a job's history, and SHALL NOT send it again.

#### AC-022.1 — A crash while sending

- **Given:** a request job being completed, its result reply in flight
- **When:** the daemon is killed before the server's answer is recorded, and restarted
- **Then:** the fake server received the reply at most once, and the job's history says it may not have gone out

**Verification:** test — a service test that kills the daemon.

#### AC-022.2 — A crash before sending began

- **Given:** a request job whose completion is written, with an answer that attaches a file
- **When:** the daemon is killed before it begins sending the result reply, and restarted
- **Then:** the fake server receives the reply exactly once, with the answer and the attached file

**Verification:** test — a service test that kills the daemon.

#### AC-022.3 — A refused email

- **Given:** a request job whose sender the fake server refuses permanently, and a notice address
- **When:** the job is completed with an answer, and later a blocked question to the notice address is refused too
- **Then:** the result reply is tried once; the history records "refused by the server" with the server's message for
  both; the notice address receives one notice for the first and none for the second

**Verification:** test — a service test against the fake mail server.

#### AC-022.4 — A pi agent error notice that isn't delivered

- **Given:** a pi agent error notice that the fake server refuses permanently, and in a second case one in flight when
  the daemon is killed and restarted
- **When:** the server refuses it, or the daemon starts again
- **Then:** it is tried once, the daemon's log says that it was refused, or that it may not have gone out, no job's
  history gains an entry, and no other email is sent about it

**Verification:** test — a service test against the fake mail server, killing the daemon in the second case.

### REQ-023 — Timeliness

While the daemon is ready and an owned account, or a monitored account whose triage is on, is `ready`, a new email SHALL
become a job or thread input within the account's check interval of its arrival. When the server announces new mail at
once, the daemon SHALL take the email in on that announcement, without waiting for the check interval.

#### AC-023.1 — Within the interval

- **Given:** an owned account with a 60-second interval on a server that doesn't announce new mail, and one that does
- **When:** an email arrives in each
- **Then:** the first is not taken in while the test clock has moved by less than 60 seconds and is taken in once it
  has moved by 60; the second is taken in with the clock not moved

**Verification:** test — a service test against the fake mail server under the test clock.

### REQ-024 — Saved mail travels with the export

The export SHALL stay the one file S-004 REQ-016 and S-003 REQ-016 define, and SHALL carry every saved message and
attachment; `bob import` SHALL restore them with their jobs (S-004 REQ-017). The configuration file and the secrets
store stay out of the export, so after an import on another machine the accounts must be set up and signed in again.

#### AC-024.1 — Export and import

- **Given:** an instance with a triage job and its saved PDF
- **When:** it is exported to one file and imported into an empty instance
- **Then:** the job's lead in the imported instance reads the PDF, identical

**Verification:** test — a service test.

### REQ-025 — Documentation

The manual SHALL have a page on email, in place of `docs/manual/index.md`'s "This page comes with its feature",
covering: the two kinds; setting up an account with a password, an app password or a password command; registering an
app and signing in with Google (a Workspace "Internal" app or the team's own project, the loopback sign-in and how to
forward it from another machine, and personal Gmail by app password) and with Microsoft (device code, and app-only
access for Microsoft 365); the allowlist and the notice address; triage, the request mark and how to add triage rules;
what The Intern sends and when; the connection security choices; and that accounts and secrets aren't in an export.
It SHALL also cover (CR-013): an account's triage instructions and their file, and that a file left by an account
removed from the configuration file by hand is read by nothing until an account of that name exists again; the triage
switch of a monitored account; the blocked and trusted senders, and that they prove nothing about who sent an email,
since a sender can forge the `From` header; the categories, the default set, the category folders The Intern creates,
and that a triage role whose tool set doesn't name `mail` can't move the email to its folder; the front desk's mail
settings tools; and why a password or client secret never goes into the chat: what is typed there goes to the model's
provider and stays in the transcript. The command reference SHALL match `bob mail --help`.

#### AC-025.1 — The manual matches

- **Given:** the merged work
- **When:** a reviewer builds the manual and compares it with `bob mail --help`, the Mail page and this list
- **Then:** every command, key and topic appears, including that the sender lists prove nothing about who sent an
  email, and the site builds with no error

**Verification:** inspection — `npm run docs:build`, read by the reviewer.

## Configuration Requirements

- **Mail accounts.**
  - **What:** the accounts The Intern reaches, as `[[mail_account]]` sections (REQ-001), with each account's triage
    switch, triage role, blocked and trusted senders, allowlist and categories (REQ-010, REQ-012, REQ-027, REQ-028).
  - **Where:** `config.toml` in the config directory (S-002 REQ-021). Written by hand, by the operations, by the Mail
    page, by `bob mail` or by the front desk's mail settings tools; changes at runtime through operations and at the
    next restart by hand.
  - **Constraints:** REQ-001, REQ-012, REQ-013 and REQ-027. A trusted, owner-only input that holds no secret and no
    triage instructions.
  - **Missing:** no accounts: no intake and no mail tools to use. An invalid section stops startup (REQ-002). For an
    account, a missing triage switch is off, missing sender lists block nobody and trust everyone, and missing
    categories are the default set of its kind (REQ-028).
- **Account instructions.**
  - **What:** each account's triage instructions (REQ-026).
  - **Where:** the account's instruction file in the internal folder (S-008 REQ-002), not `config.toml`. Written by
    the operations, `bob mail`, the Mail page, the front desk or a hand edit, which reaches the next model request of
    the account's triage lead with no restart.
  - **Constraints:** free text; trusted input, as every file of the internal folder is (S-008 REQ-016).
  - **Missing:** a missing or empty file means no instructions: the account triages by its role's instructions and its
    categories (REQ-026).
- **Notice settings.**
  - **What:** the notice address and the owned account that sends to it, as `[mail]` (REQ-013).
  - **Where:** `config.toml`, as above.
  - **Constraints:** one address; `notice_from` names an owned account with an SMTP host.
  - **Missing:** nothing is sent to a notice address; questions and held-back mail stay in the job record.
- **Mail secrets.**
  - **What:** passwords, client secrets and OAuth tokens (REQ-002, REQ-020).
  - **Where:** the instance's owner-only secrets store, written by `bob mail create`, `change` and `signin`, the Mail
    page and token refresh; never edited by hand.
  - **Constraints:** never shown back or copied anywhere else.
  - **Missing:** the account starts `needs_sign_in`.

## Assumptions and Dependencies

- **Google and Microsoft keep IMAP and SMTP with OAuth.** Research of 2026-11-17 against their current documentation:
  Google states that outside clients can still use Gmail over IMAP, and Microsoft documents OAuth for IMAP, POP and SMTP
  for Microsoft 365 and Outlook.com. Their changes in the last six years removed password sign-in, with 3 to 19 months'
  notice. If a provider retires IMAP or SMTP, a new spec adds its own interface.
- **Google gives no device-code sign-in for mail scopes**, so Google sign-in returns to a loopback address on The
  Intern's machine (REQ-004). Confirmed in Google's documentation, 2026-11-17.
- **Each team registers its own OAuth app.** A Google Workspace "Internal" app or a project under 100 users needs no
  Google verification; Microsoft single-tenant apps need no publisher verification. Confirmed in the providers'
  documentation, 2026-11-17.
- **An owned account belongs to The Intern alone.** Nobody else works through its inbox.
- **Servers speak standard IMAP and SMTP,** with TLS, STARTTLS or no encryption as each account sets (REQ-001).
  Announcing new mail at once (IMAP IDLE) is optional (REQ-023).
- **The service account is the boundary (ADR-002).** Reaching an owned address makes a team member unless the
  account's blocked list names the sender, and only a sender a non-empty trusted list names asks for work, as decision
  1 states as amended for CR-013; the sender of an email in a monitored account is no team member. The rules of
  REQ-010 bind The Intern's own paths, and a role with `bash` acts with the service account's access.
- **The default set matches today's triage.** The four default categories of an owned account are the decisions the
  `triage` role takes without categories (CR-013 decision 6). Whether they fit a team's mail is seen in use; each
  account changes its own, and accounts that keep the default set follow the running version's (REQ-028).
- **Amendments this planning branch carries,** to be approved with this spec at Gate 1:
  - S-000 v0.9: Users ("its email address" becomes any number of owned addresses); Email's Responsibility (any number
    of owned accounts and monitored ones, in place of "The Intern's own mailbox"), Boundary (it may read, sort and
    draft in monitored mailboxes, in place of "does not read or triage team members' own mailboxes") and Works with
    (Command line, Web interface, Skills and instructions); Command line's and Web interface's Responsibility and
    Works with (managing mail accounts, Email); use case 6, the notice address and the triage job.
  - S-001: the shipped `triage` role (REQ-001, REQ-002, AC-001.1's list of shipped roles); `mail` in a
    role's tool set (REQ-003); removing a role refused while an owned account names it as its triage role (REQ-003).
  - S-002: REQ-018 and AC-018.1 (the instance keeps account secrets in its owner-only secrets store); REQ-006 (the
    directory that holds that store); REQ-021 and Configuration Requirements (`[mail]` and `[[mail_account]]`);
    REQ-012 (the email origin names the account); REQ-002 step 8 (mail starts with the listeners and the scheduler,
    after removing the secrets of accounts the file no longer holds);
    the operation catalogue (the nine `mail.*` operations); the instance feed (`mail_account_status`); the status
    operation (account status).
  - S-003 REQ-007: `email` is a way in no listener stamps; no change to the export route, which REQ-024 keeps as one
    file.
  - S-004: the job fields (the request mark and the email details) and REQ-003 (the email origin names the account);
    the job tools table and REQ-013 (mark request; `mailText` on block job and complete job); `jobs.complete`'s
    `mailText`; the History definition and history entries (email received, sent, held back, may not have gone out,
    result reply not sent: no mail text, refused by the server, not sent: account removed (held until a team member
    names an account, CR-011));
    `jobs.list`'s account filter; REQ-016 and REQ-017 (the export and import carry saved mail); REQ-018 (owed mail and
    the intake record).
  - S-005: `mail` leaves the reserved groups (Definitions, Users, Exclusions "Commands for later components", the
    conventions' reserved groups); Interfaces rows for `bob mail` and `bob jobs list --mail`; `bob jobs complete`
    gains `--mail-text`; `bob jobs show` prints a job's email details and request mark.
  - S-006: REQ-003, the Job page's email section; REQ-004, the complete action takes an optional mail text; the Users
    row of later specs adds Email.
  - S-007 REQ-014: an email to an owned account is a team member's request through the `email` way in, not an event.
  - S-008 REQ-001: the shipped `triage` instructions and default skills; the common prompt covers mail without
    internals, and the job-lifecycle instructions' `lead.md` covers mail texts and answers without internals;
    `bob-command-line` teaches `bob mail` (AC-001.2).
  - ADR-001 decision 4: the intake record, retries, job threads, owed mail and sends are new kinds of facts and a new
    pairing of a job write.
  - ADR-002: decision 1 (owned addresses only are a way in), decision 5, Consequences and Alternatives (the instance
    keeps account secrets); `docs/development/coding_guidelines.md` ("No credentials in the repository, state directory,
    database or logs").
  - ADR-004: the request id of an email follow-up (decision 3) and its place in decision 5's list.
  - `docs/system_overview.html`: the spec map, the Ways in line, the Email boxes, the `email` value of Way in, and the
    terms owned account, monitored account, triage job, request mark, mail text and notice address.

## Success Criteria

1. A team member sets up an owned account with each of a password, a password command, Microsoft device code and
   Google sign-in against fakes, and each shows `ready` in `bob mail list` and on the Mail page (REQ-001 to REQ-005,
   REQ-017, REQ-018).
2. An email to an owned account becomes one `E` job whose lead reads the saved message and attachments; marked,
   handed off and completed, it sends exactly one reply in the sender's thread, carrying the job's answer and the files
   it attaches (REQ-006 to REQ-009, REQ-015).
3. A blocked job's question reaches its sender, or the notice address, and a reply resumes the job (REQ-013,
   REQ-014).
4. On a monitored account whose triage is off, send is refused before anything reaches the server and no email
   becomes a job (REQ-010).
5. Killing the daemon during intake and during sending leaves every email taken in once and no email sent twice
   (REQ-021, REQ-022).
6. No secret appears outside the secrets store, and no composed mail shows an internal (REQ-016, REQ-020).
7. **Live check.** With a real low-cost model, the shipped `triage` role marks and hands off a request, completes a
   newsletter and an auto-reply without a reply, and writes mail with no internals (`npm run test:live:mail`).
8. An email from a blocked sender is skipped and counted once: nothing is saved, no job starts and no lead gets it
   (REQ-021, REQ-027).
9. A monitored account with triage on starts one triage job per new email, none for mail already in its inbox, and
   sends nothing (REQ-010).
10. The account's instructions and categories reach the model requests of the triage lead seated with the starting
    role, and the category the lead records is on the job (REQ-026, REQ-028).

## Implementation Order

| Phase | Delivers | Depends on |
|---|---|---|
| 1 | Accounts: the configuration sections, the secrets store, sign-in by password, command and OAuth, status and retries, the account operations and `bob mail` | Nothing |
| 2 | The mail tools on both kinds, the `mail` tool set entry, and monitored accounts usable end to end | Phase 1 |
| 3 | Intake: saving mail, the triage job, the shipped `triage` role, the request mark, job threads, exactly-once intake | Phase 2 |
| 4 | Sending: the allowlist, the notice address, the blocked question, the result reply, the send tool, at most once, no internals | Phase 3 |
| 5 | The Mail page and the Job page's email section, saved mail in the export, the manual, the live check | Phase 4 |
| 6 | A triage job whose lead has no model waits for a model, as does a reply to an open job whose lead has none (CR-002) | Phase 5, S-001 phase 8 |
| 7 | The result reply sends the job's answer with its attached files, and the answer replaces the result reply's mail text (CR-004) | Phase 6, S-004 phase 9 |
| 8 | Per-account triage (CR-013): the account instructions in the triage lead's prompt, the sender lists with the skip count, a monitored account's triage switch, the categories with the set category tool and their folders, the new `bob mail` flags, the front desk's mail settings tools, and the Mail page as a list of accounts with an add sequence and four tabs | Phase 7; the CR-013 amendments of S-001, S-004, S-005, S-006 and S-008 |
| 9 | The pi agent error notice to the notice address (CR-014) | Phase 8, S-002 phase 9 |

## Open Questions

None. Feature Architecture settled them: the mail libraries and test servers in `docs/development/tech_stack.md`,
Email; the shared accounts layer and the secrets store in ADR-010; saved mail inside the one-file export in ADR-011;
and the request id of an email follow-up in ADR-004 decisions 3 and 5.

## Amendment Log

| Date | What changed | Why | Affected tasks |
|------|-------------|-----|----------------|
| 2026-11-19 | v0.2. REQ-002, REQ-020 and the Assumptions list: the secrets store holds the secrets of every kind of account The Intern connects to, with mail accounts its only users today, in place of a store for mail secrets only; S-002 and S-004 on this branch and the ADR-002 amendment follow. Open Questions: a shared accounts layer (sign-in, token refresh, the secrets store, account status) apart from the mail-specific code. No behaviour of email changes and no identifier is added, changed or retired. | Product owner decision, 2026-11-19: calendars and contacts will get their own spec, and S-009 shouldn't make them reopen S-002, S-004 and ADR-002. | None yet; S-009 isn't broken down |
| 2026-11-19 | v0.3. REQ-005, Definitions and new AC-005.2: a fourth status, `connecting`, for an account not checked yet since it was added, changed or the daemon started. REQ-003: mail a removed account still owes is never sent, and each gets "not sent: account removed". REQ-022, REQ-013, REQ-016, Interfaces and new AC-022.3: an email the server permanently refuses isn't tried again; the history records "refused by the server" with the server's message, and the notice address gets one notice unless the refused email went to it. REQ-018, AC-018.1 and Interfaces: the Job page shows each attachment's name and size, with no download. Open Questions: settled by Feature Architecture. S-004 and S-006 on this branch follow. The feed events paragraph and the Assumptions list name every mail history entry (consistency review G2, G3). | Feature Architecture Spec findings F-A to F-D; product owner decisions, 2026-11-19. | None yet; S-009 isn't broken down |
| 2026-11-21 | v0.4. AC-008.2, AC-016.2 and Success Criterion 7 name the live check `npm run test:live:mail`, the script that runs it, in place of `npm run test:live`, which runs the daemon's live check. No behaviour changes and no identifier is added, changed or retired. | B-054; product owner decision, 2026-11-21. | T-457 (already built to `test:live:mail`) |
| 2026-11-21 | spec-truth reconciliation — PASS | S-009 v0.4 and its amendments to S-001, S-002, S-004, S-005, S-006 and S-008 hold for T-396 to T-463 and B-049 to B-054; ADR-011 Consequences corrected (b0982f85); AC-016.2's live run is still open under B-053 | none |
| 2026-11-21 | spec-truth reconciliation — PASS | v0.4 confirmed after B-053: two live runs of `npm run test:live:mail` on openai-codex/gpt-6-sol exited 0, closing the B-053 gap on AC-016.2 and Success Criterion 7 (AC-008.2 shown again); triage now hands requests to `bob` or the role the team's rules name and sends interim mail itself before the handoff, within REQ-008, REQ-016, REQ-019 and AC-011.1 | none |
| 2026-11-22 | spec-truth reconciliation — PASS | Corrects the row above: openai-codex/gpt-6-sol is the top tier, not a low-cost model (light = luna, workhorse = terra, top = sol; the base name decides, not the version). The low-cost evidence for AC-008.2, AC-016.2 and Success Criterion 7 is one live run of `npm run test:live:mail` on openai-codex/gpt-6-luna at 49944bc1, which exited 0 with "PASS triage decisions, one reply, and mail without internals". The sol runs remain supporting evidence | Product owner correction, 2026-11-22 | none |
| 2026-11-22 | Gate 5 sign-off | S-009 v0.4 signed off by the product owner: T-396 to T-463 completed, B-049 to B-054 resolved, the spec-truth reconciliation passed, and the live check passed on the low-cost model (gpt-6-luna) | Product owner decision, 2026-11-22 | none |
| 2026-11-22 | v0.5. REQ-021 and REQ-022: "exactly once" and "at most once" hold within one database's history; a rollback (S-010 REQ-009) or an import of an older copy (S-004 REQ-017) can take in or send mail again. No behaviour changes and no identifier added or retired. | S-010 architecture consistency review, finding M4; product owner decision of 2026-11-22: rollback warns about repeated mail, and S-009's guarantees are clarified. | None |
| 2026-11-24 | v0.6. Work without a model (CR-002). REQ-007 and new AC-007.2: intake doesn't change when the triage role's seat has no model; the email is saved, the triage job is created, and its lead waits for a model with the no-model notice and runs once a model is available; a reply to an open job whose lead has no model waits the same way. Workflow follows. No identifier changed or retired. | CR-002, approved by the product owner on 2026-11-24. | CR-002's tasks |
| 2026-11-24 | v0.6, same version, revised on the planning branch after the Architect's consistency review (corrections C2, C13). AC-007.2: the lead runs within 30 seconds of the default model appearing. Implementation Order: new phase 6. No identifier added or retired. | Architect's consistency review of 2026-11-24; product owner, CR-002 settled details, 2026-11-24. | CR-002's tasks |
| 2026-12-01 | v0.7. A job's answer (CR-004). REQ-015 changed: the result reply sends the job's answer (S-004 REQ-025), with the kept copy of each file it attaches, each under its file name only, so a request that asks for a file gets one email; a team member's `jobs.complete` gives the answer as text through `bob jobs complete --answer`, and without one the history records "result reply not sent: no answer". AC-015.1 changed (an answer in place of a mail text); new AC-015.2 (one email with the attached file, after the workspace file is deleted). REQ-016 changed: the no-internals rule covers every answer, mailed or not, and an answer shows no file path either, and an attached file carries its file name only; AC-016.1 and AC-016.2 changed. REQ-019 and AC-019.1 changed: the triage lead writes an answer whenever it completes, a discarded or information-only email included, which no one is mailed. REQ-022 changed: an owed result reply sent after a restart carries the kept files; AC-022.2 and AC-022.3 changed. Definitions (Mail text kept for the blocked question; the result reply's text is the job's answer), journey 2, Interfaces (the service operations paragraph, `jobs.complete`'s `answer`; the feed events paragraph, the `not_sent` wording; the complete job tool row; the result reply row and the sentence under the mail table), Workflow, Success Criterion 2 and Implementation Order (phase 7) follow. No identifier retired. | CR-004, approved by the product owner on 2026-12-01, with the Architect's consistency review (corrections C5, C12, C19). | CR-004's tasks |
| 2026-12-01 | v0.7, same version, revised on the planning branch with CR-004's Feature Architecture (ADR-016 decision 5). REQ-015: a stored email holds at most 1,000,000,000 bytes, so a result reply whose message would be larger is refused by the daemon itself, never stored or sent, with a `refused` history entry carrying its own reason and one refused-mail notice, as REQ-022 handles a server's permanent refusal; the answer and its kept files stay, downloadable from the Job page. This is a boundary on the stored email, not on attached files. New AC-015.3. The Refused-mail notice row, REQ-013's notice list and the job scope's `mail` entries name the daemon's refusal too, and REQ-015 sends its notice only when a notice address is set (consistency review). No identifier retired. | CR-004 Feature Architecture, ADR-016 decision 5, Spec finding 4, 2026-12-01; Architect consistency review, 2026-12-01. | CR-004's tasks |
| 2026-12-03 | v0.8. REQ-023 and AC-023.1: announced mail is taken in on the announcement, without waiting for the check interval, in place of "within 10 seconds"; the criterion is stated in test clock time. AC-005.1: verified with the mail clients' connection timeout shortened. AC-007.2: the lead runs at the daemon's next reading of the pi agent folder (S-001 REQ-027). No behaviour changes. | Product owner, 2026-12-03, after the test review of 2026-12-02: a requirement that names a duration says whether it is a period the product keeps, an order of events or a speed budget, so that no test measures or waits out wall-clock time. | The test rewrite on `chore/testable-timing-requirements` |
| 2026-12-04 | spec-truth reconciliation — PASS | S-009 v0.8 checked after CR-004's reconciliation against ed00f06d (REQ-023 and AC-023.1: announced mail is taken in on the announcement; AC-007.2 restated), 00b87523 (the mail connection timeout is 30 s by default and only a test shortens it, AC-005.1), B-076 and B-080 (test support only) and B-079 (a secret is read without echo, REQ-017); no drift | none |
| 2026-12-11 | spec-truth reconciliation — PASS | S-009 v0.8 checked after B-092 (test only), B-096 (account headings' font, S-006 REQ-016) and B-098 (8a4e5c24: the Mail page's number fields send non-number text, so the daemon refuses it under REQ-001 as `bob mail` does, REQ-018); no drift | none |
| 2026-12-12 | v0.9. AC-008.1: the invoked agent is a team role `helper` that the scenario creates; AC-011.1: the role whose tool set doesn't name `mail` is `bob`; Amendment Log: S-001's amended text is named without quoting the retired role `gp` (S-001 v0.22). No behaviour changes. | Product owner decision, 2026-12-12, outside the ai-team process: `gp` is retired (S-001 v0.22). | none |
| 2026-12-13 | v0.10. A removed mail account holds the mail its jobs owe (CR-011). REQ-003 changed: when a job that came by the account's mail needs to send through it, a result reply, a question or an owed email, the daemon holds the mail as written, with the history entry "not sent: account removed", and blocks the job with a hold whose line names the account and the mail; a complete or block of a job that already holds mail is held too; adding an account doesn't resume a held job; a team member names an owned account that can send through `jobs.resume`, and the held mail is sent once, as written, from it, and the job goes on as the hold says; mail owed at removal is held at once (a Blocked job's reason gains the line, an In progress job blocks at its lead's next turn end, a Done job stays Done and is named in the removal's result); other input to a held lead is refused; the same at a removal found at startup, which logs each Done job whose reply it held. Added: AC-003.3 to AC-003.10. REQ-009 changed: a reply in a held job's thread becomes a new triage job related to it; added AC-009.3. REQ-014 changed: a question of a job that came through a removed account is held, not sent to the notice address, and a reply resumes the job unless it is held. REQ-015 changed: a result reply through a removed account is held, also for a team member's `jobs.complete` with an answer. REQ-017 changed: `bob mail remove` prints the numbers of the Done jobs whose reply it held; added AC-017.2. REQ-018 changed: the Mail page shows them, and the Job page's answer form of a held job asks for an account; added AC-018.2. Interfaces (the `mail.accounts.remove` result, a Job page row, the feed events' `mail` entries), Workflow, journey 3 and Assumptions follow. No identifier retired. | CR-011, approved by the product owner on 2026-12-13: "removing a mail address makes the pending jobs that depended on it blocked. we dont delete them. If you add the account again, the job stays blocked asking for the user [team member] to confirm." … "Removing an owned account blocks nothing at once." … "A job blocks when it needs to send mail through the removed account, at that moment." … "The job stays Blocked until a team member tells it which account to use." … "The held mail is sent as written from the named account." | CR-011's tasks |
| 2026-12-13 | v0.11. One owner for the job lifecycle (CR-008). REQ-008 changed, first sentence: the triage instructions give the definition of done "a decision is taken about this email", which the lead writes as its first duty under the job-lifecycle instructions' `lead.md` (S-004 REQ-008); the rest of REQ-008 is unchanged. REQ-016 changed, second paragraph: the common prompt tells agents that mail they send or draft shows no internals, and `lead.md` and the triage instructions tell them that mail texts and answers show none, and an answer no file path either. REQ-019 changed: the first bullet is reading the saved email and its attachments, the duty to write a definition of done first coming from `lead.md`; the completion bullet becomes closing a discarded or information-only email with a short answer, the general completion rule coming from `lead.md`. AC-019.1 changed to match. Assumptions and Dependencies, S-008 REQ-001: the common prompt covers mail without internals, and `lead.md` covers mail texts and answers without internals. No identifier added or retired. | CR-008, approved by the product owner on 2026-12-13: "`src/shipped/instructions/roles/triage.md` keeps the four email decisions, the request mark, the handoff of a request …, the question by `mailText`, and writing for the sender, with its rule that the mail and answers it writes show no internals (S-009 REQ-019). It keeps the triage-specific definition of done … It drops step 6, "Reply to a request when it is done", and the general completion text." | CR-008's tasks |
| 2026-12-15 | spec-truth reconciliation — PASS | S-009 v0.11 checked after B-106 (triage sends no mail with the requested content; the result reply is the one mail, REQ-015, AC-015.2, REQ-019), B-099 (a hand edit of an account's kind stops the next start, REQ-001, REQ-002), and B-100, B-101, B-102, B-104 and B-109 (test only); no drift | none |
| 2026-12-18 | v0.12. Reminders (S-011). New REQ-030 with AC-030.1 and AC-030.2: The Intern sends a reminder's email with no job behind it, removing an account doesn't hold it, and intake leaves a reminder email The Intern sent alone, by its recorded `Message-ID`, in every inbox it reads, as an exception to REQ-006, REQ-009 and REQ-021. REQ-006, REQ-009 and REQ-021 changed: each names that exception. REQ-013 changed: the notice address also gets reminders, and a due reminder waits when none is set. REQ-016 changed: a reminder's text is mailed too, and a reminder email carries `Auto-Submitted`. Definitions (Mail text, Notice address) and Interfaces (the mail The Intern sends) follow. REQ-026 to REQ-029 are left free: CR-013's amendment of this spec, written on another branch, uses them. No identifier retired. | Cross-spec amendment carried by S-011 Reminders, approved with it at Gate 1 on 2026-12-18 by the main session as the product owner's delegate. The product owner asked for reminders on 2026-12-18 and agreed the summary the same day. | S-011's tasks |
| 2026-12-18 | v0.13. Per-account email triage instructions and a configurable triage (CR-013). Added: REQ-026 (account instructions, with AC-026.1 and AC-026.2), REQ-027 (sender lists, with AC-027.1 to AC-027.3), REQ-028 (triage categories, with AC-028.1 to AC-028.3) and REQ-029 (category folders, with AC-029.1 to AC-029.3); AC-003.11 (removing a monitored account holds nothing), AC-007.3 (a monitored account's triage job), AC-008.3 (the mark and the sender), AC-009.4 (an untrusted reply, and the notice address's reply), AC-009.5 (a reply in a monitored thread), AC-010.3 (the triage switch), AC-010.4 (a monitored job sends nothing; its question goes to the notice address), AC-018.3 (the add sequence), AC-018.4 (the Triage tab) and AC-018.5 (the Senders and Sending tabs). Changed: REQ-001 (the keys `triage`, `blocked`, `trusted` and `categories`; `triage_role` on both kinds; a role a monitored account or a category names can't be removed), AC-001.1, AC-001.2; REQ-002 (the instructions live in their file); REQ-003 (the instruction file written, changed with its token and deleted; folders reported; removing a monitored account holds nothing); REQ-006 (intake of a monitored account with triage on; the blocked list is the only filter), AC-006.2; REQ-007 (the monitored triage origin); REQ-008 (the category; the mark refused for a monitored job and an untrusted sender; no rule engine reworded), AC-008.2; REQ-009 (a blocked reply skipped; an untrusted reply and a monitored reply become new Related jobs); REQ-010 (monitored triage while switched on; no mark, no follow-up job and no handoff by the instructions), AC-010.1, AC-010.2; REQ-013 (the notice address can't be a monitored address with triage on nor match a blocked list), AC-013.2; REQ-014 (held only for a removed owned account); REQ-017 (the new flags, `--categories <file>`, `bob jobs list --category`), AC-017.1; REQ-018 (the list, the add sequence, four tabs, addresses, the category on the Job page), AC-018.1; REQ-019 (the account's instructions, the category, the folder, a monitored job), AC-019.1; REQ-020 (text typed into a conversation is outside it); REQ-021 (monitored intake; each skip counted once), AC-021.1; REQ-023 (a monitored account with triage on); REQ-025 (the new topics), AC-025.1. Purpose, Definitions, Users and Journeys (journeys 1, 5 and 6 changed; journeys 8 and 9 added; the Front desk agent row), Exclusions, Alternatives Considered, Interfaces (the `[[mail_account]]` contract, the operations with the new `mail.accounts.folders`, the feed, `bob mail`, the Mail page's addresses, the job tools), Workflow, Configuration Requirements, Assumptions and Dependencies, Success Criteria (4 changed; 8 to 10 added) and Implementation Order (phase 8) follow. Unchanged, checked: REQ-004, REQ-005, REQ-011, REQ-012, REQ-015, REQ-016, REQ-022, REQ-024. No identifier retired. | CR-013, approved by the product owner on 2026-12-18: "Email triage is the main use of The Intern. Each mail account gets its own triage settings, the daemon enforces sender lists before and during triage, the Mail page makes all of it easy to set, and the front desk can set it in chat." … "Triage of a monitored account is opt-in per account." … "The daemon enforces both sender lists: blocked mail starts no job, and only trusted senders get the request mark." … "Categories are defined by the team, per account." | None: the product owner decided on 2026-12-18 that CR-013 is built from the amended specs, with no task files |
| 2026-12-19 | spec-truth reconciliation — PASS | Reminders work (T-707, T-709, T-711, T-712) agrees with REQ-030 and the requirements it amended. | none |
| 2026-12-29 | v0.14. Where reminders and triage meet. REQ-030 changed: intake recognises a reminder email before it reads the sender lists, in an owned and a monitored account, and doesn't count it as a skip; it is also an exception to REQ-010 and REQ-027; whether a saved email came through a monitored account is kept after the account's removal. REQ-027 changed: the block's one exception, and a reminder an untrusted sender asked for goes to the notice address. New AC-030.3. Cross-spec: S-011 v0.4, S-001 v0.28. | Rulings of the product owner's delegate of 2026-12-19, for when CR-013 and S-011 meet; the trusted-list ruling confirmed by the product owner on 2026-12-29. | T-719 |
| 2026-12-29 | spec-truth reconciliation — PASS | CR-013 (reviewed and fixed in T-719), T-719 and B-119 agree with REQ-030 and AC-030.3 (a reminder email is recognised before the sender lists on both routes; `intern_mail_messages.account_kind` keeps a saved email's monitored kind after its account's removal), REQ-027 (the block's one exception; an account created again under a removed one's name starts at no skips), REQ-003 and AC-003.11 (a monitored account's jobs are never held, also after a restart or a removal by hand), REQ-018 (the Senders tab shows a monitored account's trusted list; no way back to the default categories) and REQ-005 and REQ-022 (B-119: an unusable credential leaves the email owed and the account `needs_sign_in`); REQ-021's block between a crash and the restart accepted as built by the delegate's ruling; open: B-123; AC-008.2's live check (`npm run test:live:mail`, openai-codex/gpt-6.1-terra) passed on 7c8af30a; no drift | none |
| 2026-12-30 | v0.15. A pi agent error is mailed to the notice address (CR-014). Added: AC-013.3 (one notice each time an error starts, none without a notice address), AC-022.4 (a notice that isn't delivered is logged), the "Pi agent error notice" row of the mail table, and Implementation Order phase 9. Changed: Definitions (Notice address), REQ-013, REQ-016 and AC-016.1 (the scan covers the notice), REQ-022 (the notice belongs to no job). REQ-014 is unchanged: a block by the daemon is never mailed to a requester. Retired: none. | CR-014, approved by the product owner on 2026-12-30, who confirmed that the email is kept: "when an error starts, the daemon sends one email to the notice address (S-009), and none when no notice address is set. It gives the model, the message, since when and what to do, with no short number or conversation ID (S-009 REQ-016). Sending it needs no model." | tasks of CR-014 |
| 2026-12-30 | v0.16. REQ-022 and Workflow: a lost or timed-out connection, or a stop, can leave it unknown whether an email went out, as a crash does. States what was built; no behaviour changes. No identifier added or retired. | Spec-truth reconciliation of CR-014 and B-123. | none |

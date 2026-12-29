---
id: S-011
title: Reminders
version: '0.5'
status: approved  # draft | review | approved | superseded | withdrawn
created: '2026-12-18'
author: planner
---

# Reminders

## Purpose

This spec covers S-000's **Reminders** component, which its amendment of S-000 adds. Today nothing in The Intern tells
a person about something on a later date: a due date in an email, or "remind me on Friday" in the front desk, is
forgotten unless someone writes it down elsewhere. A schedule entry (S-007) starts a job, not an email, and a job's
emails (S-009) go out only while the job is worked. The product owner asked on 2026-12-18 for reminders set from an
email or from the front desk, linked to where they came from, that send an email on their date. When this is done, a
reminder is a saved text with a date, one-time or recurring; on that date its text goes out as one email, with no agent
and no model involved, and team members see, and can cancel, every reminder.

## Definitions

This spec uses the Definitions of S-001 to S-009 (team member, job, short number, front desk, way in, tool set, owned
account, monitored account, allowlist, notice address, job thread, mail tools, service operation, observation feed,
page) and the shared vocabulary of `docs/system_overview.html`. It adds these terms:

| Term | Meaning in this spec |
|---|---|
| Reminder | A saved text and when to send it, one-time or recurring (REQ-001). It is not a job, and it starts none. |
| Reminder number | The whole number that names a reminder for people: 1, 2, 3 and so on (REQ-001). It has no letter, so it isn't a job's short number. |
| Due time | A minute at which a reminder is to be sent, in the machine's local time (REQ-002). |
| Origin | Where a reminder was set: the front desk, or a job and the email it was set from (REQ-001). |
| Original email | The email a job's agent set a reminder from (REQ-004). |
| Asked, decided | What the agent states when it sets a reminder from an email: the email's sender asked for it, or the agent decided on it itself (REQ-004). |
| Notice account | The owned account that `[mail]` names as `notice_from` (S-009 REQ-013). |
| Reminder email | The one email a due time sends (REQ-007, REQ-008). |
| Late | A reminder whose email is overdue: a look for due reminders (REQ-020) found that it can't go out, or its due time passed while the daemon wasn't running. One that is being sent on time, or waits for its account's other sends (REQ-020), is not late for that reason (REQ-009). |
| Automatic email | An email whose `Auto-Submitted` header is present and isn't `no` (RFC 3834), such as an out-of-office reply. |

In the specs before this one, "reminder" also names the one nudge a job's lead gets under S-004 REQ-008's reminder
rule. That is another thing, and it keeps its name.

## Users and Journeys

| Actor | Goal |
|---|---|
| Team member | Asks the front desk for a reminder, sees what is coming, and changes or cancels a reminder. |
| Person who emails The Intern | Asks in an email to be reminded, and gets the reminder in the same thread. |
| Agent of a job with mail | Sets a reminder from an email when the email and its instructions call for one. |
| Front desk | Sets, lists, changes and cancels reminders when a team member asks. |
| Developer | Tests every due time and failure on a test clock, a fake mail server and the fake model. |

Journeys, in priority order:

1. **"Remind me on Friday about this", by email.** The agent of the email's job sets a reminder, and on Friday at
   09:00 the sender gets a reply in their thread. Delivered by REQ-002, REQ-004, REQ-005, REQ-007, REQ-008.
2. **An email with a date that matters.** A supplier's invoice names a due date. The agent decides to set a reminder,
   and the notice address gets it, never the supplier. From an email in a monitored mailbox, the mailbox's own
   address gets it. Delivered by REQ-004, REQ-005, REQ-016.
3. **"Remind ana@example.com every Monday", in the front desk.** The front desk sets a recurring reminder and can
   list, change and cancel it later. Delivered by REQ-003, REQ-010.
4. **See what is coming and what went wrong.** The next reminders show beside the front desk's chat, and "See all"
   opens a page with every reminder, its state and the reason a reminder is late or wasn't sent. `bob reminders` shows
   the same. Delivered by REQ-009, REQ-011 to REQ-014.
5. **The machine was off.** A reminder due meanwhile goes out late, once. Delivered by REQ-007, REQ-019.

## Exclusions

- **Calendar sync.** Reminders are The Intern's own records. They are not calendar events and go to no calendar.
- **Notices other than email.** No chat message, browser notification or sound (product owner, 2026-12-18).
- **Snooze.** Nothing puts off a reminder that was sent (product owner, 2026-12-18). A person who wants another one
  asks for it.
- **Work started by a reminder.** A due time starts no job, wakes no agent and uses no model (product owner,
  2026-12-18). A schedule entry (S-007) does that.
- **Watching monitored mailboxes.** This spec makes no one read a mailbox. An agent sets a reminder only from an email
  it is already working on.
- **Changing or cancelling by a job's agent.** It only sets reminders. Team members cancel them, and change them
  through the front desk.
- **Dates a cron expression can't say,** such as every second week or the last day of the month. A one-time reminder
  covers the next date.
- **More than one due time a day for one reminder.** It bounds the mail a reminder can cause; two reminders cover two
  times (REQ-002).
- **Attachments and several recipients.** A reminder is a text to one address.
- **A time zone per reminder.** Every reminder uses the machine's local time, as schedule entries do (S-007 REQ-005).
- **A record of every email a recurring reminder sent.** It shows its last outcome only (REQ-009).
- **Deleting old reminders.** Sent and cancelled reminders stay, as jobs do; retention is an open item across specs.

## Alternatives Considered

- **A schedule entry that sends an email.** Rejected: entries live in `config.toml`, skip missed runs and always start
  jobs, so each of the three would need an exception.
- **A job that waits for its date.** Rejected: it fills the board with waiting jobs and wakes an agent on the date,
  which the product owner ruled out.

## Interfaces

### Exposed: service operations

All are reachable through both listeners at `POST /operations/<name>` (S-003 REQ-003), and the client library gains
them with no listener change. Each returns S-002's errors. A reminder is named by its `number`.

| Operation | Kind | Input | Result | Requirement |
|---|---|---|---|---|
| `reminders.list` | read | optional `state`, `limit` (default 50, at most 500), `cursor` | reminders, the waiting ones first, soonest first by `late.dueAt` for a late one and by `nextDueAt` for the rest, then the others, newest set first; a cursor; and two counts over all reminders, whatever the input: `late`, the late ones, and `notSent`, the reminders, of any kind and state, whose last outcome is `not_sent` and at most 7 days old; `invalid_input` | REQ-011 |
| `reminders.get` | read | `number` | the reminder; `not_found` | REQ-011 |
| `reminders.cancel` | control | `number` | the reminder; `not_found`, `conflict` | REQ-010 |

No operation sets or changes a reminder: only the tools below do, until REQ-017 or REQ-018 is specified.

**Contract** (the fields of a reminder; times are ISO 8601 in UTC):

| Field | Meaning |
|---|---|
| `number` | the reminder number |
| `text` | the saved text |
| `at` or `cron` | one of the two: the one-time due time, or the cron expression of a recurring reminder |
| `nextDueAt` | the due time that comes next, or the one whose email is being sent or waits for its account's other sends (REQ-020); for a late recurring reminder, its next due time still to come; absent for a late one-time reminder and when no due time is left |
| `recipient` | `kind`, one of `sender`, `notice`, `mailbox` or `address` (REQ-005), and `address`, the address it would go to now; `address` is absent while none can be used |
| `origin` | `{ "kind": "front_desk", "wayIn": <way in> }`, or `{ "kind": "job", "job": <short number>, "asked": <true or false>, "email": { "messageId", "account", "sender", "subject", "date" } }`, a part the email lacks being absent |
| `state` | `waiting`, `sent`, `not_sent` or `cancelled` (REQ-009) |
| `late` | present only while the reminder is late: `dueAt`, the due time it owes an email for, and `reason` once a look found that the email can't go out |
| `last` | the last due time that ended: `dueAt`, `at`, `outcome` (`sent` or `not_sent`), `to`, `from`, the sending account's address, and `reason` for `not_sent`; absent before the first |
| `createdAt` | when it was set |

### Exposed: feed events

The instance scope of the observation feed (S-002 REQ-014) carries one new delta, `reminder_changed`, with the reminder
as `reminders.get` returns it. It is published when a reminder is set, changed or cancelled, when a look turns it
late, or changes the reason it is late or the due time it owes, and when a due time ends (REQ-011).

### Exposed: tools

| Tool | Offered to | Does |
|---|---|---|
| set, list, change and cancel reminders | the front desk only (S-001 REQ-022) | sets a reminder with a text, a date and optional time or a cron expression, and an optional address; lists, changes and cancels any reminder (REQ-003, REQ-010) |
| set reminder | in a job's conversations, the lead of a job that came by email, whatever its role's tool set, and every agent whose role's tool set names `mail` (S-004 REQ-013) | sets a reminder from an email, with a text, a date and optional time or a cron expression, and whether the sender asked (REQ-004) |
| current date | wherever one of the two set tools is offered, in the front desk and in a job's conversations (S-001 REQ-022; S-004 REQ-013) | returns the machine's local date, weekday and time; changes nothing (REQ-016) |

Tool names and parameter layouts are not contract; the tasks fix them, as in S-004.

### Exposed: the `bob reminders` commands

These follow S-005's conventions: `--json` and exit codes.

| Command | Operations called | Requirement |
|---|---|---|
| `bob reminders list` | `reminders.list`, filtered by state, with a limit and a cursor | REQ-012 |
| `bob reminders show <number>` | `reminders.get` | REQ-012 |
| `bob reminders cancel <number>` | `reminders.cancel` | REQ-012 |

### Exposed: the Reminders page and the Front desk page's card

A new page at `/ui/#/reminders`, reached from the Front desk page and with no link in the sidebar (REQ-014; S-006
REQ-001), and a card on the Front desk page (REQ-013; S-006 REQ-008). They call only these:

| Page | Reads and feed | Actions |
|---|---|---|
| Front desk, the reminders card | `reminders.list`, the instance feed | none |
| Reminders | `reminders.list`, `reminders.get`, the instance feed | `reminders.cancel` |

### Exposed: the reminder email

Plain text, to one address (REQ-005, REQ-008). S-009 REQ-030 lists it with the mail The Intern sends.

### Consumed

- S-001: the front-desk tools (REQ-022), the way in a front-desk input records (REQ-023) and the tool set (REQ-003).
- S-002: the catalogue, errors and callers (REQ-012, REQ-013), startup (REQ-002) and the observation feed (REQ-014).
- S-004: the job tools (REQ-013), the job record a reminder's origin names, and the export and import (REQ-016,
  REQ-017).
- S-005: the conventions of every command group. S-006: the Front desk page, and the rules for refusals, lost
  connections, style and browsers.
- S-007 REQ-005: the cron expression and the clock-change rules.
- S-009: mail accounts and their status (REQ-001, REQ-005), the allowlist (REQ-012), the notice settings (REQ-013), no
  internals in mail (REQ-016), and sending a reminder email and leaving it alone at intake (REQ-030).

## Workflow

```text
Set
  Team member asks the front desk → front desk tool                                       REQ-003
  Agent of a job with mail, from an email → set reminder tool: asked or decided           REQ-004
  (past, bad date or cron, no text, or no email can be sent → refused with the reason)    REQ-002, REQ-006
  (the same email and the same date already set → refused, naming the reminder)           REQ-006
  (same tool call again, after a crash too → the one reminder)                            REQ-019
  → reminder n waits, with its recipient and next due time shown                          REQ-001, REQ-005
Change or cancel before it is sent                                                        REQ-010
Due time arrives                                                                          REQ-002, REQ-020
  → recipient and sending account worked out from the settings as they are now            REQ-005
  → one email, with no job and no model → sent; a recurring one waits for its next date   REQ-007, REQ-008
  (machine was off → late, at the next start; several dates missed → one email)           REQ-007
  (server down, sign-in needed, or no account can send → late, sent once it can be)       REQ-009
  (server refuses for good → not sent, with the server's message and one notice)          REQ-009
  (crash or connection lost while sending → not sent again, shown as maybe not gone out)  REQ-009, REQ-019
The reminder email comes back to an inbox The Intern reads → left alone                   REQ-015
  (a person replies → ordinary mail; an automatic reply → sets no new reminder)           REQ-015
```

## Behavioral Requirements

### REQ-001 — A reminder

A reminder SHALL have a number, a text, when it is due (REQ-002), a recipient kind (REQ-005), an origin and a state
(REQ-009). The number SHALL be the next whole number of the instance, from 1, never reused.

The origin SHALL be recorded by the daemon, never taken from the agent's words:

- set in the front desk: the front desk, and the way in of the team member's input it answers
- set by a job's agent: the job, whether the agent stated that the sender asked, and the original email's
  `Message-ID`, mail account, sender, subject and date, as the daemon reads them from the email

#### AC-001.1 — The origin of each kind

- **Given:** an owned account `intern`, and the fake model
- **When:** a team member asks the front desk over the local socket for a reminder, and the lead of a triage job `E-3`
  sets one from its email
- **Then:** `reminders.get` shows reminders 1 and 2; the first has the origin front desk, way in `command line`; the
  second has the origin `E-3` with the email's `Message-ID`, `intern`, its sender, subject and date

**Verification:** test — a service test against the fake mail server on the fake model.

### REQ-002 — When a reminder is due

A reminder SHALL be due at one of these:

- **one-time:** a date, with an optional time of day to the minute. Without a time it is 09:00.
- **recurring:** a cron expression as S-007 REQ-005 defines it, whose minute and hour fields are each one number, so
  it is due at most once a day. It has no end; cancelling ends it.

Dates and times SHALL be in the machine's local time zone. Setting a reminder SHALL be refused, naming the reason, when
a one-time due time isn't later than now, when that local time doesn't exist that day because the clocks change, and
when a cron expression breaks the rule above or can never be due.

When a clock change repeats a local time, the reminder SHALL be due once, the first time. A recurring reminder SHALL
NOT be due on a day its local time doesn't exist, as S-007 REQ-005 states for schedule entries.

#### AC-002.1 — Due times

- **Given:** a known time zone with clock changes, and a known time now
- **When:** due times are worked out for a date with no time, a date with a time, `0 9 * * 1`, a one-time reminder and
  a daily one in the repeated hour, and a daily one in the hour that doesn't exist
- **Then:** they are 09:00 that day, the time given, the next Monday at 09:00, once each in the repeated hour, and no
  due time on the day the hour doesn't exist

**Verification:** test — a unit test.

#### AC-002.2 — Refused dates

- **Given:** the test clock at 10:00
- **When:** a reminder is set for yesterday, for today with no time, for a local time a clock change leaves out, and
  with `*/5 * * * *`, `0 9,17 * * *`, `not cron` and `0 9 31 2 *`
- **Then:** each is refused with its reason, and no reminder exists

**Verification:** test — a unit test of the rule, and one service test through the front desk's tool.

### REQ-003 — Setting a reminder in the front desk

The front desk SHALL be offered the tools of Interfaces, and its set tool SHALL set a reminder with the text, the due
time and the address the team member names, or the notice address when they name none. The result SHALL give the
reminder number, the address and the next due time with its weekday, so the front desk can tell the team member what it
set. A refusal SHALL return an error result with the reason, and the front desk's run goes on. No other conversation
SHALL be offered the set, list, change and cancel tools of the front desk.

#### AC-003.1 — Set in chat

- **Given:** the front desk on the fake model, and notice settings from `intern` to `ops@example.com`
- **When:** a team member asks for a reminder for `ana@example.com` on a date, and for a weekly one naming no address,
  and the fake model calls the set tool for each
- **Then:** both exist; the first is for `ana@example.com` and the second for the notice address; and each tool result
  holds the number, the address and the next due time with its weekday

**Verification:** test — a service test against the fake mail server on the fake model.

### REQ-004 — Setting a reminder from an email

The set reminder tool SHALL be offered in a job's conversations as Interfaces states, also in a triage job. Setting a
reminder is not creating a job, so a job whose agent creates no follow-up jobs may still set one. Each call SHALL name
the original email: the email that started the job when the call names none, another email received into the job, or,
for an agent with the mail tools, a message in a mail account. The daemon SHALL read the sender, the subject and the
date from that email itself.

Each call SHALL state whether the email's sender asked for the reminder or the agent decided on it; a call that
doesn't SHALL be refused. The agent doesn't name the recipient: REQ-005 derives it, and the tool takes no address.
The result SHALL give what the front desk's set tool gives (REQ-003). A refusal SHALL return an error result with the
reason, and the agent's run goes on.

#### AC-004.1 — Asked and decided

- **Given:** an owned account `intern`, a notice address `ops@example.com`, and the fake model
- **When:** the lead of a job from `ana@example.com` sets a reminder stating that she asked, and the lead of a job from
  `billing@supplier.example` sets one stating that it decided
- **Then:** the first is for `ana@example.com`, the second for `ops@example.com`, and each shows what the agent stated

**Verification:** test — a service test against the fake mail server on the fake model.

#### AC-004.2 — Who is offered the tool

- **Given:** an email job whose lead's role names no `mail`, an agent that lead invoked whose role names no `mail`, a
  scheduled job whose lead's role names `mail`, and a command-line job whose lead's role names no `mail`
- **When:** each agent takes a turn, and the email job's lead calls the tool without stating who decided
- **Then:** the first and the third are offered the set reminder and current date tools and the other two are not; none
  is offered the front desk's reminder tools; the call is refused with its reason and sets nothing

**Verification:** test — a service test on the fake model.

### REQ-005 — Who a reminder goes to, and from which account

The daemon SHALL derive the recipient and the sending account by this table:

| Set from | Recipient kind | Goes to | Sent from |
|---|---|---|---|
| an email in an owned account, and the sender asked | `sender` | the email's sender, in the email's thread | the account the email came through, when it can send; else the notice account |
| an email in an owned account, and the agent decided | `notice` | the notice address | the same |
| an email in a monitored account, whoever asked | `mailbox` | that mailbox's own address, never the email's sender | the notice account |
| the front desk | `address` or `notice` | the address the team member named, else the notice address | the notice account |

An account can send when it is an owned account with an SMTP host, whatever its status (S-009 REQ-001, REQ-005).

The sending account's allowlist SHALL apply (S-009 REQ-012). When it doesn't allow the recipient of a reminder set from
an email, or the email names no sender, the reminder SHALL go to the notice address instead. No held-back notice is
sent for it. Whenever the address falls back to the notice address, here or at a due time, the sending account stays
the one the table names.

When the account the email came through is an owned account whose trusted list (S-009 REQ-027) is non-empty and doesn't
name the email's sender, a reminder the agent states that sender asked for SHALL go to the notice address instead,
worked out as for the allowlist. An email saved from a monitored account counts as in a monitored account also after
that account is removed: a reminder set from it then, whoever asked, SHALL take the recipient kind `notice` and go to
the notice address from the notice account, never to the email's sender.

The recipient kind SHALL be fixed when the reminder is set. The address and the sending account SHALL be worked out by
the same rules when it is set and again at each due time, from the settings as they are then. So a changed notice
address gets the reminders set before the change, and a removed owned account's reminders go from the notice account.
A `sender` reminder keeps the sender's address, and a `mailbox` one the mailbox's address, as they were when it was
set. At a due time, an `address` reminder whose address the allowlist no longer allows, and any reminder whose address
has become an owned account's, SHALL go to the notice address too.

#### AC-005.1 — A monitored account's email never reaches its sender

- **Given:** a monitored account `boss@example.com` with an email from `x@other.org`, notice settings, and a scheduled
  job whose lead has the mail tools
- **When:** the lead sets two reminders from that email, one stating that the sender asked and one that it decided,
  and both come due
- **Then:** both go to `boss@example.com` from the notice account, and the fake server receives nothing for
  `x@other.org`

**Verification:** test — a service test against the fake mail server on the fake model under the test clock.

#### AC-005.2 — The table and the allowlist

- **Given:** owned accounts with and without an SMTP host, allowlists that allow and don't allow the recipient, a
  notice address, and an email with no sender
- **When:** the recipient and the sending account are worked out for each row of the table
- **Then:** each is as the table and the paragraph after it state

**Verification:** test — a unit test.

#### AC-005.3 — Settings that change before the due time

- **Given:** a notice account `notices`, and three waiting reminders: one for a sender through the
  owned account `intern`, one for the notice address, and one for a sender through another owned account `sales`
- **When:** `intern` is removed, the notice address changes, and the allowlist of `sales` stops allowing its sender;
  then all three come due
- **Then:** the first goes to its sender from the notice account, the second to the new notice address, and the third
  to the new notice address from `sales`; `reminders.get` names the address each went to and the sending account's
  address

**Verification:** test — a service test against the fake mail server under the test clock.

#### AC-005.4 — A sender the trusted list doesn't name

- **Given:** an owned account `intern` with `trusted = ["@example.com"]` and an allowlist that allows both
  senders, a notice address `ops@example.com`, and triage jobs from `x@other.org` and from `ana@example.com`
- **When:** each lead sets a reminder stating that the sender asked, and both come due
- **Then:** the first goes to `ops@example.com` and the second to `ana@example.com`, and the fake server receives
  nothing for `x@other.org`

**Verification:** test — a service test against the fake mail server on the fake model under the test clock.

#### AC-005.5 — An email of a removed monitored account

- **Given:** a monitored account `support` with triage on, notice settings, and an open triage job of `support`
  from `x@other.org`
- **When:** a team member removes `support`, the job's lead sets a reminder from its email stating that the sender
  asked, and the reminder comes due
- **Then:** it goes to the notice address from the notice account, and the fake server receives nothing for
  `x@other.org`

**Verification:** test — a service test against the fake mail server on the fake model under the test clock.

### REQ-006 — What setting a reminder refuses

Besides REQ-002's dates, setting a reminder SHALL be refused, with the reason, when:

- its text is empty
- no email can be sent for it: no account can send by REQ-005, or the reminder goes to the notice address and none is
  set. The reason says which setting is missing.
- the front desk names an address that isn't one email address, or that the notice account's allowlist doesn't allow
- its recipient is the address of an owned account, compared without regard to letter case, as S-009 REQ-013 refuses
  it for the notice address
- a job's agent names no email and the job has none: it didn't come by email
- the email the call names isn't found
- the agent names a message in a mail account and has no mail tools
- the agent names a message in a mail account that isn't `ready`, so the message can't be read (S-009 REQ-005, REQ-011)
- a reminder was already set from the same original email, by its account and `Message-ID`, for the same date and time
  or the same cron expression, in whatever state it is now. An email without a `Message-ID` is recognised by its
  account, sender, subject and date. The reason names that reminder. So a schedule whose agent reads the same email
  every day doesn't set the same reminder again.
- REQ-015 refuses it

A sending account that is only failing or needs signing in SHALL NOT refuse it: the reminder waits (REQ-009). An email
saved with a job is read without its mail account, so that account's status refuses nothing either.

#### AC-006.1 — No email can be sent

- **Given:** an instance with no mail account, then one with an owned account with no SMTP host and no notice settings
- **When:** the front desk sets a reminder in each, and the lead of an email job sets one in the second
- **Then:** each is refused naming the missing setting, and no reminder exists

**Verification:** test — a service test on the fake model.

#### AC-006.2 — Addresses and repeats

- **Given:** a notice account that allows `@example.com` only, an owned account `intern@example.com`, and a reminder
  set from an email for a date and then cancelled
- **When:** the front desk sets reminders for `bo@other.org`, for `Intern@Example.com` and for `not an address`; the
  email job's agent sets a reminder from the same email for the same date, and another for a later date
- **Then:** the first four are refused with their reasons, the fourth naming the cancelled reminder; the last is set

**Verification:** test — a service test against the fake mail server on the fake model.

#### AC-006.3 — The original email

- **Given:** notice settings from an owned account that can send, a command-line job whose lead has the mail tools, an
  email job `E-5` whose lead has none, a monitored account `support` that is `ready` and one that is `failing`, and an
  email without a `Message-ID` in `support`
- **When:** the first lead sets a reminder naming no email, then one from a message that doesn't exist, then one from a
  message of the failing account, then two for the same date from the email without a `Message-ID`; and `E-5`'s lead
  sets one from a message in `support`
- **Then:** the first of the two from the email without a `Message-ID` is set; every other call is refused with its
  reason, the second of those two naming the reminder already set

**Verification:** test — a service test against the fake mail server on the fake model.

### REQ-007 — Sending at the due time

When a reminder comes due, the daemon SHALL send its reminder email (REQ-008). It SHALL create no job, submit no input
to a conversation and make no model request. A one-time reminder is then `sent`; a recurring one waits for its next
due time.

A due time that passes while the daemon is stopped or the machine is off or asleep SHALL be sent late, as soon as the
daemon runs again, however long ago it was. A reminder SHALL owe at most one email at a time: a recurring reminder
that missed several due times, or that is still late when its next one comes, SHALL send one email, for the latest of
them, and then go on with its next due time.

#### AC-007.1 — On time, with no agent

- **Given:** a one-time reminder due Friday 09:00 and a recurring one due every day at 09:00, set the day before
- **When:** the test clock reaches Friday 09:00
- **Then:** the fake server receives one email for each; the first reminder is `sent` and the second waits for Saturday
  09:00; no job exists, and the fake model received no request

**Verification:** test — a service test against the fake mail server under the test clock.

#### AC-007.2 — The machine was off

- **Given:** a one-time reminder due Monday 09:00 and a recurring one due every day at 09:00, a daemon stopped
  from Sunday to Thursday 12:00, and a fake server that can't be reached
- **When:** the daemon starts, and the server answers again later
- **Then:** at first both are late, for Monday's and Thursday's due times; once the server answers, one email goes out
  for each, the recurring one's for Thursday's due time; the recurring one's next due time is Friday's

**Verification:** test — a service test against the fake mail server under the test clock.

### REQ-008 — The reminder email

A reminder email SHALL be plain text and hold the saved text, then the due time it is for, with its weekday, and, for a
reminder set from an email, the original email's subject, sender and date, leaving out a part the email lacks. A
`sender` reminder that goes to the sender SHALL be a reply in the thread of the original email, with that email's
subject. When the original email has no `Message-ID`, the reminder keeps the subject and names no earlier email. Every
other reminder email SHALL start a thread of its own, with the subject "Reminder: " and the first line of the saved
text.

What the daemon adds SHALL follow S-009 REQ-016: the subject and the body show no `Message-ID`, reminder number, short
number, role name or tool name. The email SHALL carry the header `Auto-Submitted: auto-generated`, so that mail
programs that follow the standard send no automatic reply to it.

#### AC-008.1 — In the thread, and on its own

- **Given:** a reminder its email's sender asked for, and one the agent decided on, both from `E-3`'s email, and one the
  sender of an email without a `Message-ID` asked for
- **When:** all three come due
- **Then:** the first is a reply to the original email in its thread headers and has its subject; the second names no
  earlier email in its headers and its subject starts "Reminder: "; the third has its email's subject and names no
  earlier email; each body holds the text, the due time and the original email's subject, sender and date; each has the
  `Auto-Submitted` header; and no subject or body holds a `Message-ID`, a reminder number, `E-3`, or a role or tool name

**Verification:** test — a service test against the fake mail server under the test clock, with S-009 AC-016.1's check
run over the emails.

### REQ-009 — States, and reminders that can't be sent

A reminder SHALL be in one of these states:

- `waiting`: a due time is still to come, or its email is still to go out
- `sent`: one-time only; its email went out
- `not_sent`: one-time only; its email won't go out, with the reason
- `cancelled` (REQ-010)

A recurring reminder stays `waiting` until it is cancelled. Every reminder SHALL show the outcome of its last due time.

A due email that can't go out yet SHALL wait, and go out once it can: while the mail server can't be reached or fails
for now, retried as S-009 REQ-005 states; while the sending account needs signing in; and while no account can send or
no notice address is set, because a setting was removed. From the look that finds this until the email goes out, the
reminder is late and SHALL show the reason as the last look found it. A reminder whose due time passed while the daemon
wasn't running is late too, until its email goes out.

A due time SHALL end as not sent, never tried again, in two cases:

- the mail server refuses the email for good. The reason is the server's message, and one refused-mail notice goes to
  the notice address, unless the email was itself for the notice address (S-009 REQ-022).
- a crash, or a connection lost once the email had begun to go to the server, left it unknown whether the email went
  out (REQ-019). The reason says that it may or may not have gone out.

After either, a recurring reminder goes on with its next due time.

#### AC-009.1 — A server that is down for a while

- **Given:** a reminder due now and a fake server that can't be reached
- **When:** the due time arrives, and the server answers again an hour of test time later
- **Then:** until then the reminder is `waiting` and late with the server's error, and afterwards it is `sent`, with
  one email received

**Verification:** test — a service test against the fake mail server under the test clock.

#### AC-009.2 — Refused for good

- **Given:** a one-time and a recurring reminder for an address the fake server refuses permanently, a notice address,
  and a one-time reminder for the notice address, which the server refuses too
- **When:** each comes due once
- **Then:** each is tried once; the one-time ones are `not_sent` with the server's message; the recurring one is
  `waiting` for its next due time with that message as its last outcome; and one notice was tried for each of the first
  two and none for the third

**Verification:** test — a service test against the fake mail server under the test clock.

#### AC-009.3 — The settings are gone at the due time

- **Given:** a waiting reminder for the notice address
- **When:** a team member clears the notice settings, it comes due, and they set the notice settings again
- **Then:** in between it is late, with the missing setting as its reason; then it is sent once

**Verification:** test — a service test against the fake mail server under the test clock.

### REQ-010 — Changing and cancelling

The front desk's change tool SHALL change the text, the due time and, for a reminder set in the front desk, the address
of a `waiting` reminder, under the rules of REQ-002, REQ-005 and REQ-006. The recipient of a reminder set from an email
SHALL NOT be changeable. A change to a late reminder's due time SHALL drop the email it still owes.

`reminders.cancel` and the front desk's cancel tool SHALL cancel a `waiting` reminder, late or not. No email of a
cancelled reminder SHALL begin to be sent. A change or a cancel of a reminder that isn't `waiting`, and of a one-time
reminder whose email is being sent, SHALL be refused `conflict`, naming its state. A recurring reminder cancelled while
an email of it is being sent sends no more after that one, and it can be changed then too: the change applies from the
next due time; the email being sent goes out as it was.

#### AC-010.1 — Change

- **Given:** a waiting reminder set in the front desk, one set from an email, and a sent one
- **When:** the front desk changes the first's text, date and address, the second's date and then its address, and the
  third's date
- **Then:** the first is sent once, on its new date, with its new text and to its new address; the second keeps its
  recipient and has the new date; the change of its address and the change of the third are refused with a reason

**Verification:** test — a service test against the fake mail server on the fake model under the test clock.

#### AC-010.2 — Cancel

- **Given:** a waiting one-time reminder, a recurring one, and one that is late because the server is down
- **When:** a team member cancels each, the first twice, the server answers again and the clock passes every due time
- **Then:** all three are `cancelled`, the second cancel of the first is refused `conflict`, and the fake server
  received nothing for any of them

**Verification:** test — a service test against the fake mail server under the test clock.

### REQ-011 — Reading reminders

`reminders.list` and `reminders.get` SHALL return reminders as Interfaces states, whatever set them, and an unknown
state SHALL be refused `invalid_input`. The front desk's list tool SHALL return what `reminders.list` returns. Each
change that Interfaces lists SHALL publish one `reminder_changed` delta, after the change is written.

#### AC-011.1 — The list and the feed

- **Given:** a subscriber to the instance scope, and reminders in each state, one of them late
- **When:** `reminders.list` is read with no state, with each state and with a limit and its cursor, and a recurring
  reminder is then set, changed, found late, found late again for another reason, still late when its next due time
  comes, sent late and, another one, cancelled
- **Then:** the waiting ones come first, soonest first, the late one by the due time it owes; the pages hold each
  reminder once; the counts of late and not sent reminders are right; and the subscriber gets a delta for each change,
  in order, with the reminder as it then is

**Verification:** test — a service test against the fake mail server on the fake model under the test clock.

### REQ-012 — The `bob reminders` commands

`bob` SHALL offer the commands of Interfaces, following S-005's conventions. `bob reminders list` SHALL print each
reminder's number, the first line of its text, its recipient, its next due time and its state, with late and the reason
where it applies. `bob reminders show` SHALL also print the whole text, the origin, with the job's short number and the
original email, and the last outcome. Times SHALL be local.

#### AC-012.1 — The commands

- **Given:** a test daemon with a waiting, a late and a not sent reminder
- **When:** a team member runs `list`, `show` and `cancel`, each with and without `--json`, and `cancel` for a sent
  reminder and an unknown number
- **Then:** each prints what this requirement names, `--json` prints the service's answer unchanged, and a refused
  call prints the reason on standard error with S-005's exit code

**Verification:** test — a command-line service test.

### REQ-013 — The reminders card on the Front desk page

In its right side bar, the Front desk page SHALL show the next few waiting reminders, soonest first, each with the
first line of its text, its recipient and its due time, and a "See all" link to the Reminders page. While any reminder
is late, or wasn't sent in the last 7 days, the card SHALL say how many are, by the two counts of `reminders.list`;
the list itself and the Reminders page show all of them, however old. The card SHALL stay current without a reload,
and a reminder whose 7 days end leaves the count at the card's next read. How many reminders it shows is a design
choice.

#### AC-013.1 — The next reminders

- **Given:** a browser on the Front desk page, with two waiting reminders, one that wasn't sent a day ago and one that
  wasn't sent 8 days ago, by the test clock
- **When:** a third is set, due before the other two, and one of the first two is cancelled
- **Then:** with no reload the card shows the new one first and no longer shows the cancelled one; it says that one
  wasn't sent; and "See all" opens the Reminders page, which shows both that weren't sent

**Verification:** test — a browser test reading the card's text.

### REQ-014 — The Reminders page

The web interface SHALL have a Reminders page at `/ui/#/reminders`, reached from the card's "See all" and not linked
from the sidebar. It SHALL show every reminder in the order of `reminders.list`, with more on request: its text, its
recipient, whether it is one-time or recurring, its next due time, its state, the reason when it is late or not sent,
its last outcome, and its origin, with a link to the job and the original email's subject, sender and date. A team
member SHALL cancel a waiting reminder there, with one confirmation. The page SHALL update from the feed and follow
S-006's rules: addresses, back, forward and reload (REQ-001), refusals and simultaneous actions (REQ-013), lost
connections (REQ-014), everything from the service (REQ-017), style (REQ-016), reading and keyboard use (REQ-020),
browsers (REQ-021) and words (REQ-022).

#### AC-014.1 — See and cancel

- **Given:** two browsers on the Reminders page, with a waiting reminder set from an email, a late one and one that
  wasn't sent
- **When:** a team member opens the first one's job and goes back, reloads, declines the confirmation of a cancel, and
  then cancels it with the keyboard alone
- **Then:** the page shows each reminder's state, reasons and origin; the link opens the job; declining changes
  nothing; both browsers show the reminder cancelled without a reload; and the sidebar has no link to this page

**Verification:** test — a browser test with two browser contexts.

### REQ-015 — Reminders cause no loop of mail

A reminder email SHALL start no job and reach no lead when it arrives in an inbox The Intern takes mail from; S-009
REQ-030 states how. A person's reply to a reminder email is ordinary mail and follows S-009's rules.

Setting a reminder SHALL be refused when the original email is:

- a reminder email
- an automatic email that answers a reminder email, by its `In-Reply-To` or `References`
- any other automatic email, when the agent states that the sender asked. It may still set one as decided, such as for
  an invoice a system sent.

#### AC-015.1 — An automatic reply to a reminder

- **Given:** a reminder email sent to `ana@example.com` in her thread, whose job is Done
- **When:** her mail program answers it with an automatic reply naming the reminder email, and the lead of the triage
  job that reply starts sets a reminder from it, first as asked and then as decided
- **Then:** both calls are refused with the reason, and no further email goes out

**Verification:** test — a service test against the fake mail server on the fake model under the test clock.

#### AC-015.2 — Other automatic mail

- **Given:** an automatic email from `billing@supplier.example` that answers no reminder, and a reminder email in a
  monitored mailbox whose messages an agent reads with the mail tools
- **When:** agents set a reminder from the first as asked and then as decided, and from the second as decided
- **Then:** the first and the third call are refused with the reason, and the second sets a reminder for the notice
  address

**Verification:** test — a service test against the fake mail server on the fake model.

### REQ-016 — What agents are told

Every agent offered a set tool SHALL be told when to set a reminder and how:

- when the email or the team member asks for one, and, for a job's agent, when the email's context and the agent's
  instructions call for one, such as a due date someone must act on
- for a job's agent, to state that the sender asked only when the email's text asks for a reminder
- to write the text for the person who will read it, showing no internals (S-009 REQ-016)
- to set no reminder from an automatic reply
- to read the current date before it works out a date

Wherever a set tool is offered, the agent SHALL be offered the current date tool, which returns the machine's current
local date, weekday and time, so it can work out a date such as "Friday".

#### AC-016.1 — The shipped text

- **Given:** the shipped texts that reach an agent offered a set tool
- **When:** a reviewer reads them against this requirement
- **Then:** they cover each item of the list, for the front desk and for a job's agent

**Verification:** inspection — the shipped texts in the package.

#### AC-016.2 — The current date

- **Given:** the test clock at a known time, the front desk, and the lead of an email job
- **When:** the fake model calls the current date tool in each
- **Then:** the fake model's next request holds the local date, weekday and time of the test clock, and no reminder was
  set

**Verification:** test — a service test on the fake model.

### REQ-017 — Setting and changing reminders on the Reminders page (deferred)

**Deferred:** Team members set and change reminders on the Reminders page; the detail is specified once the team has
used reminders through the front desk.

### REQ-018 — Setting and changing reminders with `bob reminders` (deferred)

**Deferred:** Team members set and change reminders from the command line; the detail is specified once the team has
used reminders through the front desk.

## Quality Requirements

### REQ-019 — Set once, sent at most once

A tool call with the same tool call id SHALL act once, whatever crashes and restarts happen in between. An interrupted
call settles as an error result, as S-007 REQ-013 states for schedule tools.

Each due time SHALL send at most one email, whatever crashes or restarts happen. An email whose sending never began
SHALL be sent after the restart. One whose sending began, with no answer from the server recorded, SHALL NOT be sent
again (REQ-009). The guarantee holds within one database's history, as S-009 REQ-022 states for its mail: a rollback
(S-010 REQ-009) or an import of an older copy (S-004 REQ-017) can send again a reminder the copy still holds as
waiting.

#### AC-019.1 — A repeated call

- **Given:** a front desk set call and a job agent's set call that the fake model made
- **When:** each is repeated with its tool call id, also after the daemon is killed between writing the reminder and
  answering the call
- **Then:** one reminder exists for each

**Verification:** test — a service test that kills the daemon.

#### AC-019.2 — A crash before and during sending

- **Given:** two one-time reminders due now
- **When:** the daemon is killed before it begins sending the first, and in a second run after the fake server took the
  second's email but before its answer is recorded; it is restarted each time
- **Then:** the server received each exactly once; the first reminder is `sent`; the second is `not_sent`, saying that
  it may or may not have gone out

**Verification:** test — a service test that kills the daemon at those two points.

### REQ-020 — Timeliness

While it is ready, the daemon SHALL look for due reminders at least once every minute of its clock, and SHALL begin
sending what it finds at that look, one email at a time for each sending account. A reminder whose account is still
sending goes out once those sends end; until then it isn't late for that reason. One account's sends SHALL NOT delay
another's. A reminder never goes out before its due time.

#### AC-020.1 — At the next look

- **Given:** a reminder due at 09:00 and a daemon under the test clock
- **When:** the clock reaches 08:59, and then 09:01
- **Then:** nothing is sent at 08:59, and the email is sent by the time the clock shows 09:01

**Verification:** test — a service test against the fake mail server under the test clock.

### REQ-021 — Reminders travel with the saved state

Reminders, with their state, origin and number, SHALL survive a restart and travel with the database in `bob export`
and `bob import` (S-004 REQ-016, REQ-017). Mail accounts and notice settings aren't in an export, so after an import a
due reminder waits, late, until they are set up (REQ-009). Removing a mail account SHALL remove no reminder.

#### AC-021.1 — Export and import

- **Given:** an instance with a waiting, a recurring, a sent and a cancelled reminder
- **When:** it is exported and imported into an empty instance with no mail account, the waiting one comes due there,
  and a mail account and the notice settings are then set up
- **Then:** all four are there with the same numbers, origins and states; the due one is late with the missing setting
  as its reason, then sent once; and the next reminder set takes the next number

**Verification:** test — a service test with two temporary instances under the test clock.

### REQ-022 — Documentation

The manual SHALL have a page on reminders, covering: setting one in the front desk and by email; who a reminder goes
to in each case and from which account; one-time and recurring dates, the 09:00 default and the machine's time zone;
the settings it needs; late and not sent reminders; changing and cancelling; the card, the page and the commands; that
a reply to a reminder is ordinary mail; and that after an import or a rollback a reminder can be sent again. The
command reference and the web interface chapter SHALL match. `docs/system_overview.html` SHALL define the term
reminder and list this spec.

#### AC-022.1 — The manual matches

- **Given:** the merged work
- **When:** a reviewer builds the manual and compares it with `bob reminders --help`, the page and this list
- **Then:** every command and topic appears, and the site builds with no error

**Verification:** inspection — `npm run docs:build`, read by the reviewer.

## Configuration Requirements

None. This spec adds no setting: reminders use the mail accounts and the notice settings of S-009 (Configuration
Requirements there), and 09:00 and one minute (REQ-002, REQ-020) are built in.

## Assumptions and Dependencies

- **S-009 is built:** owned accounts that can send, the notice settings and sending at most once. Confirmed: S-009
  v0.11, reconciled on 2026-12-15. Without a mail account that can send, every set is refused (REQ-006) and the rest of
  The Intern works as before.
- **Anyone who can reach a way in can set reminders to any address the allowlist allows.** ADR-002: team members are
  equal, and the allowlist limits whom The Intern writes to.
- **Mail servers keep the `Message-ID` The Intern gives an email.** Intake recognises its own reminder emails by it
  (S-009 REQ-030). A server that rewrites it makes the reminder email look like any other; REQ-015's refusals then
  rest on what the agent is told (REQ-016).
- **Not every mail program marks its automatic replies.** One that doesn't looks like a person's reply, and then REQ-016
  is what keeps an agent from setting a reminder from it.
- **The agent decides whether an email calls for a reminder, and whether its sender asked.** The spec fixes what the
  daemon offers and enforces: a wrong "asked" can send the text to the sender of an email in an owned account, as a
  result reply could, and never to the sender of an email in a monitored one (REQ-005).
- **Amendments this spec carries,** approved with it at Gate 1 on 2026-12-18:
  - S-000: the Reminders component, use case 9, what the front desk does, and the components that work with it.
  - S-001: REQ-002 and REQ-022, the front desk's reminder tools and the current date tool; REQ-003 with new AC-003.8,
    and REQ-021, open conversations are offered the tools a new version adds.
  - S-002: the `reminders.*` operations, the `reminder_changed` delta, and reminders among the parts that start at
    startup step 8 (REQ-002, REQ-012, REQ-014).
  - S-004: the set reminder and current date tools (REQ-013).
  - S-005: the `bob reminders` group.
  - S-006: the card and the page with no sidebar link (REQ-001, REQ-008).
  - S-008: AC-001.2, so that a shipped skill may name `bob reminders`.
  - S-009: new REQ-030, sending a reminder email with no job and leaving it alone at intake; REQ-006, REQ-009, REQ-013,
    REQ-016 and REQ-021 follow.
- **S-003, S-007 and S-010 don't change.** The listeners carry every catalogue operation, schedule entries keep their
  rules, and the pre-upgrade copy and the export hold the whole database.

## Success Criteria

1. A person who asks by email to be reminded on a date gets one reply in their thread on that date, and a reminder an
   agent decides on goes to the notice address, or to the monitored mailbox itself, and never to the email's sender
   (REQ-004, REQ-005, REQ-007, REQ-008). Measured by `npm test`.
2. A team member sets, lists, changes and cancels one-time and recurring reminders in the front desk, and sees and
   cancels them on the Reminders page and with `bob reminders` (REQ-003, REQ-010 to REQ-014). Measured by `npm test`.
3. After an outage or a crash at each point of REQ-019, each due time sent at most one email, and every reminder that is
   late or wasn't sent shows why (REQ-007, REQ-009, REQ-019). Measured by `npm test`.
4. A reminder that comes due starts no job and makes no model request, and an automatic reply to it sets no new
   reminder (REQ-007, REQ-015). Measured by `npm test`.

## Implementation Order

| Phase | Delivers | Depends on |
|---|---|---|
| 1 | The front desk sets a one-time or recurring reminder, the daemon sends it at its due time, late when it must, at most once; `reminders.list`, `get` and `cancel`, and the feed delta | S-009 |
| 2 | Reminders from an email: the job agents' tool, the recipient rules, replies in the thread, the loop rules, and what agents are told | Phase 1 |
| 3 | `bob reminders`, the Front desk page's card and the Reminders page | Phase 1 |
| 4 | The manual page, the command reference and `docs/system_overview.html` | Phases 2 and 3 |

## Open Questions

None. Feature Architecture settled the three design questions (`docs/development/architecture.md`, Reminders (S-011)):
where the text of REQ-016 lives and how an agent learns the date, which facts reminders recover from (ADR-001 decision
4), and how Reminders reaches Email.

## Amendment Log

| Date | What changed | Why | Affected tasks |
|------|-------------|-----|----------------|
| 2026-12-19 | spec-truth reconciliation — FAIL | T-707 to T-716 and B-122 checked. REQ-020, REQ-009 and the `notSent` contract were stale and are amended; one manual sentence goes to a follow-up task. | none |
| 2026-12-19 | v0.2. REQ-020 changed: an account sends one email at a time, a reminder whose account is still sending goes out once those sends end and isn't late for that reason, and one account's sends don't delay another's; Definitions (Late) and Interfaces (`nextDueAt`) follow. REQ-009 changed: a connection lost after the email was handed over also ends a due time as not sent; the Workflow follows. Interfaces changed: `notSent` of `reminders.list` counts the reminders of any kind and state whose last outcome is `not_sent` and at most 7 days old. No REQ or AC identifier added or retired, and no scope change. | Findings D1 to D3 of the spec-truth reconciliation of 2026-12-19: the product, as the architecture's "Reminders (S-011)" decides it, is right and the spec was stale. | T-717 (the manual's sentence, finding D4) |
| 2026-12-19 | spec-truth reconciliation — FAIL | Re-run on v0.2 and T-717: D1 to D4 are corrected. REQ-009 and the manual place the lost connection too late: a due time ends once the email has begun to go to the server. REQ-009 is amended and the manual goes to a follow-up task. | none |
| 2026-12-19 | v0.3. REQ-009 changed: a lost connection ends a due time as not sent once the email had begun to go to the server, however much of it arrived, in place of "after the email was handed over". No REQ or AC identifier added or retired, and no scope change. | Finding D5 of the second spec-truth reconciliation of 2026-12-19: the product is right, as REQ-019 states, and v0.2's wording put the moment too late. | T-718 (the manual's sentence) |
| 2026-12-19 | spec-truth reconciliation — PASS | Re-run on v0.3 and T-718, limited to D5: REQ-009 and the manual now end a due time on a connection lost once the email has begun to go to the server, as built. D1 to D5 are closed. The same wording in Email's older texts is B-123. | none |
| 2026-12-29 | v0.4. REQ-005 changed: a reminder that a sender the owned account's non-empty trusted list doesn't name asked for goes to the notice address; an email saved from a monitored account counts as such after the account's removal, and a reminder set from it then goes to the notice address. New AC-005.4 and AC-005.5. Cross-spec: S-009 v0.14. | Rulings of the product owner's delegate of 2026-12-19, for when CR-013 and S-011 meet; the trusted-list ruling confirmed by the product owner on 2026-12-29. | T-719 |
| 2026-12-29 | spec-truth reconciliation — FAIL | T-719 agrees with REQ-005, AC-005.4 and AC-005.5: an untrusted sender's reminder goes to the notice address, checked when set and at each due time with the kind kept `sender`, and an email of a removed monitored account leads only to the notice address from the notice account; REQ-005 is stale on that reminder's recipient kind, `notice` as built where the table's monitored row gives `mailbox`, and is amended; REQ-004's triage-lead gap is S-004's follow-up under CR-013 | none |
| 2026-12-29 | v0.5. REQ-005 changed, with no change of behaviour: a reminder set from an email of a monitored account that has since been removed takes the recipient kind `notice`, as built, in place of the table's `mailbox`, which has no mailbox address to keep. | Finding D1 of the completion reconciliation of 2026-12-29 | none |
| 2026-12-29 | spec-truth reconciliation — PASS | Re-run on v0.5 and T-720, limited to the FAIL of 2026-12-29: REQ-005 now gives a reminder set from an email of a removed monitored account the recipient kind notice, as built (D1), and T-720 offers set reminder and current date to a monitored account's triage lead (REQ-004 "also in a triage job"), whose reminder takes the kind mailbox with the mailbox's address; both points are closed | none |

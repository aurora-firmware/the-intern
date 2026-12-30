---
id: S-004
title: Jobs
version: '0.32'
status: approved  # draft | review | approved | superseded
created: '2026-11-02'
author: planner
---

# Jobs

## Purpose

This spec covers S-000's **Jobs** component: the job record and the life of a job. S-001 starts and coordinates the
conversations that work on a job, but nothing yet records what a job is, what it must deliver, whether it is blocked
and why, or how it ended, so no job source can create a job and no way in can show one. This spec fixes the job
record in the-intern's own tables in the instance's database, the four statuses and the five actions that move
them, the worklog agents keep for each other, the history of every change, the job operations and the job tools every
role carries, and the export and import of the whole database. When it is done, a team member creates a job from any
way in, its lead agent writes the definition of done or blocks the job with a reason, an answer resumes it, and it
ends Done with a resolution and justification that team members can see and, when its lead completes it, an answer for
the person who asked (Success Criteria).

## Definitions

This spec uses the Definitions of S-001, S-002 and S-003 (job, lead conversation, lead agent, specialist agent, job
source, origin, front desk, way in, caller, service operation, observation feed) and the shared vocabulary of
`docs/system_overview.html`. It adds these terms:

| Term | Meaning in this spec |
|---|---|
| Job record | Every job with its fields, worklog, history and Related links, kept in the job store. |
| Job store | The-intern's own tables in the instance's database that hold the job record (REQ-001). |
| Job ID | The internal unique identifier of a job. Opaque; never shown as the job's name. |
| Short number | The name people use for a job: its origin letter, a hyphen and a counter per letter, such as `E-14` (REQ-002). |
| Origin letter | One letter naming where a job came from: `C` command line, `W` web interface, `E` email, `S` schedule, `A` agent. |
| Request | The text a job was created with, exactly as received, and everything known about where it came from (REQ-003). |
| Definition of done | A clear deliverable, action or end state that decides whether the job is done. Goal, needs, plan and analysis belong in the description. |
| Blocked reason | Why no agent works on the job: it lacks missing information, a decision, or access the service account doesn't have, a team member stopped its lead, or its lead's turn ended on a pi agent error (REQ-008; S-002 REQ-024). Set when the job blocks, cleared when it resumes. |
| Resolution | How a Done job ended: `completed` or `cancelled`, with a short justification. |
| Answer | The text a job's lead writes for the person who asked for the job, apart from the justification, which is written for the team and shows that the definition of done was met. It may attach files, each kept as a copy in the job record (REQ-025). A cancelled job has none. Not the input a team member gives a Blocked job's lead, which resumes it (REQ-006). |
| Action | One of the five named moves of a job's status: start, block, resume, complete, cancel (REQ-005). |
| Worklog | The notes agents and team members write on a job: what was tried, what was done, what is left. It lets another agent take over without the conversation history (REQ-010). |
| History | The automatic, append-only record of every change to a job's fields, status and resolution, of every repair, and of the mail a job receives and sends (REQ-011, REQ-018). |
| Related | An undirected link between two jobs (REQ-009). |
| Follow-up job | A job an agent creates while it works on another job; its origin letter is `A`. |
| Request mark | A flag on a job that came by email, set by its lead when the email asks The Intern for something; it decides whether a result reply goes out (S-009 REQ-008, REQ-015). |
| Mail category | The category of its account's triage that a triage lead records on a job that came by email, by name, through the set category tool; or none (S-009 REQ-028). |
| Mail text | The text a lead writes for the person a blocked question is mailed to, apart from the Blocked reason it writes for the team (S-009 REQ-014). The result reply mails the job's answer instead (S-009 REQ-015). |
| Repair rule | One of the four startup checks that bring a job and its lead conversation back in step after a crash (REQ-018). |

## Users and Journeys

| Actor | Goal |
|---|---|
| Team member | Hands The Intern a job from the command line, the web interface or email, directly or through the front desk, follows it, answers it when it is blocked, edits it or cancels it. |
| Front desk agent | Creates jobs for team members, lists and reads jobs, edits them, adds to their worklog and relates them, naming each job (REQ-021). |
| Lead agent | Writes the definition of done, keeps the description and the worklog, blocks the job when it lacks something and completes it with an answer for the person who asked. |
| Specialist agent | Reads the job it works on, adds to its worklog and creates new jobs it finds. |
| Job sources and Email (downstream systems) | Schedules create jobs in-process with their own origin details; Email (S-009), a way in, passes a team member's request with the account, the message ID and the sender it observes, starts a monitored account's triage job in-process with the account and the sender, and sends the mail a job owes. |
| Later specs (downstream systems) | The Command line and Web interface specs present jobs; all call this spec's operations and follow its feed events. |
| Developer | Tests the job lifecycle on the fake model, including crashes in the middle of a job change. |

Journeys, in priority order:

1. **Hand over a job.** A team member creates a job; it gets a short number, its lead conversation starts, the lead
   writes the definition of done and the description, works, logs its steps and completes it with a justification and
   an answer for the person who asked, which may attach files (CR-004). Delivered by REQ-001 to REQ-008, REQ-010,
   REQ-012, REQ-013, REQ-025.
2. **Answer a blocked job.** The lead can't write a definition of done, or can't go on, and blocks the job with a
   reason; its lead conversation parks without a worker thread; a team member answers from any way in and the job
   resumes. Delivered by REQ-005, REQ-006, REQ-007, REQ-008.
3. **Find and follow jobs.** A team member names a job by its short number, lists jobs by status or origin letter,
   reads its worklog and history, and follows changes live. They count jobs by status and list the most recent
   changes across all jobs (CR-003). Delivered by REQ-002, REQ-010, REQ-011, REQ-014, REQ-015, REQ-024.
4. **Stop a job.** A team member cancels a job with a reason; every conversation of the job stops. Delivered by
   REQ-005, REQ-007.
5. **Work found along the way.** An agent creates a new job, and relates it to the job it came from when it
   chooses. Delivered by REQ-003, REQ-009, REQ-013.
6. **Keep and move the record.** A team member exports the whole database while The Intern works, and imports it on
   another computer or keeps it as a backup. Delivered by REQ-016, REQ-017.
7. **Nothing is lost in a crash.** A crash in the middle of a job change is repaired at the next start. Delivered by
   REQ-018.
8. **Ask the front desk.** A team member asks the front desk for work from the command line or the web interface; it
   creates a `C` or `W` job that names the front desk in its origin details, whose lead takes it as usual, and it
   lists and reads jobs to answer what is going on. Delivered by REQ-021, REQ-022.
9. **A job goes on once its model works again.** A lead's turn ends on a pi agent error and the job is Blocked with that
   error; once the lead's model has no error, the job reruns with no action by a team member. Delivered by REQ-005,
   REQ-006, REQ-008, REQ-018.

## Exclusions

What this specification explicitly does NOT cover:

- **Priorities, due dates, estimates and time tracking.** Admission is first in, first out (S-002 REQ-010), and no
  field orders or schedules jobs.
- **Assigning jobs to people, watchers, votes, labels and attachments.** All team members are equal (ADR-002), and the
  lead conversation is the only owner a job has. The saved attachments of a job that came by email are part of its
  email details (S-009 REQ-007), and the files a lead attaches to its answer are part of the answer (REQ-025), not
  attachments a team member adds.
- **Reopening a Done job.** Done is final, and the job's conversations are closed for good (S-001 REQ-026); more
  work becomes a new job, which may be Related to the old one.
- **Sub-jobs and dependencies between jobs.** Related is the only link. Invoked agents take the place of sub-jobs
  (S-001 REQ-008).
- **A team member blocking a job.** Only the lead agent blocks, so Blocked is never used as a pause.
- **Per-field or per-person permissions.** Anyone who reaches a way in can change any editable field (ADR-002).
- **Syncing with outside ticket trackers** (S-000).
- **Deleting jobs, and retention of old jobs.** The first version keeps every job; retention is an open item of S-000.
- **Converting a database between incompatible versions.** Import restores a copy into a version that can read it.
  Converting pi-durable's stored format is not part of this spec.
- **How jobs are presented.** The `bob` commands, the web board and the import command's name belong to the Command
  line and Web interface specs.
- **Reading mail, sending notices about blocked jobs, and when schedules fire.** S-009 (Email) and S-007 own them. This
  spec records the origin details they pass, a job's email details, request mark, mail category and mail history, the
  mail text a lead gives with a block and the answer a job completes with, and publishes job events on the feed.
- **How agents work, hand off and invoke one another.** S-001 owns it.
- **The front desk itself.** S-001 owns the front desk. It has no job record, so it is never on the board, has no
  definition of done, and the reminder rule, the actions and the repair rules don't apply to it (REQ-022).

## Alternatives Considered

- **Status as an ordinary field, checked on every write.** One generic update, with a validation table and observers
  firing the side effects. Rejected: side effects hide behind field writes, a refused write is the only feedback, and
  a field becomes the workaround for a rule.
- **The lead keeping the job as a file in its workspace, synced into the database.** Rejected: two sources of truth,
  conflicts when a team member edits the job meanwhile, and no guard at the moment of change.
- **Separate goal, needs, plan and evidence fields.** Rejected by the product owner: the definition of done is the
  only field that controls completion; goal, needs, plan and analysis go in the description, and the evidence is the
  resolution's justification with the job's worklog and conversations.
- **A statuses-per-step model** (defining, working, verifying) and a stored step field. Rejected: the steps are
  conditions on fields (a job can't complete without a definition of done), not statuses.
- **Questions and answers as their own records.** Rejected: the Blocked reason states what is missing, and the
  worklog keeps the exchange.
- **One global counter (`J-1`, `J-2`).** Rejected: the letter tells a team member where a job came from without
  opening it, and each letter has its own counter.
- **Returning to To do when a blocked job is answered.** Rejected: a job leaves To do once and goes back and forth
  between In progress and Blocked until it is Done.
- **Holding a stalled job in progress, or a separate stalled status.** Rejected: the lead is reminded once and then
  the job blocks, so Blocked keeps meaning that no agent works on it (REQ-008).

## Interfaces

### Exposed: the job fields

**Contract** (fields of a job, as job operations return them; times are ISO 8601 in UTC):

| Field | Set by | Editable | Meaning |
|---|---|---|---|
| `id` | the job store, at creation | no | Job ID, opaque and unique |
| `number` | the job store, at creation | no | Short number, such as `E-14` (REQ-002) |
| `createdAt`, `updatedAt`, `doneAt` | the job store | no | Creation, last change, and the time it became Done (absent until then) |
| `request` | the job store, at creation | no | `text` and `origin` (REQ-003) |
| `title` | the creator or anyone later | yes | Short name; may be empty until the lead writes one |
| `description` | anyone | yes | Goal, needs, plan and analysis |
| `definitionOfDone` | anyone | yes | What decides that the job is done; may be empty until the lead writes one |
| `leadConversation` | read from the conversation that records the job as its lead (S-001 REQ-012) | no | The job's lead conversation (S-001 REQ-012); the lead agent is the one seated in it |
| `status` | actions only | no | `to_do`, `in_progress`, `blocked` or `done` (REQ-005) |
| `blockedReason` | the block action or a hold | no | Present only while `status` is `blocked` |
| `hold` | the daemon, when it holds mail for a removed account (S-009 REQ-003) | no | `{ "line": <the account line>, "then": "complete" \| "block" \| "resume" }`, present only while the job is Blocked by a hold, until a team member names an account or cancels the job; never on a To do, In progress or Done job. `then` is what the job does once a team member names an account: `complete` for a held completion; `block` for a held question, a lead's block held with an owed email, and a Blocked job held at removal; `resume` for an owed email held at a turn end |
| `resolution` | the complete and cancel actions | no | `{ "kind": "completed" \| "cancelled", "justification": <text> }`, present only when `status` is `done` |
| `answer` | the complete action | no | `{ "text": <text>, "files": [ { "path": <the file's original absolute path>, "size": <bytes> } ] }`, present only when the job was completed with an answer; `files` is empty when none is attached (REQ-025); absent while a held completion waits (S-009 REQ-003) |
| `related` | relate and unrelate | through those operations | The short numbers of the Related jobs |
| `requestMark` | the lead agent, through the mark request tool | through that tool only | Present only for a job that came by email: whether its email asks The Intern for something (S-009 REQ-008) |
| `mailCategory` | the lead agent, through the set category tool | through that tool only; no operation sets it | Present only for a job that came by email: the name of the category its lead recorded, as text, or none; a category renamed or removed later leaves it as it is (S-009 REQ-028) |
| `email` | the job store, from Email | no | Present only for a job that came by email: the account, the sender, the subject, the saved message and attachments, and the job thread (S-009 REQ-007, REQ-009) |

Worklog and history entries are returned by `jobs.get` and paged by `jobs.worklog.list` and `jobs.history.list`.

**Contract** (worklog entry): `at`, `author`, `text`. **History entry:** `at`, `author`, `field` (a field name,
`status`, `resolution`, `repair` for a repair of REQ-018, or `mail` for an email of S-009), `old`, `new`. A `repair`
entry has `old` null and `new` naming the rule and what it did, as `{ "rule": <1 to 4>, "did": <text> }`. A `mail`
entry has `old` null and `new` naming what happened to one email, as `{ "mail": <kind>, "from": <address>, "to":
<addresses>, "subject": <text> }`, where the kind is one of:

- `received`: an email received into the job (S-009 REQ-007, REQ-009)
- `sent`: an email sent from the job, by the daemon or through the send tool (S-009 REQ-009, REQ-014, REQ-015)
- `held_back`: an email the allowlist held back; the entry also names the recipients that weren't allowed (S-009
  REQ-012)
- `may_not_have_gone_out`: an email whose sending began and of which it is unknown whether it went out; it is not sent
  again (S-009 REQ-022)
- `refused`: an email the mail server permanently refused; the entry also carries the server's message, and its `new`
  says "refused by the server" (S-009 REQ-022). A result reply too large for the daemon to store, over 1,000,000,000
  bytes, is a `refused` entry too: the daemon refuses it, never sends it, and the entry carries the daemon's reason in
  place of a server's message, its `new` saying "refused by The Intern: too large to store" (S-009 REQ-015)
- `account_removed`: an email held because its account was removed, sent from the account a team member names when
  they resume the job; or, for a job that didn't come by the account's mail or was Done, never sent; its `new` says
  "not sent: account removed" (S-009 REQ-003)
- `not_sent`: a result reply not sent because a team member completed a job with the request mark without an answer;
  its `new` also says "result reply not sent: no answer" (S-009 REQ-015)

**Contract** (author of a worklog or history entry): an agent, with its conversation and seated role; a team member,
with the way in and the observed details of REQ-003; or the daemon, for automatic changes (start, a resume on input to
the lead, the reminder rule and its blocks, a block for a pi agent error and the rerun that resumes it, a cancel after a
refused start, repair, a hold for a removed account (a held completion, a hold at a lead's turn end, the account line a
removal adds), and every `mail` entry but an email an agent sent through the send tool, whose author is that agent). A
held question's block is the lead's (S-009 REQ-003).

### Exposed: job operations

Added to S-002's catalogue, so S-003's listeners carry them. Errors are S-002's codes. Every operation that names a
job accepts its job ID or its short number in any letter case (REQ-002).

| Operation | Kind | Input | Result | Requirement |
|---|---|---|---|---|
| `jobs.create` | control | `text` (required), `title`, `statedBy`, `idempotencyKey` (S-002 REQ-013), the role, model, thinking level and registered workspace a team member or schedule entry may name (S-001 REQ-012), and `origin`: job sources only (a schedule's entry and fire time, and for a run on demand what REQ-003 lists); refused from any other caller (S-002 AC-012.5) | the new job | REQ-003, REQ-007 |
| `jobs.get` | read | job | the job with its worklog and history, newest last, its answer when it has one, its `hold` when it has one, and, for a job that came by email, its email details, request mark and mail category | REQ-014, REQ-025 |
| `jobs.list` | read | optional `status`, `letter`, `relatedTo`, `schedule` (a schedule entry's name, S-007 REQ-009), `mailAccount` (a mail account's name, S-009), `mailCategory` (a category's name, matched exactly, S-009 REQ-028), `frontDesk` (`true` only: the jobs the front desk created with its create job tool, REQ-021, and the scheduled runs it started, S-007 REQ-013), `limit`, `cursor` | jobs without worklog and history, with their `hold` and `mailCategory` when they have one, newest first, and a cursor | REQ-014 |
| `jobs.update` | control | job and any of `title`, `description`, `definitionOfDone` | the job | REQ-004 |
| `jobs.worklog.add` | control | job, `text` | the entry | REQ-010 |
| `jobs.worklog.list`, `jobs.history.list` | read | job, `limit`, `cursor` | entries, oldest first, and a cursor | REQ-010, REQ-011 |
| `jobs.counts` | read | none | the number of jobs in each status: `to_do`, `in_progress`, `blocked`, `done` | REQ-024 |
| `jobs.changes.list` | read | optional `limit`, `cursor` | the recent changes across all jobs, newest first, and a cursor | REQ-024 |
| `jobs.relate`, `jobs.unrelate` | control | two jobs | both jobs' `related` | REQ-009 |
| `jobs.resume` | control | job, optional `text` delivered to the lead, optional `mailAccount`, the owned account to send a held job's mail from (S-009 REQ-003) | the job | REQ-005, REQ-006 |
| `jobs.complete` | control | job, `justification`, optional `answer`: the job's answer as text, with no files, which a job with the request mark sends as its result reply (S-009 REQ-015) | the job | REQ-005, REQ-007, REQ-025 |
| `jobs.cancel` | control | job, `justification` | the job | REQ-005, REQ-007 |
| `jobs.export` | control | `path`: an absolute file path on the machine that doesn't exist yet | the path and size written | REQ-016 |
| `jobs.answer.read` | read, its result a stream | `job`, and `file`, the file's position in the answer, from 1 | the file's `name`, `size` and `content`, the kept copy as a stream; served only at the network listener's answer file route (S-003 REQ-017) | REQ-025 |

There is no block operation for team members. Starting a job's lead conversation (S-001 REQ-012, S-002 REQ-012) isn't a
catalogue operation: `jobs.create` does it in-process, so no lead conversation exists without a job.

**Contract** (job change, as `jobs.changes.list` returns it): `at`, the time of the change; `kind`, one of `created`
(the job was created, at its `createdAt`), `blocked` (its status became `blocked`), `answered` (its status went from
`blocked` to `in_progress`), `completed` or `cancelled` (its status became `done` with that resolution); and the job's
`number` and current `title`. Changes with an equal `at` are listed newest written first, and a job's creation counts
as written before any later change of that job, so it is listed after them. Nothing else is a change here: a start (`to_do` to `in_progress`), an edit, a worklog
entry, a Related link, a `repair` or `mail` history entry adds none, though a status change a repair makes is listed as
any status change is.

**Contract** (refusals): an unknown job is `not_found`; a missing required input, a failed guard or an edit of a
field that isn't editable is `invalid_input` with a message naming the field; an action not allowed from the job's
status, or any change to a Done job other than relate and unrelate, is `conflict`. The front desk's conversation id
named as a job is `invalid_input`, saying the front desk is not a job conversation (REQ-022).

### Exposed: job tools

Every seat in a job's conversation carries the job tools, and a tool set can't leave them out, as with S-001's
coordination capabilities (S-001 REQ-003). A tool acts on the job of the conversation it runs in, except as REQ-013
states.

| Tool | Who | Does |
|---|---|---|
| read job | every agent of the job | returns the job, its worklog and its history; it may name another job, read-only (REQ-013) |
| read schedule runs | every agent of the job | returns a schedule entry's run history (S-007 REQ-010) |
| update job | every agent of the job | changes the editable fields (REQ-004) |
| add to worklog | every agent of the job | adds an entry (REQ-010) |
| create job | every agent of the job | creates a follow-up job, keyed by its tool call id; an optional `related` flag, when true, relates it to this job (REQ-003, REQ-007, REQ-009) |
| relate jobs | every agent of the job | relates or unrelates this job and another (REQ-009) |
| set reminder | the lead agent of a job that came by email, whatever its role's tool set, and every agent whose role's tool set names `mail` | sets a reminder from an email; it changes no job (REQ-013; S-011 REQ-004) |
| current date | the agents offered set reminder | returns the machine's local date, weekday and time; changes nothing (REQ-013; S-011 REQ-016) |
| block job | the lead agent | blocks with a Blocked reason, and a `mailText`, the question as the person asked by email reads it, required whenever the question will be mailed (REQ-005, REQ-006; S-009 REQ-014) |
| complete job | the lead agent | completes with a justification and an answer, required for every job, which may name files to attach, and ends the lead's run; must be the only tool call of its model turn (REQ-005, REQ-007, REQ-025; S-009 REQ-015) |
| mark request | the lead agent of a job that came by email, whatever its role's tool set | sets or clears the request mark; setting it is refused for a monitored account's job and for a sender the account's non-empty trusted list doesn't name, the notice address excepted (REQ-013; S-009 REQ-008) |
| set category | the lead agent of a job that came by email, whatever its role's tool set | sets or clears the mail category; a name that isn't one of the account's categories in force is refused, with a reason that lists them (REQ-013; S-009 REQ-028) |

In the front desk, which belongs to no job, the seat carries other job tools instead, each naming the job it acts
on (REQ-021; S-001 REQ-022):

| Tool | Does |
|---|---|
| read job, update job, add to worklog, relate jobs | as in a job's conversation, on the job the call names |
| create job | creates a job whose origin is the way in of the team member's input being answered, `C` or `W`, with the front desk in its origin details, keyed by its tool call id |
| list jobs | lists jobs as `jobs.list` does, filtered by status, origin letter, mail account and mail category |

Block job, complete job, mark request and set category are never offered there.

A refused tool call returns an error result to the agent and its run goes on. Tool names and parameter layouts are
not contract; the tasks fix them.

### Exposed: feed events

The instance scope of the observation feed (S-002 REQ-014) carries the jobs that aren't Done in its snapshot, each
with its short number, title and status, and these deltas (REQ-015):

| Delta | Carries |
|---|---|
| job created | the job without worklog and history |
| job changed | the short number and the changed fields: the editable fields, the request mark, the mail category, and the Blocked reason when a hold or its release changes it on a job that stays Blocked (CR-011) |
| worklog entry added | the short number and the entry |
| related changed | both short numbers |
| status changed | the short number, old and new status, and the Blocked reason when it blocks. A change to Done publishes "job done" instead |
| job done | the short number, the resolution, and the answer when the job has one, with each attached file's original path and size (REQ-025) |

### Consumed

- S-001: starting a job's lead conversation (REQ-012); parking and continuing it (REQ-014); submitting input to a
  conversation and the arrival of reports as input (REQ-019); the capability that aborts and closes every
  conversation of a job (REQ-008, REQ-026); the job links each conversation records (REQ-012); the coordination
  capabilities' place in every role (REQ-003); the front desk, its tools and the input whose way in a front-desk job
  takes (REQ-021 to REQ-025).
- S-002: the catalogue with its read and control kinds, errors and callers (REQ-012, REQ-013, REQ-017); origins built
  from the caller (AC-012.5); the observation feed (REQ-014); startup order, readiness and the database file (REQ-002,
  REQ-003, REQ-006); storage failure handling (REQ-007).
- S-003: the way in each listener stamps, and the observed caller details it passes (REQ-007, amended, see
  Assumptions and Dependencies).

## Workflow

The life of a job from its source to Done, with its refusals, the reminder rule, crash repair, and export and import:

```
Job source: team member (any way in), schedule fire, agent                       REQ-003
  (through the front desk → the way in's letter, C or W, and the front desk in the origin)  REQ-021
  ↓
jobs.create → role and overrides checked                                                    REQ-007
  (unknown role or bad override → refused, no job and no number)                           REQ-007
  (same idempotency key → the original job, no new number)                                 REQ-007
  → job written (To do, number allocated) → lead conversation started                      REQ-001, REQ-002, REQ-007
  (start still refused after the write → Done, cancelled, the daemon as author)            REQ-007
  (crash after the lead is created, before its first input → repair rule 1)                REQ-018
  ↓
Lead's seat has no model → the lead waits for a model; still To do, no block, no reminder   REQ-023
  → its role has a model → the lead runs                                                   S-001 REQ-027
  ↓
Waits for a worker thread if all are busy; still To do                                      REQ-005
  ↓
start: lead's first run → In progress                                                       REQ-005
  ↓
Lead makes sure a definition of done exists                                                REQ-008
  ├─ can't → block (reason) → Blocked, lead parked, no worker thread                        REQ-006
  └─ writes it, writes the description, works, logs its steps                               REQ-004, REQ-010
  ↓
Lacks something → block (reason) → Blocked                                                 REQ-006
  (block refused while an invoked agent of the job still works)                             REQ-006
  answer: any input to the lead, or jobs.resume → In progress, reason cleared               REQ-006
    (a held job: only jobs.resume naming an account, S-009 REQ-003)
  ↓
Team member's abort names the lead of an In progress job                                   REQ-008
  (lead running, input queued, parked for reports or awaiting a report)
  → abort and cascade end → no reminder → Blocked "stopped by a team member"
  (idle lead → nothing changes; job already Blocked → keeps its reason)
Team member's abort names the lead of a To do job                                          REQ-008
  → the job stays To do, no history entry → input to its lead starts it; cancel ends it
Lead's turn ends on a pi agent error, with nothing left to wait for                        REQ-008
  → a To do job is started first
  → no reminder → Blocked with the error, whatever the definition of done holds
  → the lead's current model has no pi agent error → the daemon resumes the job            REQ-006
Lead's turn ends otherwise with the job neither Blocked nor Done                           REQ-008
  → reminder once → ends again → Blocked "the lead stopped without completing or blocking"
  → no definition of done → Blocked "no definition of done"
  ↓
complete (definition of done, justification, answer) → Done, completed, answer recorded  REQ-005, REQ-007, REQ-025
  (lead's complete tool with no answer, or an attached path it can't read → refused)       REQ-013, REQ-025
  (attached files → a copy of each kept with the answer, in the same change)               REQ-025
  (a team member's jobs.complete → an answer as text with no files, or none)               REQ-025
cancel at any time but Done (justification) → Done, cancelled, no answer                    REQ-005, REQ-007
  ↓
Done → every conversation of the job closed, read only for good, and aborted,  REQ-007; S-001 REQ-026
       except a lead that completes through its tool, whose run ends at that call
  ↓
Every change → history; every change → feed delta                                         REQ-011, REQ-015
Counts per status → jobs.counts; created, blocked, answered, completed, cancelled          REQ-024
  across all jobs, newest first → jobs.changes.list (no start, no edit)
Done → no field, worklog or action change; relate and unrelate still allowed               REQ-005

Crash in the middle of a job change → startup repair, before listeners open                REQ-018
Startup, after repair: the reminder rule for each idle In progress job                     REQ-008, REQ-018
Startup, once work has resumed: the rerun of jobs whose lead's model has no error now      REQ-006, REQ-018
Export while running → consistent copy; import into a stopped instance only                REQ-016, REQ-017
```

## Behavioral Requirements

### REQ-001 — The job store

The daemon SHALL keep the job record (jobs, per-letter counters, worklog entries, history entries and Related links) in
the-intern's own tables in the instance's database, with a job schema version of its own. At startup step 4 (S-002
REQ-002) the daemon SHALL create the tables in a new database, migrate them forward in an older one, and stop startup
with an error naming the job schema version when the database holds a newer one. The daemon SHALL read the job schema
version before pi-durable opens the database, so a refused start leaves the file unchanged. The job store MUST NOT read
or write pi-durable's tables.

#### AC-001.1 — Created in a new database

- **Given:** an instance with no database
- **When:** the daemon starts
- **Then:** the database file holds the job tables at the current job schema version beside pi-durable's tables, and
  `jobs.list` returns no jobs

**Verification:** test — a service test starting the daemon on the fake model and reading the tables directly.

#### AC-001.2 — A newer job schema stops startup

- **Given:** a database whose job schema version is newer than the running version's
- **When:** the daemon starts
- **Then:** it exits non-zero at step 4 naming both versions, and the database is unchanged

**Verification:** test — a service test with a database prepared at a higher job schema version.

### REQ-002 — Job IDs and short numbers

Every job SHALL have a job ID that is unique in the instance and a short number made of its origin letter and the next
value of that letter's counter, starting at 1, allocated as one change with the job's creation. Numbers MUST NOT be
reused or skipped. The origin letter follows the job's origin (REQ-003):

| Origin | Letter |
|---|---|
| request through the local socket (way in `command line`) | `C` |
| request through the network listener (way in `web interface`) | `W` |
| request by email (way in `email`) | `E` |
| triage of a monitored mail account, started by the team's standing request (S-009 REQ-007) | `E` |
| schedule fire or run on demand (S-007 REQ-008) | `S` |
| follow-up job | `A` |

A job the front desk creates with `create_job` takes the letter of the way in of the team member's input it answers, `C`
or `W` (REQ-021). A request whose way in is `in-process`, the way in S-002 records when a caller names none (S-002
AC-012.5), has no letter: `jobs.create` SHALL refuse it with `invalid_input`. Tests and the live checks name a real way
in.

Every operation that names a job SHALL accept its job ID or its short number in any letter case.

#### AC-002.1 — One counter per letter

- **Given:** a new instance
- **When:** two jobs are created over the local socket, then one by email, then one more over the local socket
- **Then:** their numbers are `C-1`, `C-2`, `E-1` and `C-3`, and a `jobs.create` call in-process naming no way in
  is refused `invalid_input` and uses no number

**Verification:** test — a service test creating jobs with each way in.

#### AC-002.2 — Lookup in any case

- **Given:** job `E-14`
- **When:** `jobs.get` names `e-14`, `E-14` and the job's ID
- **Then:** each returns the same job; `jobs.get` naming `E-15`, which doesn't exist, is refused `not_found`

**Verification:** test — a service test.

#### AC-002.3 — Numbers are never reused

- **Given:** jobs `C-1` and `C-2`, with `C-2` cancelled, and a creation refused for an unknown role
- **When:** another job is created over the local socket
- **Then:** it is `C-3`

**Verification:** test — a service test.

### REQ-003 — The Request and its origin

Creating a job SHALL record its Request: the text exactly as received and an origin that holds the job source and
everything known about it. The origin MUST be built from the caller (S-002 AC-012.5):

- a team member's request records its way in and the details that way in observes: none beyond the way in on the
  local socket, the remote address and port on the network listener, and the account, the message ID and the sender
  for Email, which Email observes and passes with the caller (S-009 REQ-007)
- an in-process job source states its own details: a schedule its entry and fire time, and for a run on demand that
  fact, the way in and what that way in observes, and the front desk when it started the run (S-007 REQ-008, REQ-013);
  a monitored account's triage the account and the sender, and no team member (S-009 REQ-007, verified by S-009
  AC-007.3)
- a follow-up job records the job and the conversation it was created from
- a job the front desk creates records a request with the way in of the team member's input the front desk answers,
  and origin details that name the front desk (REQ-021)

A caller MAY add `statedBy`, a name of its own choosing; the job SHALL record it apart from the origin, labelled as
stated and not checked. Nothing in a call's input SHALL replace an observed origin detail.

#### AC-003.1 — Observed details from each listener

- **Given:** the daemon with both listeners
- **When:** a job is created over the local socket and another over the network listener
- **Then:** the first records way in `command line` and no other observed detail; the second records way in
  `web interface` and the remote address and port

**Verification:** test — a service test through both listeners on a temporary socket and a loopback port.

#### AC-003.2 — A claim doesn't replace the origin

- **Given:** a `jobs.create` call over the network listener whose input carries `statedBy: "Ana"` and an origin
  naming a schedule
- **When:** the job is created
- **Then:** the call is refused `invalid_input` naming `origin`, and no job or number is used; the same call without
  the origin creates `W-n` with the network listener's request, the observed remote address and port, and `statedBy`
  recorded as "Ana", stated, not checked

**Verification:** test — a service test.

#### AC-003.3 — A follow-up job names where it came from

- **Given:** the lead agent of `S-12`
- **When:** it creates a job through the job tools
- **Then:** the new job is `A-n`, its origin names `S-12` and the lead conversation; the two jobs are Related when
  the call sets `related`, and not Related when it doesn't

**Verification:** test — a service test on the fake model.

### REQ-004 — Editable fields

Any team member, through `jobs.update`, and any agent of the job, through the job tools, SHALL be able to change the
title, the description and the definition of done of a job that isn't Done. Every other field, the answer included
(REQ-025), MUST NOT change through an edit: an edit naming one is refused `invalid_input` and changes nothing. When
two edits change the same field, the later one wins and both are in the history.

#### AC-004.1 — An edit is recorded

- **Given:** job `C-7` In progress
- **When:** a team member sets its definition of done over the network listener
- **Then:** the job shows the new value, `updatedAt` changes, and the history holds one entry with the old and new
  value, the team member as author with way in `web interface`, and the time

**Verification:** test — a service test.

#### AC-004.2 — Automatic fields can't be edited

- **Given:** job `C-7`
- **When:** `jobs.update` names `number`, `status`, `resolution`, `answer`, `blockedReason`, `request` or `createdAt`
- **Then:** each call is refused `invalid_input` naming the field, and the job and its history are unchanged

**Verification:** test — a service test.

### REQ-005 — Statuses and actions

A job's status SHALL be one of To do, In progress, Blocked and Done, and SHALL change only through these actions:

| Action | From → to | Who | Guard | Side effect |
|---|---|---|---|---|
| start | To do → In progress | the daemon | — | written when the lead conversation's first run takes a worker thread, before its first model request; a run that resumes after a crash with the job still To do writes it then; also written when a run of a To do job's lead ends on a pi agent error, so that the job can block (REQ-008) |
| block | In progress → Blocked | the lead agent; the daemon, under the reminder rule and for a pi agent error (REQ-008), and when mail is held for a removed account (S-009 REQ-003) | Blocked reason not empty; no invoked conversation of the job still running or awaited | parks the lead conversation (REQ-006) |
| resume | Blocked → In progress | the daemon, on any input to the lead conversation of a job that isn't held, and by itself for a job blocked for a pi agent error once its lead's current model has none (REQ-006); a team member, through `jobs.resume`, which for a held job must name `mailAccount` | — | clears the Blocked reason; the lead continues (REQ-006) |
| complete | In progress → Done | the lead agent, or a team member through `jobs.complete` | definition of done not empty; justification not empty; when the lead uses the tool, an answer not empty, each file it attaches readable, and the only tool call of its model turn | resolution `completed` and the answer recorded (REQ-025); aborts the job's remaining conversations, and, when the lead completes through its tool, ends its own run at that call, and closes every conversation of the job (REQ-007); a completion whose result reply is held, or of a job that holds mail (S-009 REQ-003), ends as a block by the daemon, with the block's guard: while an invoked conversation runs or is awaited, the complete tool returns an error result as AC-006.3 states, and `jobs.complete` is refused `invalid_input`; otherwise the tool ends the lead's run, the lead parks, and the answer and justification are kept; the job completes once the held mail is sent |
| cancel | To do, In progress or Blocked → Done | anyone through `jobs.cancel` | justification not empty | resolution `cancelled`, with no answer; aborts and closes every conversation of the job (REQ-007) |

A job SHALL never return to To do, and Done is final: no edit, worklog entry or action changes a Done job; relate and
unrelate still do (REQ-009). An action from a status it doesn't start from is refused `conflict`; a failed guard is
refused `invalid_input`. Every action is written to the history.

#### AC-005.1 — The normal path

- **Given:** a new job whose lead first waits for a worker thread
- **When:** it gets one, the lead writes a definition of done and completes the job with a justification
- **Then:** the job is To do while it waits, then In progress, then Done with resolution `completed` and the
  justification, and the history holds both status changes

**Verification:** test — a service test on the fake model with one worker thread.

#### AC-005.2 — Guards

- **Given:** a job In progress with an empty definition of done
- **When:** the lead completes it; the lead blocks it with an empty reason; a team member cancels it with an empty
  justification
- **Then:** each is refused `invalid_input` naming the missing field, and the status is unchanged

**Verification:** test — a service test.

#### AC-005.3 — Done is final

- **Given:** a Done job
- **When:** a team member updates its title, adds a worklog entry, resumes, completes or cancels it, and relates it to
  another job
- **Then:** the first five are refused `conflict` and change nothing; the relate succeeds

**Verification:** test — a service test.

#### AC-005.4 — Only the lead blocks and completes among agents

- **Given:** a specialist agent invoked for a job
- **When:** it calls the block and complete tools
- **Then:** both return an error result, the job's status is unchanged, and the specialist's run goes on

**Verification:** test — a service test on the fake model.

#### AC-005.5 — The complete tool succeeds and ends the run

- **Given:** a lead with a running invoked agent and a follow-up queued for the lead
- **When:** the lead calls the complete tool as the only call of its model turn
- **Then:** the tool result is not an error and names the job as Done, the run's input settles `done`, the follow-up
  settles `unanswered` with reason `closed` and starts no run, the model gets no further request, and the invoked agent
  is aborted and both conversations are closed

**Verification:** test — a service test on the fake model.

#### AC-005.6 — The complete tool with other calls

- **Given:** a lead with a definition of done met
- **When:** it calls the complete tool and another tool in one model turn
- **Then:** the complete tool returns an error result naming the rule, the job stays In progress, the other tool
  finishes, and a later call made alone completes the job. Two complete calls in one model turn both return that error
  result, and the job stays In progress.

**Verification:** test — a service test on the fake model.

#### AC-005.7 — A refused complete tool doesn't end the run

- **Given:** a lead with an empty definition of done
- **When:** it calls the complete tool as the only call of its model turn
- **Then:** it gets an error result, the job stays In progress, and the model gets a further request

**Verification:** test — a service test on the fake model.

#### AC-005.8 — A close that fails after the complete write

- **Given:** a lead with a running invoked agent and a follow-up queued for the lead
- **When:** it calls the complete tool as the only call of its model turn, and marking the conversations closed fails
  after the job is recorded Done, without a storage error
- **Then:** the job is Done, the failure is logged, the model gets no further request, the run's input and the follow-up
  settle `unanswered` with reason `aborted`, the tool's result records the abort, and the invoked agent is aborted.
  Until the next start, both conversations list with a status other than `closed` and refuse input `conflict`. At the
  next start, rule 4 closes both conversations.

**Verification:** test — a service test on the fake model, with the failure injected and a restart.

### REQ-006 — Blocking and resuming

When the lead agent blocks its job, the daemon SHALL set the job Blocked with its Blocked reason and park the lead
conversation, which then holds no worker thread (S-001 REQ-014). A block the daemon makes under REQ-008 does the same,
with the daemon as author. Any input that reaches the lead conversation while its
job is Blocked, whether or not it has parked yet (a team member's input, an answer by email, or the text of
`jobs.resume`), SHALL resume the job: In progress, the Blocked reason cleared, and the lead continuing on a free worker
thread. `jobs.resume` with no text SHALL deliver a note that a team member resumed the job. The old reason stays in the
history.

A job held for a removed account (S-009 REQ-003) SHALL resume only through `jobs.resume` with `mailAccount`; other input
to its lead SHALL be refused `conflict`, or an error result for a tool, until then (CR-011). `jobs.resume` on a held job
SHALL be checked in this order: without `mailAccount` it is refused `conflict`, whatever its `text`; with `mailAccount`
and a `text`, it is refused `invalid_input` unless the hold's `then` is `resume`. A `mailAccount` on a Blocked job that
isn't held is refused `invalid_input`. Once a team member names an account, a job whose hold's `then` is `block` SHALL
stay Blocked with the reason it had before the hold.

A job blocked for a pi agent error (REQ-008) SHALL rerun, with no action by a team member, once its lead's current model
has no pi agent error: when the error clears (S-002 REQ-024), or when a team member moves the lead to a working model
(product owner, 2026-12-30, CR-014). The daemon resumes the job as any input does, with a note to the lead that says the
daemon resumed the job because its model has no pi agent error. The history names the daemon as the author. These rules
apply:

- A job blocked for any other reason, or held for a removed account, stays Blocked.
- A rerun that fails again on a pi agent error blocks the job again.
- Other conditions that need a team member, such as a failing mail account, don't hold the rerun back.
- A job blocked before the upgrade to the version that adds this rule isn't rerun.

#### AC-006.1 — Blocked holds no worker thread

- **Given:** one worker thread and job `E-3` whose lead blocks it with "which system and what failure?"
- **When:** another job has work
- **Then:** `E-3` is Blocked with that reason, its lead conversation is parked, and the other job's lead runs

**Verification:** test — a service test on the fake model with one worker thread.

#### AC-006.2 — An answer resumes the job

- **Given:** job `E-3` Blocked
- **When:** a team member submits "the nightly build on ci-2" to its lead conversation over the network listener
- **Then:** `E-3` is In progress with no Blocked reason, the lead continues with the answer as input, and the history
  holds the cleared reason

**Verification:** test — a service test.

#### AC-006.3 — No block while invoked agents work

- **Given:** a lead that invoked a specialist which still runs
- **When:** the lead blocks the job
- **Then:** the block tool returns an error result naming the running invocation, and the job stays In progress

**Verification:** test — a service test on the fake model.

#### AC-006.4 — A job reruns once the error clears

- **Given:** two jobs blocked for a pi agent error on one model, a third job blocked by its lead with a question and
  seated on the same model, and a failing mail account
- **When:** the error clears
- **Then:** the first two jobs go In progress with no Blocked reason, each lead gets one note that says why the daemon
  resumed the job and runs on it, and the history names the daemon as the author; the third job stays Blocked with its
  question

**Verification:** test — a service test on the fake model.

#### AC-006.5 — A job reruns once its lead has a working model

- **Given:** two jobs blocked for a pi agent error on one model
- **When:** a team member reseats the first job's lead on a model with no pi agent error
- **Then:** the first job goes In progress and its lead runs on the new model, with no other action; the second stays
  Blocked, and the error stays

**Verification:** test — a service test on the fake model.

#### AC-006.6 — A rerun that fails again

- **Given:** a job blocked for a pi agent error that has just cleared
- **When:** the job reruns and its lead's request ends in a model error again
- **Then:** the job is Blocked with the new error, and doesn't rerun until that error clears

**Verification:** test — a service test on the fake model.

#### AC-006.7 — A held job doesn't rerun

- **Given:** a job blocked for a pi agent error whose mail account is then removed while it owes mail, so the job is
  held
- **When:** the error clears
- **Then:** the job stays Blocked and held, and its lead gets no note

**Verification:** test — a service test on the fake model and the fake mail server.

### REQ-007 — Creating, completing and cancelling

`jobs.create` SHALL first check the role and overrides as S-001 REQ-012 does, and refuse a bad one (an unknown role,
an unresolvable override) with `invalid_input`, leaving no job and using no number. It then writes the job and starts
the lead conversation through S-001 REQ-012, with the role and overrides the request or schedule entry names and a first
input that
carries the job's short number and Request. If S-001 REQ-012 still refuses after the job is written, the daemon sets
the job Done, resolution `cancelled`, with a justification naming the refusal and the daemon as author.

`jobs.create` SHALL accept an optional `idempotencyKey` (S-002 REQ-013): a repeated call with the same key returns the
original job and uses no number. The create job tool keys each call by its tool call id.

Completing SHALL record the answer the completion gives, with the kept copy of each file the lead attaches, in the same
change as the resolution (REQ-025). Cancelling SHALL record no answer.

Completing or cancelling SHALL abort every conversation of the job that still runs, is parked or awaits a report (S-001
REQ-008), leaving nothing parked or awaited, and SHALL close every conversation of the job, idle ones included (S-001
REQ-026). Input, abort, reset, reseat and compaction of a closed conversation are refused `conflict`, so no answer
reaches a Done job's lead. The front desk is no conversation of any job, so they never abort or close it (REQ-022). When
the lead completes the job through its tool, the tool records its result and its own run ends at that call with no
further model turn; the job's other conversations are aborted. Once the job is recorded Done, the run ends with no
further model turn whatever a later step of the close does, unless the lead couldn't be marked closed and its own abort
fails too; a step that fails is logged, and repair rule 4 finishes it at the next start. The tool's result is not an
error, unless the lead couldn't be marked closed: the daemon then aborts the lead's run, which, unless that abort fails,
withdraws its queued input and records the call as aborted. The job's other conversations are aborted in either case.
When a team member's `jobs.complete` or `jobs.cancel` fails while marking a conversation closed, or at an abort, without
a storage error, the daemon SHALL still try to abort every conversation of the job and SHALL log each failure, and the
call SHALL fail with `internal`. The job stays Done. With the complete tool and with these calls alike, a conversation
whose own abort fails keeps running until the next start (S-001 REQ-026). A refused complete tool ends nothing: it
returns an error result and the run goes on. The complete tool SHALL be the only tool call of its model turn: called
with others, a second complete call included, each complete call returns an error result and changes nothing, and the
other calls go on. From the complete or cancel, input to the job's conversations is refused as S-001 REQ-026 states. A
lead start refused because the job is already Done doesn't cancel it again: `jobs.create` returns the job as Done. A job
completed or cancelled before its lead conversation is created gets none, and `jobs.get` returns no `leadConversation`
for it. One completed or cancelled after the creation and before the first input keeps a closed lead conversation that
holds no first input.

#### AC-007.1 — Creation starts the lead

- **Given:** the daemon
- **When:** a team member creates a job with text "rotate the staging TLS certificate" and no role
- **Then:** the job is `C-n`, To do or In progress, its lead conversation is seated as `bob`, and the lead's first
  input carries `C-n` and the text

**Verification:** test — a service test on the fake model.

#### AC-007.2 — A refused creation leaves nothing

- **Given:** the daemon
- **When:** a team member creates a job naming an unknown role
- **Then:** the call is refused `invalid_input`, no job and no conversation exist, and the next job takes the number
  the refused one would have had

**Verification:** test — a service test.

#### AC-007.3 — Cancel stops every conversation

- **Given:** job `W-9` with its lead parked for two running invoked agents
- **When:** a team member cancels it with "duplicate of C-7"
- **Then:** `W-9` is Done with resolution `cancelled` and that justification, all three conversations are aborted and
  closed, and none is left parked or awaiting

**Verification:** test — a service test on the fake model.

#### AC-007.4 — A repeated creation makes one job

- **Given:** a `jobs.create` call with an `idempotencyKey`
- **When:** it is repeated, and once more after a crash after the job is created and before its lead conversation starts
- **Then:** one job, one number and one lead conversation exist, and each repeat returns that job

**Verification:** test — a service test on the fake model, injecting the crash at that point.

#### AC-007.5 — A start refused after the write cancels the job

- **Given:** a `jobs.create` call that passes the check, and a lead conversation start that S-001 REQ-012 refuses
  after the job is written
- **When:** the job is created
- **Then:** the job is Done with resolution `cancelled`, its justification names the refusal, and the history names
  the daemon as author

**Verification:** test — a service test with the refusal injected after the job write.

#### AC-007.6 — A team member's complete or cancel that fails at the close

- **Given:** a job whose running lead has two running invoked agents and a follow-up queued
- **When:** a team member completes or cancels it, once with marking the lead closed failing, once with every mark
  landing and the first abort failing, and once with marking the lead closed failing and the first abort after it
  failing, each after the job is recorded Done and without a storage error
- **Then:** in each, the call fails `internal`, the job is Done, and each failure is logged. With the failed mark, the
  invoked agents are aborted, the lead is aborted, its run's input and the follow-up settle `unanswered` with reason
  `aborted`, the model gets no further request, and until the next start the lead lists with a status other than
  `closed` and refuses input `conflict`. With the failed abort, the other conversations are still aborted and the one
  whose abort failed keeps running. With both failures, the other conversations are still aborted and the one whose
  abort failed keeps running. At the next start, rule 4 closes and aborts whatever is left, and the model gets no
  further request.

**Verification:** test — a service test on the fake model, with each failure injected.

### REQ-008 — The lead's first duty and the reminder rule

The system prompt of every lead SHALL hold the text of the job-lifecycle instructions' `lead.md` (S-008 REQ-001), read
from the internal folder before each model request (S-008 REQ-007), whatever the skills of the lead's role. It states
that the lead first makes sure the job has a definition of done and, if it can't write one, blocks the job with a reason,
and that before it completes the job it checks the result against the definition of done and states the evidence in the
justification. The lead's first input doesn't carry the duty (CR-008).

When a team member's abort, directly (S-001 REQ-008) or through the front desk's stop tool (S-001 REQ-022), names the
lead conversation of an In progress job, and the lead is running, has input queued, is parked for reports or awaits a
report, the daemon SHALL block the job with the reason "stopped by a team member", with no reminder, whatever the
definition of done holds, once the abort and its cascade have ended and nothing is left to wait for. This holds across a
restart: the startup check blocks that job and sends no reminder. An abort of an idle lead ends nothing and changes
nothing. An abort of a lead whose job is already Blocked leaves the job Blocked with its reason. An abort of a To do
job's lead, which is still waiting to start, SHALL leave the job To do with no block, no reminder and no history entry;
input to its lead then starts the job (REQ-005), and `jobs.cancel` ends it.

When a lead's turn ends on a pi agent error (S-002 REQ-024) with its job To do or In progress and nothing left to wait
for, the daemon SHALL block the job with no reminder, whatever the definition of done holds (product owner, 2026-12-30,
CR-014). A To do job is started first (REQ-005), so its history holds the start and then the block, both with the daemon
as the author. A To do job whose lead a team member stopped stays To do. The turn ends on one when the turn's request
ended in a model error after pi-durable's own retries, or when the lead's seat names an unknown model. The Blocked
reason names the error, with the model and the message, and says that the job reruns by itself once the error clears
(REQ-006). A team member's stop and mail held for a removed account keep their own reasons. An invoked agent that fails
on a pi agent error reports it to the agent that invoked it (S-001 REQ-019), and the job isn't blocked for it. A lead
that waits for a model isn't at a turn's end (REQ-023).

Otherwise, when a lead's turn ends with its job In progress and nothing left to wait for (no input queued, no invoked
conversation running or awaited), the daemon SHALL:

- block the job with the reason "no definition of done" if the definition of done is empty
- otherwise, the first time, send the lead one reminder to continue, block or complete
- otherwise, when the turn after a reminder ends the same way, block the job with the reason "the lead stopped without
  completing or blocking"

When a lead's turn ends with its job In progress, nothing left to wait for and mail held for a removed account (S-009
REQ-003), the daemon SHALL block the job with the hold instead of applying the rule, with no reminder; the startup
check SHALL do the same (CR-011).

The rule applies to a job's lead only, never to the front desk (REQ-022). A reminder is spent once the job blocks or
resumes, so the next stop gets one again. An answer resumes a job blocked after an abort as REQ-006 states. Input that
reaches the lead after the abort and before this rule runs leaves it something to wait for, so the job doesn't block.
Whether a lead's reminder is spent, and whether a team member's abort stopped it, SHALL survive a restart. At startup,
after the repair rules of REQ-018, the daemon SHALL check this rule for each In progress job whose lead is idle and
waits for nothing, and its pi agent error part for each such To do job. This is the same rule applied to saved state,
not a repair rule.

#### AC-008.1 — No definition of done blocks

- **Given:** a lead whose fake model answers and ends its turn without writing a definition of done
- **When:** the turn ends, not on a pi agent error
- **Then:** the job is Blocked with "no definition of done" and the daemon as the author in the history

**Verification:** test — a service test on the fake model.

#### AC-008.2 — One reminder, then Blocked

- **Given:** a job with a definition of done whose lead's fake model ends two turns without completing or blocking
- **When:** each turn ends, not on a pi agent error
- **Then:** after the first the lead gets one reminder; after the second the job is Blocked with "the lead stopped
  without completing or blocking"

**Verification:** test — a service test on the fake model.

#### AC-008.3 — Waiting for reports isn't stopping

- **Given:** a lead parked for a running invoked agent
- **When:** the lead's turn ends
- **Then:** no reminder is sent and the job stays In progress

**Verification:** test — a service test on the fake model.

#### AC-008.4 — The rule is checked at startup

- **Given:** a daemon killed after a lead's turn ended with its job In progress and nothing to wait for
- **When:** it starts again
- **Then:** the rule is applied to that job (a reminder, or a block if the reminder was already spent or the
  definition of done is empty) before listeners answer calls other than `daemon.status`

**Verification:** test — a service test on the fake model, killing the daemon at the end of the lead's turn.

#### AC-008.5 — A team member's stop gets no reminder

- **Given:** a running lead with a definition of done, in a second case with a reset queued, in a third with an empty
  definition of done, in a fourth stopped through the front desk's stop tool, in a fifth a lead parked for a running
  invoked agent, and in a sixth a steerable lead with a running invoked agent
- **When:** the abort names the lead, and it and its cascade end
- **Then:** in each case no reminder is submitted, no invoked agent still runs, the job is Blocked with the reason
  "stopped by a team member", the history names the daemon as author and the lead is parked; a team member's answer then
  sets the job In progress, and the lead's next stop gets the one reminder, or, in the third case, blocks the job with
  "no definition of done"

**Verification:** test — a service test on the fake model.

#### AC-008.6 — A stop survives a crash

- **Given:** a daemon killed after a team member's abort ended a lead's run, and in a second case after it aborted a
  lead parked for a running invoked agent and its cascade ended, each before the rule ran
- **When:** it starts again
- **Then:** before listeners answer calls other than `daemon.status`, the job is Blocked with the reason "stopped by a
  team member", and no reminder was submitted

**Verification:** test — a service test on the fake model, injecting the crash at that point.

#### AC-008.7 — An abort that stops nothing

- **Given:** an In progress job with a definition of done, whose lead's turn has just ended, with the turn-end check
  held at that point, and a Blocked job with the reason "which system?"
- **When:** a team member's abort names each lead
- **Then:** for the first job, the abort adds no history entry; once the check goes on, the lead gets the one reminder
  as for any turn end, and the job isn't blocked with "stopped by a team member". The second job stays Blocked with its
  reason

**Verification:** test — a service test on the fake model, with an injected hold on the turn-end check.

#### AC-008.8 — An abort of a To do job's lead

- **Given:** a To do job whose lead waits for a worker thread, and a second such job
- **When:** a team member's abort names each lead, a team member then submits input to the first lead, and cancels the
  second job with a justification
- **Then:** after the abort both jobs are To do with an idle lead, no reminder and no history entry; once a worker
  thread is free, the first job goes In progress with its lead running on that input; the second goes Done with the
  resolution `cancelled`

**Verification:** test — a service test on the fake model with every worker thread held.

#### AC-008.9 — The lead's duty comes from `lead.md`

- **Given:** a job whose lead runs on the fake model, with the job-lifecycle instructions' `lead.md` as shipped
- **When:** the lead makes its first model request, then a request after a compaction; a team member then edits
  `lead.md` by hand; and, in a second case, `lead.md` is deleted before the lead's first request
- **Then:** the first request and the one after the compaction hold `lead.md`'s text in the system prompt, and the first
  input doesn't hold it; the lead's next model request after the edit holds the edited text; with the file deleted, the
  system prompt holds no lead's duty section, the daemon logs a diagnostic, and the lead runs

**Verification:** test — a service test on the fake model.

#### AC-008.10 — A failed request blocks the job with the error

- **Given:** a job whose lead's model requests end in a model error, once with an empty definition of done and once with
  one written
- **When:** the lead's turn ends
- **Then:** in both cases the job is Blocked with no reminder sent, the Blocked reason names the model and the message
  and says that the job reruns by itself once the error clears, and the history names the daemon as the author

**Verification:** test — a service test on the fake model.

#### AC-008.11 — A lead seated on an unknown model

- **Given:** a job whose lead is seated on a model that the service's pi no longer knows after a restart; in a second
  case the job is still To do, because the service's pi stopped knowing the model before the lead's first run
- **When:** a team member submits input to the lead; in the second case the lead's first run ends
- **Then:** no model request is made, and the job is Blocked with a reason that names the unknown model and says that
  the job reruns by itself once the error clears; in the second case the history holds the start and then the block

**Verification:** test — a service test on the fake model, restarting the daemon with a changed `models.json`.

#### AC-008.12 — What keeps its own rule

- **Given:** leads whose turn ends on a pi agent error: one that a team member's abort named before the turn ended, one
  whose job holds mail for a removed account, and one that still awaits an invoked agent
- **When:** each turn ends
- **Then:** the first job is Blocked with "stopped by a team member", the second with the hold, and the third stays In
  progress

**Verification:** test — unit tests of the turn-end decision, and a service test on the fake model for the awaited
agent.

#### AC-008.13 — A crash before the block

- **Given:** a daemon killed after a lead's turn ended on a pi agent error and before the job was blocked
- **When:** it starts again
- **Then:** before listeners answer calls other than `daemon.status`, the job is Blocked with the error, no reminder was
  submitted, and `daemon.status` reports the error

**Verification:** test — a service test on the fake model, killing the daemon at that point.

### REQ-009 — Related jobs

`jobs.relate` and `jobs.unrelate` and the relate tool SHALL add and remove an undirected link between two different
jobs in any status. A job SHALL NOT be related to itself, and relating two jobs already related changes nothing.
Creating a follow-up job SHALL relate it to the job it was created from only when the create job call asks for it
with its `related` flag; the agent decides each time, and a call without the flag relates nothing. The follow-up's
origin names the conversation it came from either way (REQ-003). Both jobs' history records each change.

#### AC-009.1 — Related both ways

- **Given:** jobs `C-7` and `W-9`
- **When:** a team member relates them
- **Then:** each lists the other in `related`; relating them again changes nothing; relating `C-7` to itself is
  refused `invalid_input`

**Verification:** test — a service test.

### REQ-010 — The worklog

Any agent of a job, through the job tools, and any team member, through `jobs.worklog.add`, SHALL be able to add an
entry with non-empty text to a job that isn't Done. The worklog is append-only: no entry is changed or removed, and a
correction is a new entry. Each entry records its time and author (Interfaces).

#### AC-010.1 — Entries from agents and team members

- **Given:** job `C-7` In progress
- **When:** its lead adds "tried certbot renew: rate limited" and a team member adds "use the staging ACME endpoint"
- **Then:** `jobs.worklog.list` returns both in order, the first with the lead's conversation and role as author, the
  second with the team member and the way in

**Verification:** test — a service test on the fake model.

### REQ-011 — The history

The daemon SHALL write one history entry for every change to a job's editable fields, status, Blocked reason, resolution
and Related links, as one change with it, with the old value, the new value, the author and the time. Each repair of
REQ-018 writes one `repair` entry (Interfaces); the changes it makes to the status, the Blocked reason or the resolution
are recorded as any change is. The daemon SHALL also write one `mail` entry (Interfaces) for each email a job receives,
each email sent from it, each email the allowlist holds back, each email that may not have gone out, each result reply
not sent for lack of an answer, each email the mail server permanently refused, and each owed email not sent because its
account was removed (S-009 REQ-003, REQ-009, REQ-012, REQ-015, REQ-022). Each change of a job's mail category writes one
entry for the field `mailCategory`, with its old and new value and the lead as author (S-009 REQ-028, verified by S-009
AC-028.3). The history is append-only and separate from the worklog. Creating a job writes no history entry; its
creation time and Request are on the job.

#### AC-011.1 — Every change, nothing else

- **Given:** a job that is created, edited twice, blocked, resumed and completed
- **When:** its history is listed
- **Then:** it holds exactly two field entries, the status changes To do → In progress → Blocked → In progress →
  Done with the Blocked reason set and cleared, and the resolution, each with its author and time; its worklog holds
  only entries someone added

**Verification:** test — a service test on the fake model.

### REQ-012 — Job operations in the catalogue

The daemon SHALL offer the job operations of Interfaces in S-002's catalogue with the kinds shown there, so S-003's
listeners carry them with no listener change. Starting a lead conversation SHALL NOT be a catalogue operation;
`jobs.create` does it in-process.

#### AC-012.1 — Reachable through both listeners

- **Given:** the daemon with both listeners
- **When:** the catalogue is listed and each job operation is called over each listener
- **Then:** every job operation is listed with its kind and answers as it answers in-process, and no operation that
  starts a lead conversation is listed; a call naming one is refused `not_found` over a listener

**Verification:** test — a service test through both listeners.

### REQ-013 — Job tools in every role

Every seat in a job's conversation SHALL carry the job tools of Interfaces, and a role's tool set SHALL NOT be able to
leave them out. The front desk carries the job tools of REQ-021 instead. A job tool SHALL act only on the job of the
conversation it runs in, except that create job makes a new job, relate jobs names a second one, read job may name
any job to read it and changes nothing, and read schedule runs names a schedule entry. The block and
complete tools SHALL be refused for any agent but the lead agent.

The mark request tool SHALL be offered to the lead agent of a job that came by email, whatever its role's tool set, and
refused with an error result for any other agent and in any other job (S-009 REQ-008). It sets or clears the request
mark until the job is Done. Setting the mark SHALL also be refused with an error result for the job of a monitored
account's email, and for a job whose sender the account's non-empty trusted list doesn't name, unless the sender is the
notice address; clearing it is never refused (S-009 REQ-008, REQ-027). The set category tool SHALL be offered and
refused as the mark request tool is; it sets or clears the job's mail category until the job is Done, refuses with an
error result a name that isn't one of the account's categories in force, with a reason that lists them, and never
refuses a clearing (S-009 REQ-028). The block tool SHALL refuse a call without a mail text whenever the question will be
mailed (S-009 REQ-014), and the complete tool SHALL refuse a call without an answer, for every job whatever its origin
(REQ-025; product owner, 2026-12-01, CR-004); each refusal returns an error result and leaves the job's status
unchanged.

The set reminder tool SHALL be offered to the agents Interfaces names and to no other. It sets a reminder, which is no
job and no follow-up job, and changes nothing of the job it is called in (S-011 REQ-004). The current date tool, which
only reads the machine's local date, weekday and time, SHALL be offered to the same agents (S-011 REQ-016).

#### AC-013.1 — A tool set can't remove them

- **Given:** a team role whose tool set names only `read`
- **When:** an agent of that role is seated in a job's conversation
- **Then:** it is offered `read`, the coordination tools (S-001 REQ-003) and the job tools

**Verification:** test — a service test.

#### AC-013.2 — Reading another job

- **Given:** a lead agent of `S-12` and a Done job `S-11`
- **When:** it calls read job naming `S-11`, then update job and add to worklog
- **Then:** read job returns `S-11` with its worklog and history, the other two act on `S-12`, and `S-11` is unchanged

**Verification:** test — a service test.

#### AC-013.3 — Mark request only for the lead of an email job

- **Given:** a job `E-3` that came by email, whose lead's role names no `mail`, and a command-line job `C-4`
- **When:** each lead calls mark request, and then an agent invoked in `E-3` calls it
- **Then:** `E-3` has the request mark and `jobs.get` shows it; the calls in `C-4` and from the invoked agent return an
  error result with a reason, and neither job changes

**Verification:** test — a service test on the fake model.

#### AC-013.4 — The lead needs an answer to complete

- **Given:** jobs `C-5`, `S-6`, `A-7` and `E-5`, each In progress with a definition of done, `E-5` with the request mark
- **When:** each lead calls complete job with a justification and no answer, and then with a justification and an
  answer
- **Then:** each first call returns an error result naming the answer and the job stays In progress; each second call
  completes the job, and `jobs.get` returns the answer apart from the justification

**Verification:** test — a service test on the fake model.

#### AC-013.5 — Set category only for the lead of an email job

- **Given:** a job `E-6` that came by email through an account with the default set of categories, whose lead's role
  names no `mail`, and a command-line job `C-7`
- **When:** `E-6`'s lead calls set category with "For information", then an agent invoked in `E-6` calls it, then
  `C-7`'s lead calls it
- **Then:** `E-6` has the mail category "For information" and `jobs.get` shows it; the calls from the invoked agent and
  in `C-7` return an error result with a reason, and neither job changes

**Verification:** test — a service test on the fake model.

### REQ-014 — Reading and listing jobs

`jobs.get` SHALL return one job with its worklog and history, its answer when it has one (REQ-025), and, for a job that
came by email, its email details, request mark and mail category (S-009 REQ-007 to REQ-009, REQ-028). `jobs.list` SHALL
return jobs newest first, filtered by status, origin letter, Related job, schedule entry, mail account and mail
category, an exact match of the name, when given, each filter combined with the others, in pages of at most `limit`
(default 50, at most 500) with a cursor for the next page. An unknown status or letter is refused `invalid_input`. With
`frontDesk` `true`, `jobs.list` SHALL keep only the jobs the front desk created with its create job tool (REQ-021) and
the scheduled runs it started (S-007 REQ-013) (product owner, 2026-12-01, CR-004; 2026-12-13, CR-012).

#### AC-014.1 — Filtering and paging

- **Given:** 120 jobs, 30 of them Blocked, 12 of those with letter `E`
- **When:** `jobs.list` asks for status Blocked and letter `E` with limit 5, and follows the cursor
- **Then:** it returns the 12 jobs newest first in three pages, and the last page has no cursor

**Verification:** test — a service test.

#### AC-014.2 — The front desk's jobs

- **Given:** a job the front desk created, a scheduled run the front desk started, a run of a schedule entry started
  with `schedules.run`, and a job a team member created
- **When:** `jobs.list` asks with `frontDesk` `true`
- **Then:** it returns the job the front desk created and the run it started, and neither the run started with
  `schedules.run` nor the job a team member created

**Verification:** test — a service test.

#### AC-014.3 — Filtering by mail category

- **Given:** jobs `E-1` and `E-2` of the mail account `intern` and `E-3` of the mail account `support`, each with the
  mail category "Request", `E-4` of `intern` with "For information", and `C-5` with none
- **When:** `jobs.list` asks for the mail category "Request", then for "Request" and the mail account `intern`, then
  for "request"
- **Then:** the first returns `E-3`, `E-2` and `E-1`, newest first, each with its `mailCategory`; the second returns
  `E-2` and `E-1`; the third returns no job

**Verification:** test — a service test.

### REQ-015 — Job events on the feed

The instance scope of the observation feed SHALL carry the jobs that aren't Done in its snapshot and the job deltas of
Interfaces, each published after the change is written. A job ending SHALL publish one "job done" delta with its
resolution and, when it has one, its answer with each attached file's original path and size (REQ-025), so a watcher
needn't read the job for it. A relate or unrelate that changes a link SHALL
publish one "related changed" delta with both short numbers, and one that changes nothing publishes none. A hold for a
removed account, or its release, that changes the Blocked reason of a job that stays Blocked SHALL publish one "job
changed" delta with that reason (CR-011). Each change of a job's mail category SHALL publish one "job changed" delta
that carries it (S-009 REQ-028, verified by S-009 AC-028.3).

#### AC-015.1 — A subscriber sees the lifecycle

- **Given:** a subscriber to the instance scope
- **When:** a job is created, its lead's first run starts, and the job is edited, blocked, resumed and completed
- **Then:** it receives "job created"; "status changed" from To do to In progress; "job changed"; "status changed" to
  Blocked with the Blocked reason; "status changed" back to In progress; and one "job done" with resolution `completed`
  and the lead's answer, in that order

**Verification:** test — a service test on the fake model.

#### AC-015.2 — Related changes reach the feed

- **Given:** a subscriber to the instance scope and jobs `C-7` and `W-9`
- **When:** a team member relates them, relates them again, and unrelates them
- **Then:** it receives one "related changed" delta with `C-7` and `W-9` for the relate and one for the unrelate, and
  none for the repeat

**Verification:** test — a service test.

### REQ-016 — Export

`jobs.export` SHALL write a consistent copy of the instance's whole database (the job record and the conversations),
with every saved email message and attachment of the jobs that came by email (S-009 REQ-024) and the kept copy of every
file attached to an answer (REQ-025), to the given absolute
path while the daemon keeps working, and refuse a relative path or an existing file with `invalid_input`. The export
SHALL stay one file. It refuses `busy` when the database stays in a transaction. Work in progress SHALL go on during the
export. The copy SHALL be created owner-only (S-002 REQ-006; ADR-002 decision 6). It holds the database and the saved
mail only; the configuration file (roles, registered workspaces, `[network]`, schedule entries, `[skills]`, mail
accounts and the notice settings), the secrets store (S-009 REQ-002) and the internal folder of instruction files
and shipped skills (S-008 REQ-002) aren't in it.

#### AC-016.1 — A copy while working

- **Given:** a daemon with jobs running on the fake model
- **When:** a team member exports to a new file
- **Then:** the call returns the path and size, the jobs go on, the file is owner-only, and it opens as a database
  holding every job, worklog entry, history entry, answer with its kept files, and conversation committed before the
  export began

**Verification:** test — a service test.

### REQ-017 — Import

The package SHALL offer an import step, run by the command line while the instance's daemon is stopped, that places an
exported file as the instance's database and restores the saved mail and the kept answer files it carries with their
jobs (S-009 REQ-024; REQ-025). The
import step SHALL hold single ownership of the instance while it runs (S-002 REQ-001), so it never replaces the database
of a running daemon and no daemon starts while it runs. It SHALL refuse when the instance's daemon is running, when the
state directory holds the database file or anything left of one, when the file's job schema version is newer than the
running version's, and when its conversation data is newer than the running version can read. It SHALL create the
database owner-only. An older job schema is migrated at the next start (REQ-001). The first start on an imported copy
applies REQ-018 and resumes unfinished work (S-002 REQ-008), so importing a copy of an instance that is still running
does that work twice.

#### AC-017.1 — Moving to another computer

- **Given:** an exported file and a new instance on another computer running the same version
- **When:** the file is imported and the daemon starts
- **Then:** every job, worklog entry, history entry, answer with its kept files, Related link, counter and
  conversation of the export is there, and the next job created over the local socket continues its letter's counter

**Verification:** test — a service test with two temporary instances.

#### AC-017.2 — Refusals

- **Given:** an instance with a database; an instance with only a leftover of a database file; a running daemon; a file
  with a newer job schema; a file with conversation data newer than the running version can read
- **When:** each is imported
- **Then:** each is refused with a message naming the reason, nothing changes, and a daemon started while the import
  runs is refused

**Verification:** test — a service test.

### REQ-021 — Job tools in the front desk

In the front desk (S-001 REQ-021), the daemon SHALL offer these job tools, each naming the job it acts on by its job ID
or short number: `read_job`, `list_jobs`, `create_job`, `update_job`, `add_worklog` and `relate_jobs`, which names
both jobs. The block and complete tools stay with the lead agent and aren't offered there (REQ-013; S-001 REQ-022).

- `list_jobs` returns jobs as `jobs.list` does (REQ-014), filtered by status, origin letter, mail account and mail
  category when given, so the front desk learns what is in a mailbox from the categories and answers of its jobs
  (S-009 REQ-010, REQ-028).
- `create_job` creates a job as `jobs.create` does (REQ-007), keyed by its tool call id. The job's origin is a
  request whose way in is the way in of the team member's input the front desk is answering, the latest team member
  input it took before the call, so its letter is `C` or `W` (REQ-002). Its origin details name the front desk. It is
  not a follow-up job and is Related to no job.
- `read_job`, `update_job`, `add_worklog` and `relate_jobs` act as `jobs.get`, `jobs.update`, `jobs.worklog.add` and
  `jobs.relate` do (REQ-004, REQ-009, REQ-010), with the front desk's agent, its conversation and seated role, as
  author.

No agent can steer the front desk: only a team member's input, submitted with the way in `command line` or
`web interface`, reaches it, and a submit with any other way in is refused (S-001 REQ-020). So every job the front
desk creates with `create_job` has the letter `C` or `W`; a run of a schedule entry it starts has the letter `S`
(S-007 REQ-013). A refused call returns an error result to the agent, and its run goes on.

#### AC-021.1 — A job created through the front desk

- **Given:** the front desk
- **When:** a team member writes "please check why the nightly build is slow" to it over the local socket, its fake
  model calls `create_job`, and the same tool call is repeated
- **Then:** one job `C-n` exists, its request records way in `command line` with the front desk in its origin
  details, it is Related to no job, its lead conversation starts seated as `bob`, and the repeat returns `C-n`; the
  same through the network listener creates `W-n`

**Verification:** test — a service test through both listeners on the fake model.

#### AC-021.2 — Listing jobs from the front desk

- **Given:** jobs in each status with several origin letters
- **When:** the front desk's fake model calls `list_jobs` for status Blocked and letter `E`, for a mail account and a
  mail category, and for no filter
- **Then:** each result holds the jobs `jobs.list` returns for the same filter, in the same order

**Verification:** test — a service test on the fake model.

#### AC-021.3 — Edits name the job and the front desk

- **Given:** job `C-7` In progress and job `W-9`
- **When:** the front desk's fake model updates `C-7`'s description, adds a worklog entry to it and relates it to
  `W-9`
- **Then:** `C-7` shows the change, the entry and the Related link, and its history and worklog name the front desk's
  conversation and the role `desk` as author

**Verification:** test — a service test on the fake model.

#### AC-021.4 — Only team members' input reaches the front desk

- **Given:** the front desk, and an agent running in a job's conversation
- **When:** an input is submitted to the front desk in-process with no way in named, and the agent calls `steer`
  naming the front desk
- **Then:** the submit is refused `invalid_input`, the `steer` call returns an error result, the front desk takes
  no run, and no job or number is used

**Verification:** test — a service test on the fake model.

### REQ-022 — The front desk has no job

The front desk SHALL have no job record: it is no conversation of any job, `jobs.list` and the feed's jobs never show
it, and it has no definition of done. The reminder rule (REQ-008) SHALL never apply to it. Completing or cancelling a
job (REQ-007) and the repair rules (REQ-018) SHALL never abort, park, close or change it. A job operation given the
front desk's conversation id where it names a job SHALL be refused `invalid_input` with a message saying the front desk
is not a job conversation (S-001 REQ-025).

#### AC-022.1 — No reminder and no block

- **Given:** the front desk
- **When:** its turn ends with nothing queued and nothing awaited
- **Then:** no reminder is sent to it, no job changes, and no history entry is written

**Verification:** test — a service test on the fake model.

#### AC-022.2 — Repair leaves the front desk alone

- **Given:** a daemon killed while the front desk runs and a Done job still has a running conversation
- **When:** the daemon starts again
- **Then:** repair rule 4 aborts and closes the job's conversation, and the front desk's run resumes and answers its
  input once

**Verification:** test — a service test on the fake model, killing the daemon during both runs.

#### AC-022.3 — Job operations refuse the front desk's id

- **Given:** the front desk
- **When:** `jobs.get`, `jobs.update`, `jobs.worklog.add`, `jobs.resume`, `jobs.complete` and `jobs.cancel` name the
  front desk's conversation id as the job
- **Then:** each is refused `invalid_input` saying the front desk is not a job conversation, and nothing changes

**Verification:** test — a service test.

### REQ-023 — A job whose lead waits for a model

A job whose lead conversation is waiting for a model (S-001 REQ-027) SHALL be neither blocked nor failed for it, and
no action SHALL be taken for want of a model (product owner, 2026-11-24, CR-002; the points below that the Planner
derived were confirmed in CR-002's settled details of the same day). This holds too when the lead waits because its
role's model, or the default model, is an unknown model (CR-014). A lead whose seat names an unknown model doesn't wait:
its job blocks as REQ-008 states. The job's status shows only what its actions have done:

- `jobs.create` creates the job as usual, whatever the job source, and SHALL NOT refuse or cancel it because its lead's
  seat has no model (S-001 REQ-012). The job stays To do, because a lead that waits for a model takes no worker thread
  and ends no turn, so start isn't written (REQ-005).
- A job that was already In progress stays In progress while its lead waits.
- Input waiting for a model counts as queued input wherever this spec reads queued input: in REQ-008's reminder rule,
  at a turn's end and at startup, so the rule neither reminds the lead nor blocks the job while the input waits, and in
  its abort rule, where it is input queued; in REQ-018's rules 1, 3 and 4, where a first input waiting for a model
  counts as received and waiting input as queued input, which rule 4's close ends the wait for; and in REQ-007's close,
  which ends the wait. The input itself is already settled `unanswered` with reason `no_model` and stays in the
  transcript (S-001 REQ-026, REQ-027).
- Once a model is available the lead runs, and the actions follow REQ-005 to REQ-008 as for any job.

#### AC-023.1 — A new job waits To do

- **Given:** pi agent settings that name no default model, and `bob` with no configured model
- **When:** a team member creates a job with no role named, then reads it with `jobs.get` and its history with
  `jobs.history.list`
- **Then:** the job is `C-n` and To do with no Blocked reason and no resolution, its history holds no action, and its
  lead conversation holds the first input and the no-model notice; once the isolated pi agent folder names the fake
  model as the default, at the daemon's next reading of the folder (S-001 REQ-027) and without a restart, the job goes
  In progress and its lead runs on the first input

**Verification:** test — a service test on the fake model, changing the isolated pi agent folder while the daemon
runs.

#### AC-023.2 — No reminder while input waits

- **Given:** an isolated pi agent folder that names no default model, and an In progress job with a definition of
  done whose lead, seated with a role whose configured model resolves, a team member reseats with a team role that has
  no configured model; the team member then submits input to the lead, which waits for a model
- **When:** the daemon is stopped and started again with the folder unchanged
- **Then:** at startup the reminder rule sends no reminder and blocks nothing; the job stays In progress, its history
  gains no entry, and the input still waits

**Verification:** test — a service test on the fake model, restarting the daemon with the pi agent folder unchanged.

#### AC-023.3 — A lead whose role's model is unknown

- **Given:** a configuration that names an unknown model for a team role, and pi agent settings that name the fake model
  as the default
- **When:** a team member creates a job with that role, and later changes the role's model to the fake model
- **Then:** the job is To do with no Blocked reason and no action in its history while its lead waits; after the change
  the job goes In progress and its lead runs on the first input

**Verification:** test — a service test on the fake model.

### REQ-024 — Counts and recent changes across jobs

`jobs.counts` SHALL return the number of jobs in each status, To do, In progress, Blocked and Done, over the whole job
record, Done included. `jobs.changes.list` SHALL return the changes of every job in the record, newest first, in pages
of at most `limit` (default 50, at most 500) with a cursor for the next, older page; changes with an equal time follow
the order the job change Contract states. A change is one of the kinds the
job change Contract names: created, blocked, answered (Blocked to In progress), completed and cancelled. A start and an
edit SHALL NOT be listed (product owner, 2026-11-27, CR-003). The changes include those recorded before this operation
existed, so the list is complete after an upgrade or an import. Both are read operations, and the front desk, which has
no job record (REQ-022), is in neither.

#### AC-024.1 — Counts per status

- **Given:** a job store with 3 jobs To do, 2 In progress, 1 Blocked and 4 Done
- **When:** `jobs.counts` is called, a To do job is then cancelled, and it is called again
- **Then:** it returns 3, 2, 1 and 4, then 2, 2, 1 and 5

**Verification:** test — a service test.

#### AC-024.2 — The changes that count, newest first

- **Given:** jobs on the fake model where one job is created, started, edited, blocked, answered and completed, and a
  second is created and cancelled
- **When:** `jobs.changes.list` is called with limit 4, and its cursor is followed
- **Then:** the first page holds the second job's cancel and creation and the first job's completion and answer; the
  second holds the first job's block and creation and has no cursor; each change has its kind, time, short number and
  title, and no start and no edit is listed

**Verification:** test — a service test on the fake model.

#### AC-024.3 — Changes from before the operation existed

- **Given:** a job store written by the version before this operation existed, holding one job that was created,
  blocked, answered and completed
- **When:** `jobs.changes.list` is called after the daemon starts on it
- **Then:** it returns those four changes, newest first

**Verification:** test — a service test with a job store whose history was written before the operation existed
(seeded as the previous release writes it).

### REQ-025 — The answer

When a job's lead completes it, the job SHALL record an answer: the text the lead writes for the person who asked,
apart from the justification, which stays written for the team and shows that the definition of done was met (product
owner, 2026-12-01, CR-004). The answer generalises S-009's mail text of a result reply, which only a job that came by
email had.

- **Every origin.** The complete tool SHALL require an answer for every job, whatever its origin letter, `C`, `W`, `E`,
  `S` and `A` alike, so every job its lead completes has a readable result (REQ-013). A team member's `jobs.complete`
  MAY give one, as text with no files.
- **Attached files.** With the answer, the lead MAY name files to attach: paths of files of the job's agents, as the
  send tool takes them (S-009 REQ-011). A relative path SHALL be resolved against the lead's workspace, and a file's
  original path is the absolute path it had when the lead completed. When the lead completes, the daemon SHALL read
  each file and keep a copy of it with the answer in the job record, in the same change as the completion (REQ-007), so
  the answer holds what was attached even when the workspace file later changes or is deleted (product owner,
  2026-12-01, option B of the Architect's escalation). A path the daemon can't read as a file SHALL refuse the complete
  tool with an error result naming the path, and the job SHALL stay In progress with no answer. Only the lead attaches
  files, through the complete tool. No size limit is set on an attached file (product owner, 2026-12-01).
- **No answer.** A cancelled job SHALL have no answer. A job a team member completed without one, and a job completed
  before this change, have none: the migration of REQ-001 leaves every stored job with no answer. `jobs.get`, the feed
  and every way in SHALL show such a Done job as they show any Done job, with no answer.
- **Where it goes.** `jobs.get` returns the answer (REQ-014) and the "job done" delta carries it (REQ-015). The result
  reply of an email job with the request mark sends it with its kept files (S-009 REQ-015). The front desk's chat shows
  it for the jobs the front desk created and the scheduled runs it started (S-005 REQ-009, S-006 REQ-008). The Job
  page, `bob jobs show` and `bob jobs follow` show it (S-006 REQ-003, S-005 REQ-004, REQ-006). The answer of a
  scheduled run a team member started or the schedule fired, or of a follow-up job, goes nowhere beyond the job itself
  and the read tools a later run or agent uses (REQ-013; S-007).
- **The kept files.** The read operation `jobs.answer.read` SHALL return the kept copy of one file of a job's answer,
  named by its position in the answer from 1, with its name and size, as a stream, for the network listener's answer
  file route (S-003 REQ-017). It SHALL refuse an unknown job, or a position the job's answer doesn't hold, with
  `not_found`, and SHALL refuse a job that isn't Done `not_found` (CR-011). Export and import carry the kept copies
  (REQ-016, REQ-017).

The shipped instructions SHALL tell leads that an answer shows no short number, job, role or file path unless the
person who asked for the job asked for one (S-008 REQ-001; S-009 REQ-016).

#### AC-025.1 — Attached files are kept

- **Given:** a lead whose workspace holds `report.pdf` and `notes/summary.txt`
- **When:** it completes its job with an answer that attaches `report.pdf` by its relative path and `notes/summary.txt`
  by its absolute path, and the first workspace file is then changed and the second deleted
- **Then:** `jobs.get` returns the answer's text apart from the justification, and both files, each with its original
  absolute path and its size at completion; `jobs.answer.read` returns each kept copy, identical to the file as it
  was at completion; and it refuses a file the answer doesn't hold, and an unknown job, with `not_found`

**Verification:** test — a service test on the fake model.

#### AC-025.2 — A file that can't be attached

- **Given:** a lead whose job has a definition of done
- **When:** it calls complete job with an answer attaching a path that doesn't exist, then with one attaching a folder,
  then with one attaching a readable file
- **Then:** the first two calls return an error result naming the path, and the job stays In progress with no answer;
  the third completes the job, with the file kept

**Verification:** test — a service test on the fake model.

#### AC-025.3 — Jobs with no answer

- **Given:** a job store written by the version before the answer existed, holding a Done job, and, once the daemon
  starts on it, three jobs In progress with a definition of done
- **When:** a team member completes the first job with `jobs.complete` giving an answer, completes the second giving
  none, and cancels the third
- **Then:** the first has the team member's answer as text with no files; the older Done job and the second and third
  have no answer; `jobs.get` and `jobs.list` return all four without error

**Verification:** test — a service test with a job store seeded as the previous release writes it.

## Quality Requirements

### REQ-018 — Ordered changes and startup repair

A job change that goes with a change to its conversations SHALL take effect on the job first: a job exists before its
lead conversation starts, is Blocked before the lead conversation parks, and is Done before the conversations are
aborted and closed. Input to a Blocked job's lead reaches the lead conversation first, and the resume follows it
(REQ-006). At startup (S-002 REQ-002 step 7), after the database opens, the daemon SHALL apply exactly these repair
rules, write each repair to the history as one `repair` entry with the daemon as author (Interfaces), and apply no other
recovery to jobs. Each rule's decision, its history entry and its changes to the job and to conversation state take
effect before work resumes, apart from the following, which take effect once work has resumed and before any listener
answers a call other than `daemon.status`: the input a rule owes a lead conversation (rule 1's first input; rule 3's
held messages, delivered with the release of the lead and followed by the job's change to In progress) and the end of
rule 4's aborts. That lead takes no run before its input. A rule a crash cuts short applies again at the next start and
writes another entry:

1. a job whose start is missing or was cut short gets its start completed: a job that isn't Done and has no lead
   conversation (no conversation records the job as its lead), or a To do job whose lead conversation never got
   its first input, gets its lead conversation started and its first input submitted (S-001 REQ-012 is safe to repeat
   for the same job: it returns the same conversation and submits the first input once); if S-001 REQ-012 refuses the
   start, the job is cancelled as REQ-007 states
2. a Blocked job whose lead conversation isn't parked gets it parked
3. a job that isn't Done whose lead conversation holds input it hasn't taken since the job blocked (queued input, or
   held messages), or has taken input since the job blocked, is set In progress if it is still Blocked, with the Blocked
   reason cleared, and the lead continues with that input
4. a Done job with a conversation that isn't closed, or that is closed but still has an unfinished run, a running
   compaction or queued input, gets it closed and aborted: as one change it is marked closed, stops being parked or
   awaiting reports, and loses its held messages and queued input; it and any compaction still running in it are then
   aborted (S-001 REQ-026)

Rule 3 SHALL NOT resume a held job (S-009 REQ-003): no input reaches its lead while it is held. At startup, the
unfinished run of a held job's lead SHALL be aborted before work resumes, as rule 4 aborts a Done job's conversations;
no run reaches a held lead (CR-011).

Rule 3 is applied before rule 2. After the repair rules, the daemon checks REQ-008's rule for each In progress job whose
lead is idle and waits for nothing, and its pi agent error part for each such To do job; this is REQ-008 applied to
saved state, not a repair rule. A reminder this check owes is submitted at the same point as a rule's input.

Once work has resumed, and before any listener answers a call other than `daemon.status`, the daemon SHALL also rerun
each job blocked for a pi agent error whose lead's current model has none (REQ-006). A crash or a stop between the end
of the error and the rerun therefore loses no rerun. This is REQ-006 applied to saved state, not a repair rule, and
writes no `repair` entry (CR-014).

Mail follows these rules too (ADR-001 decision 4, amended with S-009). They are not repair rules: they change no job's
fields, status or conversations, only its history.

- **Owed mail** (S-009 REQ-022). A blocked question or result reply SHALL be recorded as owed in the same change as the
  block or complete that causes it, so a crash between the two leaves neither. After a restart, owed mail whose sending
  never began SHALL be sent. Each email SHALL go out at most once: when it is unknown whether an email that began
  sending went out, after a crash or a lost connection (S-009 REQ-022), the daemon SHALL NOT send it again and SHALL
  write a `may_not_have_gone_out` entry to the job's history.
- **The intake record** (S-009 REQ-021). The daemon SHALL record which emails of an owned inbox it has taken in, with
  the job or the input to a job's lead each one became, so that whatever crash, restart, outage or sign-in pause cuts
  intake short, each email after the account's starting point becomes exactly one triage job or one input, and none
  is skipped.
- **Held mail** (S-009 REQ-003). For an account the configuration file no longer holds, the startup step SHALL hold
  the account's mail as a removal does, setting the hold and Blocked reason of a Blocked job of the account, before
  work resumes; this is the one mail step that changes a job's fields (CR-011).

S-009 AC-021.1, AC-022.1 and AC-022.2 verify these rules. S-009 AC-003.5 verifies the held mail, and S-009 AC-003.10
the abort of a held lead's run.

#### AC-018.1 — One crash per rule

- **Given:** for each rule, a daemon killed in the middle of the job change that rule repairs, including a lead that
  took an answer after it stopped being parked, before the job resumed, and a daemon killed after a conversation is
  marked closed and before its abort, and a daemon killed in a lead's complete tool, after it is marked closed and
  before its tool round ends
- **When:** the daemon starts again
- **Then:** before any listener answers a call other than `daemon.status`, the job and its conversations are in the
  state the rule names, and the history records the repair; for the killed complete tool, that run's input settles
  `unanswered` with reason `aborted`, and the model gets no further request

**Verification:** test — one deterministic service test per rule, injecting the crash at that point.

#### AC-018.2 — A start cut short before its first input

- **Given:** a daemon killed after a job's lead conversation is created and before its first input is submitted, so the
  job is To do with a lead conversation and no agent working on it
- **When:** the daemon starts again
- **Then:** before any listener answers a call other than `daemon.status`, rule 1 has submitted the first input to
  that same lead conversation and the history records the repair; the job has one lead conversation, its transcript
  holds the first input once, and a further start repairs nothing

**Verification:** test — a deterministic service test, injecting the crash between the creation of the lead
conversation and the submission of its first input.

#### AC-018.3 — A rerun at startup

- **Given:** a job blocked for a pi agent error on an unknown model, and a stopped daemon
- **When:** the service's pi comes to know the model and the daemon starts
- **Then:** the error is gone, the job goes In progress with one note to its lead and the daemon as the author, and the
  history holds no `repair` entry for it

**Verification:** test — a service test on the fake model, restarting the daemon with a changed `models.json`.

### REQ-019 — Reference timings

A timing test SHALL measure and report `jobs.list` with a status or letter filter over 10,000 jobs, `jobs.get` for
a job with 1,000 worklog entries, and `jobs.counts` and the first page of `jobs.changes.list` over 10,000 jobs (CR-003),
on the reference machine of the live checks, beside the reference targets of 200 ms, 100 ms, 200 ms and 200 ms. The targets are references, not acceptance thresholds (product owner, 2026-11-02): a miss is reported,
not failed.

#### AC-019.1 — Measured and reported

- **Given:** a store seeded with 10,000 jobs, one with 1,000 worklog entries
- **When:** the timing test runs
- **Then:** it reports the four timings beside the reference targets and passes whatever they are

**Verification:** test — a service test that prints the timings.

### REQ-020 — Storage failures

A failed job store write SHALL fail the operation or tool call with `internal` and change nothing, and SHALL be
handled as S-002 REQ-007 handles a storage failure.

#### AC-020.1 — A failed write changes nothing

- **Given:** a job store whose next write fails
- **When:** a team member updates a job
- **Then:** the call fails `internal`, the job and its history are unchanged, and the daemon follows S-002 REQ-007

**Verification:** test — a service test with a failing write injected.

Security and privacy: none beyond ADR-002 and S-003 REQ-014. No way in authenticates callers, and the job record holds
what team members and agents write into it.

## Configuration Requirements

None. The job store lives in the instance's database file (S-002 REQ-006), and export takes its path per call. No
setting changes the statuses, the actions or the letters.

## Assumptions and Dependencies

- **ADR-001, amended with this spec.** Decision 1 gains the job store as the-intern's own tables in the same file;
  decision 4 gains a second bounded exception: ordered job writes and the four repair rules of REQ-018. The amendment is
  accepted. The product owner approved this spec at Gate 1 on 2026-11-02, before the architecture consistency review
  that raised the amendment.
- **pi-durable shares its SQLite file.** Confirmed in the pinned pi-durable 1.12.0: its SQLite storage opens on a
  database the host can open itself and names its own tables, so other tables can live in the same file; its commits
  run in their own transactions, which is why job writes are ordered and repaired instead of joined.
- **A run ends at a model turn only if every call asks.** Confirmed in the pinned pi-durable 1.12.0: `control.terminate`
  ends a run only when every call of the model turn asks for it, including calls answered without a task, which is why
  the complete tool must be alone. An extension's `afterTools` task can also end the run; The Intern has none. An
  upgrade that changes this needs a review of REQ-007.
- **ADR-004, amended with this spec.** Decision 5 gains entry kinds for the text of `jobs.resume`, the default resume
  note and the reminder (REQ-006, REQ-008), each carrying its actor. ADR-004 is amended.
- **S-000 amendment.** The job record keeps its own format in tables of its own, which each version migrates forward;
  export and import copy the whole saved state for backups, moving to another computer and upgrades, and don't
  convert it (Solution overview, Jobs, Project exclusions; REQ-001, REQ-016, REQ-017).
- **S-001 amendments.** The job tools are part of every role like the coordination capabilities (REQ-003, REQ-005);
  block and complete are lead-only; the lead's system prompt states the first duty (REQ-008); a lead's turn end is
  observable for the reminder rule; the daemon is an actor for input it sends under a job's rules (REQ-007); a message
  sent to a lead conversation parked because its job is Blocked continues it (REQ-014, REQ-020); the Job definition
  names this spec's fields; starting a lead conversation is in-process only, done by `jobs.create`; a job with letter
  `A` is S-001's follow-up job source.
- **S-002 amendments.** The job operations replace the lead start in the catalogue, and creating a job records the
  origin (REQ-012); startup step 4 reads the job schema version and opens the job store and step 7 runs the repair
  around resuming work (REQ-002); the instance scope of the feed carries the job deltas in its sequence (REQ-014); the
  `in-process` way in, recorded when a caller names none (AC-012.5), is refused by `jobs.create` (REQ-002); a team
  member's request records the details its way in observes (REQ-012, REQ-013); a job store write failure is handled as a
  storage error (REQ-007); a held message waits only for a conversation parked for reports (REQ-012). ADR-001 decision 4
  names job writes and repair as its second bounded exception, and decision 1 names the import step.
- **S-003 amendment.** Each listener passes its observed caller details with the way in (REQ-007): none beyond the way
  in on the local socket, and on the network listener the TCP peer's remote address and port, never a header such as
  `X-Forwarded-For`. The mentions of the lead start in S-003 AC-007.2 move to `jobs.create`.
- **S-001 v0.8, the front desk.** S-001 REQ-021 to REQ-025 define the front desk, the one standing conversation of
  an instance that belongs to no job, its `desk` role and its tools; this spec's REQ-021 and REQ-022 define the job
  tools it carries and keep it out of the job rules. S-005 (`bob chat`) and the Web interface spec present it.
- **Other specs.** S-005 names the import command (`bob import`), and S-006 presents the board. S-007's schedules
  state their entry and fire time. S-009 (Email) passes the account, the message ID and the sender it observes, saves
  each email for its job, and sends the mail a job owes; until it is built, tests and the live checks stand in for that
  job source.
- **Node's SQLite.** Node's built-in SQLite support provides the online backup that REQ-016 uses.
- **CR-004's other specs.** S-009 sends the answer as the result reply; S-005 and S-006 show it and the front desk's
  notices; S-003 adds the answer file route; S-002 lists `jobs.answer.read`; S-008's job-lifecycle instructions'
  `lead.md` keeps internals out of answers.

## Success Criteria

1. A team member creates a job over the local socket and one over the network listener, and they get `C-1` and `W-1`
   with their observed origin details (REQ-002, REQ-003, REQ-007).
2. In the live check, a clear request ends Done `completed` with a definition of done and a justification, and an
   unclear one ends Blocked with a reason, then resumes after an answer (REQ-005, REQ-006, REQ-008).
3. No job is ever In progress with no agent working on it once its lead's turn has ended twice (REQ-008).
4. Each crash test of REQ-018 ends with job and conversations in step before the first listener call (REQ-018).
5. An export taken while jobs run imports on a second instance with every job, worklog entry, history entry and
   conversation present (REQ-016, REQ-017).
6. Every job operation answers through both listeners as it does in-process (REQ-012).
7. A job created through the front desk from the command line is `C-n` and one from the web interface is `W-n`, each
   with the front desk in its origin details, and no reminder, action or repair ever changes the front desk (REQ-021,
   REQ-022). Measured by `npm test`.
8. With no default model in the pi agent folder, a job a team member creates is To do with its lead waiting, gets no
   reminder and no block, and goes In progress once a default model appears, without a restart (REQ-023). Measured by
   `npm test`.
9. Every job its lead completes, whatever its origin letter, has an answer apart from its justification, and the files
   the lead attached are kept with it after the workspace files change or go (REQ-013, REQ-025). Measured by
   `npm test`.

## Implementation Order

| Phase | Outcome | Depends on |
|---|---|---|
| 1 | The job store: tables, migrations, counters and short numbers; `jobs.create` (starting the lead conversation in-process), `jobs.get`, `jobs.list`, `jobs.update`, the worklog, the history and Related | S-001, S-002, S-003 delivered |
| 2 | The lifecycle: the action table, blocking and resuming, completing and cancelling, the reminder rule, the job tools in every role and the lead's first duty | Phase 1 |
| 3 | Ordered changes and the four repair rules, the ADR-001 amendment in code, and the job feed events | Phase 2 |
| 4 | Observed origin details through both listeners and `statedBy` | Phase 1, S-003 amendment |
| 5 | Export and import, the reference timings, the live check, and the docs (developer architecture, user manual, spec map) | Phases 1–4 |
| 6 | The job tools in the front desk, `list_jobs`, and keeping the front desk out of the job rules | Phase 5, S-001 phase 6 |
| 7 | A job whose lead waits for a model: no refusal, no action and no reminder for want of a model (CR-002) | Phase 6, S-001 phase 8 |
| 8 | `jobs.counts` and `jobs.changes.list` across all jobs, for the web interface's overview (CR-003) | Phase 7 |
| 9 | The answer: its field and migration, the complete tool's answer and attached files with their kept copies, `jobs.complete`'s answer, `jobs.get`, the "job done" delta, `jobs.answer.read`, `jobs.list`'s `frontDesk` filter, and export and import (CR-004) | Phase 8 |
| 10 | A pi agent error blocks the job with the error, and the job reruns once its lead's model has none (CR-014) | Phase 9, S-002 phase 9 |

## Open Questions

None. CR-004's Feature Architecture (ADR-016) resolved both of its questions:

- **The name of the answer file read:** `jobs.answer.read`, a read whose result is a stream, taking the job and the
  file's position from 1 (Interfaces, REQ-025).
- **A filter for the jobs the front desk created:** `jobs.list` gains `frontDesk`, `true` only, for the notices of the
  Front desk page and `bob chat` (Interfaces, REQ-014; ADR-016 decision 6).

## Amendment Log

| Date | What changed | Why | Affected tasks |
|------|-------------|-----|----------------|
| 2026-11-02 | REQ-007 and AC-007.2: `jobs.create` checks the role and overrides first and refuses a bad one with no job and no number, then writes the job and starts the lead; a start still refused after the write cancels the job (new AC-007.5); an optional `idempotencyKey` returns the original job, and the create job tool keys each call by its tool call id (new AC-007.4); a lead completing through its tool has its own run aborted at that call. REQ-018: the ordering names each write and its pi-durable change; rule 1 covers a job that isn't Done with no conversation recording it as its lead, and cancels the job when the start is refused; rule 3 covers input the lead hasn't taken since the job blocked and is applied before rule 2. REQ-008: the first duty includes checking the result against the definition of done and stating the evidence; whether a reminder is spent survives a restart, and the rule is checked at startup for each idle In progress job after the repair rules (new AC-008.4). REQ-005: the start is written when the lead's first run takes a worker thread; complete aborts the lead's own run. REQ-006: any input while the job is Blocked resumes it, parked or not; an invoked agent's report is no longer listed. REQ-003, AC-003.1, AC-003.2 and the `jobs.create` input: no OS account on the local socket; Email is a way in that passes the message ID and sender it observes; `origin` is refused from any caller but a job source. REQ-001: the job schema version is read before pi-durable opens the database. REQ-016 and AC-016.1: the export is owner-only and holds the database only. REQ-017 and AC-017.2: the import holds the single-owner lock, refuses leftover `-wal` and `-shm` files and a newer pi-durable schema, and creates the database owner-only. AC-013.1: the coordination tools are offered too. The term "Agent-created job" became "Follow-up job" (Definitions, REQ-002, REQ-003, REQ-009, job tools). Interfaces: `leadConversation` is read from the conversation that records the job as its lead. Users and Journeys, Workflow, Assumptions and Dependencies (S-000, S-001, S-002, S-003 amendments, ADR-004) follow. Version 0.2. | S-004 architecture consistency review (findings F1 to F18); product owner decisions 2026-11-02: F13 option A, the S-000 amendment, the OS account dropped. Driving ADRs: ADR-001, amended 2026-11-02 for the job store; ADR-004, to be amended for the new entry kinds. | None; S-004 isn't broken down yet |
| 2026-11-02 | v0.3. AC-015.1 and the feed events table: the start publishes "status changed" like any status change, so the lifecycle has three; a change to Done publishes "job done" instead. Definitions (History), Interfaces (history entry, author), REQ-011 and REQ-018: each repair writes one `repair` history entry naming the rule and what it did; the daemon authors a resume on input and the cancel after a refused start. | Gate 2 review of the S-004 task plan (questions on T-128 and T-129). | T-128, T-129 |
| 2026-11-02 | v0.4. REQ-006: the block records the ID of the lead conversation's newest transcript entry at the time of the block. REQ-018: rule 3 also covers a lead that has taken input since the job blocked, shown by an input entry in its transcript after the entry the block recorded; an input entry is a `pi.user` entry or an input entry kind the daemon submits (the steer record and the ADR-004 kinds). AC-018.1: the crash cases include a lead that took an answer after the park was cleared, before the resume was written. Interfaces: the job's internal `blockedAfterEntry`, set by the block and cleared by the resume in the same write, not returned by `jobs.get` and not recorded in the history. | T-129 F1 escalation; Architect escalation review; product owner decision 2026-11-02 (option A); ADR-001 decision 4 amended. | T-143, T-129, T-136 |
| 2026-11-02 | v0.5. REQ-018 rule 1: it also fires for a To do job whose lead conversation holds no submission with request id `lead:<jobId>`, and completes the start, reusing request-id deduplication so the first input goes in once; creating the lead conversation and submitting its first input are two pi-durable commits. New AC-018.2 for a crash between them. Workflow and Success Criteria 4 follow. Exclusions: "sub-tasks" became "sub-jobs". | PR 147 review, finding 4: a crash after the lead conversation is created and before its first input leaves the job To do with no agent working on it, which rule 1 didn't catch. pi-durable can't submit input in the creation commit. Product owner decision 2026-11-02 (option A); ADR-001 decision 4 amended. | T-144 |
| 2026-11-03 | v0.6. The front desk (S-001 v0.8). New REQ-021: in the front desk the job tools name their job, block and complete aren't offered, a new `list_jobs` lists jobs as `jobs.list` does, and `create_job` makes a job whose origin is the way in of the team member's input being answered (`C` or `W`) with the front desk in its origin details (AC-021.1 to AC-021.4). New REQ-022: the front desk has no job record; the reminder rule, complete, cancel and the repair rules never touch it; a job operation given its conversation id is refused as not a job conversation (AC-022.1 to AC-022.3). Architecture consistency review (finding F7, product owner decision), same version: REQ-021 and AC-021.4, no agent steers the front desk and only a team member's input with way in `command line` or `web interface` reaches it, so its jobs are always `C` or `W`. REQ-002 and REQ-003: the letter and origin of a job created through the front desk. REQ-008, REQ-007 and REQ-013 point to REQ-022 and REQ-021. Definitions, Users and Journeys (journey 8), Exclusions, Interfaces (the job tools in the front desk, the refusal of its conversation id, Consumed), Workflow, Assumptions, Success Criteria 7 and Implementation Order phase 6 follow. | Product owner decisions of the front desk brainstorm, 2026-11-03. | None yet; the front desk comes in the breakdown of this amendment |
| 2026-11-03 | v0.7. Closed conversations (S-001 v0.9 REQ-026). REQ-005 and REQ-007: complete and cancel also close every conversation of the job, idle ones included, so input to a Done job's lead is refused `conflict`; AC-007.3 checks the conversations are closed. REQ-018: a complete or cancel is written before the conversations are aborted and closed, and repair rule 4 closes each conversation of a Done job that isn't closed, aborting it first if it still runs, is parked or is awaited. REQ-022 and AC-022.2: the front desk is never closed. Exclusions, Workflow and Consumed follow. Architecture consistency review (findings F1, F12, F13 and F15), same version: REQ-018 rule 4 also covers a closed conversation that still has an unfinished run or queued input, in one commit that sets its closed mark, clears `parked` and empties `awaiting` and `held`, then pi-durable's abort; AC-018.1 adds a crash between that commit and the abort; rule 3 applies only to a job that isn't Done; REQ-007, from the complete or cancel input to the job's conversations is refused as S-001 REQ-026 states, a lead start refused because the job is already Done doesn't cancel it again, a job completed or cancelled before its lead conversation is created gets none, and one completed or cancelled before the first input keeps a closed lead conversation with no first input (S-001 AC-026.7, AC-026.8). Long lines rewrapped. | Product owner decision of 2026-11-03, during the S-005 dev-loop (T-166): a Done job's conversations close and are kept only as the history of the work. Architecture consistency review of the amendment, 2026-11-03; ADR-001 decision 4 amended with it. | T-166 (blocked on it); T-186 to T-196 (Gate 2 passed 2026-11-03; the amendment merged into `dev-pi-durable-s005` before the preflight, by the product owner's approval of the in-flight amendment) |
| 2026-11-03 | v0.7, same version. REQ-009, AC-003.3, the create job tool, journey 5 and the Exclusion on reopening: a follow-up job is Related to the job it came from only when the agent's create job call sets the optional `related` flag; the agent decides each time. Its origin names the conversation it came from either way. | Product owner decision of 2026-11-03 (finding F9 of the S-001 v0.9 consistency review): relating a follow-up job is the agent's choice in the moment, not a hard requirement. | The job tools (`src/jobs/job_tools_extension.ts`), a new task |
| 2026-11-04 | v0.8. REQ-007 and the REQ-005 table: the lead's complete tool records its result and ends its own run at that call with no further model turn, instead of being aborted, and it must be the only tool call of its model turn; once the complete is written, a later failed step of the abort doesn't stop the run ending, and rule 4 finishes it; a refused complete tool ends nothing. REQ-018 rule 4: the closing commit also empties the pi-durable inbox, a running compaction also fires the rule and is aborted. AC-018.1. New AC-005.5 to AC-005.7. Workflow, the job tools table and Assumptions follow. | Product owner decision of 2026-11-04 (B-006 and the misleading `tool complete_job failed` line). Architecture consistency review, findings F1 to F7. | T-197, T-198, T-199, T-200, T-201 |
| 2026-11-04 | v0.9. REQ-007: when the lead's closed mark doesn't land after the complete write, the daemon aborts the lead's run with pi-durable's abort, so a queued input can't run a model turn on the Done job, and the tool's result records the abort; in every other case the result is not an error. The job's other conversations are aborted even when the close failed. The same failure on a team member's `jobs.complete` or `jobs.cancel` fails with `internal` and is a known exception (S-001 REQ-026, B-010). New AC-005.8. | Product owner decision of 2026-11-04: T-198 finding F1, a queued follow-up ran a third model request on a Done job when the close failed without a storage error. | T-198 |
| 2026-11-05 | Same version, format only; no requirement changed. Restructured to the ai-team 0.19.0 spec layout: `## Architecture` is gone and `## Alternatives Considered` is a top-level section holding solution alternatives only. The design principles are dropped: each is a requirement, its rationale or an implementation constraint already recorded elsewhere. The two storage alternatives moved to `docs/development/architecture.md`; ADR-001 Alternative G also records the first. Assumptions, the S-002 amendments item: it cites ADR-001 decisions 1 and 4 in place of the removed S-002 principles. | ai-team 0.20.0 upgrade; specs say what, the architecture documents and ADRs say how | T-185 |
| 2026-11-05 | v0.10. No behaviour changes (CR-001): technology and implementation words leave the requirement text, and each REQ keeps its guarantee. Changed: REQ-001, AC-001.1 (`SQLite`, `intern_`; the Verification line reads the tables directly), REQ-002, AC-005.8, REQ-006, REQ-007, AC-007.4, REQ-008, REQ-011, REQ-012, AC-012.1, REQ-016, REQ-017, AC-017.2, REQ-018, AC-018.1, AC-018.2, REQ-020, with the copies in Purpose, Definitions, Users, Interfaces (`blockedAfterEntry`, `jobs.startLead`), Workflow, Assumptions and Implementation Order. REQ-018 rule numbers stay. Moved statements live in ADR-001 decisions 1 and 4, with REQ-017's lock in decision 1. No identifier added or retired. | CR-001, approved by the product owner. | None; spec text only |
| 2026-11-05 | v0.11. REQ-007: when a team member's `jobs.complete` or `jobs.cancel` fails while marking a conversation closed, or at an abort, without a storage error, the daemon still tries to abort every conversation of the job and logs each failure, and the call fails with `internal`. A conversation whose own abort fails keeps running until the next start, with the complete tool and with these calls alike (S-001 v0.13 REQ-026). New AC-007.6. Architecture consistency review, same version: when the lead couldn't be marked closed and its own abort fails too, its run may not end at the call and its queued input isn't withdrawn (F1); AC-007.6 has two invoked agents and adds a failed mark with a failed abort after it (F3). | B-010, product owner decision of 2026-11-05: both failures count. Product owner answers on the amendment, 2026-11-05. Architecture consistency review. | B-010 |
| 2026-11-05 | v0.12. No behaviour changes. REQ-018: the rules' decisions, history entries and changes to the job and to conversation state take effect before work resumes, apart from rule 3's delivery of held messages, which releases the lead and is followed by the job's change to In progress; the input a rule owes a lead conversation, the end of rule 4's aborts and a reminder the turn-end check owes take effect once work has resumed, before any listener answers a call other than `daemon.status`; a rule a crash cuts short applies again and writes another entry. Workflow: startup repair comes before listeners open. Assumptions: the ADR-001 and ADR-004 amendments are accepted, S-005 names `bob chat` and `bob import`, and "Until they exist" covers only the specs still unwritten. | spec-truth reconciliation: the text was stale against the built behaviour, and the Architect found no behaviour change (D1, D4). | None; spec text only |
| 2026-11-05 | spec-truth reconciliation — PASS | Work in 8e1eaa08..HEAD confirmed against v0.12; REQ-018 and Workflow corrected for owed input after the resume, before listeners open; stale assumptions corrected; earlier task logs not read in full | none |
| 2026-11-06 | v0.13. REQ-008: when a team member's abort, directly or through the front desk's stop tool, names the lead of an In progress job that is running, has input queued, is parked for reports or awaits a report, the lead gets no reminder; once the abort and its cascade have ended, the job goes Blocked with the reason "stopped by a team member", the daemon as author, whatever the definition of done holds, and an answer resumes it. Whether the abort stopped the lead survives a restart. An abort of an idle lead changes nothing, and an abort of a Blocked job's lead keeps its reason. New AC-008.5, AC-008.6 and AC-008.7. REQ-016 states the `busy` refusal `jobs.export` already gives; no behaviour changes there. To agree with it: Definitions (Blocked reason), the author Contract, Workflow, the block row of REQ-005 (the daemon also blocks under the rule) and REQ-006 (a daemon block parks the lead too). Interfaces (feed events) and REQ-015: a new "related changed" delta with both short numbers. New AC-015.2. No identifier retired. | S-006 architecture consistency review, findings F1 and F3, product owner decision of 2026-11-06. F1: S-000 use case 7 has a team member stop an agent, and the reminder started the stopped lead again. F3: a Related change published no delta, so an open page couldn't see it. Second consistency review, findings F1 and F3, product owner decision of 2026-11-06: an abort of a parked lead ends no run, so the rule covers it too. ADR-001 decision 4, amended with this, adds the stop mark. Approved with S-006 at Gate 1. | A new task, created with S-006's breakdown. The change alters built behaviour and pinned tests: `src/jobs/turn_end_rule.ts`, `test/service/job_turn_end.test.ts:445` (it expects the reminder) and the case after it (empty definition of done, whose reason changes), and the reminder rule in `docs/manual/jobs.md` and `docs/manual/roles_and_agents.md`. The delta needs a task as well, in the same breakdown |
| 2026-11-07 | v0.14. REQ-008: an abort of a To do job's lead leaves the job To do with no block, no reminder and no history entry; input to its lead starts it, and `jobs.cancel` ends it. New AC-008.8. Workflow follows. Assumptions: S-006 exists, so "Until the … specs exist" covers only Email and schedules and triggers. No identifier retired. | Spec-truth reconciliation of S-006, findings F3 and F13. F3: the abort of a waiting lead was unspecified, and REQ-005 has no To do to Blocked move. The Architect's ruling, which the product owner accepted on 2026-11-07. | T-271 |
| 2026-11-07 | spec-truth reconciliation — FAIL | REQ-006 not held after an abort of a Blocked lead, a To do lead's abort unspecified, stale assumption, AC-008.6's neighbouring crash window untested; REQ-008's stop otherwise confirmed against v0.13 | none |
| 2026-11-07 | spec-truth reconciliation — PASS | v0.14 confirmed for REQ-008 and AC-008.8 against T-271, and the stop mark's crash window against T-275; read limited to S-006's findings and 75c7c946..0604b54f | none |
| 2026-11-07 | v0.15. Triggers leave the job sources: the origin letter `T` and the trigger origin are gone (Definitions, Interfaces, REQ-002, REQ-003, REQ-015). `jobs.create` and REQ-003: a schedule's origin also records a run on demand and its way in. `jobs.list` gains a filter by schedule entry (S-007 REQ-009). Purpose, Users, Exclusions, Workflow and Assumptions: triggers leave the wording. REQ-013, new AC-013.2 and the job tools table: read job may name another job, read-only, and read schedule runs is added. REQ-014: the schedule entry filter. REQ-002, REQ-007 and REQ-021: a run on demand has the letter `S`, and a schedule entry can name overrides. REQ-016: schedule entries aren't in the export. | Product owner ruling in the S-007 brainstorm: no job starts on an event; agents create jobs. Decisions confirmed section by section. | S-007's tasks |
| 2026-11-13 | v0.16. No behaviour changes. Assumptions, Other specs: S-007's schedules state their entry and fire time, and only Email is still to come, with tests and the live checks standing in for it. No identifier is added, changed or retired. | Cross-spec amendment carried by S-007 v0.4, after the S-007 spec-truth reconciliation of 2026-11-12: S-007 is built, so "until those specs are built" no longer held for schedules. Approved by the product owner at Gate 1 with S-007 v0.4, 2026-11-13. | None; spec text only |
| 2026-11-13 | v0.17. REQ-016: the export also leaves out the internal folder of instruction files and shipped skills and the `[skills]` section of the configuration file, as it leaves out the rest of the configuration file. No identifier added or retired. | S-008 architecture consistency review, finding C3: S-008 adds the internal folder under the data directory. | S-008's tasks |
| 2026-11-15 | spec-truth reconciliation — PASS | v0.17 confirmed: the export copies the database only, leaving out the internal folder and [skills] | none |
| 2026-11-18 | v0.18. Email (S-009). Interfaces, the job fields Contract: new `requestMark` and `email` (the account, sender, subject, saved message and attachments, and job thread), returned by `jobs.get`; the history entry Contract gains `mail` entries (`received`, `sent`, `held_back`, `may_not_have_gone_out`, `not_sent` for "result reply not sent: no mail text") and their authors. Job operations: `jobs.list` gains `mailAccount`, `jobs.complete` an optional `mailText`. Job tools: new mark request, offered to the lead of a job that came by email whatever its role's tool set; block job gains `mailText`, required whenever the question will be mailed; complete job gains `mailText`, required for a job with the request mark; none of them in the front desk. REQ-003: the email origin names the account. REQ-011: `mail` history entries. REQ-013: mark request and the mail text refusals, new AC-013.3 and AC-013.4. REQ-014: the email details and the mail account filter. REQ-016: the export stays one file and carries the saved mail; mail accounts, notice settings and the secrets store stay out. REQ-017: import restores the saved mail. REQ-018: owed mail recorded with the block or complete and sent after a restart if sending never began, never sent twice, and the intake record. Definitions (History, new Request mark and Mail text), Users, Exclusions and Assumptions follow. No identifier changed or retired. Revised 2026-11-19 on the same branch: "mail secrets store" becomes "secrets store" (product owner decision). Revised 2026-11-19 on the same branch: the history kinds add `refused` and `account_removed`, and REQ-011 lists them (S-009 v0.3). | Cross-spec amendment carried by S-009 Email; approved by the product owner at Gate 1 with S-009, 2026-11-18. | S-009's tasks |
| 2026-11-24 | v0.19. Work without a model (CR-002). New REQ-023 with AC-023.1 and AC-023.2: a job whose lead waits for a model is neither blocked nor failed and gets no action for want of a model; `jobs.create` neither refuses nor cancels it, a new job stays To do until its lead's first run, an In progress job stays In progress, and input waiting for a model counts as input queued for the reminder rule, at a turn's end and at startup. Workflow, Success Criterion 8 and Implementation Order (phase 7) follow. No identifier changed or retired. | CR-002, approved by the product owner on 2026-11-24 ("a job whose conversation is idle for want of a model is neither blocked nor failed"). | CR-002's tasks |
| 2026-11-24 | v0.19, same version, revised on the planning branch after the Architect's consistency review (corrections C2, C4, C5, C10) and CR-002's settled details of the same day. REQ-023: credits the settled details; input waiting for a model counts as queued input wherever this spec reads it (REQ-008's reminder and abort rules, REQ-018's rules 1, 3 and 4, where a waiting first input counts as received, and REQ-007's close). AC-023.1: the job goes In progress within 30 seconds of the change. AC-023.2: the lead reaches the no-model seat through a team member's reseat, and the daemon restarts with the folder unchanged. No identifier added or retired. | Architect's consistency review of 2026-11-24; product owner, CR-002 settled details, 2026-11-24. | CR-002's tasks |
| 2026-11-24 | v0.19, same version, revised on the planning branch with CR-002's Feature Architecture (ADR-014, following Spec finding SF4 in S-001 REQ-026). REQ-023: REQ-007's close and REQ-018 rule 4 end the wait for a model rather than dropping the input, which is already settled `unanswered` with reason `no_model` and stays in the transcript. No identifier added or retired. | CR-002 Feature Architecture, ADR-014, 2026-11-24; keeps S-004 consistent with S-001 REQ-026 as SF4 amends it. | CR-002's tasks |
| 2026-11-27 | v0.20. Counts and recent changes across jobs (CR-003). Interfaces, job operations: new read operations `jobs.counts` (the number of jobs in each status, Done included) and `jobs.changes.list` (`limit`, `cursor`; the changes across all jobs, newest first), and a job change Contract with the kinds `created`, `blocked`, `answered`, `completed` and `cancelled`; a start and an edit are not changes. New REQ-024 with AC-024.1 to AC-024.3: the counts over the whole record, the changes paged as `jobs.list` is, including changes recorded before the operation existed, and the front desk in neither. Journey 3, Workflow and Implementation Order (phase 8) follow. No identifier changed or retired. | Cross-spec amendment carried by CR-003 (S-006 v0.11 REQ-025), approved by the product owner on 2026-11-27; the Architect's consistency review of CR-003 named S-004 as the owner of both reads. | CR-003's tasks |
| 2026-11-27 | v0.20, same version, revised on the planning branch after the Architect's consistency review (corrections C7, C8). The job change Contract and REQ-024: changes with an equal `at` are listed newest written first, and a job's creation counts as written before any later change of that job. AC-024.3's Verification: a job store whose history was written as the previous release writes it. REQ-019 and AC-019.1: the timing test also reports `jobs.counts` and the first page of `jobs.changes.list` over 10,000 jobs, beside reference targets of 200 ms each, reported and not failed. Product owner decision, 2026-11-27: `jobs.changes.list` includes the changes recorded before the operation existed (REQ-024, AC-024.3). No identifier added or retired. | Architect's consistency review of CR-003's amendments, 2026-11-27 (REQ-019 timings at the Architect's non-blocking suggestion); product owner decision of the same day. | CR-003's tasks |
| 2026-12-01 | v0.21. A job's answer (CR-004). New REQ-025 with AC-025.1 to AC-025.3: the lead's complete tool requires an answer for every job, whatever its origin; a team member's `jobs.complete` may give one as text; the lead may attach files by path, relative to its workspace, of which the daemon keeps a copy with the answer in the same change as the completion, and a path it can't read as a file refuses the tool; a cancelled job, a job completed without one and a job completed before this change have no answer; the answer file read returns one kept file, `not_found` for an unknown job or file; the shipped instructions keep internals out of the answer. Changed: REQ-004 and AC-004.2 (`answer` isn't editable); REQ-005 (the complete row's guard and side effect, the cancel row); REQ-007 (completing records the answer, cancelling none); REQ-011 and the history entry Contract (`not_sent` reads "result reply not sent: no answer"); REQ-013 and AC-013.4 (the complete tool needs an answer for every job, in place of a mail text for a marked job); REQ-014 (`jobs.get` returns it); REQ-015 and AC-015.1 ("job done" carries it); REQ-016, AC-016.1, REQ-017 and AC-017.1 (export and import carry the kept files). Definitions (new Answer; Mail text narrows to the blocked question), Purpose, Users and Journeys (journey 1), Exclusions, Interfaces (the `answer` field; `jobs.get`; `jobs.complete`'s `answer`, replacing `mailText`; the answer file read; the complete job tool; the "job done" delta), Workflow, Assumptions (CR-004's other specs), Success Criterion 9, Implementation Order (phase 9) and Open Questions (two for Feature Architecture) follow. No identifier retired. | CR-004, approved by the product owner on 2026-12-01, with the Architect's consistency review (corrections C6, C15, C16, C21). No size limit (product owner, 2026-12-01). | CR-004's tasks |
| 2026-12-01 | v0.21, same version, revised on the planning branch with CR-004's Feature Architecture (ADR-016). Interfaces and REQ-025: the answer file read is `jobs.answer.read`, a read whose result is a stream, with input `job` and `file`, the file's position from 1, and result `name`, `size` and `content`; AC-025.1 names it. REQ-014 and the `jobs.list` row: a `frontDesk` filter, `true` only, keeps the jobs the front desk created with its create job tool. The history entry Contract, `refused`: a result reply too large for the daemon to store, over 1,000,000,000 bytes, is refused by the daemon with its own reason and never sent (S-009 REQ-015). Open Questions: both resolved. Implementation Order phase 9 names both. No identifier added or retired. | CR-004 Feature Architecture, ADR-016 decisions 5 and 6, Spec findings 1 and 4, 2026-12-01. | CR-004's tasks |
| 2026-12-03 | v0.22. AC-023.1: the job goes In progress at the daemon's next reading of the pi agent folder (S-001 REQ-027), in place of "within 30 seconds of the change". No behaviour changes. | Product owner, 2026-12-03, after the test review of 2026-12-02: a requirement that names a duration says whether it is a period the product keeps, an order of events or a speed budget, so that no test measures or waits out wall-clock time. | The test rewrite on `chore/testable-timing-requirements` |
| 2026-12-04 | spec-truth reconciliation — PASS | S-004 v0.22 checked after CR-004's reconciliation against ed00f06d: AC-023.1 restated as the daemon's next reading of the pi agent folder, no behaviour change; no drift | none |
| 2026-12-13 | v0.23. The front desk notices of the scheduled runs it started (CR-012). REQ-014 changed: with `frontDesk` `true`, `jobs.list` keeps the jobs the front desk created with its create job tool and the scheduled runs it started (S-007 REQ-013), in place of "a schedule run the front desk started isn't one". New AC-014.2: the filter returns a job the front desk created and a run it started, and neither a run started with `schedules.run` nor a job a team member created. REQ-025 changed, "Where it goes": the front desk's chat shows the answer for the jobs the front desk created and the scheduled runs it started; the answer of a scheduled run a team member started or the schedule fired, or of a follow-up job, goes nowhere beyond the job itself. Interfaces, the `jobs.list` row: the `frontDesk` description follows. No identifier retired. | CR-012, approved by the product owner on 2026-12-13: "A scheduled run the front desk starts with its run tool (S-007 REQ-013) gets the front desk notices that a job the front desk created with `create_job` gets today (S-006 REQ-008, S-005 REQ-009) … A run a team member starts with `bob schedules run` or the Schedules page, and a run the schedule fires itself, get no notice." | CR-012's tasks |
| 2026-12-13 | v0.24. A removed mail account holds the mail its jobs owe (CR-011). Interfaces, the job fields Contract: new field `hold`, `{ line, then }`, set by the daemon when it holds mail for a removed account (S-009 REQ-003), not editable, present only while the job is Blocked by a hold; `blockedReason` is set by the block action or a hold; `answer` is absent while a held completion waits. The history entry Contract, `account_removed`: a held email is sent from the account a team member names, and only mail of a job that didn't come by the account's mail, or was Done, is never sent. The author Contract: the daemon's automatic changes gain a hold for a removed account; a held question's block is the lead's. Job operations: `jobs.resume` gains an optional `mailAccount`; `jobs.get` and `jobs.list` return `hold`. REQ-005 changed: the block row's Who gains the daemon for held mail; the resume row's Who excludes a held job from input and requires `mailAccount` from a team member's `jobs.resume` on one; the complete row's side effect gains the held completion, with the block's guard. REQ-006 changed: a held job resumes only through `jobs.resume` with `mailAccount`, other input is refused, the order of `jobs.resume`'s checks, and a `then` `block` job stays Blocked with its earlier reason. REQ-008 changed: a lead's turn end with mail held blocks the job with the hold, with no reminder, and so does the startup check. REQ-018 changed: rule 3 doesn't resume a held job; a held lead's unfinished run is aborted at startup; a third mail bullet, held mail at startup, the one mail step that changes a job's fields. REQ-025 changed: `jobs.answer.read` refuses a job that isn't Done `not_found`. Workflow follows. No identifier added or retired; S-009 AC-003.3 to AC-003.10 verify these changes. | CR-011, approved by the product owner on 2026-12-13: "removing a mail address makes the pending jobs that depended on it blocked. we dont delete them. If you add the account again, the job stays blocked asking for the user [team member] to confirm." … "A held completion is a block, so it has the block's guard" … "The job stays Blocked until a team member tells it which account to use." … "`jobs.resume` gains an optional `mailAccount`, the name of an owned account." | CR-011's tasks |
| 2026-12-13 | v0.25. One owner for the job lifecycle (CR-008). REQ-008 changed, first paragraph: the system prompt of every lead holds the text of the job-lifecycle instructions' `lead.md` (S-008 REQ-001), read from the internal folder before each model request (S-008 REQ-007), whatever the skills of the lead's role; the lead's first input no longer carries the duty. The rest of REQ-008 is unchanged. New AC-008.9: a lead's model requests hold `lead.md`'s text in the system prompt, the first and one after a compaction alike, and the first input doesn't hold it; a team member's edit reaches the lead's next model request; with the file deleted, the section is left out with a diagnostic and the lead runs. REQ-006 unchanged: a resumed job's lead finds the resume guidance in `lead.md`, in its system prompt. Assumptions and Dependencies, "CR-004's other specs": the job-lifecycle instructions' `lead.md`, in place of S-008's common prompt, keeps internals out of answers. No identifier retired. | CR-008, approved by the product owner on 2026-12-13: "the lead's lifecycle of a job has one owner: the shipped job-lifecycle instructions. Every other text keeps only its own responsibility." … "`lead.md` is the text of the lead's `intern-lead-duty` system prompt section, in place of the hard-coded `LEAD_DUTY` … It is no longer delivered in the lead's first input." | CR-008's tasks |
| 2026-12-13 | v0.26. The delta of a hold (CR-011). Interfaces, Exposed: feed events: the "job changed" row carries "the short number and the changed fields: the editable fields, the request mark, and the Blocked reason when a hold or its release changes it on a job that stays Blocked", in place of "the short number and the changed editable fields". REQ-015 changed: a hold, or its release, that changes the Blocked reason of a job that stays Blocked publishes one "job changed" delta with that reason. No identifier added or retired. | CR-011 Gate 2 escalation, decided by the product owner on 2026-12-13: option A, "S-004's 'job changed' row carries the changed fields: the editable fields, the request mark, and the Blocked reason when a hold or its release changes it on a job that stays Blocked." | T-632, T-637, T-651 |
| 2026-12-18 | v0.27. Reminders (S-011). REQ-013 changed: two new job tools, set reminder and the read-only current date, offered to the lead of a job that came by email and to every agent whose role names `mail`. The job tools table follows. Verified by S-011 AC-004.2 and AC-016.2. No identifier added or retired. | Cross-spec amendment carried by S-011 Reminders, approved with it at Gate 1 on 2026-12-18 by the main session as the product owner's delegate. The product owner asked for reminders on 2026-12-18 and agreed the summary the same day. | S-011's tasks |
| 2026-12-18 | v0.28. Per-account email triage instructions and a configurable triage (CR-013). Added: AC-013.5 (set category only for the lead of an email job: a lead whose role names no `mail` sets it, a command-line job's lead and an invoked agent are refused) and AC-014.3 (filtering by mail category). Changed: REQ-002 (the letter table gains a monitored account's triage, letter `E`; AC-002.1 unchanged); REQ-003 (an in-process job source states its details, and a monitored account's triage states the account and the sender; verified by S-009 AC-007.3); REQ-011 (each change of the mail category writes a history entry; AC-011.1 unchanged, S-009 AC-028.3 verifies it); REQ-013 (the set category tool, offered and refused as the mark request tool is; the mark request tool also refused for a monitored account's job and an untrusted sender, S-009 REQ-008); REQ-014 (`jobs.get` returns the mail category; `jobs.list` filters by it, combined with the other filters); REQ-015 (the "job changed" delta carries the mail category; S-009 AC-028.3 verifies it); REQ-021 (`list_jobs` filters by mail account and mail category as well as status and origin letter), AC-021.2. Definitions (new term Mail category), Users and Journeys (Email starts a monitored account's triage job), Exclusions (the mail category among what this spec records) and Interfaces (the job field `mailCategory`, set by the lead through the set category tool only and present only for a job that came by email; `jobs.get` and `jobs.list`; the job tools table, with set category and the mark request row's refusals; the front desk's list jobs; the "job changed" delta) follow. No identifier retired. | CR-013, approved by the product owner on 2026-12-18: "The lead records the category with a set category job tool. It is offered to the lead of a job that came by email, whatever its role's tool set, and refused to any other agent or job, as the mark request tool is." … "No operation lets a team member set the category." … "The job keeps the category's name as text … Each change of it gets a history entry, and the "job changed" delta carries it. `jobs.get`, `bob jobs show` and the Job page show it. `jobs.list`, `bob jobs list --category` and the front desk's list jobs tool filter by it" | None: the product owner decided on 2026-12-18 that CR-013 is built from the amended specs, with no task files |
| 2026-12-19 | spec-truth reconciliation — PASS | Reminders work (T-710, T-711) agrees with REQ-013, REQ-016 and REQ-017. | none |
| 2026-12-29 | spec-truth reconciliation — FAIL | CR-013 and T-719 agree with REQ-002 (letter `E`), REQ-003, REQ-011, REQ-014 (AC-014.3), REQ-015, REQ-021 (AC-021.2, fixed in T-719) and the mark request and set category rows of REQ-013 (AC-013.5); the set reminder and current date rows fall short: the lead of a monitored account's triage job whose role names no `mail` is offered neither; follow-up task under CR-013 | none |
| 2026-12-29 | spec-truth reconciliation — PASS | Re-run limited to the set reminder and current date rows of REQ-013: T-720 makes the lead of a monitored account's triage job (origin mail_triage) whose role names no mail be offered both tools, for new seats and stored ones, while an agent it invokes and a command-line lead whose role names no mail are offered neither; the FAIL of 2026-12-29 is closed | none |
| 2026-12-30 | v0.29. A pi agent error turns the status red, and the jobs it blocked rerun when it clears (CR-014). Added: AC-006.4 to AC-006.7 (the rerun once the error clears, once the lead has a working model, one that fails again, and a held job), AC-008.10 to AC-008.13 (the block with the error, an unknown model, what keeps its own rule, a crash before the block), AC-018.3 (a rerun at startup), AC-023.3 (a lead whose role's model is unknown), journey 9 and Implementation Order phase 10. Changed: Definitions (Blocked reason), Interfaces (the author contract), Workflow, REQ-005 (the block and resume rows), REQ-006, REQ-008, AC-008.1 and AC-008.2 (the turn doesn't end on a pi agent error), REQ-018 and REQ-023. Retired: none. | CR-014, approved by the product owner on 2026-12-30: "When a lead's turn ends on a pi agent error and nothing is left to wait for, the daemon blocks the job with no reminder. This comes before the 'no definition of done' rule. The Blocked reason names the error and says that the job reruns by itself once the error clears." and "A job blocked this way reruns, with no action by a team member, once its lead's current model has no pi agent error". | tasks of CR-014 |
| 2026-12-30 | v0.29, same version, revised before any of it was built. REQ-006: the note of a rerun says that the daemon resumed the job because its model has no pi agent error, which also holds when a team member moved the lead. No identifier added, changed or retired. | Gate 2 of CR-014's plan, finding F5. | tasks of CR-014 |
| 2026-12-30 | v0.30. A To do job whose lead's run ends on a pi agent error is started and then blocked, instead of staying To do with no agent working on it. Changed: Workflow, REQ-005 (the start row), REQ-008 (the pi agent error paragraph and the startup check), REQ-018 (the check after the repair rules), REQ-023 (why a waiting lead's job isn't started) and AC-008.11 (a second case). Added or retired: none. | T-721's review, and CR-014, "Blocked jobs": "When a lead's turn ends on a pi agent error and nothing is left to wait for, the daemon blocks the job with no reminder." CR-014 makes no exception for a To do job. | T-721, T-723 |
| 2026-12-30 | v0.31. Interfaces (may_not_have_gone_out) and REQ-018 (Owed mail): a lost connection can leave it unknown whether an email went out, as a crash does (S-009 v0.16). No behaviour changes. No identifier added or retired. | Spec-truth reconciliation of CR-014 and B-123. | none |
| 2026-12-30 | v0.32. Assumptions and Dependencies: the shared SQLite file and the end of a run are confirmed in pi-durable 1.12.0, where an extension's `afterTools` task can also end a run, and The Intern has none; the online backup is Node's built-in SQLite support. States facts about the pinned versions; no required behaviour changes. No identifier added, changed or retired. | T-727: release 0.27.0 (pi 1.12.0, Node 26) merged; the Architect checked each statement against the installed versions. | none |

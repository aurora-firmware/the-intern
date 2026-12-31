---
id: S-006
title: Web interface
version: '0.25'
status: approved  # draft | review | approved | superseded
created: '2026-11-06'
author: planner
---

# Web interface

## Purpose

This spec covers the first part of S-000's **Web interface** component. Today the network listener serves a placeholder
at `/ui/`, so a team member who isn't on a shell of the machine can't see or steer The Intern at all, although the
Intern service (S-002, S-003), the job record (S-004) and the front desk (S-001) already offer almost every operation
a browser needs. With the daemon, jobs and command line built, this is the next way in S-000 asks for, and its journey
"Watch and steer" has no other home. When it is done, any team member who reaches the service on the network can see
every job on a board, answer blocked jobs, follow an agent live, stop or redirect it, talk to the front desk, shape
roles and workspaces, and download a backup, from a desktop browser. The pages take their appearance from one theme,
and the shipped theme is Aurora Firmware's.

S-000 lists more for this component than this spec delivers. S-007 adds the Schedules page. S-008 adds the Skills
panel, the editing of skill and instruction files, and a Skills and instructions section of the Roles page (S-008
REQ-013). A page for knowledge sources comes with that component's own spec.

## Definitions

This spec uses the Definitions of S-001 to S-005 (team member, job, short number, Blocked reason, front desk,
conversation, lead conversation, seat, role, workspace, way in, service operation, observation feed, client library)
and the shared vocabulary of `docs/system_overview.html`. It adds these terms:

| Term | Meaning in this spec |
|---|---|
| Page | One screen of the web interface, reached from the sidebar or from a link: Board, Job page, Front desk, Roles, Workspaces, Models, Status, Usage report. |
| Sidebar | The dark panel on every page holding the logo and the links to the pages. |
| Board | The home page: every job in one column per status. |
| Job page | The page of one job, with an address of its own, such as `/ui/#/jobs/W-3`. |
| Live activity | What a conversation does as it happens: messages, tool calls and results, and the agents it invokes. |
| Stop | The action that aborts a conversation, with S-001's cascade. |
| Redirect | The action that sends a team member's words to a running agent, to take into account after its current tool round. |
| Answer | Text a team member gives a Blocked job through `jobs.resume`, delivered to its lead agent (S-004 REQ-006). This spec refines the shared term: "answer" alone keeps this meaning here, and the shared Answer is always written "the job's answer". |
| Job's answer | The Answer of the shared vocabulary and S-004 REQ-025: the text a job's lead writes for the person who asked, apart from the justification, with the files it attaches, each kept as a copy in the job record. |
| Front desk notice | A notice the Front desk page shows in the chat when a job the front desk created, or a scheduled run it started, is Done or Blocked. It is built from the instance feed and the jobs, not from the front desk's transcript, and the front desk agent doesn't see it (REQ-008). |
| Connection banner | The notice a page shows while it can't reach the service. |
| Export download | The file of the whole saved state that a browser receives from the Status page. |
| Overview | The summary of the work REQ-025 lists, on one page: the count of jobs in each status, the most recent job changes and the next schedule fires. |
| Usability review | A run of the usability review skill, a development tool committed in this repository, over the journeys of this spec in a real browser (REQ-026). |
| Team session | Team members running the journeys of this spec by hand on the pages, with their findings recorded (REQ-026). |

## Users and Journeys

| Actor | Goal |
|---|---|
| Team member at a desktop browser | Watches and steers work from any computer that reaches the service, with no terminal and no account. |
| Second team member | Opens a link to a job from a colleague and sees the same job, or acts on it at the same time. |
| Developer | Tests the main journeys in a real browser against a real daemon on the fake model. |
| Later specs (downstream) | S-007, Skills and instructions, Team knowledge and Email add their pages to the sidebar; Email adds the Mail page at `/ui/#/mail` (S-009 REQ-018). |

Journeys, in priority order:

1. **See what's running and what's stuck.** The team member opens `/ui/` and sees every job by status, with jobs
   waiting on an answer standing out. From any page they see how many jobs wait on an answer, reach them in one step,
   and see whether an agent is working now. One page gives an overview of the work: how many jobs are in each status,
   what changed most recently and which schedule entries fire next. Delivered by REQ-001, REQ-002, REQ-018, REQ-024,
   REQ-025.
2. **Answer a blocked job.** They open the job, read the Blocked reason and answer, and the job goes on. Delivered by
   REQ-003, REQ-004.
3. **Follow and steer an agent.** They watch the live activity of a job and stop or redirect an agent. Delivered by
   REQ-005, REQ-006, REQ-007.
4. **Hand work over.** They talk to the front desk or create a job directly. Delivered by REQ-008, REQ-015.
5. **Point a colleague at a job.** They send a job's address, and it opens the same job in another browser. Delivered
   by REQ-001.
6. **Shape roles and workspaces.** Delivered by REQ-009, REQ-010.
7. **Check health and take a backup.** They read whether anything needs a team member, then take the export. They
   also read the usage, and the usage per conversation on the Usage report. Delivered by REQ-011, REQ-012, REQ-027.
8. **Carry on through a restart.** The service restarts while a page is open, and the page recovers with nothing typed
   lost. Delivered by REQ-014.
9. **Reach the service before signing in.** With no default model, the pages load, every page says that there is no
   default model, and work sent from the browser waits until a team member signs in through The Intern, or the
   external pi agent folder names a default model. Delivered by REQ-011, REQ-023, REQ-028.
10. **Read what came back.** They read a Done job's answer first on its Job page, download its attached files or copy
    their paths, and read in the front desk's chat the job's answer or question of each job the front desk created
    and each scheduled run it started (CR-004, CR-012). Delivered by REQ-003, REQ-008, REQ-014.

## Exclusions

What this specification explicitly does NOT cover:

- **Phones, tablets and narrow screens.** The pages are designed for desktop screens only. Product owner decision on
  2026-11-06, and again for CR-003's changes on 2026-11-27: REQ-021 stays on desktop browsers.
- **Browser notifications.** No pop-ups or sounds when a job blocks. A team member sees it on the board.
- **Login, accounts and encryption.** Reaching the page follows from the network setup (S-000; S-003 Exclusions).
- **Names on actions.** Nobody enters a name. The record shows the way in, and the network address or the front desk
  where the origin has them (REQ-015).
- **Workspace file browsing and editing.** No operation offers it, and S-000 says this interface adds no capabilities.
  An agent's file changes appear only through its tool activity. The one exception is S-008's: it edits the context
  files of a registered workspace and of its parent folders (any file there named as pi agent names its context files,
  `AGENTS.md`, `CLAUDE.md` and their variants), and the workspace's skill files, through `files.read` and `files.write`
  (S-008 REQ-010, REQ-013).
- **Instruction files and skills editing.** S-008 owns the Skills panel and the editing of instruction and skill files
  (S-008 REQ-013). A role's own instructions are in scope here (REQ-009); they are read from and written to the role's
  instruction file (S-008 REQ-007).
- **Import.** It stays on the command line, because it refuses to run while a daemon owns the instance (S-005 REQ-013).
- **Exporting to a path on the service's machine from the browser.** The browser offers only the export download;
  `bob export` stays as it is.
- **Pages for schedules and knowledge sources.** Each of those specs adds its own.
- **Any setting of its own.** The web interface adds no configuration.
- **A "show in folder" action for an attached file.** A web page can't open a file manager itself, so the pages offer
  Copy path instead (REQ-003; product owner, 2026-12-01, CR-004).

## Alternatives Considered

- **Board with a side panel.** The board stays on screen, a job opens in a panel beside it, and the front desk is
  docked as a chat. Rejected: long tool output and nested agents get cramped, with the sidebar taking width as well.
- **Control room.** The board plus pinned tiles, each following one agent live. Rejected: the most to build and the
  busiest screen, against the brand's "simple and clear", for something rarely needed in a first version.
- **Page addresses in path form, such as `/ui/jobs/W-3`.** Rejected: a missing file gets `404` today, so it needs a
  further S-003 REQ-008 amendment for nothing a team member sees. The hash form needs none.
- **One stream per invoked conversation.** Rejected: plain HTTP allows a browser 6 connections per host across its tabs,
  so a few busy jobs would use them up and actions would hang.
- **A reminder after Stop.** Rejected: it starts again what a team member just stopped (S-000 use case 7).
- **Linked pages** were chosen because, with no login, a link is the easy way to point another team member at a job,
  and the live activity gets the whole content width.
- **An optional name remembered in the browser.** Rejected: it's a label, not proof, and the record should claim
  nothing it can't show.
- **A required name.** Rejected: it feels like a login without being one, and S-000 says no way in needs one.
- **A banner asking for a manual reload when the connection is lost.** Rejected: a tab left open quietly stops being
  useful, and typed text can be lost.
- **Silent retry when the connection is lost.** Rejected: a stale page could be read as current.
- **Showing messages only in the live view.** Rejected: following an agent means seeing its tool calls and results too.
- **Backups on the command line only.** Rejected: the browser download is the most convenient for backups. The
  product owner accepted the risk this brings (Assumptions and Dependencies).
- **Export to a path on the service's machine from the browser.** Rejected in favour of the download: the file ends up
  where the team member is.
- **A confirmation on the front desk's Stop.** Rejected: it ends only a chat turn, so a confirmation would just slow it
  down.
- **Stop and redirect as the only conversation controls.** Rejected: compact, reset and changing the seat are already
  service operations, so the job page offers them too.
- **Roles editable except their instructions, or read-only roles.** Rejected: `roles.change` already accepts
  instructions, so full editing costs almost nothing more.
- **Lighter tests with a by-hand pass, or by hand only.** Rejected: regressions in real pages would be found late, and
  by hand only conflicts with the project's test rule.
- **Layout requirements for the pages** (CR-003), such as a count in the sidebar, summary cards or a fixed place for
  each field. Rejected as requirements by the product owner on 2026-11-27: what makes the pages easy to use is decided
  by what team members need to know and by their feedback (REQ-026). The requirements state the information the pages
  make available, and browser tests tied to a layout would break on a design change that keeps every requirement. Such
  layouts stay design direction the Developer may use (CR-003), kept or dropped on team-member feedback.
- **Browser tests as the only acceptance of the pages' usability** (CR-003). Rejected: a test can confirm that the
  information is present and current, not that a team member finds it. The usability review and team sessions judge
  that (REQ-026).
- **Counting more than Blocked jobs as what needs a team member** (CR-003), such as jobs To do or failed runs.
  Rejected by the product owner on 2026-11-27: a Blocked job waits for an answer (S-004 REQ-006), and nothing else
  needs a team member.
- **Counting a start or an edit as a recent change** (CR-003). Rejected by the product owner on 2026-11-27: the
  overview lists the changes a team member acts on or wants to know about: created, blocked, answered, completed and
  cancelled.

## Interfaces

### Addresses

| Address | Page |
|---|---|
| `/` | Redirects to `/ui/` (S-003 REQ-008) |
| `/ui/` | Board |
| `/ui/#/jobs/<short number>`, such as `/ui/#/jobs/W-3` | Job page |
| `/ui/#/desk`, `/ui/#/roles`, `/ui/#/workspaces`, `/ui/#/status` | Front desk, Roles, Workspaces, Status |
| `/ui/#/roles/<role name>`, such as `/ui/#/roles/developer` | A role's own page, within the Roles page (REQ-009) |
| `/ui/#/usage` | Usage report, reached from the Status page (REQ-001, REQ-027) |
| `/ui/#/models` | Models page (REQ-001, REQ-028) |
| `/ui/#/reminders` | Reminders page, reached from the Front desk page (REQ-001; S-011 REQ-014) |

Every page is served from `/ui/`, and the part after `#` names it, so S-003 REQ-008 isn't amended. REQ-001 fixes what
these addresses must do.

### Service calls consumed

Every page calls the service through the client library for browsers (S-003 REQ-009). This table names the
operations and feed each page relies on; S-004 v0.20 adds `jobs.counts` and `jobs.changes.list` for the overview. No
page calls anything else, apart from the export route and the answer file route below and the operations S-008 adds
for its Skills panel, file editing and the Roles page's Skills and instructions section, which S-008 Interfaces lists
and this table names.

| Page | Reads | Actions |
|---|---|---|
| Every page | `daemon.status`, to check the connection and the version (ADR-007 decisions 6 and 9), whether a default model is available, for the no-model banner (REQ-023), and the pi agent errors, for the light on the sidebar's Status entry (REQ-001); the instance feed (`GET /feed?scope=instance`), for the count of Blocked jobs and whether an agent is running (REQ-024); `conversations.get`, to learn a new conversation's job, lead flag and seat for the instance view the pages share (ADR-007 decision 11) | — |
| Board | `jobs.list`, instance feed (`GET /feed?scope=instance`) | — |
| Job page | `jobs.get`, `jobs.history.list`, `jobs.worklog.list`, `conversations.get`, `conversations.entries`, `conversations.invocations`, `models.list`, `roles.list`, `workspaces.list`, `mail.accounts.list` for a job held for a removed account (S-009 REQ-003), instance feed, the job's conversations on the shared stream (`GET /feed?scope=conversations`, S-003 REQ-006; ADR-007); for the Skills panel, `skills.list`, `instructions.list` and `files.read` (S-008 REQ-013) | `jobs.update`, `jobs.complete`, `jobs.cancel`, `jobs.resume`, `jobs.relate`, `jobs.unrelate`, `conversations.submit`, `conversations.abort`, `conversations.compact`, `conversations.reset`, `conversations.seat`; for the Skills panel, `skills.enable`, `skills.disable` and `files.write` (S-008 REQ-013); Download of a file of the job's answer through the answer file route (S-003 REQ-017) |
| Front desk | `desk.get`, `conversations.entries`, `submissions.get`, conversation feed, which reaches the page on the shared stream (`GET /feed?scope=conversations`, S-003 REQ-006; ADR-007); for the front desk notices, the instance feed (S-004 REQ-015), `jobs.list` with `frontDesk` `true` and `jobs.get` (S-004 REQ-014, REQ-025); for the next schedule fires, `schedules.list` (S-007 REQ-009); for the reminders card, `reminders.list` (S-011 REQ-013) | `conversations.submit`, `conversations.abort`, `conversations.reset`, `jobs.create`; Download of a file of a job's answer through the answer file route (S-003 REQ-017) |
| Reminders | `reminders.list`, `reminders.get`, instance feed (S-011 REQ-014) | `reminders.cancel` |
| Roles | `roles.list`, `models.list`, `workspaces.list`, instance feed; for the Skills panel and the Skills and instructions section, `skills.list`, `skills.paths.list`, `instructions.list` and `files.read` (S-008 REQ-013) | `roles.create`, `roles.change`, `roles.remove`, `roles.restore`; for the Skills panel and the Skills and instructions section, `skills.enable`, `skills.disable`, `skills.paths.add`, `skills.paths.remove`, `skills.restore`, `instructions.restore` and `files.write` (S-008 REQ-013) |
| Workspaces | `workspaces.list`, instance feed | `workspaces.register`, `workspaces.unregister` |
| Status | `daemon.status`, `usage.get`, `models.list`, `mail.accounts.list` (S-009 REQ-005), instance feed | Export download, `models.check` (S-002 REQ-024) |
| Models | `models.providers.list`, `models.signin.wait` and `daemon.status` (S-002 REQ-023) | `models.signin.start`, `models.signin.answer`, `models.signin.cancel`, `models.signout` and `models.default.set` (S-002 REQ-023) |
| Usage report | `usage.list` (S-002 REQ-012), `conversations.get`, `jobs.get`, instance feed | — |
| The page that holds the overview (REQ-025) | `jobs.counts` and `jobs.changes.list` (S-004 REQ-024), `schedules.list` (S-007 REQ-009), instance feed | — |

On the Job page, the instance feed is the only source of job deltas (S-004 REQ-015), and its `conversation_created`
delta names a newly invoked conversation. `workspaces.list` gives the workspaces for a change of seat.

**Contract** (`conversations.entries`): the operation takes an optional input `order`, `"ascending"` or `"descending"`,
and is `"ascending"` by default, as S-002 AC-012.4 states. With `"descending"`, a page holds the newest entries first,
and its `next` leads to older entries. Pages use `"descending"`.

**Contract** (answers and Redirect on the Job page): an answer is `jobs.resume` with `text`, and a second answer, once
the job is no longer Blocked, is refused `conflict`. The answer of a job held for a removed account (S-009 REQ-003) is
`jobs.resume` with `mailAccount`, the owned account chosen, and `text` only when the hold's `then` is `resume`. `conversations.submit` is for Redirect only, with busy mode
`steer`, and answers `{ held: true }` for a conversation parked for reports (S-002 REQ-012).

### The export route

The export download uses a new route on the network listener, `GET /export`. S-003 REQ-016 owns its contract. This spec
owns the page that calls it (REQ-012).

### The answer file route

The Download of a file of a job's answer uses the network listener's answer file route (S-003 REQ-017), which owns its
contract. This spec owns the pages that call it (REQ-003, REQ-008).

### Attribution

The network listener records each action with the way in `web interface` and the remote address and port of the
browser's connection (S-003 REQ-007). A job created directly in the browser gets a `W-n` number (S-004), and its origin
records them. A job the front desk creates for a team member in the browser also gets a `W-n` number. Its origin records
the way in and the front desk, with no address, because the front desk's tool creates it, not the browser's connection
(S-004 REQ-003, REQ-021). The pages send nothing that claims a name.

### What doesn't change

The `bob` commands, `config.toml` (its `[network]` section still sets the address and port) and the existing routes
stay as they are.

## Workflow

```text
Open /ui/
  → board from jobs.list, kept current by the instance feed                         REQ-002, REQ-018
  → each job: short number, title, lead's role, last change, start of description   REQ-002
  → no jobs → four empty columns and a link to the Front desk                       REQ-002

Any page
  → how many jobs are Blocked, one step to them, whether an agent is running now    REQ-024
  → a job blocks or is answered, a run starts or ends → shown with no reload        REQ-024

Overview
  → counts per status, recent changes with links, next schedule fires with a link   REQ-025
  → a counted change or a schedule change → shown with no reload; more on request   REQ-025

Blocked job
  feed reports the block → the job stands out on the board                          REQ-002
  open the job → Blocked reason shown → answer sent → In progress, no reload        REQ-003, REQ-004
  unknown job address → the page says so and links to the board                     REQ-001

Done job
  the job's answer and its files read before the justification, worklog, history    REQ-003
  each file: original path and size → Download (kept copy) or Copy path             REQ-003
  no answer (cancelled, completed without one, or before CR-004) → none shown       REQ-003

Front desk notices
  a job the front desk created, or a scheduled run it started, is Done or Blocked
    → a notice in the chat, no reload                                               REQ-008
  reload → notices rebuilt from the jobs, each in its place by time                 REQ-008
  reconnect or lagging feed → missed notices shown once                             REQ-014
  Clear conversation → one confirmation → front desk reset, chat and notices empty  REQ-008

Live following
  job page → current entries → live activity from the conversation feed             REQ-005
  long output → collapsed, expandable                                               REQ-005, REQ-019
  Redirect → words delivered after the current tool round                           REQ-006
  Redirect while parked for reports → page says "held until it continues"           REQ-006
  Stop → one confirmation → conversation aborted; already finished → page says so   REQ-006
  Stop on the lead → no reminder → Blocked "stopped by a team member" → an answer resumes   REQ-006
  Stop on a lead parked for reports → one confirmation → it and its invoked agents end → Blocked   REQ-006
  To do job's lead → no Stop; Cancel ends the job, and input to its lead starts it  REQ-006
  Reset → one confirmation → conversation starts over                               REQ-007
  activity entry → local time a person reads; tool call → its name and outcome      REQ-005

Ending a job
  Complete or Cancel → one confirmation → declined: nothing sent, nothing changed   REQ-004
  → confirmed: the service decides; a refusal shows as for any action               REQ-004, REQ-013

Any action
  service refuses → its message shown, nothing changed, typed text kept             REQ-013
  two team members act → the service decides, both see the result through the feed  REQ-013

Lost connection
  feed or call fails → connection banner, actions disabled, typed text kept         REQ-014
  → reconnects on its own → fresh data → banner gone, text can be sent              REQ-014
  feed ends lagging → subscribes again, missed entries shown once, no banner        REQ-014
  feed ends stopped, or the service answers unavailable → as for a failed feed      REQ-014

No default model
  every page → no-model banner with a link to the Models page; Status → the notice   REQ-023, REQ-011
  with the status's text and a link to the Models page
  message or job sent → accepted, the transcript shows the no-model notice          REQ-023
  an unknown model → the transcript's notice names it                               REQ-023
  a default model appears → banner and Status notice gone, no reload                REQ-023, REQ-011
  the default model disappears → banner and Status notice back, no reload           REQ-023, REQ-011

Status and usage
  Status → whether anything needs a team member: nothing, only warnings, blocking   REQ-011
  → blocking: phase not ready; no default model, with the status's text and a       REQ-011
    link to the Models page;
    an owned mail account failing or needing sign-in, with a way to the Mail page;
    each pi agent error, with its message and what to do
  → warning: a monitored mail account failing or needing sign-in                    REQ-011
  → a condition ends → it goes, no reload                                           REQ-011
  → a pi agent error → the page's status light is red, and so is the light on       REQ-011, REQ-001
    the sidebar's Status entry of every page, no reload
  → Check the connection → running → which errors cleared and which stay            REQ-011
  → service facts, usage in total, by model and by tool, models by provider         REQ-011
  → a part not read yet → it says it is being read                                  REQ-011, REQ-027
  Usage report (/ui/#/usage, from Status) → each conversation with usage, named     REQ-027
    as the front desk or by its job and role, with a way to the job
  → the conversations that cost most found without reading every row                REQ-027
  → a run finishes → its conversation's figures change, no reload                   REQ-027

Backup
  Status → Export → one confirmation stating what the copy holds                    REQ-012
  → file saved by the browser, work goes on                                         REQ-012
  → failure → error shown, nothing presented as a good backup                       REQ-012
```

## Behavioral Requirements

### REQ-001 — Pages and addresses

The network listener's `/ui/` SHALL offer the Board, Job page, Front desk, Roles, Workspaces, Models and Status pages,
and the Usage report, which is reached from the Status page (product owner, 2026-12-10, CR-006; the Models page,
REQ-028, CR-010). Every page SHALL show the
sidebar with links to all of them but the Job page, which the Board and other pages link to, and the Usage report. Each
page and each job SHALL have an address that opens it directly in any browser that reaches the service, and the
browser's back, forward and reload SHALL work across pages.

The Reminders page (S-011 REQ-014) has an address of its own and no sidebar link: the Front desk page links to it.

While `daemon.status` reports a pi agent error (S-002 REQ-024), every page SHALL show a red light on the sidebar's
Status entry. The light SHALL appear and go without a manual reload (product owner, 2026-12-30, CR-014).

#### AC-001.1 — Moving around

- **Given:** a daemon with a job
- **When:** a team member goes through each sidebar link, opens the job from the Board, goes back and reloads
- **Then:** each page opens at its own address, back returns to the Board, and reload shows the same page

**Verification:** test — a browser test against a daemon on the fake model.

#### AC-001.2 — A shared job address

- **Given:** a job open in one browser
- **When:** its address is opened in a second browser with no stored data
- **Then:** the second browser shows the same job

**Verification:** test — a browser test with two separate browser contexts.

#### AC-001.3 — An unknown job

- **Given:** a daemon with no job `W-999`
- **When:** a team member opens `/ui/#/jobs/W-999`
- **Then:** the page says the job doesn't exist and links back to the Board

**Verification:** test — a browser test.

#### AC-001.4 — The light on the sidebar's Status entry

- **Given:** a daemon with no pi agent error, and the Board open in a browser
- **When:** a job's lead has a request end in a model error, the team member then opens each page of the sidebar and a
  Job page, and later the error clears
- **Then:** the Board shows the red light on the Status entry with no reload, each page opened shows it, and it goes
  from the open page with no reload once the error clears

**Verification:** test — a browser test against a daemon on the fake model.

### REQ-002 — The board

The Board SHALL be the home page and SHALL show every job in the columns To do, In progress, Blocked and Done, in that
order, each job with its short number and title. Each job on the Board SHALL also show its lead's role, when it last
changed, and the start of its description, so a team member can tell jobs apart without opening them (product owner,
2026-11-27, CR-003). Its origin needs nothing more: the short number's letter already names the way in (S-004 REQ-002).
A Blocked job SHALL stand out from the others by more than its column, and SHALL show its Blocked reason or the start of
it. The Done column SHALL show jobs newest first, as `jobs.list` returns them, and load more on request. The Board SHALL
let a team member narrow the jobs it shows to those whose short number, title, lead's role or mail category (S-009
REQ-028) contains the text they type, and show every job again when the text is cleared (product owner, 2026-12-11,
CR-007; 2026-12-18, CR-013). A job SHALL move between columns without a reload when the service reports the change.

#### AC-002.1 — A job blocks

- **Given:** the Board open and a job In progress on the fake model
- **When:** its lead agent blocks the job with a reason
- **Then:** the job moves to Blocked, stands out, and shows the reason, with no reload

**Verification:** test — a browser test.

#### AC-002.2 — No jobs

- **Given:** a daemon with no jobs
- **When:** a team member opens the Board
- **Then:** it shows the four empty columns and a link to the Front desk

**Verification:** test — a browser test.

#### AC-002.3 — More done jobs

- **Given:** more Done jobs than the column first shows
- **When:** a team member asks for more
- **Then:** older Done jobs are added, newest first, and the other columns stay as they were

**Verification:** test — a browser test.

#### AC-002.4 — Telling jobs apart

- **Given:** the Board open and a job In progress on the fake model, with a description, whose lead is seated in the
  role `bob`
- **When:** a team member reads the job on the Board, and its description is then changed through the service
- **Then:** the job shows `bob`, the time of its last change and the start of its description; after the change, with
  no reload, it shows the start of the new description and the new time of its last change

**Verification:** test — a browser test reading the job's text on the Board, not where each detail sits.

#### AC-002.5 — Finding a job

- **Given:** the Board open with jobs in several columns, one titled with a word no other job has, and one whose lead is
  seated in a role no other lead has
- **When:** a team member types that word, then the role, then a short number, then clears the text
- **Then:** each time the Board shows only the matching jobs; after clearing, it shows every job again

**Verification:** test — a browser test reading the jobs shown, not where they sit.

#### AC-002.6 — Finding a job by its mail category

- **Given:** the Board open with a triage job whose lead recorded the mail category "Invoices", which no other job's
  title, short number or lead's role contains, and other jobs with no mail category
- **When:** a team member types `Invoic`, then clears the text
- **Then:** the Board shows only the triage job; after clearing, it shows every job again

**Verification:** test — a browser test reading the jobs shown, not where they sit.

### REQ-003 — The job page

The Job page SHALL show a job's short number, title, description, definition of done, status, Blocked reason while
Blocked, origin (way in and network address where the origin has them, and the front desk for a job it created),
resolution and justification once Done, worklog and history, and SHALL keep them current without a reload. For a job
that came by email, the Job page SHALL also show the mail account, the sender, the subject, the saved message, the name
and size of each attachment with no download, the job thread, the request mark and the mail category (S-009 REQ-018,
REQ-028).

When a Done job has an answer (S-004 REQ-025), the Job page SHALL let a team member read the job's answer, and reach its
attached files, before the justification, the worklog and the history (product owner, 2026-12-01, CR-004). As CR-003
rules, this states the information and its order of reading, not the layout. Each attached file SHALL show its
original path and its size, with two actions:

- **Download**, for a team member on another device: the browser downloads the kept copy through the answer file route
  (S-003 REQ-017).
- **Copy path**, for a team member on the machine: puts the file's original path on the clipboard, to paste into a file
  manager.

The page reaches a kept copy only through the job record and serves no workspace file, so the exclusion of workspace
file browsing and S-009 REQ-018's rule for email attachments stay as they are. A Done job with no answer (cancelled,
completed by a team member without one, or completed before the answer existed) SHALL show as any Done job, with no
answer.

#### AC-003.1 — A finished job

- **Given:** a job completed on the fake model, with worklog entries
- **When:** a team member opens its page
- **Then:** every field named above is shown, with the resolution and justification

**Verification:** test — a browser test.

#### AC-003.2 — The job's answer first, and its files

- **Given:** a job completed on the fake model with an answer attaching two files, and with worklog entries
- **When:** a team member opens its page, downloads the first file and presses Copy path on the second
- **Then:** the page shows the job's answer and each file with its original path and size; in the page's text, the
  answer and its files come before the justification, the worklog and the history; the downloaded file is identical to
  the first file at completion; and the clipboard holds the second file's original path

**Verification:** test — a browser test reading the page's text in order, not where it sits, with the browser's
download and clipboard.

#### AC-003.3 — A Done job with no answer

- **Given:** a cancelled job, and a job a team member completed without an answer
- **When:** a team member opens each page
- **Then:** each shows its resolution and justification and no answer, with no error

**Verification:** test — a browser test.

### REQ-004 — Answering and changing a job

The Job page SHALL let a team member answer a Blocked job (S-004 REQ-006), edit its title, description and definition
of done (S-004 REQ-004), complete it or cancel it with a justification (S-004 REQ-005), and relate it to another job or
remove a relation (S-004 REQ-009). The Job page SHALL show the job's related jobs, with links. An answer SHALL go
through `jobs.resume` with its text, so a second answer, once the job is no longer Blocked, is refused `conflict`.
The answer of a job held for a removed account (S-009 REQ-003) SHALL take an owned account, chosen from those that can
send, as `jobs.resume`'s `mailAccount`, required before the answer is sent, with a text box only when the hold's
`then` is `resume` (CR-011).
The complete action SHALL take an optional job's answer, text with no files, passed as `jobs.complete`'s `answer`
(S-004 REQ-025), which the daemon sends as the result reply for a job with the request mark (S-009 REQ-015).

Complete and Cancel, which end the job, SHALL each ask for one confirmation, as Stop does (product owner, 2026-11-27,
CR-003). The confirmation checks nothing itself (REQ-013): declining SHALL send nothing and change nothing, and after
confirming the service decides, so a refusal, such as an empty justification or no definition of done, shows as REQ-013
states. A team member SHALL be able to read the job's current state (REQ-003's fields) without the controls that change
it standing in the way, while every action this requirement lists stays available; the usability review and team
sessions judge this (REQ-026), not a browser test.

#### AC-004.1 — Answer a blocked job

- **Given:** a Blocked job with its page open
- **When:** a team member types an answer and sends it
- **Then:** the lead agent receives the text, the job moves to In progress and the Blocked reason clears, with no reload

**Verification:** test — a browser test.

#### AC-004.2 — Edit and cancel

- **Given:** a job In progress
- **When:** a team member changes its title, then presses Cancel with a justification and declines the confirmation,
  then presses Cancel again and confirms
- **Then:** the page and the Board show the new title; after the decline the job stays In progress and its history
  holds no cancel; after the confirmation they show Done with the resolution `cancelled`. A cancel with an empty
  justification, confirmed, shows the service's refusal and changes nothing

**Verification:** test — a browser test.

#### AC-004.3 — Complete and relate

- **Given:** two jobs In progress, the first with a definition of done and the second without one
- **When:** a team member relates them, removes the relation, presses Complete on the first with a justification and
  a job's answer and declines the confirmation, presses it again and confirms, and tries to complete the second,
  confirming
- **Then:** the related job and its link appear and then go; after the decline the first stays In progress; after the
  confirmation it shows Done with the resolution `completed` and the job's answer; and the second shows the service's
  refusal and stays In progress

**Verification:** test — a browser test.

#### AC-004.4 — A second answer

- **Given:** a Blocked job with its page open in two browsers, each with an answer typed
- **When:** one sends its answer, and the other then sends its own
- **Then:** the lead agent receives the first; the second browser shows the `conflict` refusal, its typed text stays in
  the box, and the lead agent doesn't receive that text

**Verification:** test — a browser test with two browser contexts.

#### AC-004.5 — Answering a held job

- **Given:** the Job page of a job held for the removed account `intern` with its result reply
- **When:** a team member opens the answer form, chooses `helpdesk` and sends
- **Then:** the form lists the owned accounts that can send and no monitored one, offers no text box, and the page
  shows the job Done without a reload

**Verification:** test — a browser test.

### REQ-005 — Following live

The Job page SHALL show the live activity of the job's lead conversation and of every conversation it invokes,
recursively: messages, tool calls and tool results, as they happen, after the entries already stored. Long output SHALL
be collapsed and expandable. A team member SHALL be able to tell which agent each activity belongs to. Following a job
SHALL leave the browser's connections free for its actions (Assumptions and Dependencies).

On the Job page and the Front desk page, every activity entry SHALL show when it happened, in the browser's local time
and in a form a person reads at a glance, never as an ISO 8601 string. For each tool call, the tool's name and, once its
result has arrived, whether it succeeded or failed SHALL be readable without reading its arguments or its result,
which stay available on request (product owner, 2026-11-27, CR-003).

Every other time the web interface gives SHALL also be in the browser's local time, even where the service keeps UTC
(product owner, 2026-12-10, CR-006).

#### AC-005.1 — Activity appears

- **Given:** a Job page open and a lead agent on the fake model that calls a tool and invokes another agent
- **When:** the run goes on
- **Then:** the message, the tool call, its result and the invoked agent's activity appear with no reload, each under
  its agent

**Verification:** test — a browser test.

#### AC-005.2 — Opened part way

- **Given:** a job that has already run for some turns
- **When:** a team member opens its page
- **Then:** the earlier activity is there, and new activity follows it with none lost or repeated

**Verification:** test — a browser test.

#### AC-005.3 — Very long output

- **Given:** a tool result of 1 MiB
- **When:** it appears in the live activity
- **Then:** it is collapsed, shows that there is more, and expands on request

**Verification:** test — a browser test.

#### AC-005.4 — Many agents in several tabs

- **Given:** a job with 8 running invoked agents on the fake model, over plain HTTP
- **When:** its Job page is open in 3 tabs of one browser, and a team member presses Stop in one and confirms
- **Then:** every tab keeps showing the activity of all 8 agents with no reload, and the Stop gets its answer

**Verification:** test — a browser test with 3 pages in one browser context.

#### AC-005.5 — Readable times and tool outcomes

- **Given:** a browser whose time zone is not UTC, and a lead agent on the fake model that calls one tool that succeeds
  and one that fails, and a front desk on the fake model that calls a tool
- **When:** a team member opens the Job page and the Front desk page
- **Then:** each activity entry shows the time it happened in the browser's time zone, and no entry's time is an ISO
  8601 string; each tool call shows its name and whether it succeeded or failed with its arguments and result still
  collapsed; expanding them shows the full arguments and result

**Verification:** test — a browser test reading the entries' text, not where it sits.

#### AC-005.6 — Local times on the other pages

- **Given:** a browser whose time zone is not UTC, a mail account on a test mail server that has been checked, a
  schedule entry with a run and a skipped fire, and a job that came by email
- **When:** a team member opens the Status page, the Mail page, the Schedules page and the job's Job page
- **Then:** the Status page's start time, the account's last check, the entry's next due time and the times of its run
  and of its skipped fire, and the email's date are each given in the browser's time zone

**Verification:** test — a browser test with the browser set to a time zone other than UTC, reading the pages' text,
not where it sits.

### REQ-006 — Stop and redirect

The Job page SHALL offer Stop and Redirect for a conversation of the job that is running, waiting for a worker thread or
parked for reports. It SHALL offer no Stop on the lead of a To do job, because that abort would leave the job To do with
nothing to resume it from the page (S-004 REQ-008). Stop SHALL ask for one confirmation, then abort the conversation
(S-001's cascade). Stopping the lead of an In progress job SHALL leave the job as S-004 REQ-008 states: no reminder,
Blocked with the reason "stopped by a team member", and an answer resumes it. Redirect SHALL deliver the team member's
words to the running agent after its current tool round (S-002's busy mode `steer`; S-001 REQ-020). For a conversation
parked for reports, the service holds the words, and the page SHALL say "held until it continues" (ADR-004 decision 4).

#### AC-006.1 — Redirect

- **Given:** a running lead agent on the fake model
- **When:** a team member sends words through Redirect
- **Then:** the agent takes them after its current tool round, its conversation records them from a team member with
  the way in `web interface`, and the live activity shows them

**Verification:** test — a browser test reading the conversation's entries.

#### AC-006.2 — Stop asks once

- **Given:** a running lead agent on the fake model
- **When:** a team member presses Stop, declines the confirmation, presses it again and confirms, then answers the job
- **Then:** the agent keeps running after the decline and stops after the confirmation, with no reminder; the job goes
  Blocked with the reason "stopped by a team member", the daemon as author in its history; and the answer sets it In
  progress with the lead continuing

**Verification:** test — a browser test.

#### AC-006.3 — Already finished

- **Given:** a Stop confirmation open
- **When:** the agent finishes before the team member confirms
- **Then:** the page reads from the feed's state that the run ended, says the agent has already finished, and sends no
  abort

**Verification:** test — a browser test.

#### AC-006.4 — Redirect while parked

- **Given:** a lead agent parked for a running invoked agent on the fake model
- **When:** a team member sends words through Redirect, and the invoked agent reports
- **Then:** the page says "held until it continues" and no run starts; when the lead continues, the live activity shows
  the words once, from a team member with the way in `web interface`

**Verification:** test — a browser test.

#### AC-006.5 — Stop while parked

- **Given:** a lead agent parked for a running invoked agent on the fake model
- **When:** a team member presses Stop and confirms
- **Then:** the lead and the invoked agent both end, and the job goes Blocked with the reason "stopped by a team member"

**Verification:** test — a browser test.

#### AC-006.6 — No Stop on a To do job's lead

- **Given:** a To do job whose lead waits for a worker thread on the fake model, with its page open
- **When:** a worker thread comes free and the job goes In progress
- **Then:** while the job is To do the page offers no Stop on its lead and offers Cancel; once it is In progress, with
  no reload, the page offers Stop

**Verification:** test — a browser test with every worker thread held.

### REQ-007 — Conversation controls

The Job page SHALL offer compact, reset and change seat for a conversation of the job, in a less prominent place than
Stop and Redirect. Reset SHALL ask for one confirmation.

#### AC-007.1 — Seat, compact, reset

- **Given:** a job's lead conversation at rest on the fake model
- **When:** a team member changes its seat to another role, compacts it, and resets it, declining the first reset
  confirmation and accepting the second
- **Then:** the new seat shows, the compaction appears in its activity, and only the accepted reset takes effect

**Verification:** test — a browser test.

### REQ-008 — The front desk and creating jobs

The Front desk page SHALL show the front desk's recent conversation and let a team member send it messages, with its
answers appearing as they are written. A message sent while the front desk is busy SHALL queue (S-002's busy mode
`followUp`). The page SHALL offer Stop while the front desk answers, with no confirmation, because it ends only a chat
turn. Messages still queued at that point SHALL be dropped, and the page SHALL name the dropped messages that it sent
and still holds. The page SHALL also let a team member create a job directly, with its text and an optional title
(S-004 REQ-003). Beside the conversation the page SHALL also show the next schedule fires as the overview gives them
(REQ-025): soonest first, each with its schedule entry and its due time, linking to the Schedules page, with more on
request, kept current without a reload (product owner, 2026-12-11, CR-007).

Beside the conversation the page SHALL also show the reminders card, as S-011 REQ-013 states: the next few
reminders, soonest first, and "See all", which opens the Reminders page.

The page SHALL show a front desk notice for each job the front desk created with its create job tool, whose origin
names the front desk (S-004 REQ-003, REQ-021), and for each scheduled run the front desk started with its run tool
(S-007 REQ-013), at the time the instance feed reports the job Done or Blocked (S-004 REQ-015) (product owner,
2026-12-01, CR-004; 2026-12-13, CR-012):

- A Done notice names the job by its short number and says how it ended, completed or cancelled, with the job's answer
  when it has one, each attached file with its original path and size, and Download and Copy path as on the Job page
  (REQ-003). A cancelled job, a job a team member completed without an answer, and a job completed before the answer
  existed get the notice without one.
- A Blocked notice names the job and gives its question: the job's Blocked reason, as the feed's status change carries
  it, for every block of the job, the daemon's own blocks included.

The page SHALL let a team member clear the conversation, with one confirmation, while the front desk isn't answering.
Clearing resets the front desk (S-001 REQ-024). The page SHALL show only the entries and the front desk notices since the
front desk's last reset, whichever way in made it, after a reload too; the earlier entries stay stored (product owner,
2026-12-17).

After a reload the page SHALL rebuild the notices from those jobs and show each in its place, by time, among the front
desk's entries it shows, so no notice since the last reset is lost; the page holds no notice of its own (REQ-017). A
job a team member created directly, and a scheduled run a team member started or the schedule fired, get no notice:
their answers stay with the job (S-004 REQ-025). Nothing is written into the front desk's transcript, and the front desk takes no model
turn for a notice (S-001 REQ-020). A team member answers a Blocked question by asking the front desk to pass the
answer on (S-001 REQ-022).

#### AC-008.1 — Chat creates a job

- **Given:** a front desk on the fake model that creates a job when asked
- **When:** a team member asks it for one in the browser
- **Then:** its answer appears as it is written, and the job appears on the Board as `W-n`

**Verification:** test — a browser test.

#### AC-008.2 — Create directly

- **Given:** the Front desk page
- **When:** a team member creates a job directly, then tries again with empty text
- **Then:** the first opens as `W-n` on the Board; the second shows the service's refusal and creates nothing

**Verification:** test — a browser test.

#### AC-008.3 — Stop an answer

- **Given:** the front desk answering on the fake model, with one more message queued from this page
- **When:** a team member presses Stop
- **Then:** with no confirmation the answer stops, the queued message is dropped and named on the page, and a new
  message gets an answer

**Verification:** test — a browser test.

#### AC-008.4 — Notices of the front desk's jobs

- **Given:** the Front desk page open, with a front desk on the fake model that creates a job when asked and starts a
  scheduled run when asked
- **When:** the front desk creates `W-n`, its lead blocks it with a reason, a team member answers it, and its lead
  completes it with a job's answer attaching a file; the front desk starts a run `S-m` of a schedule entry, which
  completes with a job's answer; a job created directly on the page completes too, and so does a run of the same entry
  started with `schedules.run`
- **Then:** with no reload, the page shows a Blocked notice for `W-n` with the reason, then a Done notice saying it
  completed, with the job's answer and the file's original path and size, Download and Copy path; the download is
  identical to the file at completion; it shows a Done notice for `S-m` saying it completed, with its job's answer; no
  notice shows for the direct job or for the run started with `schedules.run`; and the front desk's transcript holds
  no notice

**Verification:** test — a browser test reading the page's text, not where it sits.

#### AC-008.5 — Notices after a reload

- **Given:** jobs the front desk created: one completed with a job's answer, one cancelled, one a team member completed
  without an answer, and one Blocked; a scheduled run the front desk started, completed with a job's answer; and the
  Front desk page open
- **When:** the page is reloaded
- **Then:** it shows, each in its place by time among the front desk's entries, a Done notice saying completed with the
  job's answer, a Done notice saying cancelled and one saying completed, both with no answer, a Blocked notice with
  the reason, and the run's Done notice saying completed with its job's answer

**Verification:** test — a browser test reading the page's text, not where it sits.

#### AC-008.6 — The next schedule fires on the Front desk

- **Given:** a daemon on the fake model with two schedule entries due at known times, and the Front desk page open
- **When:** the team member reads the page, and a third entry is then created through the service, due before the
  other two
- **Then:** the page shows the next fires soonest first, each with its entry's name and due time; after the creation,
  with no reload, it shows the new entry's next fire first

**Verification:** test — a browser test reading the page's text, not where it sits.

#### AC-008.7 — Clear the conversation

- **Given:** the Front desk page open, with messages, answers and a Done notice of a job the front desk created
- **When:** a team member clears the conversation, declining the first confirmation and accepting the second, then sends
  a message and reloads the page
- **Then:** only the accepted clearing takes effect: the messages, the answers and the notice go from the page and stay
  away after the reload, the new message and its answer show, and every earlier entry is stored; while the front desk
  answers, the page offers no clearing

**Verification:** test — browser tests.

### REQ-009 — Roles

The Roles page SHALL list every role with its settings, and SHALL let a team member create a role, change any role's
instructions, tools, skills, default model, thinking level and workspace, restore a changed shipped role and remove a
role they created, under S-001 REQ-003's rules. The page SHALL state that a change to a role's tools, default skills,
default model, thinking level or workspace affects only agents seated afterwards, and that a change to its
instructions reaches running agents from their next model request (S-001 REQ-003; S-008 REQ-007).

#### AC-009.1 — Change and restore

- **Given:** a shipped role
- **When:** a team member changes its instructions, a new conversation seats it, and the role is then restored
- **Then:** the new agent has the new instructions, and the list shows the shipped values after the restore

**Verification:** test — a browser test.

#### AC-009.2 — Remove a shipped role

- **Given:** the Roles page
- **When:** a team member tries to remove `desk`
- **Then:** the page shows the service's refusal, and the role stays

**Verification:** test — a browser test.

### REQ-010 — Workspaces

The Workspaces page SHALL list the registered workspaces, and SHALL let a team member register and unregister one
(S-001 REQ-018).

#### AC-010.1 — Register and unregister

- **Given:** an owner-only directory on the service's machine
- **When:** a team member registers it, then unregisters it, then registers a path that doesn't exist
- **Then:** the list shows it, then doesn't; the last attempt shows the service's refusal

**Verification:** test — a browser test.

### REQ-011 — Status and usage

The Status page SHALL say whether anything needs a team member, as one of three outcomes: nothing needs a team member;
only warnings apply; a blocking condition applies. It SHALL list each condition that needs a team member, classed as
blocking or as a warning (product owner, 2026-12-10, CR-006). A blocking condition is one where a part of The Intern
can't work until a team member acts; a warning is one where something is degraded and work goes on:

- **Blocking:** the service's phase, as `daemon.status` reports it, isn't `ready`; there is no default model (S-002
  REQ-003), so conversations whose role names no model wait, given with the status's text and a link to the Models
  page (REQ-028); an owned mail account is
  `failing` or `needs_sign_in` (S-009 REQ-005), so The Intern can't take or answer email at that address; a pi agent
  error (S-002 REQ-024), so The Intern can't run model requests on that model.
- **Warning:** a monitored mail account is `failing` or `needs_sign_in`.
- **Neither:** a mail account that is `connecting`, and no mail account at all, since mail is optional (S-000, Email).

Each mail condition SHALL name the account, with its kind and status, and offer a way to that account on the Mail page.
Each pi agent error SHALL be a condition of its own, which gives the model, the message, since when, the affected jobs
and conversations, and what to do. The page's status light SHALL be red while there is one (product owner, 2026-12-30,
CR-014).

The Status page SHALL have a button that checks the connection (`models.check`, S-002 REQ-024). The page SHALL show that
the check is running and how it ended: which errors cleared and which stay, with their latest message.

The Status page SHALL also give:

- the service's facts: when it started, the versions of The Intern and pi, the four instance directories, and how many
  worker threads are in use, of how many, and how many conversations wait for one;
- the usage over the life of the instance, in cost in US dollars, tokens in and tokens out: in total, for each model and
  for each tool. It SHALL NOT give usage per conversation, and SHALL offer a way to the Usage report (REQ-027);
- the models available, by provider (the part of a model's `provider/id` before the slash), with the number of models
  of each provider, which model is the default (S-002 REQ-003), and each model's thinking levels.

The page SHALL keep all of it current without a manual reload. While `daemon.status` reports that there is no default
model, the no-default-model condition SHALL be given with the status's text and a link to the Models page, and SHALL go,
without a manual reload, once the status stops reporting it (product owner, 2026-11-24, CR-002; CR-010). Until a part of
the page has read its data, that part SHALL say it is being read; no part SHALL be missing or empty without saying why
(product owner, 2026-12-10, CR-006).

#### AC-011.1 — Status shown

- **Given:** a daemon with some usage on the fake model
- **When:** a team member opens the Status page
- **Then:** the service's facts, the usage in total, by model and by tool, and the models match what `daemon.status`,
  `usage.get` and `models.list` return, and no usage per conversation is given

**Verification:** test — a browser test comparing the page with the operations' answers.

#### AC-011.2 — Status with no model

- **Given:** a test daemon whose isolated pi agent folder names no default model
- **When:** a team member opens the Status page, and later the folder comes to name the fake model as the default
- **Then:** the page says a blocking condition applies and gives the no-default-model condition with the status's text
  and a link to the Models page; after the change, with no reload and no daemon restart, it says nothing needs a team
  member

**Verification:** test — a browser test changing the isolated pi agent folder while the daemon runs.

#### AC-011.3 — Models by provider

- **Given:** a daemon whose isolated pi agent folder names the fake model as the default
- **When:** a team member opens the Status page
- **Then:** the number of models given for each provider matches `models.list`, and the default model given matches
  `daemon.status`'s `defaultModel`

**Verification:** test — a browser test comparing the page with the operations' answers.

#### AC-011.4 — Data not read yet

- **Given:** a daemon whose answers to `daemon.status` the test holds back
- **When:** a team member opens the Status page, and the test then lets the answers through
- **Then:** while they are held, the part of the page that gives the daemon's data says it is being read; once they are
  let through, it gives the data

**Verification:** test — a browser test holding the read back between the page and the daemon.

#### AC-011.5 — Mail accounts that need a team member

- **Given:** a daemon on the fake model with an owned and a monitored mail account on a test mail server, both `ready`,
  and a second daemon with no mail account
- **When:** a team member opens the Status page of the first; the owned account turns `failing` and then `ready` again;
  the monitored account then turns `failing` and then `ready` again; and the team member opens the Status page of the
  second
- **Then:** with the owned account `failing`, the page says a blocking condition applies and names the account; with
  only the monitored account `failing`, it says only warnings apply and names the account; with no reload, each
  condition goes once its account is `ready`; and the second daemon's page gives no mail condition

**Verification:** test — a browser test against a test mail server, and unit tests of the classification of every
condition.

#### AC-011.6 — A pi agent error on the Status page

- **Given:** a daemon on the fake model with a job blocked for a pi agent error
- **When:** a team member opens the Status page, and later the error clears
- **Then:** the page says a blocking condition applies, its status light is red, and the condition gives the model, the
  message, since when, the job, its lead conversation and what to do; once the error clears, the condition goes with no
  reload

**Verification:** test — a browser test, and unit tests of the classification.

#### AC-011.7 — Checking the connection

- **Given:** the Status page open on a daemon with two pi agent errors, one on a model that answers again and one on a
  model that still fails, with the test holding the check's requests
- **When:** a team member presses the button that checks the connection, and the test then lets the requests through
- **Then:** while they are held, the page shows that the check is running; afterwards it says which error cleared and
  which stays, with its latest message, and lists only the one that stays, with no reload

**Verification:** test — a browser test against a daemon on the fake model.

### REQ-012 — The export download

The Status page SHALL offer the export download. It SHALL ask for one confirmation that states the file holds every
conversation and the whole job record, that settings (the configuration file) aren't in it, and that anyone who can
reach the page can take it. After the confirmation the
browser SHALL save the file from `GET /export` (S-003 REQ-016). A failure SHALL show an error, and the page SHALL never
present a partial file as a good backup.

#### AC-012.1 — Download a usable backup

- **Given:** a daemon running jobs on the fake model
- **When:** a team member confirms the download
- **Then:** the browser saves a file, the jobs go on, and `bob import` accepts the file for a new instance that starts
  with every job committed before the export began

**Verification:** test — a browser test, then `bob import` as a child process with a temporary instance. The test
downloads again on `409 busy` (S-003 REQ-016).

#### AC-012.2 — Declined and failed

- **Given:** the Status page
- **When:** a team member declines the confirmation, then confirms while the service answers `GET /export` with an error
- **Then:** the confirmation states what REQ-012 names; nothing is requested after the decline, and the error shows
  after the failure with no success message

**Verification:** test — a browser test.

### REQ-013 — Refusals and simultaneous actions

When the service refuses an action, the page SHALL show the service's message, keep what the team member typed and show
no change. The pages SHALL NOT decide on their own whether an action is allowed. A page MAY read state from the feed to
word a message, such as "already finished" (AC-006.3). When that state arrives late, the action reaches the service, and
this harmless race is accepted. When two team members act on the same job, the service decides, and both pages SHALL
show the result through the feed.

#### AC-013.1 — Answering a cancelled job

- **Given:** a Blocked job open in two browsers
- **When:** one cancels it while the other has typed an answer, and the second then sends it
- **Then:** both show Done without a reload; the second shows the service's refusal, and its typed text stays in the box

**Verification:** test — a browser test with two browser contexts.

### REQ-014 — Lost connection

While a page can't reach the service, it SHALL show the connection banner and disable its actions, and SHALL keep text
being typed. It SHALL try to reconnect without being asked. On reconnecting it SHALL load fresh data, remove the banner
and enable the actions, and the kept text can then be sent.

Following S-005 REQ-015, a feed that ends with `stopped`, and an `unavailable` answer to a call or feed request, SHALL
count as a page that can't reach the service. `unavailable` and unreachable are connection state, not a refusal under
REQ-013. A feed that ends with `lagging` SHALL be subscribed again with no banner. Each new subscription starts from a
fresh snapshot. For each conversation it shows, the page SHALL then read `conversations.entries` from the last entry it
showed and show what it missed, once, before the new deltas. Because the instance feed doesn't replay missed events
(S-002 REQ-015), the Front desk page SHALL then show, once, the front desk notices (REQ-008) of the jobs that were Done
or Blocked in between, and none it already showed (CR-004).

#### AC-014.1 — A daemon restart

- **Given:** a Job page open with a typed answer not yet sent
- **When:** the daemon is stopped, then started again on the same instance
- **Then:** the banner appears and sending is disabled; after the restart the banner goes, the page shows the job's
  current state, and the kept answer can be sent and reaches the lead agent

**Verification:** test — a browser test restarting a test daemon.

#### AC-014.2 — A feed that lags

- **Given:** a Job page following a run, whose feed ends with `lagging` after entries the page hasn't shown
- **When:** the feed ends
- **Then:** no banner shows, the page subscribes again, and it shows the missed entries once and in order, then the new
  activity

**Verification:** test — a browser test with the feed's end forced.

#### AC-014.3 — A service that is stopping

- **Given:** a Job page with a typed answer not yet sent
- **When:** the feed ends with `stopped`, and in a second case the page's call to send the answer gets `unavailable`
- **Then:** each time the banner shows, sending is disabled, the typed answer stays, no refusal message shows, and the
  page recovers as AC-014.1 states

**Verification:** test — a browser test stopping a test daemon, and one with the `unavailable` answer forced.

#### AC-014.4 — Notices missed while away

- **Given:** the Front desk page open, and two jobs the front desk created, In progress
- **When:** the page's instance feed ends with `lagging`, and before it subscribes again one job is completed with a
  job's answer and the other is blocked
- **Then:** with no reload and no banner, once it has subscribed again the page shows the Done notice with the job's
  answer and the Blocked notice with the reason, once each, and no notice twice

**Verification:** test — a browser test with the feed's end forced.

### REQ-015 — Who did it

The pages SHALL ask for no login and no name, and SHALL send nothing claiming who the team member is. Actions SHALL be
recorded as S-003 REQ-007 states, and the Job page SHALL show that record for a job's origin. A job a team member
creates directly in the browser SHALL record the way in and the network address. A job the front desk creates SHALL
record the way in and the front desk, with no address (S-004 REQ-003, REQ-021).

#### AC-015.1 — Recorded by address

- **Given:** a browser on a loopback address
- **When:** it creates a job directly
- **Then:** the job is `W-n`, its origin records the way in `web interface` with that address and port, and the Job page
  shows them

**Verification:** test — a browser test.

#### AC-015.2 — From another computer

- **Given:** a daemon with `[network]` on the team's network
- **When:** a second computer opens `/ui/` and creates a job directly
- **Then:** the pages load, and the job's origin records that computer's address

**Verification:** demonstration — by hand, extending the LAN check in `docs/development/local_runs.md`.

#### AC-015.3 — A front desk job

- **Given:** a front desk on the fake model that creates a job when asked
- **When:** a team member asks it for one in the browser
- **Then:** the job is `W-n`, its origin records the way in `web interface` and the front desk, with no address, and the
  Job page shows the way in and the front desk

**Verification:** test — a browser test.

### REQ-023 — No default model

While `daemon.status` reports that there is no default model (S-002 REQ-003), every page of the web interface SHALL show
a banner saying so, with a link to the Models page (REQ-028; CR-010). It SHALL stop showing it, without a manual reload,
once the status stops reporting it, and show it again, without a manual reload, when the status reports it again
(product owner, 2026-11-24, CR-002; the points below that the Planner derived were confirmed in CR-002's settled details
of the same day). The banner doesn't disable any action: messages, jobs and answers are still accepted, and wait for a
model (S-001 REQ-027). The Front desk page and the Job page SHALL show the no-model notice where a conversation's
transcript holds it, and keep showing it there after a model is available, because the transcript keeps it. For an
unknown model the notice names that model, as S-001 REQ-027 states, and the pages SHALL show it so. The banner keeps its
meaning: it doesn't show for an unknown default model, because pi agent's settings name one (product owner, 2026-12-30,
CR-014).

#### AC-023.1 — The banner on every page

- **Given:** a test daemon whose isolated pi agent folder names no default model
- **When:** a team member opens each page of the sidebar, a Job page and the Usage report, then the folder comes to name
  the fake model as the default, and later stops naming it
- **Then:** each page shows the no-model banner, with a link to the Models page; after the first change, with no
  reload and no daemon restart, the banner is gone from the open page; after the second, with no reload, it is back

**Verification:** test — a browser test changing the isolated pi agent folder while the daemon runs.

#### AC-023.2 — Work sent from the browser waits

- **Given:** a test daemon whose isolated pi agent folder names no default model, and `desk` and `bob` with no
  configured model
- **When:** a team member sends the front desk a message on the Front desk page and creates a job directly
- **Then:** neither is refused; the Front desk page shows the message followed by the no-model notice, the job appears
  on the Board as `W-n` To do, and its Job page shows its first input followed by the notice

**Verification:** test — a browser test.

#### AC-023.3 — The notice of an unknown model

- **Given:** a test daemon whose isolated pi agent folder names an unknown model as the default, and a `desk` role with
  no configured model
- **When:** a team member sends the front desk a message on the Front desk page
- **Then:** the page shows the message followed by a notice that names the unknown model and doesn't say that there is
  no default model; no page shows the no-model banner

**Verification:** test — a browser test.

### REQ-024 — What needs a team member

Every page of the web interface, the pages later specs add (such as Schedules and Mail) included, SHALL make visible,
without opening another page, how many jobs are Blocked, and SHALL let the team member reach the Blocked jobs from there
in one step. A Blocked job waits for an answer (S-004 REQ-006); no other job counts (product owner, 2026-11-27,
CR-003). Every page SHALL also make visible whether any agent of the instance is running now: an agent is running
while any conversation of the instance, the front desk included, has the status `running` (S-002 REQ-014: the instance
snapshot, then `run_started` and `run_finished`). A lead parked for reports counts through its running invoked agent; a
conversation waiting for a worker thread does not. Both SHALL stay current without a reload.

#### AC-024.1 — The Blocked count follows the jobs

- **Given:** a daemon on the fake model with a job In progress, and a page other than the Board open
- **When:** the job's lead blocks it; the team member opens each page of the sidebar, a Job page and the Usage report;
  the count's step is followed; and the job is then answered from a second browser
- **Then:** with no reload the open page shows one Blocked job, and so does every other page; following the count
  shows the Blocked job in one step; after the answer, with no reload, the count shows no Blocked job

**Verification:** test — a browser test reading the count's text, not where it sits.

#### AC-024.2 — An agent working now

- **Given:** a daemon on the fake model with no run in progress, and a page open
- **When:** a lead agent's run starts; while it runs, a second page is opened; then the run ends
- **Then:** with no reload the first page shows that an agent is running, and the second page shows it from its
  opening; after the run ends, with no reload, both show that none is

**Verification:** test — a browser test reading the page's text, not where it sits.

### REQ-025 — Overview of the work

One page of the web interface SHALL let a team member learn, without opening any job, and kept current without a
reload as the Board is (product owner, 2026-11-27, CR-003):

- how many jobs are in each status, To do, In progress, Blocked and Done, Done included (`jobs.counts`, S-004
  REQ-024);
- the jobs that changed most recently, newest first, each with what changed, when, and its job's short number and
  title, linking to the job. A change is one of: created, blocked, answered (Blocked to In progress), completed or
  cancelled; a start (To do to In progress) and an edit don't count (`jobs.changes.list`, S-004 REQ-024);
- the next schedule fires, soonest first, each with its schedule entry and its due time, linking to the Schedules page
  (`schedules.list`, S-007 REQ-009).

How many recent changes and fires the page shows first is a design choice; more SHALL be available on request. Which
page holds the overview is recorded in the architecture documents.

#### AC-025.1 — Counts and recent changes

- **Given:** a daemon on the fake model with Done jobs and more changes than the overview first shows, a second job To
  do, and the overview open
- **When:** a job is created, its lead starts and blocks it, it is answered and edited, it is completed, and the second
  job is cancelled; then the team member asks for more changes and follows one change's link
- **Then:** with no reload, the count of each status follows every step, Done included; the recent changes show, newest
  first, the cancel, the completion, the answer, the block and the creation, each with its kind, its time and its
  job's short number, and neither the start nor the edit; asking for more shows older changes; the link opens the job

**Verification:** test — a browser test reading the overview's text, not where it sits.

#### AC-025.2 — The next schedule fires

- **Given:** a daemon on the fake model with two schedule entries due at known times, and the overview open
- **When:** the team member reads it, a third entry is then created through the service, due before the other two, and
  one fire's link is followed
- **Then:** the overview shows the next fires soonest first, each with its entry's name and due time; after the
  creation, with no reload, it shows the new entry's next fire among them, in soonest-first order; the link opens the
  Schedules page

**Verification:** test — a browser test reading the overview's text, not where it sits.

### REQ-027 — Usage report

The Usage report SHALL give, for each conversation that has any usage, its usage (model, tokens and cost) and its usage
by tool. It SHALL identify each conversation by what it belongs to, never only by its id: the front desk; a job's lead,
with the job and the lead's role; or a conversation a job's agent invoked, with the job and its role. It SHALL offer a
way to the Job page of each job it names. A conversation with no usage SHALL NOT be listed. The Usage report SHALL let a
team member find the conversations that cost most without reading every row, and SHALL be kept current without a
manual reload (product owner, 2026-12-10, CR-006). Until a part of it has read its data, that part SHALL say it is
being read; no part SHALL be missing or empty without saying why.

#### AC-027.1 — Each conversation named

- **Given:** a daemon on the fake model with usage from the front desk, from a job's lead and from an agent that lead
  invoked
- **When:** a team member opens the Usage report and follows the way to the job
- **Then:** the front desk's conversation is identified as the front desk, the lead's as the job's lead with the job and
  its role, and the invoked agent's as a conversation the job's agent invoked, with the job and its role; the way to
  the job opens its Job page

**Verification:** test — a browser test reading the page's text, not where it sits.

#### AC-027.2 — Figures per conversation

- **Given:** a daemon on the fake model with several conversations that have usage, and one that has none
- **When:** a team member opens the Usage report
- **Then:** each conversation's figures and its usage by tool match `usage.get` for that conversation, and the
  conversation with no usage isn't given

**Verification:** test — a browser test comparing the page with the operation's answers.

#### AC-027.3 — The costliest first

- **Given:** a daemon on the fake model with 45 conversations of differing cost
- **When:** a team member opens the Usage report
- **Then:** the three conversations that cost most can be reached without reading the others

**Verification:** test — a browser test.

#### AC-027.4 — Kept current

- **Given:** the Usage report open, and a conversation with usage on the fake model
- **When:** a run of that conversation finishes
- **Then:** the conversation's figures change with no reload

**Verification:** test — a browser test.

### REQ-028 — The Models page

The Models page, at `/ui/#/models` with a link in the sidebar, SHALL make available the instance's sign-ins to model
providers through the operations of Interfaces (S-002 REQ-023) (product owner, 2026-12-13, CR-010). Where the page puts
these is design direction, not contract (Alternatives Considered, "Layout requirements for the pages", CR-003):

- It shows the pi agent folder in use and whether it is the instance's own, each provider with Sign in or Sign out,
  and the default model with an action to change it.
- A sign-in shows the warning that the credentials entered are sent over the network to the daemon before its first
  prompt, on every sign-in method.
- A sign-in shows an address as a link, a device code with its address, an `info` message with its links, a text field
  for `text` and `manual_code`, a password field for `secret`, which is cleared after the answer and never shown back,
  and the options of a `select`. The sign-in is cancelled when the team member closes it.
- For an external folder, the page shows the folder, says it is managed with pi and links to pi's documentation, with
  no sign-in, sign-out or default-model action.

Each scenario below runs on a fake provider.

#### AC-028.1 — Signing in from the page

- **Given:** a daemon on its own pi agent folder
- **When:** a team member signs in on the Models page with a device code, with a pasted address, and with an API key
- **Then:** each sign-in ends signed in; on each, the warning is visible before the first prompt; the key field is a
  password field, and the key is not in the page after the answer

**Verification:** test — a browser test on a fake provider.

#### AC-028.2 — Sign-out and the default model

- **Given:** a daemon on its own pi agent folder with a signed-in provider, and the Models page and the Status page open
- **When:** a team member signs the provider out, and in another run changes the default model
- **Then:** each change shows at once on the Models page and the Status page

**Verification:** test — a browser test on a fake provider.

#### AC-028.3 — An external folder

- **Given:** a daemon on an external pi agent folder
- **When:** a team member opens the Models page
- **Then:** the page shows the folder and the link to pi's documentation, and no sign-in, sign-out or default-model
  action

**Verification:** test — a browser test on a fake provider.

## Quality Requirements

### REQ-016 — Appearance from one theme

The pages SHALL take their colours, fonts, logo, favicon and business name from the theme folder, `web/ui/theme/`,
alone, so that a business gives the pages its own appearance by changing that folder and nothing else. The theme The
Intern ships SHALL be Aurora Firmware's, as the contracts below give it.

**Contract, theme folder:**

| File | Holds |
|---|---|
| `theme.css` | The fonts' `@font-face` rules and the theme's custom properties: the colours, the font families, the corner radii, the shadows and the focus ring |
| `theme.ts` | The business's name, which is the logo's text alternative, and the logo's address |
| `logo.svg` | The logo in the sidebar |
| `favicon.svg` | The browser tab's icon |
| `fonts/` | The font files and their licence |

The files of the pages outside the theme folder SHALL hold no colour value, no font name, no font file, no logo of the
business and no business name. The page shell links `theme.css` and `favicon.svg` at these names. The style sheets
read colours, fonts, shadows and the corner radii of cards, controls and small marks through the theme's custom
properties only; the shape of a pill or a circle belongs to its component. The provider logos (REQ-011) are not part
of the theme.

**Contract, colours:** each colour is a custom property named by its use. The values are the shipped theme's, under
Aurora Firmware's names, which the other requirements use.

| Custom property | Name | Value | Use |
|---|---|---|---|
| `--color-dark` | Dark Blue | `#080A24` | Sidebar, primary text, text on orange |
| `--color-dark-light` | Dark Blue Light | `#0F1340` | Sidebar hover, raised dark surfaces |
| `--color-dark-muted` | Dark Blue Muted | `#1A1E4A` | Cards on dark surfaces |
| `--color-accent` | Orange | `#F7941D` | Primary buttons, active items, highlights, accent borders, warnings |
| `--color-accent-light` | Orange Light | `#FABA6A` | Hover on orange |
| `--color-accent-subtle` | Orange Subtle | `#FEF3E2` | Light tint for highlights on light surfaces |
| `--color-danger` | Red | `#E63B26` | Alerts, destructive actions, errors |
| `--color-danger-light` | Red Light | `#F4695A` | Hover on red |
| `--color-light` | White | `#FFFFFF` | Cards, text on Dark Blue |
| `--color-background` | Light Gray | `#F5F5F8` | Content area background |
| `--color-border` | Medium Gray | `#E2E4EA` | Borders, dividers |
| `--color-text-muted` | Text Gray | `#6B7080` | Secondary text, captions |
| `--color-success` | Success Green | `#22C55E` | Done, nothing needs a team member |
| `--color-info` | Info Blue | `#3B82F6` | In progress |
| `--color-neutral` | Status Gray | `#9CA3AF` | To do, neutral status |

The tints and shades the pages derive from these colours are custom properties of the theme too.

**Contract, type:** one display font and one body font, each a custom property. In the shipped theme: Bruno Ace for the
app title, page headings and agent names. Josefin Sans for everything else: section headings at weight 600, body at
400, labels and captions at 300, buttons at 600.

**Contract, layout:** a Dark Blue sidebar with the white logo, a Light Gray content area with white cards, clean lines,
generous whitespace and subtle shadows. The sidebar draws the logo inside a box of 96 by 96 CSS pixels and keeps the
logo's proportions. The red-to-orange 45-degree gradient is used sparingly. The favicon is the Secundario logo variant.

Text on orange SHALL be Dark Blue, not white as in The Round Table, for contrast (REQ-020).

#### AC-016.1 — Style review

- **Given:** every page in a browser, with the shipped theme
- **When:** it is compared with the brand manual and the tables above
- **Then:** colours, fonts, logo and layout match, and the fonts and logos in use are served by the service

**Verification:** inspection — a by-hand review against the brand manual and assets.

#### AC-016.2 — The theme folder is the only place of the brand

- **Given:** the files of the pages outside `web/ui/theme/`
- **When:** they are read
- **Then:** every custom property they read is defined in `theme.css` or set by the same file, and no style sheet
  among them holds a colour value, a font name or an `@font-face` rule

**Verification:** test — a unit test over the files of `web/ui/`.

#### AC-016.3 — The logo in the sidebar

- **Given:** any page in a browser
- **When:** the sidebar is drawn
- **Then:** the logo is the theme's, its text alternative is the theme's business name, and it is drawn inside a box of
  96 by 96 CSS pixels with its proportions kept

**Verification:** test — a browser test.

### REQ-017 — Everything comes from the service

The pages SHALL load all they need from the service, fonts included, and SHALL work on a network with no internet
access. They SHALL hold no work and no state of their own, beyond browser settings such as a collapsed section and text
not yet sent, whose loss costs nothing else. Every read and action SHALL go through the service (S-000).

#### AC-017.1 — No outside requests

- **Given:** a browser test recording every request
- **When:** it goes through each page
- **Then:** every request goes to the service's address

**Verification:** test — a browser test.

#### AC-017.2 — Stored data lost

- **Given:** a page in use with a section collapsed
- **When:** the browser's stored data is cleared and the page reloaded
- **Then:** the page shows the same jobs and works, with the section back to its default

**Verification:** test — a browser test.

### REQ-018 — Timeliness

A change the service reports SHALL appear on the Board and the Job page from the feed event alone: with no reload, no
action by the team member and no wait for a timer. On the team's network with the daemon under normal work, it SHALL
appear within 2 seconds of the service reporting it. The 2 seconds are a speed budget: a machine that does other work
can't hold them, so a demonstration shows them and no test in `npm test` measures them.

#### AC-018.1 — From the feed event

- **Given:** the Board and a Job page open, with a test daemon on loopback
- **When:** a job's status changes
- **Then:** both pages show the change after the feed event, with no reload and nothing done in the page

**Verification:** test — a browser test that waits for the feed event, then for the change on both pages.

#### AC-018.2 — Within 2 seconds

- **Given:** the Board and a Job page open, with a test daemon on loopback on a machine doing no other work
- **When:** a job's status changes
- **Then:** both pages show it within 2 seconds of the feed event

**Verification:** demonstration — `npm run test:perf`, run before a release on a machine doing no other work and
recorded in the release form (`docs/development/releasing.md`).

### REQ-019 — Scale

The Board SHALL stay usable with 500 jobs, and a Job page SHALL stay responsive with long activity. Usable and
responsive here mean that the page opens within 3 seconds on loopback, and that an interaction, such as opening a job
or expanding an output, answers within 500 milliseconds. These times are speed budgets, shown by a demonstration
(AC-019.4). What keeps a page within them is tested as bounds on its work: a Job page SHALL open on the newest activity
entries, reading no more than one page of 500 entries before it shows them, and SHALL show a long output collapsed
until a team member expands it (REQ-005). What the service sends a page for a new activity entry SHALL be
bounded by what the entry adds, not by the length of the conversation.

#### AC-019.1 — A full board

- **Given:** a daemon with 500 jobs
- **When:** a team member opens the Board and opens a job from it
- **Then:** the Board shows all 500 jobs, and the click opens that job's page

**Verification:** test — a browser test.

#### AC-019.2 — Long activity

- **Given:** a job with 2,000 activity entries, some with long output
- **When:** a team member opens its page and expands one output
- **Then:** the page shows the newest entries after reading no more than 500 of the 2,000; the long output is
  collapsed, the page holding a small part of it; expanding it shows the whole output

**Verification:** test — a browser test counting the entries the page reads and the text it holds.

#### AC-019.3 — Long activity with a run writing

- **Given:** a Job page following a run on the fake model, once with 20 activity entries and once with 2,000, some with
  long output
- **When:** the run adds one short entry
- **Then:** the data the page receives for that entry is no larger with 2,000 entries than with 20, and its size follows
  from what the entry adds

**Verification:** test — a browser test measuring the data received on the feed connection.

#### AC-019.4 — The times

- **Given:** a daemon with 500 jobs, and a job with 2,000 activity entries, some with long output, on a machine doing
  no other work
- **When:** a team member opens the Board, opens a job from it, opens the long job's page and expands one output
- **Then:** each page opens within 3 seconds, and the click and the expanding each answer within 500 milliseconds

**Verification:** demonstration — `npm run test:perf`, run before a release on a machine doing no other work and
recorded in the release form (`docs/development/releasing.md`).

### REQ-020 — Readable and keyboard-usable

Text and controls SHALL meet a contrast of at least 4.5:1 against their background, and every action SHALL work from the
keyboard, with the focused control visible.

#### AC-020.1 — Contrast

- **Given:** every page
- **When:** contrast is measured
- **Then:** text and controls reach 4.5:1

**Verification:** test — an automated contrast check in the browser tests.

#### AC-020.2 — Keyboard only

- **Given:** a Blocked job on the Board
- **When:** a team member opens the job, answers it and goes back, with the keyboard alone
- **Then:** all of it works, and the focus can be seen at each step

**Verification:** test — a browser test using keyboard input only.

### REQ-021 — Browsers

The pages SHALL work on current Chrome and Firefox on desktop. These two are the required browsers, and Edge on desktop
is good to have. In CI, every browser test SHALL run on Chrome, and AC-021.1's journey and the tests
`docs/development/architecture.md` names SHALL also run on Firefox, and on Edge where it is installed. Edge's tests
SHALL skip where Edge isn't installed. An Edge failure on a machine that has Edge SHALL still fail, and a missing Chrome
or Firefox SHALL fail the CI run. Safari isn't a target and isn't blocked.

#### AC-021.1 — The main journey in each engine

- **Given:** a daemon on the fake model
- **When:** the journey of answering a Blocked job runs in Chrome, in Firefox, and in Edge where it is installed
- **Then:** it passes in Chrome and Firefox, and in the CI run a missing Chrome or Firefox fails it. Where Edge is
  installed, the journey passes in it, and an Edge failure fails the run. Where Edge isn't installed, its tests skip
  with a diagnostic

**Verification:** test — in CI, every browser test runs on Chrome, and the journey and the tests
`docs/development/architecture.md` names also run on Firefox, and on Edge where it is installed.

### REQ-022 — Documentation and words

The user manual SHALL have a Web interface chapter, which states that anyone who can reach the page can act and download
everything. The pages SHALL use the project's vocabulary (`docs/system_overview.html`), for example job and team member.

#### AC-022.1 — The manual and the words

- **Given:** the built manual and every page
- **When:** they are read
- **Then:** the chapter exists with that warning, and no page uses a word the vocabulary rules out

**Verification:** inspection — reading the manual, and a test searching the page text for the ruled-out words.

### REQ-026 — Team-member feedback

The usability of the pages, and of the information REQ-002, REQ-004, REQ-005, REQ-024 and REQ-025 add (CR-003), SHALL
be accepted by team members using the pages, not by layout tests (product owner, 2026-11-27):

- Before each team session, the usability review skill, committed in this repository as a development tool and not
  part of the product, SHALL run: it starts a daemon on scratch data with a network listener, walks the journeys of
  Users and Journeys in a real browser as a team member would, takes a screenshot of each step, checks each step
  against a fixed checklist (Nielsen's ten usability heuristics, and "can I tell what needs me and what is going on"),
  and writes its findings, each with its screenshot, for the product owner to read.
- Team members SHALL then run at least journeys 1 to 4 of Users and Journeys by hand on the amended pages, and their
  findings SHALL be recorded with the session.
- The review's checklist and the team sessions SHALL also cover whether a team member can read a job's current state
  without the controls that change it in the way (REQ-004), which only this requirement verifies.
- Each review run and each team session SHALL have a record under version control of its findings, the state of each
  and the product owner's closing; each finding of a review run names the file name of its step's screenshot, and the
  screenshots are kept out of version control. The architecture documents name where both go.
- The product owner decides when a finding is addressed and closes the review and the session. A finding that changes
  no requirement is fixed as a bug or a follow-up task, without a change-request; a finding that changes what
  information a page shows comes back as an amendment of this spec.
- The browser tests of REQ-002, REQ-005, REQ-024 and REQ-025 SHALL check only that the information is present and
  current, as text a test can read, never where it sits or how it looks.

#### AC-026.1 — The usability review of the amended pages

- **Given:** the pages with CR-003's requirements built
- **When:** the usability review skill runs over the journeys of Users and Journeys
- **Then:** a record of the run exists under version control, naming each step walked, the checklist it was checked
  against (REQ-004's state readable without the controls in the way included), and each finding with its state and
  the file name of its step's screenshot

**Verification:** inspection — reading the run's record, and the screenshots where the run kept them.

#### AC-026.2 — A team session closed by the product owner

- **Given:** a usability review run whose findings the product owner has read
- **When:** team members run at least journeys 1 to 4 by hand on the amended pages
- **Then:** a record of the session exists under version control with each finding and its state, covering whether a
  job's state can be read without the controls in the way (REQ-004), and the product owner's closing of the session

**Verification:** inspection — reading the session's record.

## Configuration Requirements

None. The web interface adds no setting. The existing `[network]` section of `config.toml` sets its address and port
(S-003).

## Assumptions and Dependencies

- **A small team on a trusted network, confirmed by the product owner on 2026-11-01 (S-003).** The network setup limits
  who reaches the listener.
- **A few team members at once, confirmed on 2026-11-06.** The service decides between simultaneous actions (REQ-013).
- **A daemon restart is routine (S-002),** and the pages recover through REQ-014.
- **Accepted risk, confirmed by the product owner on 2026-11-06.** Anyone who can reach the page can download every
  conversation and the whole job record, with no login. The confirmation on the Status page and the manual state this.
- **S-001 to S-005** provide the operations and the feed named in Interfaces. Amendments on this spec's planning branch
  provide the rest, apart from the `order` input of `conversations.entries`, which this spec's Interfaces add. S-003
  v0.5 adds the export route (REQ-016) and one stream for several conversations (REQ-006). S-004 v0.13 adds the block
  after a team member's stop (REQ-008) and the "related changed" delta (REQ-015), and S-004 v0.14 states the abort of a
  To do job's lead (REQ-008).
- **Browser connections.** Plain HTTP allows a browser 6 connections per host across its tabs. A Job page reads the
  instance feed and the stream for its conversations, so 3 Job pages that each hold both would use all 6 and leave none
  for actions. ADR-007 decides how the pages stay within the limit, so that AC-005.4 holds.
- **Delta size.** Before this spec, each delta of a conversation re-sent its whole active view, measured at 1.06 MB for
  a 32-byte change. ADR-008 decides how AC-019.3 is met.
- **Brand assets.** The brand manual, logos and font choices come from The Round Table project
  (`~/projects/the_round_table/project/docs/corporate_image/` and `the_round_table/src/app/globals.css`). They are
  copied into this repository, so the two projects stay independent: the served ones into the theme folder (REQ-016),
  the manual and the other logo variants into `docs/development/brand/`. The fonts are free and open source.
- **The fake model** (S-002) drives the automated browser tests. A real browser must be available in CI.
- **CR-003's sources.** S-004 v0.20 adds `jobs.counts` and `jobs.changes.list` (S-004 REQ-024), and S-002 v0.20 lists
  them in the catalogue. S-007's `schedules.list` gives each entry's next due time (S-007 REQ-009). The instance feed
  already gives the Blocked jobs, the conversations' statuses and each lead's seat (S-002 REQ-014; S-004 REQ-015). A
  job's last change is its `updatedAt`, which `jobs.list` returns (S-004 Interfaces, the job fields); the feed's job
  deltas carry no time.
- **CR-004's sources.** S-004 v0.21 gives a job's answer through `jobs.get` and the "job done" delta (S-004 REQ-025),
  and S-003 v0.10 adds the answer file route (S-003 REQ-017). Copy path must work on pages served over plain HTTP,
  outside a secure context, where the browser's clipboard interface isn't offered (ADR-007 decision 8); Feature
  Architecture chooses how.
- **Team members for the sessions (REQ-026).** At least one team session needs team members' time; the product owner
  arranges it.

## Success Criteria

1. All browser tests of this spec pass in CI against a real daemon on the fake model, covering the journeys of Users and
   Journeys, the restart (REQ-014) and a refused action (REQ-013). Every browser test runs on Chrome. AC-021.1's journey
   and the tests `docs/development/architecture.md` names also run on Firefox, and on Edge where it is installed. Edge's
   tests may skip only for a missing Edge, an Edge failure on a machine that has Edge fails the run, and a missing
   Chrome or Firefox fails the CI run (REQ-021). Measured by the CI run.
2. The service tests of S-003 REQ-016 pass: the copy, the log line, the owner-only temporary copy and its removal, one
   download at a time and the free-space refusal. So do those of S-003 AC-006.4 and S-004 AC-008.5. Measured by
   `npm test`.
3. From a second computer on the network, the pages load and an action is recorded with that computer's address
   (REQ-015). Measured by the by-hand LAN check, with its output recorded.
4. With a real model, one full journey works: from the Front desk through a blocked job and its answer to completion
   (REQ-002, REQ-004, REQ-005, REQ-008). Measured by a by-hand run, with its result recorded.
5. Every page passes the style review, and contrast and keyboard checks pass (REQ-016, REQ-020).
6. A file from the export download starts a new instance through `bob import` with its jobs (REQ-012). Measured by
   AC-012.1.
7. The usability review has run on the pages with CR-003's requirements, a team session has followed it, and the product
   owner has closed both (REQ-026). Measured by the records of AC-026.1 and AC-026.2.
8. A Done job's answer is read first on its Job page with its files downloadable, and the answers and questions of the
   jobs the front desk created and the scheduled runs it started appear in its chat, after a reload too (REQ-003,
   REQ-008, REQ-014). Measured by the
   browser tests in CI.

## Implementation Order

1. **The shell.** The served files, style, sidebar, addresses and the browser test setup. Delivers REQ-001, REQ-016,
   REQ-017. Depends on nothing else here.
2. **See the work.** Board and Job page, read-only, with live activity, the shared stream for the conversations pages
   follow, the `order` input of `conversations.entries`, staying within the browser's connections, delta size bounded by
   what an entry adds (AC-019.3), and the connection banner and recovery on the tab's feed connection. Delivers REQ-002,
   REQ-003, REQ-005, REQ-014, REQ-018, REQ-019, S-003 REQ-006's stream and S-004 REQ-015's "related changed" delta.
   Depends on phase 1.
3. **Steer the work.** Answering, editing, cancelling, Stop, Redirect, conversation controls, the Front desk and
   refusals. Delivers REQ-004, REQ-006, REQ-007, REQ-008, REQ-013, REQ-015 and S-004 REQ-008's block after a stop.
   Depends on phase 2.
4. **Shape and back up.** Roles, Workspaces, Status and the export route and download. Delivers REQ-009, REQ-010,
   REQ-011, REQ-012, S-003 REQ-016. Depends on phase 1.
5. **Finish.** Browser coverage, the manual chapter, the by-hand checks and `docs/system_overview.html`. Delivers
   REQ-020, REQ-021, REQ-022. Depends on phases 3 and 4.
6. **No default model (CR-002).** The no-model banner on every page, the notice on the Status page and the no-model
   notice in transcripts. Delivers REQ-011's notice and REQ-023. Depends on phases 1 to 5 and S-001 phase 8.
7. **What needs a team member, and their feedback (CR-003).** S-004's `jobs.counts` and `jobs.changes.list`; the
   Blocked count and the running marker on every page, the overview, the Board's added details, readable activity and
   the confirmations of Complete and Cancel; then the usability review skill, its first run and a team session.
   Delivers REQ-002's details, REQ-004's confirmations, REQ-005's times and tool outcomes, REQ-024, REQ-025 and
   REQ-026. Depends on phase 6 and S-007.
8. **The job's answer (CR-004).** The job's answer and its files on the Job page, read first, with Download and Copy
   path; the complete action's answer; the front desk notices, rebuilt after a reload and a reconnect. Delivers REQ-003,
   REQ-004 and REQ-008's changes and REQ-014's notices. Depends on phase 7, S-004 phase 9 and S-003 phase 8.
9. **Status page health and the Usage report (CR-006).** The Status page and the Usage report, then the local times of
   the Mail page, the Schedules page and the Job page's email dates. Delivers REQ-001's Usage report, REQ-005's times,
   REQ-011, REQ-016's warning colour and REQ-027. Depends on phase 8, S-002 phase 7 and S-009.
10. **The Models page (CR-010).** The Models page with its sidebar link, and the no-model banner and the Status page's
    no-default-model condition linking to it. Delivers REQ-028 and the CR-010 changes of REQ-001, REQ-011 and REQ-023.
    Depends on phase 9 and S-002 phase 8.
11. **Pi agent errors (CR-014).** The light on the sidebar's Status entry, the Status page's condition and its button
    that checks the connection, and the notice that names an unknown model. Delivers the CR-014 changes of REQ-001,
    REQ-011 and REQ-023. Depends on phase 10 and S-002 phase 9.

## Open Questions

Both were for the Architect, and Feature Architecture resolved them. Neither changes the behaviour above.

- **Resolved by ADR-006. Technology preference from the product owner:** the look of The Round Table, built with
  Next.js, Tailwind, shadcn with Radix and lucide icons, and writing the pages in TypeScript. It's a preference to weigh
  against `bob`'s setup, which has no compile step, and S-003 REQ-008's serving of files from the package.
- **Resolved in `docs/development/tech_stack.md`. Browser test tooling.** It was left to this spec's architecture.
  REQ-021 needs one that covers the target browsers.

## Amendment Log

| Date | What changed | Why | Affected tasks |
|------|-------------|-----|----------------|
| 2026-11-06 | v0.2. Interfaces: the service calls table adds `daemon.status` for every page; the Front desk row names the shared `scope=conversations` stream; a Contract adds `conversations.entries`' optional `order` input, ascending by default, and pages use `"descending"`; the Job page row also names the shared stream. Assumptions and Dependencies names that Contract as the source of `order`. Implementation Order phase 2 delivers it and names the shared stream. Open Questions: both marked resolved. Assumptions and Dependencies: "Browser connections" points to ADR-007 and "Delta size" to ADR-008. No REQ or AC changed. S-002 isn't amended. | Spec findings from Feature Architecture. Driving ADRs: ADR-006 (technology preference), ADR-007 (decisions 4, 6 and 9, and the shared stream), ADR-008 (delta size). | None; S-006 isn't broken down yet |
| 2026-11-07 | v0.3. REQ-006 names a conversation waiting for a worker thread, as built, and REQ-015 says "directly in the browser". REQ-003, REQ-015, Exclusions ("Names on actions") and Attribution: a job a team member creates directly records the way in and the network address; a job the front desk creates records the way in and the front desk, with no address, as S-004 REQ-003 and REQ-021 state; the origin shows what it has. AC-015.1 and AC-015.2 say "creates a job directly". New AC-015.3. REQ-006: no Stop on the lead of a To do job, and the block after Stop concerns an In progress job's lead. New AC-006.6. Workflow follows. Implementation Order: REQ-014 and the connection banner move from phase 1 to phase 2, where they were built. Assumptions: "Delta size" is past tense, and the S-004 v0.14 dependency is named. No identifier retired. REQ-016 stays authoritative for the banner colour. | Spec-truth reconciliation, findings F3, F4, F5 (wording), F7 and F12. Product owner accepted the rulings on 2026-11-07. Driving ADR: ADR-008 for the delta text. | T-271, T-272, T-274 |
| 2026-11-07 | spec-truth reconciliation — FAIL | Work in e0e19728..788e9c45 against v0.2: REQ-021 and Success Criterion 1 unproven (no CI, no Edge), AC-016.1 review incomplete, front desk and follow-up origins, a To do lead's Stop, stale text; follow-ups routed | none |
| 2026-11-07 | spec-truth reconciliation — FAIL | v0.3 confirmed for REQ-003, REQ-006, REQ-015, AC-006.6, AC-015.3 and AC-016.1 in Chrome; REQ-021, AC-021.1 and Success Criterion 1 unproven, T-273 blocked on the product owner's push decision; manual sentence on a job's origin untrue, follow-up routed; read limited to 75c7c946..0604b54f | none |
| 2026-11-07 | v0.4. REQ-021: the required browsers are current Chrome and Firefox on desktop. Edge is good to have: its tests run where it is installed and skip where it isn't, and an Edge failure on a machine that has Edge still fails. Safari stays as it was. AC-021.1 and Success Criterion 1 follow; AC-021.1 limits the failure for a missing Chrome or Firefox to the CI run, because elsewhere a missing browser skips its tests (Architect's consistency review, finding F3). No identifier retired. S-000 names no browser and doesn't change. | Product owner decision: "About T-273, since we are not releasing for windows, I suggest the tests in Edge are just good to have and will skip if there is no Edge browser available." | T-273, T-278 |
| 2026-11-07 | spec-truth reconciliation — FAIL | CI run 42367063537 at c0f21644 proves REQ-021's journey on Chrome, Firefox and Edge, with T-278, T-279, B-030, B-031 and the ADR-006 and ADR-007 amendments confirmed; "the browser tests" in REQ-021, AC-021.1 and Success Criterion 1 overstates the 21 that run beyond Chrome, amendment and lower-document follow-up routed; read limited to 33420c07..c0f21644 plus T-277 | none |
| 2026-11-07 | v0.5. REQ-021, AC-021.1's Verification and Success Criterion 1: in CI, every browser test runs on Chrome, and AC-021.1's journey and the tests `docs/development/architecture.md` names also run on Firefox, and on Edge where it is installed. An Edge failure on a machine that has Edge still fails, and a missing Chrome or Firefox still fails the CI run. No identifier retired. | Architect's completion review of 2026-11-07, finding F1: "the browser tests" overstated what runs beyond Chrome. The main session, holding the product owner role for this ruling, decided the narrower wording. | T-280 |
| 2026-11-07 | spec-truth reconciliation — FAIL | v0.5 confirmed for REQ-021, AC-021.1 and Success Criterion 1 against run 42367063537; F1, F2, F4, G1, G2 and the export comment closed; tech_stack.md states the 2026-11-06 probe as a test run, follow-up routed; read limited to c0f21644..31b11221, with no CI run at 31b11221 | none |
| 2026-11-07 | v0.6. Purpose, Users and Exclusions: triggers get no page, and S-007 adds the Schedules page. No behaviour change in this spec. | Product owner ruling in the S-007 brainstorm: no job starts on an event; agents create jobs. Decisions confirmed section by section. | S-007's tasks |
| 2026-11-13 | v0.7. Purpose: S-008 adds the Skills panel, file editing and the Roles page's Skills and instructions section. Exclusions: "Workspace file browsing and editing" names S-008's exception, a registered workspace's own `AGENTS.md`, `CLAUDE.md` and skill files; "Instruction files and skills editing" names S-008 as owner, and a role's instructions are its instruction file. Interfaces, Service calls consumed: pages may also call the operations S-008 adds, and the Roles and Job page rows name them. REQ-009: the page says which role fields apply only to agents seated afterwards and that instructions reach running agents from their next model request. No identifier added or retired. | Product owner decisions of the S-008 brainstorm, 2026-11-13; S-008 architecture consistency review, findings B5 and B8. | S-008's tasks |
| 2026-11-15 | spec-truth reconciliation — FAIL | v0.7 confirmed for S-008's amendment (Roles and Job page rows, REQ-009 notice), except REQ-016 and AC-016.1 for the Skills panel and file editor layout, open as B-040 | none |
| 2026-11-15 | v0.8. Exclusions, "Workspace file browsing and editing": S-008's exception names the context files of a registered workspace and of its parent folders, any file there named as pi agent names its context files, `AGENTS.md`, `CLAUDE.md` and their variants, which S-008 v0.2 REQ-010 lets `files.read` and `files.write` reach whether or not pi agent reads that file in place of another. No identifier added, changed or retired. | Cross-spec amendment carried by S-008 v0.2, after the product owner's decision of 2026-11-15: The Intern doesn't stop file operations, and the operating system's permissions decide. S-008 architecture consistency review of v0.2, finding F2: the exception named only the file pi agent reads, not every context file name S-008 REQ-010 accepts. | S-008's tasks T-392 and T-394 |
| 2026-11-15 | spec-truth reconciliation — PASS | v0.8 confirmed: Skills panel and file editor layout meets REQ-016 and AC-016.1 (B-040, Job and Roles pages seen in Chrome); the Exclusions exception for context files matches files.read and files.write (T-392) | none |
| 2026-11-16 | spec-truth reconciliation — PASS | v0.8 confirmed after B-041, B-045, B-046, B-048: Roles, Workspaces, Schedules, Front desk and Status (per read kind) show only the read that started last; reads after deltas and reconnects still apply; AC-006.6 test waits for the held thread; no drift | none |
| 2026-11-18 | v0.9. Users: the Later specs row adds Email, whose Mail page sits at `/ui/#/mail` (S-009 REQ-018). REQ-003: the Job page of a job that came by email shows the mail account, the sender, the subject, the saved message with links to its attachments, the job thread and the request mark. REQ-004: the complete action takes an optional mail text, sent as the result reply for a job with the request mark (S-009 REQ-015). No identifier added or retired. Revised 2026-11-19 on the same branch: the Job page shows each attachment's name and size with no download, in place of links (S-009 v0.3). | Cross-spec amendment carried by S-009 Email; approved by the product owner at Gate 1 with S-009, 2026-11-18. | S-009's tasks |
| 2026-11-24 | v0.10. The daemon starts and stays reachable without a pi login (CR-002). REQ-011 and new AC-011.2: the Status page shows the no-model notice and how to sign in to pi while `daemon.status` reports it, and drops it without a reload once it doesn't. New REQ-023 with AC-023.1 and AC-023.2: while no model is available every page shows a banner saying so, which goes without a reload once a model is available; it disables no action, and the Front desk page and the Job page show the no-model notice a transcript holds. Users and Journeys (journey 9), Workflow and Implementation Order (phase 6). No identifier changed or retired. | CR-002, approved by the product owner on 2026-11-24 (the banner on every page decided that day). | CR-002's tasks |
| 2026-11-24 | v0.10, same version, revised on the planning branch after the Architect's consistency review (corrections C3, C4, C14) and CR-002's settled details of the same day. REQ-011, AC-011.2, REQ-023 (renamed "No default model"), journey 9, Workflow and Implementation Order: the notice and the banner say there is no default model. REQ-023 and AC-023.1: the banner comes back, without a reload, when the default model disappears; REQ-023 credits the settled details. Interfaces, the "Every page" row: `daemon.status` also says whether a default model is available, for the banner. No identifier added or retired. | Architect's consistency review of 2026-11-24; product owner, CR-002 settled details, 2026-11-24. | CR-002's tasks |
| 2026-11-27 | v0.11. What needs a team member, and their feedback (CR-003). New REQ-024 with AC-024.1 and AC-024.2: every page, later specs' pages included, shows how many jobs are Blocked, reaches them in one step, and shows whether any agent is running, current without a reload. New REQ-025 with AC-025.1 and AC-025.2: one page gives the overview, the count per status, Done included, the most recent changes (created, blocked, answered, completed, cancelled; not a start or an edit) with links, and the next schedule fires linking to the Schedules page, more on request. REQ-002 changed and new AC-002.4: each job on the Board shows its lead's role, when it last changed and the start of its description. REQ-004 changed, AC-004.2 and AC-004.3 changed: Complete and Cancel each ask for one confirmation; declining sends nothing, and after confirming the service decides; the job's state is readable without its controls in the way, judged by REQ-026. REQ-005 changed and new AC-005.5: on the Job page and the Front desk, entry times in the browser's local time, never an ISO string, and each tool call's name and outcome without its arguments or result. New quality REQ-026 with AC-026.1 and AC-026.2: the usability review skill and team sessions accept the pages, with tracked records the product owner closes; browser tests check only that the information is present and current. Definitions (Overview, Usability review, Team session), journey 1, Exclusions (phones, tablets and narrow screens), Alternatives Considered, Interfaces (the "Every page" row adds the instance feed; a row for the overview's page), Workflow, Assumptions, Success Criterion 7 and Implementation Order phase 7 follow. No identifier retired. REQ-016 is unchanged. | CR-003, approved by the product owner on 2026-11-27, with the Architect's consistency review of the same day. The product owner's rule: requirements state the information the pages make available, never their layout. | CR-003's tasks |
| 2026-11-27 | v0.11, same version, revised on the planning branch after the Architect's consistency review (corrections C1 to C6). REQ-024 and AC-024.2: an agent is running while any conversation of the instance, the front desk included, has the status `running` (S-002 REQ-014), a parked lead counting through its running invoked agent and a conversation waiting for a worker thread not counting; a page opened during a run shows it. Assumptions, CR-003's sources: the feed gives each lead's seat, and a job's last change is `updatedAt` from `jobs.list`. Alternatives Considered: layouts are rejected as requirements only and stay design direction. AC-025.1: the second job is To do in the Given, and the Given holds more changes than the overview first shows. AC-025.2: the new entry is due first and shows in soonest-first order. REQ-026, AC-026.1 and AC-026.2: each finding names the file name of its step's screenshot; the checklist and the sessions cover REQ-004's state readable without the controls in the way; AC-026.1 is verified by the record, and the screenshots where the run kept them. Product owner decision, 2026-11-27: team sessions cover at least journeys 1 to 4 (REQ-026, AC-026.2). No identifier added or retired. | Architect's consistency review of CR-003's amendments, 2026-11-27; product owner decision of the same day. | CR-003's tasks |
| 2026-11-27 | v0.11, same version, revised on the planning branch with CR-003's Feature Architecture (Spec finding SF1). Interfaces, Service calls consumed, the "Every page" row: every page also relies on `conversations.get`, to learn a new conversation's job, lead flag and seat for the instance view the pages share (ADR-007 decision 11). No behaviour change; no identifier added, changed or retired. | CR-003 Feature Architecture, ADR-007 decision 11, 2026-11-27. | CR-003's tasks |
| 2026-12-01 | v0.12. A job's answer and the front desk notices (CR-004). REQ-003 changed: the Job page lets a team member read a Done job's answer, and reach its attached files, before the justification, the worklog and the history; each file shows its original path and size with Download, through S-003's answer file route, and Copy path; a Done job without an answer shows none. New AC-003.2 and AC-003.3. REQ-004 and AC-004.3 changed: the complete action takes an optional job's answer, text with no files, as `jobs.complete`'s `answer`, in place of a mail text. REQ-008 changed: the Front desk page shows a notice when a job the front desk created is Done, with how it ended and the job's answer and files, or Blocked, with its Blocked reason, for every block; it rebuilds them after a reload in their place by time; a job created directly and a schedule run get none; nothing reaches the front desk's transcript. New AC-008.4 and AC-008.5. REQ-014 changed: after a reconnect or a lagging feed the Front desk page shows the notices it missed, once; new AC-014.4. Definitions (Answer refined, new Job's answer and Front desk notice), journey 10, Exclusions (no "show in folder" action), Interfaces (Service calls consumed: the sentence on calls outside the operations, the Job page and Front desk rows; new The answer file route), Workflow, Assumptions (CR-004's sources, Copy path outside a secure context), Success Criterion 8 and Implementation Order (phase 8) follow. No identifier retired. | CR-004, approved by the product owner on 2026-12-01 (Download and Copy path, the same day), with the Architect's consistency review (corrections C1, C2, C3, C8, C9, C18, C20, C22). | CR-004's tasks |
| 2026-12-01 | v0.12, same version, revised on the planning branch with CR-004's Feature Architecture (ADR-016). Interfaces, Service calls consumed, the Front desk row: the front desk notices are read with `jobs.list` with `frontDesk` `true` and `jobs.get`. No behaviour change; no identifier added, changed or retired. | CR-004 Feature Architecture, ADR-016 decision 6, Spec finding 5, 2026-12-01. | CR-004's tasks |
| 2026-12-03 | v0.13. REQ-018: a change appears from the feed event alone, which AC-018.1 tests; the 2 seconds are a speed budget that the new AC-018.2 shows by demonstration. REQ-019: the 3 seconds and the 500 milliseconds are speed budgets that the new AC-019.4 shows by demonstration; AC-019.1 and AC-019.2 test the bounds that keep a page within them (all 500 jobs shown, at most 500 entries read before the page shows them, long output collapsed until expanded). No behaviour changes. | Product owner, 2026-12-03, after the test review of 2026-12-02: a requirement that names a duration says whether it is a period the product keeps, an order of events or a speed budget, so that no test measures or waits out wall-clock time. | The test rewrite on `chore/testable-timing-requirements` |
| 2026-12-04 | spec-truth reconciliation — PASS | S-006 v0.13 checked after CR-004's reconciliation against ed00f06d (REQ-018 from the feed event alone, AC-018.1; REQ-019 bounds, AC-019.1 and AC-019.2; speed budgets AC-018.2 and AC-019.4 by demonstration with `npm run test:perf`), B-072 (live notices on the Front desk page, REQ-008) and B-073 (test only); no drift. The 0.18.0 demonstration result is in the release form | none |
| 2026-12-05 | v0.14. Interfaces, Addresses: adds `/ui/#/roles/<role name>`, a role's own page within the Roles page. No requirement or acceptance criterion changed; no identifier added, changed or retired. The pages' layout changed with it (role cards, chat view of the activity, Mail page list), which the requirements leave open by CR-003's rule. | PR #158 review finding F6; product owner approved, 2026-12-05. | None |
| 2026-12-10 | v0.15. Status page health, usage report and readable values (CR-006). The change-request's approved statement: "the Status page tells at once whether anything needs a team member, keeps the usage that matters for that and makes the rest available on request, and every page gives times in the team member's local time"; "a requirement states what information and which actions the web interface makes available, never how it presents them". REQ-011 changed: the Status page says whether anything needs a team member, as one of three outcomes, and lists each condition, blocking (phase not ready; no default model, with how to sign in to pi; an owned mail account `failing` or `needs_sign_in`) or a warning (a monitored mail account `failing` or `needs_sign_in`), each mail condition naming its account with a way to the Mail page; it gives the service's facts, the usage in total, by model and by tool with no usage per conversation and a way to the Usage report, and the models by provider with their counts, the default and thinking levels; a part not read yet says so. AC-011.1 and AC-011.2 changed; new AC-011.3, AC-011.4 and AC-011.5. New REQ-027, the Usage report, with AC-027.1 to AC-027.4. REQ-001 changed: `/ui/` also offers the Usage report, reached from the Status page, with no sidebar link. REQ-005 changed: every time the web interface gives is in the browser's local time; new AC-005.6. REQ-016: Orange's use adds warnings. AC-023.1 and AC-024.1 changed: they open the Usage report too. Definitions (Page), journey 7, Interfaces (Addresses: `/ui/#/usage`; Service calls consumed: the Status row reads `mail.accounts.list` and no longer `conversations.list`, and a Usage report row), Workflow and Implementation Order (phase 9) follow. REQ-012 doesn't change. No identifier retired. Revised 2026-12-10, before any of it was built, with CR-006's Feature Architecture (Spec finding SF-1, accepted by the product-owner delegate): the Usage report row adds `jobs.get`, for each job's short number; no requirement or AC changed. | CR-006, approved by the product owner on 2026-12-10, with the Architect's pass of the same day. The presentation decisions are in `docs/development/architecture.md`, "The Status page and the Usage report (CR-006)". | CR-006's tasks |
| 2026-12-11 | v0.16. REQ-016, Contract, colours: Success Green's use adds "nothing needs a team member", as Orange's added warnings in v0.15. The Status page draws the "Everything is up" lamp and each OK check in Success Green. No requirement or acceptance criterion changed; no identifier added, changed or retired. | Spec-truth reconciliation of S-006 v0.15 after CR-006 (2026-12-11, FAIL): the spec was stale, the work right. CR-006's presentation decisions (product owner, 2026-12-10, `docs/development/architecture.md`, "The Status page and the Usage report (CR-006)") give the lamp Success Green when nothing needs a team member; v0.15 added only warnings to Orange. | None |
| 2026-12-11 | v0.17. Front desk next schedule fires and Board job search (CR-007). REQ-002 changed: the Board lets a team member narrow the jobs it shows by short number, title or lead's role; new AC-002.5. REQ-008 changed: the Front desk page also shows the next schedule fires as the overview gives them (REQ-025); new AC-008.6. Interfaces, Service calls consumed, the Front desk row adds `schedules.list`. No identifier retired. The restyle of the Front desk, the Board and the Job page reviewed with it is layout, which the requirements leave open. | CR-007, approved by the product owner on 2026-12-11 after the mock-up review of that day; the Architect's pass was skipped at the product owner's direction, who reviews the whole change on `dev-pi-durable`. | None: built directly, at the product owner's request |
| 2026-12-13 | v0.18. The front desk notices of the scheduled runs it started (CR-012). REQ-008 changed: the page shows a front desk notice for each job the front desk created with its create job tool and for each scheduled run the front desk started with its run tool (S-007 REQ-013); a job a team member created directly, and a scheduled run a team member started or the schedule fired, get none. AC-008.4 changed: the front desk also starts a scheduled run, which completes, and the page shows its Done notice; a run started with `schedules.run` shows none. AC-008.5 changed: one of the jobs is a scheduled run the front desk started, whose notice is rebuilt after a reload. Definitions (Front desk notice), journey 10, Workflow (Front desk notices) and Success Criterion 8 follow. No identifier added or retired. | CR-012, approved by the product owner on 2026-12-13: "A scheduled run the front desk starts with its run tool (S-007 REQ-013) gets the front desk notices that a job the front desk created with `create_job` gets today (S-006 REQ-008, S-005 REQ-009) … A run a team member starts with `bob schedules run` or the Schedules page, and a run the schedule fires itself, get no notice." | CR-012's tasks |
| 2026-12-13 | v0.19. Answering a job held for a removed mail account (CR-011). REQ-004 changed: the answer of a held job takes an owned account, chosen from those that can send, as `jobs.resume`'s `mailAccount`, with a text box only when the hold's `then` is `resume`. Interfaces: the answers Contract follows, and the Job page's reads gain `mail.accounts.list`. Added: AC-004.5. No identifier retired. | CR-011, approved by the product owner on 2026-12-13: "the web interface: the Job page's answer form of a held job shows a choice of the owned accounts that can send, required before the answer is sent, and a text box only when the job's lead continues." | CR-011's tasks |
| 2026-12-13 | v0.20. The Models page (CR-010). Added: REQ-028 "The Models page" with AC-028.1 to AC-028.3; the `/ui/#/models` address and the Models row of Service calls consumed. Changed: REQ-001 and Definitions, "Page" (the Models page, with a sidebar link); REQ-011 and AC-011.2 (the no-default-model condition gives the status's text and links to the Models page); REQ-023 and AC-023.1 (the banner links to the Models page); Workflow's no-default-model lines; journey 9 ("Reach the service before signing in"), delivered by REQ-011, REQ-023, REQ-028; Implementation Order phase 10. No identifier retired. | CR-010, approved by the product owner on 2026-12-13: "we should sign in through the intern. We give the option to use an existing pi installation credentials, but the-intern shall not explain how to login there." and "the-intern does not modify the existing pi folder. It shall keep its own pi folder if it needs to. … The authentication of pi is kept internally but giving the option for the user to use an existing pi folder external to the-intern." The web warning notice: Resolved 6 of CR-010. | CR-010's tasks |
| 2026-12-15 | spec-truth reconciliation — PASS | S-006 v0.20 checked after B-103 (ADR-007 decision 6: a feed with no snapshot within 10 s counts as a lost connection, within REQ-014, AC-014.2 and REQ-024), B-107 (Schedules entry shows its name as main text; S-006 fixes no layout), and B-100 and B-105 (test only); no drift | none |
| 2026-12-17 | v0.21. Clearing the front desk's conversation. REQ-008 changed: the Front desk page lets a team member clear the conversation, with one confirmation, through `conversations.reset`, and shows only the entries and notices since the last reset; new AC-008.7. Interfaces, Service calls consumed, the Front desk row adds `conversations.reset`. Workflow (Front desk notices) follows. No identifier retired. The newest-first chat in a scrolling window under the message box, built with it, is layout, which the requirements leave open. | Product owner, 2026-12-17: "add a button to clear the conversation that would also clear the conversation I see in the page". The Architect's consistency review was not run. | None: built directly, at the product owner's request |
| 2026-12-18 | v0.22. Reminders (S-011). REQ-008 changed: the Front desk page's side bar shows the reminders card with "See all". REQ-001 changed: the Reminders page has the address `/ui/#/reminders` and no sidebar link. Interfaces (Addresses, Service calls consumed) follow. Verified by S-011 AC-013.1 and AC-014.1. No identifier added or retired. | Cross-spec amendment carried by S-011 Reminders, approved with it at Gate 1 on 2026-12-18 by the main session as the product owner's delegate. The product owner asked for reminders on 2026-12-18 and agreed the summary the same day. | S-011's tasks |
| 2026-12-18 | v0.23. Per-account email triage instructions and a configurable triage (CR-013). Added: AC-002.6 (the Board's search finds a job by its mail category). Changed: REQ-002 (the Board's search also matches a job's mail category); REQ-003 (the Job page of a job that came by email shows its mail category; S-009 AC-018.1 verifies it). Unchanged, checked: REQ-008 doesn't list what the front desk can do; the Mail page's addresses and calls are S-009's (Users, "Later specs"). No identifier retired. | CR-013, approved by the product owner on 2026-12-18: "`jobs.get`, `bob jobs show` and the Job page show it. `jobs.list`, `bob jobs list --category` and the front desk's list jobs tool filter by it, and the Board's search matches it." | None: the product owner decided on 2026-12-18 that CR-013 is built from the amended specs, with no task files |
| 2026-12-19 | spec-truth reconciliation — PASS | Reminders work (T-715) agrees with REQ-001, REQ-008 and Interfaces. | none |
| 2026-12-29 | spec-truth reconciliation — PASS | CR-013 (reviewed and fixed in T-719) agrees with REQ-002 and AC-002.6 (the Board's search matches the mail category) and REQ-003 (the Job page shows it); T-719's Mail page fixes (W1, W2, W4) fall under S-009 REQ-018, which owns that page's addresses and calls; no drift | none |
| 2026-12-30 | v0.24. A pi agent error turns the status red (CR-014). Added: AC-001.4 (the light on the sidebar's Status entry), AC-011.6 (a pi agent error on the Status page), AC-011.7 (checking the connection), AC-023.3 (the notice of an unknown model) and Implementation Order phase 11. Changed: Interfaces, Service calls consumed (the Every page and Status rows), Workflow, REQ-001, REQ-011 (a pi agent error is a blocking condition; the button that checks the connection) and REQ-023 (the notice names an unknown model; the banner's meaning is unchanged). Retired: none. | CR-014, approved by the product owner on 2026-12-30: "The Status page lists each error as a blocking condition, and its status light is red while there is one.", "Every page shows a red light on the sidebar's Status entry while there is one, without a manual reload." and "The Status page has a button that checks the connection." | tasks of CR-014 |
| 2026-12-31 | v0.25. The web interface takes its appearance from one theme folder (CR-015). Added: AC-016.2 (the theme folder is the only place of the brand) and AC-016.3 (the logo's box, proportions and text alternative). Changed: REQ-016 (retitled "Appearance from one theme": the pages take colours, fonts, logo, favicon and business name from `web/ui/theme/` alone and the shipped theme is Aurora Firmware's; Contract, theme folder is new; Contract, colours gives each colour's custom property, named by its use, with names, values and uses as before, and White's use adds "text on Dark Blue", as built; Contract, type: one display font and one body font, each a custom property, with the shipped theme's fonts and weights as before; Contract, layout: the logo is drawn in a 96 by 96 CSS pixel box with its proportions kept); AC-016.1 (names the shipped theme); Purpose; Dependencies, Brand assets (where the copied assets live). No identifier retired. | Change request CR-015, product owner, 2026-12-31 | none: built on the branch of CR-015's pull request, with no task breakdown, by the product owner's decision |

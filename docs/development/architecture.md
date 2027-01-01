# Architecture

A high-level map of how The Intern fits together at runtime and which spec owns each part. It restates no
requirements: the specs and the accepted ADRs are the source of truth, and where this page differs from them, fix this
page. Read [S-000](../ai-team/specs/S-000-system-overview.md) for scope. The shared vocabulary and the spec map are in
[system_overview.html](../system_overview.html) (sections 4 and 5), and are not repeated here. The module rule comes
from ADR-001 decision 2 and ADR-005, and the [coding guidelines](coding_guidelines.md) give the detail.

## Runtime shape

The Intern is one daemon process (`bob serve`) that owns one database, one SQLite file in the instance's state
directory. The file holds pi-durable's tables and the job store's `intern_` tables
([S-002](../ai-team/specs/S-002-daemon-and-host-runtime.md), [S-004](../ai-team/specs/S-004-jobs.md),
[ADR-001](../ai-team/decisions/ADR-001-one-daemon-process-owns-one-pi-durable-database.md)).
Nothing else reads or writes that file, except the import step and the installation commands while the daemon is
stopped (see Installation and service setup). The operating system's supervisor starts the daemon and restarts it after
an error exit, and unfinished work resumes from its checkpoints.

```
 ways in: command line (local) · web interface (network) · email
        │                     job sources: schedules, monitored mail triage
        ▼                                          │
   listeners ──────────────┐                       │
                           ▼                       ▼
 ┌─ daemon process ─────────────────────────────────────────────────┐
 │  service layer (read and control operations) ◄── agent tools     │
 │        │                                  │                      │
 │        ▼                                  ▼                      │
 │  admission (worker threads)        observation feed ──► clients  │
 │        │                                                         │
 │        ▼                                                         │
 │  harness host + the-intern's pi-durable extensions ──► models    │
 └───────────────────────────────┬──────────────────────────────────┘
                                 ▼
         one database: pi-durable's tables + the job store
```

- **Service layer.** Every capability is a named read or control operation. Listeners, job sources and agent tools all
  call the same operations, and the layer knows nothing about transports, so adding a listener changes no operation
  (S-002).
- **Listeners.** Two listeners serve one HTTP protocol and belong to the Intern service
  ([S-003](../ai-team/specs/S-003-control-endpoint.md)). The local socket, `bob.sock` in the instance's runtime
  directory, is always on and serves the `bob` commands on the machine. The network listener is off until the
  configuration file has a `[network]` section; it then listens on the configured address and fixed port, in plain
  HTTP, and serves the web interface. Both expose the catalogue operations at `POST /operations/<name>`, with the
  routes derived from the catalogue so a new operation needs no listener change, and the observation feed as
  Server-Sent Events at `GET /feed`. `feed.subscribe` and `jobs.answer.read` answer only at stream routes of their own
  (S-003 REQ-003). Operation calls must send a JSON body (`Content-Type: application/json`, at
  most 10 MiB). Only the network listener serves the web interface files, under `/ui/`. No listener authenticates
  callers, refuses a call because of its `Origin`, `Host` or `Referer` header, or encrypts traffic: whoever reaches a
  listener is a team member ([ADR-002](../ai-team/decisions/ADR-002-equal-team-members-bounded-by-the-service-account.md)). Each
  listener stamps the way in itself: it calls the service layer as a team member with the way in `command line` on
  the local socket and `web interface` on the network listener, and nothing in a request changes the caller (S-003
  REQ-007).
- **Client library.** The TypeScript library in `src/client/` calls operations and follows the feed through a
  listener, from Node over the local socket or a URL, or from a browser over a URL. The `bob` commands and the web
  interface reach the daemon only through it (S-003 REQ-009). A subscription takes an `AbortSignal` (ADR-007 decision
  5).
- **Job origin.** The service layer builds a job's origin from the caller, never from the input: a team member's job
  records a request with the caller's way in, a front desk's job a request with the way in of the input it answers, any
  other agent's job a follow-up of its conversation, and only a job source states its own origin (S-002 REQ-012,
  AC-012.5). The job sources are the scheduler with `schedules.run` (see Schedules) and the triage of a monitored mail
  account (see Email triage settings (CR-013)).
- **Observation feed.** The one source of live data for clients: a snapshot, then deltas. A client that is slow or
  gone never affects an agent run (S-002): the feed hears each commit synchronously inside pi-durable's delivery and
  only queues it, never awaiting a subscriber (`src/host/host_observation.ts`). Each subscription holds at most 1000
  undelivered deltas and is closed `lagging` past that (S-002 REQ-015). A listener pulls the next delta only once the
  connection has taken the last one, so a client that stops reading leaves its deltas in the subscription; the stream
  of several conversations moves them into one queue with the same bound across the connection (S-003 REQ-011). A
  conversation's snapshot and deltas carry its state and the entries each commit added, never its whole view, and
  clients read stored history through `conversations.entries`
  ([ADR-008](../ai-team/decisions/ADR-008-the-conversation-feed-sends-state-and-new-entries-never-the-whole-view.md)).
- **Worker threads.** A worker thread is a logical slot for one active agent run, not an operating-system thread. The
  count is fixed, and work beyond it waits in a stored arrival order (S-001, S-002, ADR-001).
- **Jobs and conversations.** Work is organised as jobs. Each job has one lead conversation whose current agent is
  the job's lead. Roles are the configuration agents are made from; a seat is a role's place in a conversation. The
  lead can hand its conversation to an agent of another role, or invoke agents of specialist roles in conversations of
  their own that report back (S-001).
- **Conversation ids.** `src/host/conversation_id.ts` is the one place that reads a conversation id from text:
  `parseConversationId` accepts only the digits of the id with no leading zero, the way the product writes it, and
  `toConversationId` throws for an id the product wrote itself. A spelling such as `07` names no conversation, so a
  comparison of two id strings, a lookup keyed by one and the conversation it resolves to agree.
- **Closed mark.** Every conversation of a job closes when the job is Done. The mark is the `closed` field of the
  conversation's `intern.conversation` document (`ConversationMeta` in `src/host/seating.ts`). A job's abort sets it,
  with the parked state, the awaiting links and the held messages cleared, in the abort's own commit. That commit also
  removes the conversation's queued inbox items and settles them `unanswered` with reason `closed`. Nothing clears it,
  and a document written without the field reads as not closed. A conversation also counts as closed while its job is
  Done, before the mark is set (`isConversationClosed` in `src/host/job_section.ts`). The front desk and a conversation
  with no job are never closed. The conversation lists with status `closed` (`ConversationStatus` in
  `src/service/conversation_read_operations.ts`), and every read operation still works on it (S-001 REQ-026).
- **Per-job serial section** (`src/host/job_section.ts`). The section orders, per job and in this process, the job
  abort's listing and marking of the job's conversations with every admission, control operation and creation that
  touches one, so none slips in between the listing and the marks. `inJobSection(host, jobId, work)` runs the work
  after every earlier section of the job has settled, and the work must not enter another section.
  `inOpenConversation(host, conversationId, work)` reads the conversation's job, then runs the closed check and the work
  in that job's section; for the front desk and a conversation with no job it runs the work with no section. Both
  throw `ConversationClosedError`, and a lead start for a Done job throws `JobDoneError` (`refuseIfJobDone`). The
  jobs component registers the job status check at startup step 5 (`setJobStatusCheck`), because the host module
  must not import the job store. The service layer maps the errors to `conflict`.
  `setQueueHook` is test-only: it reports each `inOpenConversation` call as it joins a job's queue.
- **What runs in the section.** `inOpenConversation` wraps the admission of input and the holding of a steering message
  (`src/host/steering.ts`, `src/host/conversation_control.ts`), abort, reset and compaction
  (`src/host/conversation_control.ts`), the clearing that an abort with awaited conversations makes (`abortWithAwaited`
  in `src/host/invocation.ts`), the creation of invoked conversations (`invoke` in the same file), a seat change
  (`src/service/seat_operations.ts`) and the seat writes of a handoff (`src/coordination/coordination_extension.ts`).
  The creation of a job's lead runs in `inJobSection` with the Done check (`src/service/job_operations.ts`), and so does
  the job abort's listing and marking (`closeJobConversations` in `src/host/invocation.ts`).
- **Job abort that closes.** `complete` and `cancel` write the job Done first (`finishJob` in
  `src/jobs/job_actions.ts`), then `abortJobConversations` lists the job's conversations and sets their marks in the
  section, releases it, and then aborts them. No abort mark is set, so no report is sent. A lead's complete tool isn't
  aborted: it returns `control: { terminate: true }`, and its run ends at that call. A compaction still running is
  aborted after the marks. Between the Done write and the marks a crash leaves a Done job with open conversations, which
  repair rule 4 closes at the next start. An abort or compaction stop that rejects is logged and stops no other, and
  isn't attempted again, so its conversation keeps running until the next start. A closed mark whose commit rejects
  doesn't end the work either: `abortAfterFailedClose` stops the compactions of the conversations whose mark landed and
  aborts every conversation (the lead's own one unawaited on its own tool path), logging each failure. Either way a team
  member's call still fails `internal`. The marks after a rejected commit aren't retried; rule 4 sets them (ADR-001
  decision 4). Passing the front desk's id to it throws `FrontDeskNotJobError`.
- **Job store.** The job record (jobs, counters, worklog, history, Related links) lives in `intern_` tables in the
  same file, kept by `src/jobs/job_store.ts` (S-004 REQ-001). The file has one connection: `openHarnessHost` opens it
  owner-only and gives the same handle to `SqliteStorage.open` and, through `hostDatabase(host)`, to the job store, so
  both wait in one transaction queue (`src/host/harness_host.ts`, `openOwnerOnlyDatabase`, `openStorageOnHostDatabase`
  and `narrowToHostDatabase`). The job store never reads pi-durable's tables, and the handle it gets can't close the
  file. Its schema version lives in the `intern_schema` table, not in the file's `user_version`.
- **Schema ownership and versions** (ADR-017 decision 3). The core's tables (`intern_jobs`, counters, worklog,
  history, Related links, keys, changes, answer files) migrate through `JOB_MIGRATIONS` in `src/jobs/job_store.ts`,
  whose count is `JOB_SCHEMA_VERSION`, kept in `intern_schema`. A component that owns tables declares `schema: {
  version, migrations }` on its `ComponentDefinition`, and its version is its row in `intern_component_schema
  (component, version)`. Email's `intern_mail_*` tables are Email's (`src/mail/mail_schema.ts`), and the skipped
  fires are Schedules' `intern_schedules_skips` (`src/schedules/schedules_schema.ts`). Reminders are Reminders'
  `intern_reminders_entries` (`src/reminders/reminders_schema.ts`). Core migration 9 creates
  `intern_component_schema`, so a release from before the decision, which reads only `intern_schema`, refuses every
  file written after it.
  - **History stays replayable.** Core migrations 3 and 6 created `intern_schedule_skips` and the mail tables until
    the move, and create them no more; no later core migration reads them. Each component's migration 1 adopts the
    table an older file holds or creates it: Email's runs `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT
    EXISTS` with the shapes of migration 6, which SQLite records as the same `CREATE TABLE` text, and Schedules' runs
    `CREATE TABLE IF NOT EXISTS intern_schedule_skips` with the shape of migration 3, then `ALTER TABLE ... RENAME TO
    intern_schedules_skips`, which keeps the rows. So a new file, a file from before the tables existed (version 2 or
    5) and a file at version 8 end with the same tables; `test/service/component_schema.test.ts` compares a new file
    with an upgraded version 8 file, and `test/service/upgrade_from_baseline.test.ts` starts the daemon, wired as
    `bob serve`, on a version 8 file built from `test/support/baseline_job_schema.ts`, a frozen copy of release
    0.19.1's migrations.
  - **What runs when.** At step 4, before pi-durable opens the file, `beforeStorageOpen` calls
    `checkJobSchemaVersion(db, components)`: the core's version and the version of each component the daemon was
    given. A newer one throws `JobSchemaTooNewError`, naming the component when it is one, which stops startup with
    the file unchanged and makes `isUnreadableDatabase` in `src/daemon/daemon.ts` report an unreadable database
    (S-010, ADR-013 decision 6). After the host opens, `migrateJobStore(db, components)` runs in one transaction:
    it checks every version again, runs the missing core migrations, then each component's in the components' order,
    each with its version row, so the skips' rename commits with its bookkeeping. Nothing uses the tables before.
  - **A component the release doesn't have.** Its tables and version row are no part of the release's job schema:
    neither check nor migration reads them, so a release that drops a component still opens its own older files.
  - **The import step** (`src/host/database_import.ts`) refuses a newer core or component version in the same way,
    reading `intern_component_schema` with `readComponentSchemaVersions`. It runs without the daemon, so `bob import`
    passes it `COMPONENT_SCHEMAS` from `src/cli/component_schemas.ts`, the release's components with tables;
    `test/unit/component_schemas.test.ts` keeps that list equal to the mail, schedules and reminders components'
    definitions.
  - **S-010's upgrade, switch-back and rollback** read no version themselves: they classify the new version's startup
    report (`unreadableDatabase`, ADR-013 decision 6) and restore a database with the previous version's import step,
    so each carries the checks of the version that runs it, and `src/install/` is unchanged.
  - **Columns of `intern_jobs` stay the core's.** `mail_account`, `request_mark`, `schedule_entry` and
    `schedule_fired_at` are job fields and `jobs.list` filters of S-004. `mail_message`, the saved email a job came
    from, is written by the job's insert from `NewJob.email` and read by no code (Email finds a job's emails by
    `intern_mail_messages.job`). It stays a core column: moving it out would mean rebuilding `intern_jobs`, a risk to
    every job row for no change in behaviour. Schedules reads the schedule columns, through `jobs.read`, to merge its
    run history, and never writes them.
- **Job changes across jobs** (S-004 REQ-024, CR-003). `jobs.changes.list` reads `intern_job_changes` (`seq INTEGER
  PRIMARY KEY`, `job`, `at`, `kind`), indexed on `(at, seq)`. It is an index of the job record, not a second history:
  the store writes one row in the transaction of the change it describes, so `seq` is the order of writing. The job's
  insert writes `created`. `applyActionIn`, the only writer of a job's status, repairs included, writes `blocked` for a
  move to Blocked, `answered` for Blocked to In progress, and `completed` or `cancelled` for a move to Done. A start, an
  edit, a worklog entry, a Related link and a `repair` or `mail` entry write none. A pure `changeKindOf(old, new,
  resolution)` in `src/jobs/job_model.ts` decides the kind. The read joins `intern_jobs` for the short number and the
  current title, orders by `at DESC, seq DESC`, and pages like `jobs.list`, with the same limits and an opaque cursor
  holding `at` and `seq`. So equal times list newest written first, and a job's creation, written first, lists after
  its later changes (S-004 job change Contract). Migration 7 creates the table and fills it, inside
  `migrateJobStore`'s one transaction, from `intern_jobs.created_at` and the `status` entries of `intern_history`,
  taking `completed` or `cancelled` from the job's `resolution_kind`, in the order of `at`, then a creation before a
  history entry, then each table's `rowid`. That covers an upgrade and an import of an older file, because import
  converts nothing and startup migrates (AC-024.3). Before this version the two tables kept no shared order, so for
  equal times across two jobs the filled order is the best that can be known; every change written afterwards is
  exact. `jobs.counts` is `SELECT
  status, COUNT(*) FROM intern_jobs GROUP BY status` on `intern_jobs_by_status`, with a missing status as 0. The
  front desk has no job record, so neither read sees it (S-004 REQ-022). S-004 REQ-019's timing test adds both reads
  over its 10,000 jobs.
- **Startup steps for jobs** (`src/daemon/daemon.ts`, `startUp`). Step 4 opens the host and, before pi-durable opens the
  file, reads the job schema version, the core's and each component's, through `beforeStorageOpen`; a newer one stops
  startup and leaves the file unchanged (see Schema ownership and versions). It then calls `migrateJobStore`, builds the
  job store and binds it to the service context. Step 7 restores admission, then runs each component's `repair` hook,
  then `host.resume()` resumes work. The jobs component's hook (`src/jobs/job_repair.ts`, `repairJobs`) applies the four
  repair rules of S-004 REQ-018 to each job, writes each repair to the job's history, and then runs the turn-end check.
  The check judges each In progress job whose lead is idle and waits for nothing. It also judges such a To do job when
  its lead's newest run ended on a pi agent error and no team member stopped the lead (see Model errors and the jobs
  they block (CR-014)). These rules are the only recovery the daemon applies to jobs (ADR-001 decision 4). The hook
  lists the conversations and reads their `intern.conversation` documents once, before the rules, and finds each job's
  lead and whether any of its conversations runs, parks or awaits in that index. A Done job with nothing active costs no
  conversation read, so startup does not slow down with every job the instance has run. Rule 1 also covers a start cut
  short: starting a lead is two pi-durable commits (the seated conversation, then the first input with request id
  `lead:<jobId>`), with the `"lead-created"` write point between them. For a To do job whose lead is known, rule 1 reads
  whether that lead holds a submission with that request id (`hasSubmissionWithRequestId`), and owes the input when it
  doesn't. That read is made only for To do jobs with a known lead, so it adds nothing for a job in any other status.
  Rules 2 and 3 read the lead of each Blocked job in their own way, and the turn-end check the lead of each To do or
  In progress job. Rule 3 reads the lead's transcript newest first, back to the entry the block recorded in the job's
  internal `blockedAfterEntry`, as `readLastAnswer` in `src/host/reports.ts` does. An input entry is a `pi.user` entry,
  the steer record or an ADR-004 kind. The read decides whether the rule applies and rebuilds no job field;
  `blockedAfterEntry` isn't returned by `jobs.get` or recorded in the history. Rule 4 applies to a Done job with a
  conversation that isn't closed, or that is closed but still runs, has a running compaction or has queued input: it
  closes the job's conversations and marks them for abort (`markJobConversationsForAbort`). Submitting input turns
  scheduling on (`Conversation.submit`), which the repair must leave off until `host.resume()`. So the hook submits
  nothing: it returns the first inputs rule 1 owes, the held messages rule 3 owes a lead (the job stays Blocked until
  they are delivered, so a crash before then applies the rule again) and the reminders the turn-end check owes, plus the
  conversations rules 1 and 4 marked. The component's `afterResume` submits them in that order, waits for the
  marked conversations to end, and then resumes the jobs whose pi agent error was cleared (Model errors and the jobs
  they block (CR-014), Rerun).
- **Job operations and tools.** The catalogue carries the `jobs.*` operations: `create`, `get`, `list`, `counts`,
  `changes.list`, `answer.read`, `update`, `worklog.add`, `worklog.list`, `history.list`, `relate`, `unrelate`,
  `resume`, `complete`, `cancel` and `export`. `counts` and `changes.list` sit with the other reads in
  `src/service/job_record_operations.ts`.
  `jobs.startLead` is no longer an operation: `jobs.create` starts the lead in-process
  (`src/service/job_operations.ts`). Every role carries the `intern.jobs` extension (`src/jobs/job_tools_extension.ts`),
  with the tools `read_job` (which may name another job, read-only), `update_job`, `add_worklog`, `create_job`,
  `relate_jobs` and `read_schedule_runs` for every agent of the job, `block_job` and `complete_job` for its lead only,
  and `mark_request` and `set_category` for the lead of a job that came by email. A job's status changes only through
  the actions in `src/jobs/job_actions.ts`, and each job write is committed before the pi-durable change it goes with.
- **Job feed deltas.** The instance scope of the observation feed carries the jobs that aren't Done in its snapshot,
  then the deltas `job_created`, `job_changed`, `job_worklog_added`, `job_status_changed`, `job_related_changed` (with
  both short numbers, S-004 REQ-015) and `job_done`, published after their job store commit
  (`src/feed/instance_feed.ts`). Schedules publishes `schedule_fire_skipped` (S-007 Interfaces) after its skip's commit,
  through the component API.
- **Export and import.** `jobs.export` copies the whole database to a new owner-only file with SQLite's online backup
  on the daemon's connection, while work goes on (`src/host/database_copy.ts`, `backupDatabase`). `importDatabase` in
  `src/host/database_import.ts` places an exported file as the database of a stopped instance, under the single-owner
  lock; it converts nothing. `bob import` calls it (see Command line).
- **Front desk** (`src/desk/`, [S-001](../ai-team/specs/S-001-agent-roles-and-conversations.md) REQ-021 to REQ-025). The
  instance's one standing conversation, seated as the shipped `desk` role, with no job and no first input.
  `createDeskComponent` (`desk_component.ts`) returns a daemon component named `desk`. At startup step 6
  (`ensureWorkspaces`) it calls `ensureFrontDesk` (`front_desk.ts`), a keyed create under `FRONT_DESK_CREATION` in
  `desk_model.ts`: the key is written in the commit that creates the conversation, so a repeated start finds the
  conversation it already created (ADR-001 decision 4). `readFrontDeskId` reads it back. The component also holds the
  `desk.get` read operation, which answers the conversation id and its seat, read through `conversations.get` so the two
  never differ. `desk.get` is `not_found` when the instance has no front desk. The tools live in the opt-in extension
  `intern.desk` (`FRONT_DESK_EXTENSION_NAME`): `desk_tools_extension.ts` registers it, `desk_state_tools.ts` holds the
  read tools and `desk_steering_tools.ts` the tools that send to and stop a job's conversation. The component passes it
  as an `optInExtensions` entry, which the host installs but selects for no conversation. A conversation gets it from
  its seat: `extensionSelectionFor` in `src/host/seating.ts` adds `intern.desk` and removes `intern.coordination` and
  `intern.jobs` (`JOB_CONVERSATION_EXTENSION_NAMES`) when the origin is `front_desk`, as an `{ add, remove }` edit, so
  the other default extensions stay. Its tools that send to a job's conversation place an `intern.steer` entry with the
  front desk's agent as actor and the request id `steer:<frontDeskId>:<toolCallId>` (`desk_steering_tools.ts`; ADR-004
  decisions 2, 3 and 5). A team member's input to the front desk keeps the kind `conversations.submit` gives it, and no
  agent's input reaches it. The front desk is never a job: job operations given its id refuse it, and its job tools
  create jobs whose origin is a request that names the front desk (`frontDesk`).
- **Command line** (`src/cli/`, [S-005](../ai-team/specs/S-005-command-line.md)). `bob.ts` is the entry point: `main`
  parses the arguments with `parseCommandLine` (`command_line.ts`) against `COMMANDS` (`commands.ts`), prints help,
  usage errors and the notice for a reserved group, and otherwise runs the command and returns its exit code. The table
  lists `CommandSpec` entries (group, verb, positionals, options, `isData`, `callsService`, `run`), and the parser adds
  `--help` to each, `--json` to a data command and `--runtime-dir` to a command that calls the service. The groups are
  `jobs`, `conversations`, `roles`, `workspaces`, `models`, `schedules`, `reminders`, `mail`, `skills`,
  `instructions` and `service` (`jobs_commands.ts`, `conversations_commands.ts`, `roles_commands.ts`,
  `model_signin_commands.ts`, `schedules_commands.ts`, `reminders_commands.ts`, `mail_commands.ts`,
  `mail_setup_commands.ts`, `skills_commands.ts`, `instructions_commands.ts`, `install_commands.ts`), and the top-level
  commands are `serve`, `status`, `usage`, `export`, `import`, `follow`, `chat`, `upgrade`, `rollback` and `uninstall`
  (`instance_commands.ts`, `follow_commands.ts`, `chat_command.ts`, `chat_terminal.ts`, `install_commands.ts`). Text
  output is built in `job_text.ts`, `conversation_text.ts`, `reminder_text.ts` and `feed_text.ts`. Data an agent or a
  team member wrote goes through `terminal_text.ts` first (`flat`, `block` and `continued`), which removes control
  sequences and line breaks that would forge a line, and `writeLine` and `writeError` strip any that remain. `output.ts`
  writes data to standard output, errors to standard error and `--json` answers as one line. `chat_screen.ts` writes the
  front desk's answers on a terminal as they stream: a line of the answer that has ended goes above the prompt once, in
  one piece with no line feed inside it, so the terminal wraps it and a copy of it is one line. The line still arriving
  is a single transient row between them and the prompt, its last part that fits the width (`lastRow` in
  `text_rows.ts`), written again as it grows; it holds no line feed and never reaches the scrollback, so a very long
  line appears whole only when it ends. The line editor owns the prompt and the typed line, and the screen only asks it
  to draw them again (`prompt(true)`), so its history and cursor stay as they were. A data command ends with exit 0 when
  the reader of its output closes it (`bob.ts`). Every command except `serve`, `import` and the installation commands is
  a thin client: `withClient` (`connection.ts`) resolves the socket from `--runtime-dir`, `BOB_RUNTIME_DIR` or the
  default runtime directory, calls the operations through the client library over `bob.sock`, and maps a refusal to exit
  1 and an unreachable daemon to exit 3. The command table imports no daemon module except the path layout named below.
  `serve` and `import` load their code with a dynamic `import()` inside `run` (`serve.ts`; `host/database_import.ts` and
  `daemon/state_layout.ts`), so a command that only calls the service never loads the daemon. The one daemon file such a
  command loads is `daemon/state_layout.ts`, which `connection.ts` imports to resolve the runtime directory and which
  imports only Node modules. The following commands (`bob follow`, `bob jobs follow` and `bob chat`) read the feed
  through `followFeed` and `createEntryTracker` in `feed_follower.ts`: it subscribes, passes each snapshot and delta to
  the command, subscribes again when the feed ends `lagging` or the daemon is unreachable or `unavailable`, and pages
  `conversations.entries` forward from the cursor it kept, so a restart or a lag costs no entry. The command line keeps
  no file, cache or history of its own (S-005 REQ-016), apart from the installation commands (`install_commands.ts`),
  which load `src/install/` inside `run` and are described under Installation and service setup.
- **Failure.** A storage error closes the harness; the daemon exits non-zero rather than reopening the database
  (S-002, ADR-001). A failed job store write is one too: `createJobStore` reports it through `onWriteFailure`, and the
  daemon logs it and runs the same shutdown (S-004 REQ-020).

## Agents and conversations

This is how S-001's behaviour is built: where jobs start, how roles seat agents in conversations, and what reads them.
A requirement number with no spec named in this section is S-001's.

```
 job sources                        conversations (one database)                 roles (catalog)
┌──────────────────┐   new job   ┌────────────────────────────────────┐  seat   ┌──────────────────┐
│ request (CLI,    ├────────────►│ job A: lead conversation [bob]     │◄────────┤ bob  (default    │
│ web, email)      │             │   ├─ invokes #m      [role: docs]  │         │  lead), desk,    │
├──────────────────┤             │   │    └─ invokes …  [role: any]   │         │  triage, team    │
│ schedule fire,   │──new job───►│   ├─ steerable or parked           │         │  roles           │
│ run on demand,   │             │   └─ handoff / reset: same conv,   │         │ each: instr.,    │
│ mail triage      │             │      next agent, context mode      │         │  tools, skills;  │
├──────────────────┤             │ job B: lead conversation [triage]  │         │  default model,  │
│ follow-up job    │──new job───►│ front desk [desk], no job          │         │  thinking,       │
│ (from an agent)  │             │ reports return as new input        │         │  workspace*      │
└──────────────────┘             └──────┬───────────────▲─────────────┘         └──────────────────┘
                                        │ role-attributed│ seat change, reset,   * team-set; a seat
                                        ▼ transcript     │ steer, invocation       may override them
                                 ┌──────────────┐  ┌─────┴───────────────┐      (registered workspaces)
                                 │ monitoring   │  │ agent coordination  │
                                 │ (list, jobs, │  │ (handoff, invoke,   │
                                 │ invocations, │  │  steer, report)     │
                                 │ live)        │  │ + caps, worker thr. │
                                 └──────────────┘  └─────────────────────┘
```

| Component | Responsibility | Notes |
|---|---|---|
| Role catalog | Holds the shipped roles (`bob`, `desk`, `triage`), the team's own roles, their tools, default skill names and defaults, and the registered workspaces, each checked when it is registered | Changed by team members through settings operations (REQ-003, REQ-018). A role's instructions are its instruction file in the internal folder, not a catalog value (S-008 REQ-007). Consumes the-intern's settings, its shipped tools and pi agent's default model and thinking level |
| Seating | Seats an agent of a role in a conversation, with optional model, thinking level and workspace overrides, so that later turns use that seat, and records who seated it | The only path that changes a conversation's seat. Each seat write also resets the agent's enabled set to the role's default skill names, in the same commit (S-008 REQ-006). Consumes the role catalog and the pi-durable agent of each conversation |
| Role prompt | Builds what the model sees before each model request: the common prompt, the role's instruction file, a mail account's section for the lead of its triage job, the lead's duty, the workspace's instructions (`AGENTS.md`/`CLAUDE.md`) and the listing of the agent's enabled skills | Reads every part again for each request and stays byte-stable while none of them changes (AC-005.4; S-008 REQ-007, REQ-015; ADR-009 decision 6). Built under Skills and instructions below |
| Agent coordination | Agent-callable handoff, agent invocation and steer capabilities; parking and continuing invoking conversations; the report-back clean-up step; the depth cap and the worker threads | Every role is offered the same coordination capabilities in a job's conversations, and none in the front desk (REQ-022). Consumes seating, conversation reset, compaction and fork, conversation creation, the inbox of the target conversation, and each conversation's own `intern.conversation` document (below) |
| Entry routing | Starts a job's lead conversation for each job source with the role it names (`bob` when it names none) and records its origin; at startup, makes sure the front desk exists and records its conversation id (REQ-021); serves team members' requests to reset conversations | Holds no channel knowledge beyond choosing the role and recording the origin. Called by the Jobs component when a job is created, and by startup for the front desk |
| Front-desk tools | The tools offered only in the front desk: the job tools that name a job, the state reads, the steering of a job's conversations, the schedule tools, the reminder tools with the current date and the mail settings tools (REQ-022) | Calls the job operations (S-004), the `schedules.*` operations (S-007), the `mail.*` operations (S-009) and the same paths as `conversations.submit` and `conversations.abort`, recording the jobs and the input it passes on as from the front desk (REQ-023) |
| Monitoring | Lists conversations with their job, lead flag, front-desk mark, seats, origins, status, invocation links and live transcripts | Read-only. Abort, reset and steer go through other components |

**The conversation's own document.** Each conversation's `intern.conversation` document holds the conversation's parked
state, the messages held for it while it is parked, the invoked conversations whose reports it awaits, its abort mark,
which records that its invoker is owed an "aborted" report (REQ-019), its stop mark, which records that a team member's
abort stopped a job's lead (S-004 REQ-008), its closed mark (REQ-026), its agent's enabled set (S-008 REQ-006) and
its waiting fact, which records work waiting for a model (REQ-027, ADR-014). They are facts
the-intern owns, written in the commit that changes them, and the only recovery from them is redelivery (ADR-001
decision 4). An abort's facts are written in one commit just before pi-durable's abort; when a job's abort closes the
conversation, the closed mark and the removal of its queued items are written in that same commit. The document is
internal to the daemon, not an external contract.

- **A role is configuration, not a process.** Seating an agent changes stored per-conversation configuration only.
  No process or connection is tied to a role or to an agent.

## Daemon internals

This is how S-002's behaviour is built: the components inside the daemon process and the rule that keeps its recovery
small.

```
 clients (S-003 listeners)        job sources                agents (tools)
 bob CLI (local socket) ·         schedules,                  coordination tools (S-001)
 web interface (network)          email                             │
        │ read / control ops            │ control ops               │ control ops
        ▼                               ▼                           ▼
 ┌──────────────────────────────────────────────────────────────────────────────┐
 │ daemon process                                                               │
 │  ┌────────────────────────────────────────────────────┐   ┌───────────────┐ │
 │  │ service layer (operations, read | control, caller)  │──►│ observation   │─┼──► subscribers
 │  └──────────────┬─────────────────────────────────────┘   │ feed          │ │    (snapshot,
 │                 │                                          └───────▲───────┘ │     then deltas)
 │  ┌──────────────▼─────────┐  ┌──────────────────┐                  │         │
 │  │ admission              │─►│ harness host     │──────────────────┘         │
 │  │ (worker threads, FIFO) │  │ (pi-durable,     │──► model runtime ──► pi agent login,
 │  └────────────────────────┘  │  extensions,     │    (fake model in tests)   settings, models
 │                              │  execution env)  │                            │
 │  lifecycle · configuration · └────────┬─────────┘                            │
 │  state layout                         ▼                                      │
 └───────────────────────────────── database (one SQLite file, state dir) ──────┘
                 ▲ start, restart on error exit
   supervisor (systemd / launchd, at machine startup)
```

| Component | Responsibility | Notes |
|---|---|---|
| Lifecycle | Startup sequence, single-owner lock, readiness, signals, shutdown, exit on a storage failure | Runs in the foreground; the supervisor handles daemonizing and restarts. Offers start and stop hooks so other components (listeners, scheduler, mail intake, reminders) start after work resumes, just before the daemon reports ready, and stop before the harness closes |
| Configuration | Produces one validated configuration from built-in defaults, the configuration file, command-line flags and the environment; refuses to start when it is invalid; persists settings changed through service operations | The file is read at startup and written only by settings operations |
| State layout | Resolves the instance's directories, creates them owner-only when they are missing, and refuses unsafe existing ones | Gives the paths of the database, the runtime directory (for S-003's socket), the data directory (for S-001's per-role default workspaces) and the configuration file |
| Model runtime | Resolves models and thinking levels through the pi agent login and model registry; validates model and thinking-level choices for the seat operations; maps pi agent settings into the harness explicitly; reads the folder again once every reading period (10 seconds) and opens a new pi `ModelRuntime` when it changed; reports whether a default model exists; closes model connections on shutdown | Writes the instance's own pi agent folder through the sign-in to model providers, and an external one only through the token refreshes of its logins (ADR-018; see Sign in to pi through The Intern (CR-010)). The fake model replaces it in tests |
| Harness host | Opens the database, installs the-intern's extensions, applies settings, builds the execution environment for each tool call from the seat's workspace, then resumes | The only user of pi-durable outside the-intern's extensions; exposes the narrow host interface the service layer, admission and observation feed use |
| Admission | Counts worker threads, grants one to each ready agent run, holds the rest in arrival order, and keeps that order across restarts | Implements S-001 REQ-010. pi-durable has no concurrency cap of its own, so admission gates when runs start, including runs that resume after a restart. State kept in the daemon's admission document |
| Service layer | The catalogue of read and control operations, their validation and their error outcomes | Called by listeners, job sources and agent tools alike |
| Observation feed | Publishes snapshots and deltas for the instance and for each conversation, never a replay; drops a subscriber that falls too far behind | The source for the command line's and the web interface's live views and for monitoring |
| Status | Reports whether the daemon is starting, ready or stopping, its versions, start time, instance paths, worker threads in use and waiting, the default model (`defaultModel`, or `null`; CR-006), `noDefaultModel` while pi agent names no default model, and the pi agent errors (`modelErrors`; CR-014), with the fields the components add (see The component API) | A read operation and an instance-scope feed entry. The versions that last opened the database are kept in a daemon document, `intern.versions`, in that database, so a copy of the database carries them (S-002 REQ-020) |

- **Start values for tests.** Five durations are values the daemon is started with: the reading period of the pi
  agent folder (S-001 REQ-027), the stop bound (S-002 REQ-005), the mail clients' connection timeout (S-009
  AC-005.1), the idle limit of a sign-in (S-002 REQ-023) and the bound of a check's request (S-002 REQ-024).
  `DEFAULT_TIMINGS` in `src/daemon/constants.ts` holds them, and `bob serve` always uses it.
  `DaemonOptions.timings` replaces some of them, and `CoreApi.timings` carries the values in effect to the
  components; no flag, environment variable or configuration key reaches them. A test starts the daemon with shorter
  ones, through `timings` of `startDaemon`, the mail rig or the schedule rig, so it waits for the outcome, not a
  length of time. `DaemonOptions.startStopBound` replaces the stop bound's timer, so a test reads the order of the
  bound passing and the exit (AC-005.3).
- **Durability belongs to the runtime.** Recovery, exactly-once admission of input, queued input and checkpoints come
  from pi-durable. The daemon adds no retry loops, intake tables or recovery code of its own, except five bounded
  exceptions (ADR-001 decision 4). The first: the facts the-intern owns about a conversation (held messages, awaiting
  links, parked state, the abort mark, the stop mark, the closed mark, the enabled set, the waiting fact and creation
  keys) live in its own documents, and the only recovery is redelivering the input those facts show as undelivered,
  and releasing a conversation that waited for a model (ADR-014), made safe to repeat by
  pi-durable request ids. Each daemon-owned fact is committed in the same atomic commit as the change it describes,
  except for an abort. An abort's facts are written in one commit just before pi-durable's abort, not in pi-durable's
  abort commit. The second: job writes are committed before their pi-durable change, and four startup repair rules are
  the only job recovery (S-004 REQ-018). The third: Email's intake record, job threads and outbox, with intake made
  safe to repeat, owed mail written in the job write that owes it (a pi agent error's email in the transaction that
  adds the error's row), and a send cut short by a crash never sent again (see Email). The fourth: the reminders,
  whose due emails go out through that outbox, once per due time (see Reminders (S-011)). The fifth: the model errors
  and the jobs they blocked, which resume once their lead's model has no error (see Model errors and the jobs they
  block (CR-014)).
- **Report delivery.** Report delivery hears the commits that set an abort mark through `watchConversationMeta` in
  `src/host/host_observation.ts` and handles them in its one serial queue, like the end of a run; the abort itself never
  calls delivery.

### The component API

A component outside the core, Email, Schedules or Reminders today, reaches the core only through `src/core/api/`
(ADR-017 decision 1). `component.ts` holds `ComponentDefinition`, its hooks at their S-002 REQ-002 steps, and
`CoreApi`, the one object every component's hooks and operations get:

| Group | Methods |
|---|---|
| `jobs` | `create` (as `jobs.create`), `leadConversation`, the job record reads `getJob`, `jobByKey`, `listJobs`, `listHistory`, `readAnswerFile`, the idempotent `resultOnce`, a component's own `transaction` and `read`, and the hooks `onStatusChange` and `onRead` (see Job hooks) |
| `conversations` | `steer` (as `conversations.steer`), `read` (the job, whether it is the lead, the seat's role and tool names), `latestWayIn` (the way in of the latest team member input) |
| `roles` | `exists`, `seatFor`, `addReferenceSource` |
| `workspaces` | `isRegistered`, `defaultsOf` (a role's default workspaces), `addReferenceSource` |
| `modelErrors` | The hook `onStarted` (see Model errors and the jobs they block (CR-014)) |
| `accounts` | The accounts layer (ADR-010) |
| `config` | The configuration store: `current`, `change`, `update`, `onChange` |
| `instanceFeed` | `publish`, a component's delta in the feed's one sequence |
| `phase`, `dirs`, `timings`, `logger` | The daemon's phase, its directories, the durations it was started with, its logger |

The core's own operations and components get the service context, which is the `CoreApi` with the core's parts
besides (the host, the job store, admission, the feeds). So the catalogue holds one context type, and a component's
operation, typed with `CoreApi`, runs on the same object a core operation gets. `runDaemon` builds the object: the
service context's fields, then the groups `createCoreApi` in `src/daemon/core_api.ts` adds. Those methods read the
context when called, so they work once step 4 has opened the host and the job store, and they reach the role catalog
and `createJob` through the agents and jobs components `serve.ts` hands to `runDaemon` as `agents` and `jobs`.

A component publishes its state without the core naming it (S-002 Interfaces). Its `status()` returns its fields of
`daemon.status`, which the status operation adds after `workerThreads` at each call, in every phase; a field named
like one of the daemon's own is dropped. Its changes go to `instanceFeed.publish`, and its `currentDeltas()` returns
the deltas that tell a new subscriber its current state, which the snapshot lacks: the feed sends them first, then
the published ones, all in its one sequence. A component declares its delta types by augmenting the interface
`ComponentDeltas` of `component.ts` from its own module, as `src/mail/mail_status.ts` does for
`mail_account_status`, so the feed's `InstanceDelta` names each one with its fields and a reader narrows on its
`type`.

`runDaemon` reads a component's sections and operations from its definition, after the sections and operations it is
given apart. `serve.ts` gives it apart only the core components' own: the agents component's sections, and the agents,
jobs and desk components' operations, which their tests also pass apart. The network listener's component brings its
section, and a section given twice is read once, so the file's sections keep their order: the agents component's,
then the components' in their order.

The rest of `src/core/api/` re-exports what components build with: `tool.ts` (the `InternTool` type), `config.ts` (the
section type, `defineConfigSection` and the configuration errors), `operations.ts` (`defineOperation`, the caller,
`ServiceError` and the input checks), `jobs.ts` (job, seat and steer types, the job hook types, `MailHistoryEntry`,
the core's refusals and `DEFAULT_LEAD_ROLE`), `daemon.ts` (the logger type, the directories, the durations and their
defaults), `accounts.ts` (the accounts layer's types and `CredentialFailure`) and `time.ts` (the cron reading, the
next due time and the local time text).

#### Job hooks

A component pairs its own writes with a job's status change through the job hooks of `src/jobs/job_hooks.ts`, which
the job store runs and the component API offers as `jobs.onStatusChange` and `jobs.onRead` (ADR-017 decision 2). The
core passes the change and runs what the hooks return; it names no component.

- **Asked before the write.** `JobStore.applyAction` reads the job, then asks each status-change hook, in the order of
  registration, with the action, the job as read, the author and the change's text: a block's question as the person
  asked reads it (the block tool's `mailText`, which `blockJob` passes as `questionText`) or a complete's answer. A
  hook returns undefined, or the work the change brings. A hook that throws `JobChangeRefusedError` refuses the
  change: nothing is written and the call fails with that error, which the job tools turn into an error result. A
  refusal, or any other throw of the ask, happens before the transaction, so it is no failed job store write.
- **Written in the transaction.** Each work's `write` runs in the status write's transaction, after the status,
  Blocked reason and `blockedAfterEntry` are written and before the change row and the resolution, with a
  `JobTransaction` and the job as that transaction read it before the change. A throw rolls back the whole write and
  is a failed job store write (S-004 REQ-020), as a refusal of the rest of the write rolls the hook's write back.
- **Called after the commit.** Once the transaction has committed and the store has reported its changes, each work's
  `committed` runs; one that throws is reported like a throwing listener, and the write stays committed.
- **Read.** `jobs.get` adds to the job the fields each read hook returns, in the order of registration, after the
  worklog and history.

A `JobTransaction` is a component's SQL on the one connection (`run`, `get`, `all`) and the `mail` history entry of
S-004 Interfaces, `addMailHistory`, which the job history owns. `jobs.transaction(work)` runs `work` in one job store
transaction, where any throw but a refusal or an unknown job is a failed job store write, and `jobs.read(work)` runs
it on the connection outside a write. A job created in-process may carry `writeOnCreate`, which runs in the insert's
transaction when the job is new and not for a repeat of its key; Email starts a job's thread with it.

#### Adding a component

A new component, such as a document registry or a calendar, is built this way (ADR-017):

- **A folder** under `src/`, holding a `ComponentDefinition` from a `create<Name>Component` function, as
  `src/schedules/schedules_component.ts` does. Every import of the core goes through `src/core/api/`.
- **Configuration.** Its sections, made with `defineConfigSection`, in `sections`; it reads and changes them through
  `CoreApi.config`.
- **Tables.** Named `intern_<component>_*`, created and changed by its own migrations, declared as `schema` (see Schema
  ownership and versions in Runtime shape). A new component's migration 1 creates its tables.
- **Tools.** `InternTool` values in `tools`, installed as the extension `intern.<name>`.
- **Operations.** Built with `defineOperation` and typed with `CoreApi`, in `operations`.
- **Status and feed.** `status()` for its fields of `daemon.status`, its deltas declared on `ComponentDeltas` and
  published with `instanceFeed.publish`, and `currentDeltas()` for a new subscriber.
- **Job hooks.** `jobs.onStatusChange` and `jobs.onRead` when it pairs a write with a job change, which amends ADR-001
  decision 4 first.
- **Wiring.** One line in `src/cli/serve.ts` creates it and places it in `components`, with the interfaces of the other
  components it needs as options (ADR-017 decision 5). A component that owns tables also gets a line in
  `COMPONENT_SCHEMAS`, `src/cli/component_schemas.ts`, for the import step.
- **The boundary check.** Its folder joins `COMPONENT_FOLDERS` in `test/unit/component_boundaries.test.ts` (see Module
  rule).

`CoreApi` grows only when a component needs something it lacks (ADR-017 decision 1).

## Web interface

This is how S-006's behaviour is built. A requirement number with no spec named in this section is S-006's. Technology
choices and their reasons are in
[ADR-006](../ai-team/decisions/ADR-006-web-pages-are-typescript-modules-with-no-build-step.md) and
[tech_stack.md](tech_stack.md), and the feed connections in
[ADR-007](../ai-team/decisions/ADR-007-one-shared-worker-holds-a-browser-s-feed-connections.md).

```
 browser profile
 ┌─ tab ────────────────────┐      ┌─ shared worker (feed_worker.ts) ─┐
 │ page (Preact, hash route)│◄────►│ instance feed: 1 stream          │──┐
 │ pure models, drafts      │ port │ conversations: 1 stream (union)  │──┤
 └───────────┬──────────────┘      │ daemon.status every 10 s         │──┤
 ┌─ tab ─────┼──────────────┐      └──────────────────────────────────┘  │ at most 2 streams
 │ page      │              │◄──── the same port protocol                │
 └───────────┤ calls        │                                            │
             │              └─ hidden iframe: GET /export                │
             ▼                                                           ▼
       network listener: /operations/<name>, /feed, /export, /jobs/<job>/answer/<n>, /ui/ (static_files.ts)
```

### Served files

`src/listeners/static_files.ts` serves `web/ui/` and the five table addresses of ADR-006 decision 4. It adds the content
types `.ts` and `.mjs` (`text/javascript; charset=utf-8`), `.woff2` (`font/woff2`), `.ico` (`image/x-icon`) and `.txt`
(`text/plain; charset=utf-8`). Each answer carries `cache-control: no-cache` and a content hash as `ETag`, and a
matching `If-None-Match` gets `304`. A `.ts` file's stripped text is kept in memory by path, modification time and size.
A file that can't be stripped answers `500 internal`; a unit test strips every shipped `.ts` file, so a release can't
hold one.

| Files | Where |
|---|---|
| Page shell and import map | `web/ui/index.html`, `web/ui/app.ts` |
| Pages and components | `web/ui/pages/`, `web/ui/components/` |
| Pure models | `web/ui/model/` |
| Feed worker, its logic, the tab's side | `web/ui/feed_worker.ts`, `web/ui/feed_hub.ts`, `web/ui/feed_connection.ts` |
| Component styles | `web/ui/style/` |
| The theme: colours, fonts with `OFL.txt`, logo (the brand's Blanco variant), favicon (its Secundario variant), business name | `web/ui/theme/` |
| Lucide's licence, next to the icon module | `web/ui/components/icons.ts`, `web/ui/components/ICONS_LICENSE.txt` |
| Brand manual and the other logo variants, for the style review (AC-016.1) | `docs/development/brand/` |

The fonts are the `woff2` files of `@fontsource/bruno-ace` 5.3.0 and `@fontsource-variable/josefin-sans` 5.3.0: the
`latin` and `latin-ext` subsets, with `unicode-range`, copied once and committed. They aren't npm dependencies, because
a font file changes only by a deliberate copy. `corporate_image/` holds no font files, only the manual's link to Google
Fonts, and The Round Table's `favicon.ico` is the Next.js default. Neither is copied. The page links `favicon.svg`,
which every target browser shows.

### The theme folder (CR-015)

`web/ui/theme/` holds everything that gives the pages a business's appearance (REQ-016). A business replaces files
there, in its own copy of the source. The shipped theme is Aurora Firmware's.

| File | What it holds | Who reads it |
|---|---|---|
| `theme.css` | The `@font-face` rules and every custom property for colours, fonts, corner radii, shadows and the focus ring | `index.html` links it before the style sheets |
| `theme.ts` | `theme.businessName`, the logo's text alternative, and `theme.logo`, the logo's address relative to `/ui/` | `web/ui/components/shell.ts` |
| `logo.svg` | The sidebar's logo, drawn on `--color-dark` | The address in `theme.ts` |
| `favicon.svg` | The browser tab's icon | `index.html`, at this fixed name |
| `fonts/` | The `woff2` files and their licence | The `@font-face` rules |

**Seam.** The custom properties, `theme.ts` and the address of `favicon.svg` are the whole interface between a theme
and the pages. The reason is volatility: each business that adopts The Intern changes what is behind it. The pages and
the style sheets may depend on the names, never on a value.

- **Names.** REQ-016's table gives the 15 brand colours their properties. The tints and shades derived from them are
  named the same way, by use (`--color-danger-tint`, `--color-success-dark`, `--color-column`), and are plain values
  that a theme picks again when it changes the colour they come from. `theme.css` says what each one is for.
- **Fonts.** `--font-display` and `--font-body` are the brand's two families. `--font-mono`, for verbatim text, is the
  system's monospace font and loads no file.
- **Radii.** `--radius-card`, `--radius-control` and `--radius-small` (4 px, on inline code, small labels and
  placeholder bars). A pill (`999px`) and a circle (`50%`) are shapes of a component, not the theme's, and stay in the
  style sheets.
- **What a style sheet may still write.** `transparent`, `currentcolor` and `inherit`, and a `color-mix()` whose
  colours are theme properties, as the Status page's lamp uses. It may set a property of its own, such as `--lamp`,
  from theme properties.
- **The logo.** The `<img>` has a fixed box of 96 by 96 CSS pixels and `object-fit: contain`. An SVG logo needs a
  `viewBox`, or a width and a height, because without them it has no proportions to keep.
- **What isn't the theme's.** The provider logos in `web/ui/assets/providers/` belong to their owners, and Lucide's
  icons take the colour of the text around them.

**Deferred: a theme outside the source tree,** for example in the configuration directory. It is decided when a
business needs its appearance on an instance that runs a release it didn't build. Every theme file has its address
under `/ui/theme/`, so `static_files.ts` could then serve that one prefix from another folder with no change to a page.

| Criterion | Method and scope |
|---|---|
| AC-016.1 (the shipped theme follows the brand) | Inspection against `docs/development/brand/` |
| AC-016.2 (the theme folder is the only place of the brand) | Unit test that reads the files of `web/ui/`: each custom property a file reads is defined in `theme.css` or set in that same file, and no style sheet outside the theme holds a colour value, a font name or an `@font-face` rule |
| AC-016.3 (the logo in the sidebar) | Browser test: the image is `theme.logo`, its text alternative is `theme.businessName`, and it is drawn 96 by 96 with `object-fit: contain` |
| No page changes with CR-015 | Demonstration, once: the computed styles of every page compared before and after |
| AC-020.1 (contrast) | The browser test it has, which measures the theme that is in the folder |

**Tests read the theme, not Aurora Firmware's values.** A browser test that checks which colour or font a part of a
page has compares it with the theme's custom property, resolved in the page, or with `theme.ts`. So `npm test` passes
for any theme that keeps the contrast rules below, which a business needs because the release workflow runs it. AC-016.1
covers the shipped values.

### Style

The style sheets in `web/ui/style/` take every colour, font, card or control radius and shadow from the theme. The
measures follow The Round Table: a corner radius of 8 px on cards and 6 px on controls, a 1 px border and a small
shadow on cards, a 2 px left border in the accent colour on the active sidebar link, and a 2 px focus ring in the
accent colour with a 2 px offset.

REQ-020's 4.5:1 limits what each colour may do. A theme must reach it for each pair below, which the pages draw. The
contrast is the shipped theme's:

| Use | Text | Background | Contrast |
|---|---|---|---|
| Primary button, and its hover | `--color-dark` | `--color-accent`, `--color-accent-light` | 8.53, 11.39 |
| Destructive button, and its hover | `--color-dark` | `--color-danger`, `--color-danger-light` | 4.65, 6.50 |
| Status badge | `--color-dark` | `--color-success`, `--color-info`, `--color-neutral` | 8.54, 5.29, 7.66 |
| Sidebar, and its hover | `--color-light` | `--color-dark`, `--color-dark-light` | 19.46, 17.68 |
| Active sidebar link, and its hover | `--color-accent` | `--color-dark`, `--color-dark-light` | 8.53, 7.75 |
| Secondary text on cards and content | `--color-text-muted` | `--color-light`, `--color-background` | 4.94, 4.54 |
| Secondary text on tints | `--color-text-secondary` | `--color-column`, `--color-danger-tint`, `--color-success-tint` | 5.20, 5.58, 5.68 |
| Stop button, and its hover | `--color-danger-dark` | `--color-light`, `--color-danger-tint` | 6.45, 5.91 |
| A completed job in the overview | `--color-success-dark` | `--color-light` | 5.02 |
| Label of a Done or cancelled job's resolution | `--color-light` | `--color-success-dark`, `--color-text-secondary` | 5.02, 6.08 |

`--color-dark` also has to be readable on every light surface and tint, where the shipped theme reaches 15 or more. The
first and fifth rows mean that the accent has to be light enough to stand out from the dark colour: a business whose
brand colour is itself dark, such as a navy, uses it as `--color-dark` and picks a lighter accent.

The danger, accent, success, info and neutral colours are never text colours on a light surface: in the shipped theme
they measure 4.18, 2.28, 2.28, 3.68 and 2.54 on `--color-light`. `--color-light` on `--color-danger` measures 4.18, so
a destructive button's text is `--color-dark`, as a primary button's is. An error shows as `--color-dark` text on
`--color-accent-subtle`, with a left border in `--color-danger` and an icon. A Blocked card has a border in
`--color-danger`, its reason in `--color-dark` text and a `Blocked` badge, so it stands out by more than its column
(REQ-002).

### Pages and data

Each page reads through `createClient(browserTransport(location.origin))` and hears changes from the worker. A tab asks
the worker to follow, then reads with the operations S-006 Interfaces names, and applies the deltas that came in
meanwhile, so a read can't hide a change. The pages decide nothing about what's allowed (REQ-013): a refusal's `message`
shows next to the action, and the typed text stays.

- **Board.** `jobs.list` per status: every page of To do, In progress and Blocked, the first 50 of Done, and more of
  Done on request with the `cursor`. Job deltas move and change the cards. CSS `content-visibility: auto` keeps a column
  of hundreds cheap to draw. Each card also shows its lead's role from the instance view (ADR-007 decision 11), its
  last change, and the first line of its description cut to about 120 characters (REQ-002). The last change is
  `updatedAt` from `jobs.list`. Job deltas carry no time, so a `job_changed`, `job_status_changed`, `job_done` or
  `job_related_changed` sets it to the time the tab applied the delta, within REQ-018's 2 seconds, until the next read
  brings the stored value. `job_worklog_added` leaves it alone, because a worklog entry doesn't move `updatedAt`. The
  Board also holds the overview (below), so REQ-001's pages and addresses don't change.
- **Every page** (REQ-024). `shell.ts` shows the number of Blocked jobs, as a link to the Board, where the Blocked
  column holds them, and whether an agent is running. Both come from the instance view the shared worker keeps and
  sends to every tab (ADR-007 decision 11), so a tab opened at any time shows them at once with no read of its own, and
  the pages other specs add get them through the shell. A tab draws its page only once the first view has arrived,
  so page content never shows without the count and the marker (AC-024.2); a tab that is disconnected, or could not
  reach the feed (including a feed that brought no snapshot within ADR-007 decision 6's 10-second bound), draws at
  once, with its connection banner (`web/ui/app.ts`). The worker sends that first view as soon
  as it has a snapshot, and only the changes after it wait for the 100 ms gather (`web/ui/feed_hub.ts`).
- **Job page.** `jobs.get`, then history and worklog, then `conversations.invocations` from the lead for the tree of
  agents. Each conversation shows in its own collapsible section, under its role's name. A `conversation_created` delta
  leads to ADR-007 decision 3.
- **Status page.** It reads `daemon.status` and `usage.get` again after each instance delta, at most once a second, and
  `models.list` after a `settings_changed` delta. "The Status page and the Usage report (CR-006)" below describes it.
- **Roles and Workspaces.** The list is read again after a `settings_changed` delta.
- **Connection banner and typed text.** Connection state comes from the worker (ADR-007 decision 6), and a tab's own
  call that fails as unreachable or `unavailable` shows the banner at once with no refusal message (REQ-014). Each text
  box keeps its text in `sessionStorage`, keyed by page and box, and clears it after the call succeeds.

### Reading entries

`conversations.entries` gains an optional input `order`, `"ascending"` by default as today (S-002 AC-012.4) or
`"descending"`. pi-durable's entry scan already reads in both orders, and its cursor keeps the order. Pages read only
newest first:

- **Opening.** A conversation's or the front desk's newest 200 entries. Reaching the top of the list loads the next page
  through `next`. This is what makes a long-lived front desk open as fast as a new one.
- **Catching up.** ADR-007 decision 4 reads newest first until it reaches an entry the tab already has.
- **The seat on a descending page.** The first page takes the current seat from the `intern.conversation` document and
  walks back through the page, each `intern.seat` record giving the seat before it through its `previous`. A later page
  first reads forward from its newest entry to the next seat record, and uses that record's `previous`, or the current
  seat when there's none. The read costs what the team member has already scrolled through, not the whole transcript.

An `intern.steer` record with no `content` marks a message held for a parked conversation. The page shows it as "held
until it continues", and only the delivered entry shows the words, so they appear once (ADR-004 decision 4; AC-006.4).

Long output collapses above 20 lines or 2 KiB, with its first lines showing. The full text is put in the DOM only when
it is expanded, as one text node, which is what keeps expanding a 1 MiB result within REQ-019's 500 milliseconds.
Entries use `content-visibility: auto` too.

### The export download

The Status page starts the download by pointing a hidden, same-origin `<iframe>` at `/export`, after the confirmation.
The browser's download manager writes the file straight to disk, so the page holds nothing of it. Chrome's memory rose
by 25 MiB for a 1 GiB download this way, against 1,034 MiB for `fetch` and a `Blob`. `showSaveFilePicker` and a service
worker aren't available over plain HTTP.

- **Before the first byte.** A refusal has no `Content-Disposition`, so the frame loads it as a document and fires
  `load`. The page reads the frame's text and shows the error's `message`, in place. A text that doesn't parse, such as
  the browser's own error page, shows a general error. Measured on Chrome, Firefox, with its JSON viewer on, and Edge.
- **Success.** No `load` fires, and the browser's download list takes over. The page says the copy is being made and the
  browser will show the download, and that only a finished download is a good backup. It never says the download
  succeeded, because it can't know (REQ-012).
- **After the first byte.** The route closes the connection short of its `Content-Length`, and the browser marks the
  download failed: `canceled` in Chrome and Edge and `NS_ERROR_NET_PARTIAL_TRANSFER` in Firefox, as measured.

### The export route

ADR-001 decision 2 fixes that the route calls `jobs.export` through the catalogue into a folder of its own and adds no
operation. This adds the following.

- **The steps.** The route makes a folder with `mkdtemp` under the `exports` folder of the state directory, which it
  reads from `daemon.status`, calls `jobs.export` with the listener's caller to a new path in it, sends the file with
  the size `jobs.export` returns as its length, and removes the folder when the download ends. Refusals before the
  first byte come from the catalogue with their usual codes, `unavailable` outside the ready phase included.
- **One download at a time.** The route holds one slot in memory, taken before anything else and freed when the
  download ends, and a request that finds it taken gets `busy`. A kill loses the slot with the process, so it isn't a
  fact of ADR-001 decision 4.
- **Free space.** With the slot taken and the phase ready, the route compares the free space of the `exports` folder's
  file system (`statfs`) with the sizes of the database file and its `-wal` file (`stat`, at the paths
  `src/daemon/state_layout.ts` gives) plus the margin below, and too little gets `conflict` with no copy made. These
  reads take metadata only, so the listener still reaches the daemon's state only through the catalogue, the feed and
  the hooks. `busy` means try again soon; `conflict` means a team member has to act first.
- **Stop and leftovers.** The listener's stop hook waits for each running export to settle and its folder to go,
  within the stop bound. The network listener component removes what the `exports` folder still holds first thing in
  its start hook, which runs at S-002 REQ-002 step 8 whether or not `[network]` is set, so leftovers of a killed daemon
  go before the daemon reports ready. A failed removal is logged and stops nothing. It touches no state the daemon
  resumes from, so it isn't a recovery under ADR-001 decision 4.
- **The margin** is `EXPORT_FREE_SPACE_MARGIN_BYTES`, 256 MiB, in `src/listeners/export_route.ts`. The route refuses
  when the free space is under the database's size, plus its `-wal` file's, plus the margin. The copy itself fits in the
  first two, because `jobs.export` copies all pages in one step. The margin keeps room for what running jobs write while
  the file downloads, because the live database shares that disk and a failed write ends the daemon (ADR-001 decision
  5). The figure is an estimate: 32 worker threads at about 50 KiB/s each is 1.6 MiB/s, so 256 MiB lasts about 160
  seconds at that peak, and a 1 GiB download takes about 10 seconds on a gigabit network.
- **The file name** is `the-intern-<instance>-<YYYY-MM-DD>.sqlite`, where `<instance>` is the last folder of the state
  directory from `daemon.status`, keeping only letters, digits, `.`, `-` and `_`, and the date is the daemon's UTC date.
- **The response** is `application/vnd.sqlite3`, with `Content-Disposition: attachment`, the size from `jobs.export` as
  `Content-Length`, and the body from a read stream that respects the connection's back-pressure.
- **A stalled client.** The route leaves the listener's idle timeout on, unlike a feed stream, so a client that stops
  reading frees the slot and the copy when the timeout ends the connection.
- **Test switch.** `NetworkListenerOptions` takes a test-only `readFreeSpace` for AC-016.8, as it takes `freePort`.

### Stop mark

ADR-001 decision 4 states the rule. It's built at these points.

- **The field.** `ConversationMeta.stopped?: string` in `src/host/seating.ts` holds the entry ID.
- **Setting it.** `abortWithAwaited` in `src/host/invocation.ts` has two callers, `conversations.abort` and the front
  desk's `stop_conversation`, and both name what a team member's abort names. In the section, for the root only and
  before clearing, it decides whether a mark is due: the conversation is a lead, its job is In progress, and it's busy,
  has input queued (`hasQueuedUserInput`), is parked or awaits a report. `clearWaiting` writes the mark, the ID
  from `readNewestEntryId`, in the commit it already makes. A cascade and `closeJobConversations` never set it.
- **The job's status.** The host can't read the job store, so `setJobStatusCheck` in `src/host/job_section.ts` answers
  the job's status, with `refuseIfJobDone` built on it. The jobs component registers it
  at startup step 5, as today.
- **Whether a mark is live.** `isStopMarkLive(host, conversationId, meta)` in `src/host/conversation_control.ts` is
  `hasInputSince` on the mark's entry, the read repair rule 3 makes, with the same input entry kinds.
- **The decision.** `turnEndDecision` in `src/jobs/job_model.ts` takes `isStopped`, tested first, and blocks with the
  reason "stopped by a team member" whatever the definition of done holds. `evaluateTurnEnd` in
  `src/jobs/turn_end_rule.ts` passes it after `isLeadWaiting`, so input that reached the lead first leaves it something
  to wait for. The block is the daemon's `blockJob`, with its usual job write and then park.
- **When the rule runs.** A lead's run ending works as today. For a run of another conversation of the job ending,
  `check` in `startTurnEndRule` reads the job's lead, and goes on only when that lead's mark is live, so nothing changes
  for a job with no mark. For an abort that set a mark, `abortWithAwaited` calls a listener registered with
  `onLeadStopped(host, listener)` in `src/host/invocation.ts`, in the manner of `onInputSubmitted`, once its last abort
  has ended. The jobs component passes that to the rule's one serial queue. All three pass the `turn-ended` write point,
  so the crash tests of S-004 AC-008.6 use it. A resume of a job is a fourth cause: the lead's run may have ended while
  the job was still Blocked, so `onJobResumed` in `src/jobs/job_actions.ts` hands the job to the same queue once the
  resume is written.
- **At startup.** `evaluateTurnEnd` runs in the turn-end check as today and reads the mark itself, so there's no new
  rule. It reads the mark only for a To do or In progress job whose lead is idle and waits for nothing.

### The overview and readable activity (CR-003)

S-006 v0.11 states the information and leaves the layout to the Developer and to team-member feedback (REQ-026). This
fixes only where the data comes from and how it stays current.

- **The overview is on the Board** (REQ-025), so REQ-001 stays true. On opening, and again on each instance snapshot,
  the Board reads `jobs.counts`, the first page of `jobs.changes.list` and `schedules.list`. After a `job_created`,
  `job_status_changed` or `job_done` delta, it reads `jobs.counts` and the first page of changes again, at most once a
  second (`web/ui/model/throttle.ts`), within REQ-018's 2 seconds. Older changes come on request through the cursor.
  `schedules.list` is read again after a `settings_changed` delta for the `schedule` section, a `job_created` delta
  for an `S-` job and a `schedule_fire_skipped` delta, as the Schedules page does (`web/ui/model/schedules.ts`), and
  when the soonest due time shown has passed. The entries are shown soonest first, with more on request from the same
  read.
  The Front desk shows the same next fires (REQ-008, CR-007) through the same model and the same reads; the rest of
  the overview stays on the Board.
- **Times a person reads** (REQ-005, REQ-002, REQ-025). One module, `web/ui/model/time_text.ts`, formats every time a
  page shows with the browser's own `Intl.DateTimeFormat` in its local time zone: the time alone for today, the date
  and time otherwise, with the year only when it isn't the current one. No ISO string reaches the page text. Browser
  tests set the time zone through Playwright's `timezoneId`.
- **Tool calls** (REQ-005). Each tool call's heading shows its name and, once its result has arrived, "succeeded" or
  "failed" from the result entry's error flag, with the arguments and the result collapsed under it as REQ-005 and
  REQ-019 already collapse long output.
- **Complete and Cancel** (REQ-004). Both use the native `<dialog>` confirmation that Stop uses. The page checks
  nothing before sending: on confirm it calls `jobs.complete` or `jobs.cancel` and shows any refusal next to the
  action (REQ-013).
- **Tests read information, not layout** (REQ-026). The new browser tests find what they check by its text or
  accessible name (Playwright's `getByText` and `getByRole`), never by a CSS path that encodes where it sits.
  `test/web/job_actions.test.ts` and `test/web/accessibility.test.ts`, which press Complete and Cancel, add the
  confirmation step.

### Usability review (CR-003)

S-006 REQ-026's usability review is a development tool for the team's coding agents, kept in the repository and never
shipped.

- **The skill.** `.agents/skills/usability-review/SKILL.md`, with `checklist.md` beside it: Nielsen's ten
  usability heuristics, "can I tell what needs me and what is going on", and REQ-004's "the job's state can be read
  without the controls in the way". It is not under `src/shipped/skills/`, which every instance's internal folder
  copies for the product's own agents (ADR-009 decision 1). It is under `.agents/skills/`, where a coding agent looks
  for a project's skills; `.gitignore` tracks only the project's own skills there. It is not under `.claude/`, which
  `.gitignore` ignores whole.
- **How agents find it.** The mise task `setup:dev-skills` links each skill of `.agents/skills/` into `.claude/skills/`
  (`.claude/skills/usability-review` to `../../.agents/skills/usability-review`), so Claude Code lists it as a project
  skill. Since ai-team 2.0.0 the plugin ships its own skills and writes nothing under `.claude/`, so nothing touches the
  link. The README's "Development environment" tells a developer to run the task. The root `AGENTS.md` names the skill's
  path and says to run it before each team session, for an agent without the link. `docs/development/README.md` indexes
  it, and `docs/AGENTS.md` adds a row for `.agents/skills/` and one for `development/usability/`.
- **Its code.** `test/usability/`, TypeScript that is type-checked and linted with the tests and left out of
  `npm test`, run by `npm run usability:review`. It starts a daemon child on the fake model with `[network]` on a free
  port (`test/support/daemon_process.ts`, `test/support/fake_model.ts`), with its instance under
  `.tmp/usability/<run>/`. It seeds jobs in every status, a Blocked job, a run held in progress and two schedule
  entries, then walks S-006's journeys in Chrome (`test/support/browser.ts`), saving one screenshot per step as
  `.tmp/usability/<run>/NN-<step>.png`. The agent running the skill judges each step against the checklist.
- **Records.** Each review run gets `docs/development/usability/reviews/<YYYY-MM-DD>-<n>.md`, and each team session
  gets `docs/development/usability/sessions/<YYYY-MM-DD>.md`. A record lists the steps walked and every finding with
  its journey step, its checklist item, the screenshot's file name (reviews only), its state (open, fixed by a task or
  bug named by ID, or accepted) and, at the end, the product owner's closing with its date. Screenshots stay in the
  git-ignored `.tmp/usability/` (REQ-026).

### Browser tests

`test/web/` runs real pages against a real daemon child (`test/support/daemon_process.ts`) on the fake model, with a
hermetic instance and `[network]` on a free port. Decision logic in `web/ui/model/` and `web/ui/feed_hub.ts` is tested
in `test/unit/`. `test/support/browser.ts` launches a browser. It opens pages at `http://intern.test:<port>/ui/`, the
name mapped to the daemon's loopback address, so the pages run outside a secure context as on a team's network. ADR-007
decision 10 covers the proxy for what a worker does. Tool choices are in [tech_stack.md](tech_stack.md).

Chrome and Firefox are the required browsers; Edge is good to have (S-006 REQ-021).

| Runs in | Tests |
|---|---|
| Chrome | Every browser test |
| Firefox as well | 25 tests, in ten groups: the page shell (`shell.test.ts`, 5), the connection banner (`connection_banner.test.ts`, 5), moving between pages (`navigation.test.ts`, 2), the shared worker (`feed_worker.test.ts`, 2), long activity (`activity_scale.test.ts`, 2), a change and a full board (`board_scale.test.ts`, 2), the journey (`browsers.test.ts`, 1), many agents (`many_agents.test.ts`, 1) and the host probe (`browser_support.test.ts`, 1) and what needs a team member on every page (`needs_me.test.ts`, 4). They carry AC-021.1, AC-005.4, AC-001.2, AC-024.1 and AC-024.2, which depend on the shared worker (ADR-007). Firefox doesn't reach the connection limit with 6 streams, so there AC-005.4 checks the shared worker and not the limit, which only Chrome and Edge test. Long activity and the full board carry AC-018.1 and AC-019.1 to AC-019.3, and measure no time |
| Edge as well, where it is installed | The same tests as Firefox. Edge is good to have, not required: its tests are skipped where it isn't installed |
| Chrome, outside `npm test` | The speed budgets of AC-018.2 and AC-019.4, timed by `npm run test:perf` (`test/perf/web_speed.test.ts`) before a release on a machine doing no other work ([releasing.md](releasing.md)) |

CR-003 adds to the Firefox and Edge group the browser tests of S-006 AC-024.1 and AC-024.2, because the instance view
lives in the shared worker (ADR-007 decision 11).

### The Status page and the Usage report (CR-006)

This is how CR-006 is built. The
pages stay what ADR-006 makes them: TypeScript modules with no build step, reading through the client library and
hearing changes from the shared worker (ADR-007).

**Two service additions.** No existing operation gives the default model's name or a conversation's usage cheaply, so
CR-006 needs two read additions to S-002's catalogue, which the product owner accepted on 2026-12-10. Both are
additive; no field or operation changes meaning.

- **`daemon.status` gains `defaultModel`:** the `provider/id` that pi agent's settings name as the default, with its
  thinking level when they name one, or `null`. The model runtime already holds it (`defaultChoice()` in
  `src/models/model_runtime.ts`). `noDefaultModel` stays as it is, so `bob status` prints the same text.
- **New read operation `usage.list`:** input `{ limit? }`, a positive integer, 20 by default; any other value is
  refused `invalid_input`. Result `{ conversations: [{ conversationId, models, tools }], count }`: the `limit`
  conversations whose ledger holds any usage, ordered by cost (`cost.total` summed over models and tools) highest
  first, then by total tokens highest first, then by conversation id ascending; `count` is how many conversations hold
  usage. `models` and `tools` have `usage.get`'s shape. `src/host/host_inspection.ts` reads each conversation's
  `pi.usage` document with pi-durable's `Session.snapshot(UsageDoc, id)`, as `harness.usage()` does for the total, so
  one call costs one document read per conversation inside the daemon and builds no conversation view. The operation
  sits beside `usage.get` in `src/service/runtime_read_operations.ts`, and both listeners and the client library get
  it with no change (S-003 REQ-003).

The rejected way is the one the Status page uses today: `conversations.list`, then one `usage.get` per conversation.
That is one HTTP request per conversation the instance has ever had, and ordering by cost needs every one of
them before the first row shows.

**The Status page** (`web/ui/pages/status.ts`) reads:

| Read | When |
|---|---|
| `daemon.status` and `usage.get` (total only) | On opening, on each instance snapshot, after each instance delta at most once a second (`web/ui/model/throttle.ts`), and every 10 seconds while open. `daemon.status` also when a check of the connection returns (CR-014) |
| `models.list` | On opening, on each instance snapshot, and after a `settings_changed` delta |
| `mail.accounts.list` | On opening, on each instance snapshot, and after a `settings_changed` delta for a mail section (`needsReload` in `web/ui/model/mail.ts`) |

- The 10-second read is the period at which the daemon reads the pi agent folder (S-001 REQ-027). It keeps the default
  model, and with it the no-default-model condition, current when no instance delta arrives, and redraws the start
  time's "how long ago". The page's conditions come from its own `daemon.status` read, so the verdict and the checks
  never disagree with each other.
- A `mail_account_status` delta sets that account's status with `applyStatusDelta` (`web/ui/model/mail.ts`), with no
  read, as the Mail page does. The page takes both kind and status from `mail.accounts.list`, which returns both, and
  doesn't join it with `daemon.status`'s `mailAccounts`, so there is no moment where one is newer than the other.
- The page no longer reads `conversations.list` or any `usage.get` with a `conversationId`.
- **The conditions** are decided by a pure function in `web/ui/model/health.ts`, from the `daemon.status` answer and
  the accounts: blocking for a phase other than `ready`, a `null` `defaultModel`, each pi agent error (CR-014), and
  each owned account `failing` or `needs_sign_in`; a warning for each monitored account `failing` or `needs_sign_in`;
  nothing for `connecting` or for no account. Each mail condition names the account and links to `#/mail`. The
  no-default-model condition carries the sign-in steps (below). Unit tests in `test/unit/` cover every row of that
  classification.

**The Usage report** (`web/ui/pages/usage.ts`, address `/ui/#/usage`, a route in `web/ui/model/routes.ts` with no
sidebar link) reads:

- `usage.list` with the number of rows shown as `limit` (20, then 40 after "Show more", and so on). Each listed
  conversation carries its usage by model and by tool, so the page needs no `usage.get`. "Show more" reads
  `usage.list` again with a `limit` 20 higher, so there is no cursor and no row is lost or repeated while costs grow.
  A conversation with no usage isn't in `usage.list`'s answer, so it isn't listed.
- `conversations.get` for each listed conversation it hasn't named yet, kept by id for as long as the page is open: a
  conversation's job, lead flag, front-desk mark and role don't change, apart from a seat change, which the next
  opening shows. A page of 20 rows costs at most 20 such reads.
- `jobs.get` with `{ job: <jobId> }`, where `jobId` is what `conversations.get` gave, once for each job among the
  listed conversations that the page hasn't read yet, for the job's short number. `jobId` is the job's internal id
  (a UUID), which `jobs.get` accepts (S-004 AC-002.2: it "names ... the job's ID"); the short number is what the row
  shows and links to. The page keeps each job's number by its id for as long as it is open, because a job's number
  never changes. 20 rows name at most 20 jobs, so 20 rows cost at most 20 such reads, and a conversation of a job
  already read costs none. `jobs.get` also returns the job's worklog and history, which the page doesn't use; the
  reads stay bounded by the rows shown, and no operation changes. Rejected: `usage.list` rows carrying each
  conversation's naming facts and job number, or `conversations.get` giving the job's number. Each widens a service
  contract for one page, and `usage.list` was just amended into S-002. While a row's `jobs.get` hasn't answered, the
  row shows its usage and says its job is being read (REQ-027).
- Again, on each instance snapshot, and after a `run_finished` delta at most once a second (AC-027.4): usage grows
  only as a run commits responses, and S-002 REQ-014 reports the end of every run. That keeps the page current with
  one read per change, whatever the number of conversations.
- **What each row is called** is a pure function in `web/ui/model/usage.ts`, given the conversation's facts from
  `conversations.get` and its job's short number from `jobs.get`: "Front desk" for `isFrontDesk`;
  "W-41 lead · developer" for a lead; "W-41 invoked · reviewer" for another conversation of a job; the job number links
  to `#/jobs/W-41`. A conversation with no job that isn't the front desk (only a test makes one) is called
  "Conversation <id> · <role>".

**Times on the Mail, Schedules and Job pages** (REQ-005 widened). Each time passes through `timeText`
(`web/ui/model/time_text.ts`), as the Board and the activity do, with the page's `now`: the Mail page's last check
(`web/ui/pages/mail_account.ts`, the Connection tab), the Schedules page's next due time and each run's and skipped
fire's time (`web/ui/components/schedule_entries.ts`), and each email's date in a Job page's email section
(`web/ui/components/job_email.ts`). The service's answers keep their ISO 8601 strings; only the text the page shows
changes. A skipped fire is keyed by its `dueTime` as it is today, not by the text shown. An email's date is what
postal-mime read from its `Date` header: an ISO 8601 string when the header parses, which the page shows through
`timeText`; `null` when there is none, shown as "no date" as today; and the header's own text when it doesn't parse
(`Date.parse` gives `NaN`), shown as it came, since it names no time the page can convert. The Job page's history and
work log are B-088's.

**Presentation decisions** (product owner, 2026-12-10, CR-006; the mock-up is the reference). The tasks build these and
the Reviewer checks them against this section. They aren't spec requirements, and browser tests check the information,
never these (S-006 REQ-026).

- **Health first.** The page opens with a lamp and one of three verdicts, for REQ-011's three outcomes: "Everything
  is up" (nothing needs a team member), "Up, with a warning" (only warnings apply) or "Needs a team member" (a blocking
  condition applies). The lamp is Red for a blocking condition, Orange for warnings only and
  Success Green otherwise (REQ-016's tokens; Orange stands for amber, as the brand has no amber). Under it, four
  checks, each with the same mark: Service (the phase), Default model (its name, or "None" with the sign-in steps),
  Mail accounts (each account not `ready` named, linking to the Mail page) and Agents working (worker threads in use of
  the total, and how many conversations wait), which is always Status Gray. Colour is never the only sign: the verdict
  and each check say their state in Dark Blue text (REQ-020).
- **Export beside the verdict**, as a section titled "Export the-intern data" with the button "Download". The
  confirmation and the error handling stay as REQ-012 and "The export download" above describe.
- **Start time** as `timeText` gives it (`web/ui/model/time_text.ts`), followed by how long ago with
  `Intl.RelativeTimeFormat` ("3 days ago"). The versions and the four instance folders are folded under the verdict in
  a `<details>` element, closed by default.
- **Usage in total**: cost, tokens in and tokens out, then a table by model and a table by tool, both from the one
  `usage.get` total, and a link "Usage per conversation" to `#/usage`.
- **Numbers.** Costs with `Intl.NumberFormat(undefined, { style: "currency", currency: "USD" })`, two decimals; token
  counts with `Intl.NumberFormat(undefined)` and its thousands separators. One module, `web/ui/model/number_text.ts`,
  formats both on both pages.
- **Models by provider.** One `<details>` element per provider, closed by default, showing its logo, its name (the part
  of `provider/id` before the slash, as pi names it) and how many models it has. The default model's provider and the
  default model are marked "default". Opening a provider lists each model with its thinking levels.
- **Provider logos.** Each provider shows its logo from `web/ui/assets/providers/`, through an `<img>`, or, with no
  logo, its initial in upper case in a circle of the same size. `web/ui/model/provider_logos.ts` maps each pi provider
  to its logo file; a provider it doesn't name, such as one a later pi release adds, gets the initial, and the page
  requests no file that isn't there. The source and the licence are in [tech_stack.md](tech_stack.md). The map,
pi-ai 1.12.0's providers to Lobe Icons' one-colour file names: `amazon-bedrock` `bedrock`; `anthropic`; `ant-ling`
`ling`; `azure`; `baseten`; `cerebras`; `cloudflare-ai-gateway` and `cloudflare-workers-ai` `cloudflare`;
`deepseek`; `fireworks`; `github-copilot` `githubcopilot`; `google`; `google-vertex` `vertexai`; `groq`;
`huggingface`; `kimi-coding` `kimi`; `meta`; `minimax` and `minimax-cn` `minimax`; `mistral`; `moonshotai` and
`moonshotai-cn` `moonshot`; `nvidia`; `openai` and `openai-codex` `openai`; `opencode` and `opencode-go` `opencode`;
`openrouter`; `qwen-token-plan`, `qwen-token-plan-cn` and `qwen-token-plan-individual` `qwen`; `together`; `typesafe`
`typesafeai`; `vercel-ai-gateway` `vercel`; `xai`; `xiaomi` and the three `xiaomi-token-plan` providers `xiaomimimo`;
`zai` and `zai-coding-cn` `zai`. `radius`, `google-ai-ultra` and `qwen-token-plan-individual-cn` have none and show
their initial.
- **The no-model notice.** The page shows the daemon's own text, `noDefaultModel.message`, with the parts in backticks
  as `<code>` elements (`messageParts`), and a link to the Models page (S-006 REQ-011).
- **Loading.** Each section of both pages holds one of three states: being read ("Reading…", in a `role="status"`
  element), read, or failed (the refusal's message in the section, REQ-013). No section is left out while it reads.
- **The Usage report.** One row per conversation in `usage.list`'s order: what
  it is called, its models, tokens in, tokens out and cost, summed over its models and tools. Opening a row shows that
  conversation's figures by model and by tool. Below the rows, "Show more" while `count` is larger than the rows shown.

**Seams and what the tests use.** No new seam for volatility: the providers pi offers change with pi releases, and
the initial covers any provider the logo map doesn't name. The checks use what exists:

- the hold and refusal of one read in the test proxy (`test/support/hold_read.ts`) for a section being read and a read
  that fails;
- Playwright's `timezoneId` for the times in a zone other than UTC;
- the fake mail server (`test/support/mail_rig.ts`) for owned and monitored accounts turning `failing` and back;
- the isolated pi agent folder for the default model;
- the fake model given a cost per model, through pi-ai's faux provider's `cost` definition, which
  `test/support/fake_model.ts` gains as an option, so conversations differ in cost.

| Criterion | Method and scope |
|---|---|
| AC-005.6 (local times on the Status, Mail, Schedules and Job pages) | Browser test with Playwright's `timezoneId`, a mail account on the fake mail server, a job that came by email through it, and a schedule with a run and a skipped fire (`test/support/schedule_rig.ts`); the three forms of an email's date also by a unit test |
| AC-011.1 (facts, usage in total and by model, models match the operations) | Browser test comparing the page's text with the operations' answers |
| AC-011.2 (no default model, then can work, no reload) | Browser test changing the isolated pi agent folder |
| AC-011.3 (models per provider, the default) | Browser test comparing with `models.list` and `daemon.status`'s `defaultModel` |
| AC-011.4 (data being read, then shown) | Browser test holding `daemon.status` in the test proxy |
| AC-011.5 (owned and monitored accounts) | Browser test against the fake mail server; the classification also by unit tests of `web/ui/model/health.ts` |
| AC-027.1 (each conversation identified, link to the job) | Browser test with a front desk, a lead and an invoked agent |
| AC-027.2 (figures match `usage.get` per conversation) | Browser test |
| AC-027.3 (the most costly reachable first) | Browser test with 45 conversations of differing cost on the fake model; `usage.list`'s order and `count` also by a service test |
| AC-027.4 (kept current) | Browser test: a run finishes while the Usage report is open, and its conversation's figures change with no reload |

`daemon.status`'s `defaultModel` and `usage.list` get service tests in `test/service/`, as S-002's operations have.
`npm run test:perf` gains no budget: neither page has a speed budget in
S-006, and `usage.list` keeps the browser's work bounded by the rows shown.

## Schedules

This is how S-007's behaviour is built. A requirement number with no spec named in this section is S-007's. The library
question is answered in [tech_stack.md](tech_stack.md). The durable parts are already decided: `intern_` tables in
ADR-001 decision 1, a fire as a job source in ADR-001 decision 4, and the first input in ADR-004 decision 5. Everything
else here can change inside its module, so this feature adds no ADR.

```
 bob schedules · Schedules page · front desk tools
        │ schedules.create, change, remove
        ▼
 config store ──► config.toml [[schedule]]
        │ current entries
        ▼
 scheduler (clock, a tick each minute)      schedules.run
        │ fire                                   │ run on demand
        └──────────► startScheduledRun ◄─────────┘
                       │ seat and folder checks
                       ▼
                     createJob ──► job store, one transaction: key, open run, number, job ──► lead start
                       │ refused
          ┌────────────┴─────────────┐
          ▼                          ▼
 fire: skip row, feed delta    run on demand: the refusal
```

### Modules

| Part | Where | Holds |
|---|---|---|
| Pure model | `src/schedules/schedule_model.ts` | The entry's type, the rules of REQ-001 that need no other component, the fire's key |
| Pure time | `src/time/due_times.ts`, through `src/core/api/time.ts` | Reading a cron expression, the next due time, the local time text |
| Configuration | `src/schedules/schedule_section.ts` | The `schedule` section |
| Scheduler | `src/schedules/scheduler.ts` | The tick and the clock. It imports no pi package |
| Component | `src/schedules/schedules_component.ts` | The daemon hooks, the holds on roles and workspaces, the test clock |
| Operations | `src/schedules/schedule_operations.ts` | `schedules.*` and `startScheduledRun` |
| Saved history | `src/schedules/schedule_history.ts`, `src/schedules/schedules_schema.ts` | The skip rows, Schedules' table and migration, and the run history queries, in job transactions of the component API |
| Front desk tools | `src/desk/desk_schedule_tools.ts` | The schedule tools, including the front desk's `read_schedule_runs` |
| Commands | `src/cli/schedules_commands.ts`, `src/cli/schedule_text.ts` | S-005's conventions, on the client library |
| Page | `web/ui/pages/schedules.ts`, `web/ui/model/schedules.ts` | The page and its pure model |

`serve.ts` places the component after `desk` and before the listeners; the daemon reads its section and operations from
its definition. The component reaches the role catalog, the workspaces and `createJob` through the component API (see
Daemon internals). The tools reach the operations by name through the catalogue, so the jobs and desk components don't
import the schedules component.

### Due times

A due time is a whole minute. `nextDueTime(cron, after)` walks calendar dates forward, starting one day before the local
date of `after`. On each date the month and day fields match, it tries each matching hour and minute in order, builds
`new Date(y, m, d, h, min)` and reads the local fields back:

- A local time that doesn't exist reads back differently, because JavaScript moves it forward. It's passed over, so it
  doesn't fire (REQ-005).
- A repeated local time gives the earlier of its two instants, by the language's rule. So it's due once, and the second
  pass of the hour holds no due time, whichever minutes the expression names.

This also holds for a change of 30 minutes (Lord Howe) and one at midnight (Havana). The walk reads no clock: the caller
passes `after`. Its bound is 8 years, the longest gap between two 29 Februaries.

The reading rules are REQ-005's and no more:

- Fields are separated by one or more spaces, and there are exactly five.
- A field is a comma-separated list. Each item is `*`, a number or a range, and `*` or a range may carry a `/step`. So
  `5/15` is refused, and `5-59/15` says what it means. A range runs upward.
- Names, `?`, `L`, `W`, `#` and shortcuts such as `@daily` are refused.
- Day of week 7 reads as 0.
- A day field counts as restricted when its values don't cover its whole range. So `*/2` is restricted, and `*/1` and
  `0-7` aren't. When both day fields are restricted, a match on either is due.
- An expression whose month and day of month can never meet, with day of week unrestricted, such as `0 0 31 2 *`, has
  no due time. It's refused as not valid.

Fire times, due times and next due times are text in the machine's local time with its offset:
`2026-11-08T02:00:00.000+01:00`. A team member reads 02:00 for `0 2 * * *` wherever the browser is, and `Date` parses
the text to the right instant. History orders by that instant. The zone is the daemon process's own.

### The scheduler

The scheduler wakes at each whole minute of the clock, and holds one value, `checkedUntil`, which starts at the moment
it starts. A tick at time `T` does this:

1. If the daemon's phase isn't `ready`, it sets `checkedUntil` to `T` and fires nothing.
2. It takes `from`, the later of `T` minus one minute and the earlier of `checkedUntil` and `T`.
3. For each entry in `config.current`, it starts a fire for each due time after `from` and up to `T`.
4. It sets `checkedUntil` to `T`.

| Case | What the rule gives |
|---|---|
| Stopped or starting at a due time | The window opens at the start, so nothing earlier fires and nothing is recorded (REQ-007) |
| Clock jumps from 01:59 to 02:30 | `from` is 02:29, so 02:00 has no job and no skip (AC-007.2) |
| Clock goes back | Due times pass again. The fire's key returns the existing job, and the skip's key writes nothing (REQ-016) |
| An entry changed or added at 02:00:20 | `checkedUntil` has passed 02:00, so the new values only reach later due times (REQ-003) |
| Run on demand | The scheduler holds nothing about it, so the next due time doesn't move (REQ-008) |
| No keeping up after a stall | A tick later than one minute gives up the older due times (REQ-007, REQ-015) |

Every entry is read at each tick, so a write through the operations applies at once. The tick doesn't wait for its
fires, so a slow one holds back neither the next tick nor another entry. `stop` ends the wait and waits for the fires in
flight, and the component stops before the host closes.

### One path for fires and runs on demand

`startScheduledRun(ctx, jobs, entry, { fireTime, onDemand, idempotencyKey })` makes the three checks of REQ-006 and
REQ-008 in one place:

1. `catalog.seatFor(role ?? bob, overrides)` resolves the seat, and refuses a model that has gone, as `invalid_input`.
2. It checks that a folder exists at the seat's workspace, and refuses as `invalid_input` naming the folder. Only a
   missing folder counts; the ownership checks of registering a workspace don't run here.
3. `createJob` runs, with the caller `{ kind: "job_source", source: "schedule" }`, the entry's request as `text` and the
   entry's values as the role and overrides.

Its callers differ only in what they do with a refusal. A fire records `busy`, `invalid_input`, `not_found` or
`conflict` as a skipped fire with the message. `unavailable` and `internal` aren't refusals of the job, so the fire logs
them and records nothing, and that due time is missed. `schedules.run` passes every refusal to its caller and records
nothing. A refusal after the job is written is `createJob`'s existing cancel, which gives a cancelled scheduled run
(S-004 REQ-007).

So the reason a fire names follows that order: when the folder is gone and a run is open, the reason names the folder.

**The fire's identity.** The fire's `idempotencyKey` is `schedule:<entry>:<due time>`, in the `schedule.fire`
key space, so the job and its key are one commit (REQ-016). A crash before that commit leaves the due time missed. A crash
after it leaves the existing pairing of a job and its lead start, which repair rule 1 finishes (S-004 REQ-018; ADR-001
decision 4).

**The open run check.** `NewJob` gains `schedule: { entry, firedAt }`, which `createJob` takes from the origin.
`insertIn` works in this order inside its one transaction:

1. It looks up the key, so a repeat returns its original job, even an open one (REQ-008).
2. When `schedule` is given, it reads for a job of that entry with status `to_do` or `in_progress`. If it finds one, it
   throws a refusal carrying the short number, before a number is allocated.
3. It allocates the number and writes the job.

The file has one connection and one transaction queue, so two starts of one entry can't both pass (REQ-006). The refusal
counts as a refusal in `transact`, not a storage failure. `createJob` maps it to a `busy` `ServiceError` subclass that
carries the short number, so the fire can write it to the skip. Re-adding a removed name counts earlier runs, because
the check reads jobs and not entries (REQ-003).

**`schedules.run`.** It reads for its key first, so a repeat returns the original job even if the entry has since gone
or its folder is missing. It then answers `not_found` for an unknown entry, and calls `startScheduledRun`. Its key is
stored in the `schedules.run` key space, separate from `jobs.create` and `schedule.fire` (Saved data, job schema
version 4). The key is optional, as on `jobs.create` and `roles.create`. The limit of 200 characters applies to the
caller's key, before the prefix: `schedules.run` checks it, and `checkBeforeWrite` keeps the check for every caller
other than a job source, which only in-process code can be. A team member or the front desk can call it; any other
actor is refused `invalid_input`.

### The origin

```
{ kind: "schedule"; entry; fireTime; onDemand?: { wayIn; observed?; frontDesk? } }
```

`schedules.run` builds `onDemand` from its caller, as `describeCaller` does for a request: a team member's way in and
observed details, or the front desk's way in and its conversation id, with no address (REQ-008, REQ-013). The input
can't state it, because `parseOrigin` is reached only by a job source, so a team member's `jobs.create` naming any
origin stays refused (S-002 AC-012.5).

- `checkBeforeWrite` refuses overrides only for a follow-up, as S-001 AC-012.3 now reads.
- `leadOrigin` drops `onDemand`, as it drops a request's observed details, so the conversation's origin stays entry and
  fire time.
- The job source is the seat actor in both cases (S-001 AC-012.2), and the job's origin records who asked.
- `leadStart` stores the overrides when the job is written, so a later change of the entry leaves a running job and its
  repair as they were (REQ-003).

### Saved data

Job schema version 3 adds, as one migration in `JOB_MIGRATIONS`:

- `intern_jobs.schedule_entry` and `intern_jobs.schedule_fired_at` (the local-offset text the run shows), with an
  index on the two. No backfill: no job source has ever written an `S` job.
- `intern_schedule_skips (entry, due_at, due_time, reason, open_run)`, with the primary key `(entry, due_at)`. `due_at`
  is UTC and `due_time` is the local text. `open_run` is a short number or null.

Since ADR-017 decision 3 the skips are Schedules' own table, `intern_schedules_skips`, of the same shape: Schedules'
migration 1 renames the table an older file holds, or creates it (see Runtime shape, Schema ownership and versions).
The table sits in the instance's file, so skips survive a restart and travel with `bob export` and `bob import`, and
an imported older file migrates at its next start (S-004 REQ-017). `recordSkip` inserts in a job transaction and
ignores a row that exists, and publishes the `schedule_fire_skipped` delta only when it wrote one.

Job schema version 4 adds `intern_job_keys (scope, key, job)`, with the primary key `(scope, key)`. Every idempotency
key of a job is stored there in the space of the operation that wrote it: `jobs.create`, `schedules.run` or
`schedule.fire`. A caller of one operation can't name a key that returns another operation's job, whatever text it
sends. The migration copies each existing `intern_jobs.idempotency_key` into its space by the job's stored origin, not
by the key's text: a schedule origin with `onDemand` goes to `schedules.run`, any other schedule origin to
`schedule.fire`, and every other job to `jobs.create`. New jobs leave `intern_jobs.idempotency_key` empty.

Job schema version 5 adds the index `intern_jobs_by_schedule_instant` on `schedule_entry` and the fire time as epoch
milliseconds (`unixepoch(schedule_fired_at, 'subsec')`). Fire times are local-offset text and skip due times are UTC
text, so neither text order nor a mix of the two is instant order. Ordering and the history cursor use the instant, and
the migration indexes the rows already stored without rewriting them.

### Reading schedules

- **`schedules.runs`** reads the newest `limit + 1` of the entry's jobs and of its skips, each from its index, and
  merges them by instant, a run before a skip at the same instant. The cursor holds the instant in epoch milliseconds,
  the kind and the rowid, encoded as the job list's cursor is. The limit rules are the job list's. It answers
  `not_found` when the entry isn't in the configuration and the first page is empty, so a removed entry with history
  works.
- **`jobs.list`** gains the `schedule` condition on `schedule_entry`.
- **`schedules.list` and `schedules.get`** read the entries from the configuration store and take the next due time from
  `nextDueTime(cron, clock.now())`, so the test clock applies. `schedules.list` reads each entry's newest job.

### Entries in the file

`[[schedule]]` is a top-level array, so `ConfigSection.serialize` widens to return an array as well as a table. `parse`
already takes `unknown`, `renderToml` already leaves out a value equal to the default `[]`, and `smol-toml` writes the
array back as `[[schedule]]` sections. Nothing else in the writer changes, so the atomic owner-only write and the
fingerprint conflict come as they are (S-002 REQ-022).

The checks fall into two places, because `parse` can't see the catalog:

- **`parse`** applies what needs no other component: the keys, the name, a unique name, the cron expression, a non-empty
  request, an absolute workspace path and a known thinking level. pi-ai's main entry doesn't export its list of levels,
  so `schedule_model.ts` holds one, and a unit test checks that every level the registered models report is in it, which
  catches a pi upgrade that adds one. A failure at startup stops step 1, and `ConfigError` names the file and
  `schedule.<name>.<key>`, or the entry's position when it has no name (REQ-002).
- **The component's `ensureWorkspaces` hook** checks that each entry's role exists and its workspace is registered. It
  runs at step 6, after the agents component, because an entry may name a per-role default workspace and those are
  ensured there. A failure throws the same `ConfigError`, and nothing has fired by then. Model availability isn't
  checked at startup (REQ-002).

**Writes.** `ConfigStore` gains `update(section, (current) => next)`, which runs the function inside the store's serial
queue. Today's callers compute `next` before they queue it, so two creates at once would lose one. The operations use
`update` to check and write as one step:

- `schedules.create` refuses a taken name `conflict`. It then checks the entry with `catalog.seatFor`, the same call a
  fire makes, which refuses an unknown role, an unregistered workspace, a model that isn't available and an unsupported
  thinking level. Each of these is `invalid_input`, naming the entry and the key (AC-001.1), including the catalog's
  `not_found` for a role. `ConfigChangeRefused` maps as `role_operations.ts` maps it.
- `schedules.change` does the same on the entry merged with the change. A value absent from the input is left alone, and
  `null` clears an optional value. So a change to an entry whose model has gone is refused until the model is changed or
  cleared, as `roles.change` checks a whole role.
- `schedules.remove` filters the entry out.

`schedules.create` with a key follows `roles.create`: `settingsResultOnce`, with a body that returns an identical
existing entry, so a repeat after a crash between the file write and the key's record doesn't answer `conflict`.

**Holds.** The component registers `roles.addReferenceSource` at step 5. Its `referrersOf(role)` names each entry
whose `role` is that role, and each entry whose `workspace` is that role's per-role default workspace (S-001 REQ-018),
listed by `workspaces.defaultsOf(role)`, because removing the role would unregister the path and the
next start would stop. A role whose default workspace is one a team member set isn't held by that. `WorkspaceRegistry`
gains the same `addReferenceSource`, and `unregister` refuses with each entry named (REQ-003).

`roles.change` isn't held: S-001 REQ-003 lets a team member change any role's default workspace. Setting a workspace on
a role whose per-role default an entry names stops that path being registered at the next start, and startup then stops
with an error naming the file, the entry and the reason (REQ-002).

### What the lead is told

`leadStartFor` adds `scheduledRunNotice(entry)` to the first input for a job with a schedule origin, after the Request
text and a blank line, with nothing after it (CR-008). The notice is in `src/prompt/role_prompt.ts`, and names the
entry and the `read_schedule_runs` tool. The first input stays plain `pi.user` (ADR-004 decision 5), and `job.request.text` holds the
entry's request exactly. Because the text comes from the job's origin and is never stored, repair rule 1 rebuilds the
same text, and the request id `lead:<jobId>` still deduplicates it. A job of any other letter gets no notice (AC-010.2).
The system prompt doesn't change, so S-001 AC-005.4 holds.

### Tools

`read_schedule_runs` joins `JOB_TOOL_NAMES`, so every agent of a job has it, and `FRONT_DESK_TOOL_NAMES`, with the five
tools below. It calls `schedules.runs` through the catalogue, so an unknown name is an error result and the run goes on
(REQ-010). `read_job` takes an optional `job` (S-004 REQ-013).

pi-durable never runs one of these tools again after a crash. A call cut short settles as an error result, "Tool X was
interrupted and may have partially run", because only a tool declared `replay: "safe"` reruns, and
`docs/research/pi-durable-knowledge.md` keeps that for read-only tools. The model can then call again with a new call
id, so the key doesn't match it, and the operation's own rules make it act once. A same-id repeat is the case S-004's
`create_job` covers, and the tools key it the same way, as `<tool>:<conversationId>:<callId>`.

| Tool | Acts through | Same call id again | A new call after an interrupted one |
|---|---|---|---|
| `list_schedules` | `schedules.list` | Only reads | Only reads |
| `create_schedule` | `schedules.create` with the key | The recorded result, or the identical entry | The identical entry, if the first call wrote the same values; otherwise `conflict` naming the entry |
| `change_schedule` | `settingsResultOnce` around `schedules.change` | The recorded result | Writes the same values, which leaves the same end state |
| `remove_schedule` | `settingsResultOnce` around `schedules.remove` | The recorded result | `not_found`, if the first call removed it |
| `run_schedule` | `schedules.run` with the key | The original job: the job and its key are one commit | `busy` naming the run, while it's open |

The tools that act take the front desk's caller, with `latestWayIn` as `create_job` does, and are refused while no team
member has written. A refusal is an error result and the run goes on.

### Feed, commands and page

Schedules declares `schedule_fire_skipped` in `ComponentDeltas` and publishes it through `instanceFeed.publish` after
the skip's commit. Entry changes arrive as `settings_changed` with the section `schedule`, from the existing config
listener. The page reads `schedules.list` again after that delta and after a job delta for an `S` number, and adds a
skip from its delta. A read can straddle a skip delta, so the page keeps the skips it learned of while a read ran and
puts them back into that read's result with `addSkips` (B-035). `job_record.ts` shows the origin's entry, fire time and
`onDemand`.

### Removing triggers

The trigger origin and the letter `T` leave these places. The letter lists don't show in a search for "trigger":

- `Letter`, `LETTERS`, `JobOrigin` and `letterFor` in `src/jobs/job_model.ts`
- `LETTERS` in `src/service/job_record_operations.ts`, and the letter union in `src/desk/desk_tools_extension.ts`
- `SourceOrigin`, `ORIGIN_FIELDS` and `sourceOrigin` in `src/service/job_operations.ts`
- `Origin` in `src/host/seating.ts`
- the reserved groups in `src/cli/command_line.ts`; `schedules` leaves that list later, in the change that adds
  `bob schedules` (`docs/development/coding_guidelines.md`, Command line)
- `src/shipped/instructions/roles/bob.md` and `web/ui/components/job_record.ts`

`sourceOrigin` refuses anything but a schedule or a mail triage origin, so a trigger origin is `invalid_input` and uses
no number (AC-014.2). A short number such as `T-1` then reads as an ID and names no job.

### Tests

`SchedulesComponentOptions.clock` is a test-only `{ now(); wait(until, signal) }`, passed as `afterWrite` is, and
`daemon_child.ts` takes a switch for it, so a child process can run under the test clock. The real clock is `Date.now`
and `setTimeout`. `schedule_time.test.ts` sets `process.env.TZ`, which Node applies at once, to reach each clock change.
`SchedulesComponent.firesSettled()` lets a test wait out the fires a tick started.

Restarting within the same minute doesn't reach the key, because the new window opens after the due time. So AC-016.1
also restarts with the test clock set back before the due time, which is the case the key is for.

## Skills and instructions

This is how S-008's behaviour is built. A requirement number with no spec named in this section is S-008's. The
durable parts are decided in ADR-009 (the internal folder, its manifest, the version token and the reads before each
model request) and ADR-001 decision 4 (the enabled set and its upgrade write). Library questions are answered in
[tech_stack.md](tech_stack.md), Skills and instructions. Everything else here can change inside its module.

```
 package src/shipped/ ──step 3: seed, upgrade (manifest)──► <data dir>/instructions, skills, shipped-files.json
                                                                   │ read before each model request
 config.toml [skills] paths, [roles.*] skills ──► skill catalog ◄──┤ (internal, search paths, workspace .pi/skills)
                                                       │           │
 intern.conversation: seat, enabledSkills ─────────────┼──► role prompt sections ──► model
                                                       └──► skill tool ◄── agent
 skills.*, instructions.*, files.*, roles.* ──► file store (one serial queue, tokens) ──► files_changed
 skills.enable/disable (conversation) ──► one commit: enabledSkills + intern.skills entry ──► skills_changed
```

### Modules

| Part | Where | Holds |
|---|---|---|
| Shipped text | `src/shipped/` | `instructions/common.md`, `instructions/roles/{bob,desk,triage}.md` and `instructions/job-lifecycle/{lead,part}.md` and `skills/{about-the-intern,bob-command-line}/`, laid out as the internal folder is (ADR-009 decision 1). `instructions/common.md` is the common prompt, formerly `preamble.md` |
| Shipped roles | `src/roles/shipped_roles.ts` | The shipped role names, their tools and their default skill names (REQ-001's table). It no longer reads any text |
| Internal folder | `src/skills/internal_folder.ts` | The paths (`instructions/common.md`, `roleInstructionPath(dataDir, role)`, `skills/`), the manifest, ADR-009's start rule and the restores |
| File store | `src/skills/file_store.ts` | The one serial queue for every write to an instruction or skill file, the version token, the atomic write at a link's target, and the `files_changed` events |
| Discovery | `src/skills/skill_discovery.ts` | Walks one source and reads each `SKILL.md` |
| Resolution | `src/skills/skill_resolution.ts` | Pure: priority between sources, the order inside a source, shadowed copies, an agent's enabled skills and the missing names |
| Configuration | `src/skills/skills_section.ts`, `src/roles/roles_section.ts` | `[skills] paths`, and roles whose `skills` are names, with the older forms kept for the migration |
| Migration | `src/skills/config_migration.ts` | REQ-011's conversion at step 3 |
| Prompt | `src/prompt/role_prompt.ts`, `src/prompt/prompt_sources.ts`, `src/prompt/role_prompt_extension.ts` | The pure rendering and the skill listing; the reads before each request, which replace `workspace_context.ts` and its cache; the sections |
| `skill` tool | `src/skills/skill_tool_extension.ts` | The pi-durable extension `intern.skill-tool` |
| Enabled set | `src/host/seating.ts`, `src/host/skill_set.ts` | The seat write that resets it; the enable and disable commit with its `intern.skills` entry; the upgrade write |
| Component | `src/skills/skills_component.ts` | The daemon hooks, the extensions, the operations |
| Operations | `src/service/skill_operations.ts`, `src/service/instruction_operations.ts`, `src/service/file_operations.ts`, `src/service/role_operations.ts` | `skills.*`, `instructions.*`, `files.*` with the files REQ-010 names, and the role operations' file writes |
| Commands | `src/cli/skills_commands.ts`, `src/cli/instructions_commands.ts`, `src/cli/skill_text.ts` | S-005's conventions, on the client library |
| Pages | `web/ui/components/skills_panel.ts`, `web/ui/components/file_editor.ts`, `web/ui/model/skills.ts`, `web/ui/pages/roles.ts` | The panel, the editor, their pure model, and the Roles page's Skills and instructions section |

The agents component holds the skills component, so every daemon that composes the agents component has it, and
`serve.ts` and the test fixtures don't change. `createAgentsComponent({ logger, skills? })` takes a skills component, or
creates one with `createSkillsComponent({ logger })` when none is given; a test that needs a test-only switch, such as
`shippedRoot`, passes its own. The agents component's `sections`, `operations` and `extensions` begin with the skills
component's, and each of its daemon hooks first runs the skills component's hook of the same name (`prepareFiles`,
`checkModels`, `ensureWorkspaces`, `repair`, `afterResume`, `start`); `stop` runs the skills component's last. So step
3's `prepareFiles` runs as before, and the step 7 upgrade write runs before the jobs component's repair rules, because
the agents component comes before the jobs component in every composition. The skills component also stays a
`DaemonComponent` of its own, which a test may run without the agents component. Its operations reach the role catalog
and the workspace registry through the agents component's `runtime()`, which `createAgentsComponent` hands it with
`connectAgents`, read lazily, as the coordination extension does. The role catalog takes the internal folder's paths and
the file store from the skills component. The module rule holds: only `src/host/` and the-intern's extensions import
pi-durable, and `skill_resolution.ts`, `role_prompt.ts` and the internal folder's start rule decide without a harness.

### Startup

- **Step 1.** `rolesSection.parse` accepts a team role with no `instructions` key. It keeps the two older forms, an
  `instructions` string and absolute paths in `skills`, apart from the names, and checks them as before (a non-empty
  text, an absolute path). `skillsSection.parse` takes `paths`: a list of absolute paths, none listed twice.
  `ConfigSection` gains an optional `check(value): Promise<void>`, which `loadConfig` runs after `parse`, and the
  skills section uses it to check each path with the workspace check, `checkWorkspaceFolder` in
  `src/workspaces/workspace_folder.ts` (S-001 REQ-018). A failure is a `ConfigError` naming `skills.paths` and the path.
- **Step 3.** `DaemonComponent` gains `prepareFiles?({ dirs, config, logger })`, which `startUp` runs for each
  component right after `acquireOwnership`, as part of step 3. It may return a new `LoadedConfig`, and step 4 builds the
  `ConfigStore` from that. The skills component's hook runs ADR-009 decision 3, writes the `bob` launcher (Agents reach
  `bob`), then the migration:
  1. It checks first and writes nothing until every check passes. Each older skill path must be a source that is
     itself a valid skill (it holds a `SKILL.md` that discovery reads with a description), must pass the search path
     check, and must not give a name that another migrated path, in another folder, also gives. A failure stops
     startup naming the role and the path, and says that the folder must be accessible only to the service account
     when that is the reason.
  2. It writes each role's `instructions` text to the role's instruction file through the file store. A shipped role's
     file then differs from the manifest's hash, so it counts as edited.
  3. It renders the file without the older keys, with each path replaced by the skill's name and each skill folder
     added to `[skills] paths` after the existing ones, and writes it once with the configuration writer's atomic
     `replaceFile`, refusing when the file's fingerprint has moved since step 1. It returns the configuration read
     back from the new text. A crash between steps 2 and 3 leaves the older keys in the file, so the next start writes
     the same instruction text again and then rewrites the file.
- **Step 7.** The skills component's `repair` hook makes ADR-001's upgrade write before the jobs component's repair
  rules run. The flag sits in the daemon document `intern.upgrades`, `{ done: string[] }`, with the entry
  `enabled-skills`. Documents written before S-008 have no `enabledSkills`, and their stored tool selection lacks
  `skill` (S-008 REQ-008). After admission is restored and before the repair rules and `host.resume()`, each such
  conversation gets, in one commit of its own, the running version's default skill names of its seat's role (none when
  the role is gone), and `skill` added to its seat's tools and its pi-durable tool selection. A crash before the flag is
  written repeats the write only for the documents still without the field. Until then the enable and disable write, the
  system prompt, the `skill` tool and `skills.list` take a missing field as the role's current defaults. No team
  member's read runs before step 7 ends, so none meets a document without the field. The instance feed's facts and
  `conversations.get` and `conversations.list` take a missing field as an empty set and never read the older
  `seat.skills`. The write delivers no input and adds no redelivery path or repair rule.

### The internal folder

ADR-009 states the rules; `src/skills/internal_folder.ts` builds them.

- **The manifest format.** `<data dir>/shipped-files.json` is
  `{ "version": 1, "files": { "<relative path>": "<hash>" } }`, written with mode `0600` through a temporary file in
  the same folder and a rename.
- **The start rule's removals.** Removing a recorded file the version no longer ships also removes any skill folder it
  leaves empty.
- **Restore.** A skill's restore copies the shipped folder to a temporary sibling, removes the old folder and renames
  the copy in, so files a team member added to it go too; a file's restore replaces it atomically. The manifest write
  comes last, so a crash in between leaves restored text that the next start or restore records.

### The skill catalog

`readCatalog({ searchPaths, workspace })` reads every source before each use: a prompt, a `skill` call, `skills.list`,
`skills.enable` and the allowed files of REQ-010. Nothing is cached between reads.

- **Sources**, in rising priority: `<data dir>/skills`, each search path in its order, then `<workspace>/.pi/skills`. A
  role's catalog uses the role's default workspace: its `workspace`, or its per-role default (S-001 REQ-003).
- **Discovery.** A source folder that holds `SKILL.md` is one skill. Otherwise the walk reads its subfolders at any
  depth, with `readdir` from `node:fs/promises` so the event loop isn't held, in byte order of the names. A folder that
  holds `SKILL.md` is a skill, and the walk doesn't go into it: its other files are its bundled files. A file is never a
  skill on its own. Symbolic links to folders are followed, and a set of real paths per source stops a cycle. A skill's
  folder is the path the walk found it at, with its links kept, not its real path: `files.*` and the `skill` tool check
  a path against it as written (REQ-016). A missing source holds nothing; a missing search path also gives a
  diagnostic.
- **Reading a skill.** `parseFrontmatter` from `@earendil-works/pi-coding-agent` reads the frontmatter, as pi agent's
  loader does. The name is the frontmatter's `name`, or the folder's name when it has none. A file that can't be read
  or parsed, or has no non-empty `description`, is left out with the reason. A name that breaks the Agent Skills name
  rule is kept with a diagnostic, as pi agent keeps it. Every other field is ignored, `disable-model-invocation`
  included (REQ-008).
- **Resolution.** Inside a source, the copy whose folder path sorts first by bytes (`Buffer.compare`) is used and the
  others are shadowed, with the diagnostic "shadowed inside its source". Between sources, the higher source's copy is
  used. Each catalog skill carries its name, description, folder, `SKILL.md` path and source (`internal`, `path` with
  the search path, or `workspace`), and for the internal source its shipped and edited marks from the manifest.
- **An agent's enabled skills** are the names of its `enabledSkills` that the catalog uses, plus every skill the
  workspace source supplies. A name of the set the catalog doesn't hold is missing. The prompt, the `skill` tool and
  `skills.list` call the same function, so they never differ.
- **Diagnostics** from a prompt read are logged once per path and reason, and again only after the problem has gone
  and come back, so a broken skill doesn't fill the log at every request.

### The enabled set

`ConversationMeta.enabledSkills: string[]` is the fact ADR-001 decision 4 names. The stored seat keeps role, model,
thinking level, workspace and tools. `resolveSeat` returns the role's default skill names, and `writeSeat` writes them
to `enabledSkills` and stores the seat without them, so the four seat paths (creation, `conversations.seat`, a handoff
and a reset with a seat) reset the set in their own commit. A seat no longer holds instruction text: older documents
still carry `seat.instructions` and `seat.skills`, and no reader uses them.

`setEnabledSkill(host, conversationId, { name, enable, actor })` in `src/host/skill_set.ts` runs in
`inOpenConversation`, so a closed conversation is refused `conflict` with `ConversationClosedError`. In one commit it
reads the document, changes the set and appends the `intern.skills` entry, data `{ actor, skill, change: "enabled" |
"disabled", enabledSkills }`, with `defineEntry` as the seat record is. Enabling a name already in the set, or disabling
one that isn't, changes nothing, commits nothing and returns the set. The operation checks first, against the agent's
catalog: an unknown conversation or a name the catalog doesn't hold is `not_found`, except that disabling a name in the
set that the catalog no longer holds is allowed; a name the workspace source supplies is `invalid_input` for a disable.
An agent's `bob` call arrives over the local socket like any other, so its actor is a team member with the way in
`command line` (ADR-002).

`skills.enable` and `skills.disable` with a `role` change the role's `skills` through `ConfigStore.update`, so the check
and the write are one step. A shipped role with no `skills` key gets the full list written: its current defaults with
the change. The name is checked against the role catalog.

### The system prompt

The role prompt extension keeps one rendering per request preparation (`renderedByRequest`). For each, it reads the
conversation's document, then in parallel the common prompt, the seat's role file, the workspace's context files
(`loadProjectContextFiles` with the empty agent folder, as today) and the catalog, and renders these sections, in this
order, each as a pure function of what was read:

| Section | Text | When it is left out |
|---|---|---|
| `intern-common` | `common.md` | The file is missing or empty, with a diagnostic |
| `intern-role` | The seat's role's instruction file | The file is missing or empty, with a diagnostic |
| `intern-mail-account` | The mail account's instructions and categories (CR-013) | The conversation isn't the lead of a triage job of a configured account, seated with the role the job started with |
| `intern-lead-duty` | The job-lifecycle instructions' `lead.md` (CR-008) | The conversation isn't a job's lead, or the file gave no text, with a diagnostic |
| `intern-workspace-context` | "Your workspace is …" and each context file | Never |
| `intern-skills` | The listing of the enabled skills | The agent has none |

`renderSkillListing` in `role_prompt.ts` writes the listing, not pi agent's `formatSkillsForPrompt`, because REQ-008
asks the listing to name `skill`. It keeps the Agent Skills `<available_skills>` shape, one `<skill>` per enabled skill
with `<name>`, `<description>` and `<location>` (the `SKILL.md` path, which an agent with `bash` needs to run a bundled
script), sorted by name in byte order and escaped as pi agent escapes it. Fixed text before it says to load a skill with
the `skill` tool and its `name` when the task matches the description, and a file the skill names with `file`, relative
to the skill's folder. A conversation without a document gets `intern-common` only. Equal files and an equal set give
equal bytes, and a change touches only its section (REQ-015).

### Roles and their instruction files

- `RoleDefinition` loses `instructions`. `roles.list` reads each role's file through the file store and returns its
  text and version token; a team role whose file is missing comes with no text and the missing mark.
- `catalog.seatFor` refuses a team role whose file is missing or holds only white space, as `RoleRefusedError` of kind
  `invalid` naming the file's path, before any write. Every way of seating calls it (`conversations.seat`, a handoff,
  an invocation, `jobs.create`, a fire and `schedules.run`), so each refusal of REQ-007 comes from there. The read is
  synchronous, as `seatFor` is, and the file is at most 1 MiB. A shipped role's missing file doesn't refuse.
- `roles.create` writes the instruction file, replacing one left without a table, then the table. A crash between the
  two leaves a file with no table, which isn't a role.
- `roles.change` with instructions needs the token (`instructionsVersion`), and refuses `invalid_input` without it. It
  checks the role change first, then checks the token and writes the file in the file store's queue, then writes the
  table. When the role's instruction file is missing, it writes none and refuses, naming the file and the remedy (a
  shipped role: `bob instructions restore <role>`; a team role: create the file by hand, or remove the role and create
  it again): `conflict` when the call carries a token, which predates the deletion, and `invalid_input` when it carries
  none. A change without instructions still applies and leaves the file missing.
- `roles.restore` removes the table's changes, then restores the shipped file (ADR-009 decision 4).
- `roles.remove` lists the open conversations whose seat has the role, refuses `conflict` naming them, then removes the
  table, then deletes the file. A crash between the last two leaves a file with no table.
- Each file a role operation writes or deletes publishes `files_changed`.

### Files through the service

`files.read` and `files.write` check the path by the file it names, then follow its symbolic links wherever they lead
(REQ-010, REQ-016). The Intern makes no check of its own on where a link leads; the service account's permissions
decide, as ADR-002 decision 4 states. The allowed files, read fresh at each call, are:

- a file below any skill folder the catalog found, used, shadowed or left out, in the internal folder, a search path
  or the `.pi/skills` of a workspace `workspaces.list()` returns, per-role defaults included;
- a file below `<data dir>/instructions`;
- a context file directly inside such a workspace or any of its parent folders, up to `/`, the folders
  `loadProjectContextFiles` walks for the prompt and for `instructions.list`: any of the names it tries in each folder,
  `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md` and `CLAUDE.MD`.

The path must be absolute. It is normalised with `path.resolve`, which settles `.` and `..` and follows no link, and is
accepted when it lies in the allowed files above as they are written, each workspace and skill folder by the path it
is registered or found at. It is also accepted when its real path lies in the allowed files taken as real paths, so a
path given through a linked folder, or the target of a workspace's linked `AGENTS.md`, names the same file. A path
written below an allowed folder is accepted even when a link on it leads elsewhere. Every other path is refused
`invalid_input`, whatever it points at, so `/etc/passwd` and `config.toml` stay refused (AC-010.2).

The read and the write then act on the link's target. They refuse in this order: a missing file, or a link whose
target is missing (`ENOENT`, `ENOTDIR`), `not_found`; a call the system refuses (`EACCES`, `EPERM`, `EROFS`, or `ELOOP`
for a cycle of links) `invalid_input`, naming the path and the system's reason from `util.getSystemErrorMessage`, such
as "permission denied"; a folder, a file over 1 MiB or text that isn't UTF-8 (`TextDecoder` with `fatal: true`)
`invalid_input`. Any other system error stays `internal`. `files.write` also refuses text over 1 MiB. The kind that
`files_changed` and `instructions.list` give is `common`, `role` (under `instructions/roles/`), `job-lifecycle`
(`lead.md` and `part.md`), `account` (under `instructions/accounts/`), `instructions` (any other file of that folder),
`workspace` (a workspace's or a parent folder's context file) or `skill`; `files_changed` names the path as the caller
gave it, normalised, which is the path `skills.list` and `instructions.list` return.

`writeFileAtomic` resolves the link with `realpath`, writes the temporary file in the target's folder and renames it
onto the target, so the link stays and the rename stays on one file system. The temporary file takes the target's mode
bits, and its group when the service account may set it (`chown` with the owner unchanged, an `EPERM` ignored). Its
owner is the service account, so a file another account owned becomes the service account's after a save. A target
whose folder the service account can't write is refused `invalid_input` with the system's reason, even when the file
itself is writable, because an atomic write needs a new file beside it.

### The `skill` tool

The extension `intern.skill-tool` registers `skill`, input `{ name: string, file?: string }`, marked `replay: "safe"`
because it only reads. `placeTools` adds `skill` to every seat's tools, in a job's conversation and in the front desk,
so it is offered whatever the role's tools are, and ADR-001's upgrade write adds it to older conversations.

A call reads the conversation's document through the tool's `DocumentReader` and the catalog, and resolves the agent's
enabled skills as the prompt does. It returns an error result, and the run goes on, for a name that isn't enabled, a
`file` that is absolute or that, as written, leaves the skill's folder (`path.resolve(folder, file)` outside the folder
the catalog found, no link followed), and a file that is missing, a link whose target is missing, or a folder. Links
inside the folder, `SKILL.md` included, are followed wherever they lead, with no check on the target (REQ-008,
REQ-016). A target the system refuses (`EACCES`, `EPERM`, `ELOOP`) gives an error result naming the file and the
system's reason from `util.getSystemErrorMessage`, never a thrown error. Without `file` it returns `SKILL.md`,
frontmatter included. The text is cut with pi agent's `truncateHead` at
`DEFAULT_MAX_LINES` and `DEFAULT_MAX_BYTES`, the limits of its `read` tool, with a closing line saying so.

### Agents reach `bob`

`shippedToolsExtension` becomes a factory that builds `bash` with pi-durable's `createBashTool({ prepare })`. `prepare`
sets `BOB_RUNTIME_DIR` to the instance's runtime directory and `BOB_CONVERSATION_ID` to the call's conversation id, and
puts `<runtime dir>/bin` first on `PATH`. At step 3 the skills component writes `<runtime dir>/bin/bob`, owner-only
(`0700`), a shell script that runs `process.execPath` on this package's `src/cli/bob.ts` with the arguments. So an
agent's `bob` is the daemon's own version and reaches its own instance (REQ-014), and `bob-command-line` tells the agent
to use `$BOB_CONVERSATION_ID`.

### Feed, commands and pages

- **Instance feed.** `factsOf` adds `enabledSkills`, and the snapshot's conversations carry it. `applyMeta` publishes
  `skills_changed { conversationId, enabledSkills }` right after `seat_changed` whenever it publishes that, and on its
  own whenever the set differs. `files_changed { path, kind }` comes from a change hub the daemon creates and puts in
  the `ServiceContext` as `fileChanges`; the file store publishes to it after each write, and `createInstanceFeed`
  listens as it listens to the configuration. `[skills]` and role changes arrive as `settings_changed` from the
  existing configuration listener.
- **Reads.** `ConversationListing` gains `enabledSkills`, so `conversations.get` and `conversations.list` return it.
  The feed's facts and these reads take a document without the field as an empty set, never as the older
  `seat.skills`: no request is served before step 7's upgrade write gives every document the field (ADR-001
  decision 4). `toHostEntry` shows an `intern.skills` entry by its data, as it shows a seat record, in
  `conversations.entries` and the conversation feed.
- **`skills.list`** returns `{ skills, missing, leftOut, seat? }`. Each skill has `name`, `description`, `source`
  (`{ kind, path? }`), `path` (its folder), `enabled`, `shipped`, `edited` and `shadowed` (each `{ path, source }`). A
  shipped skill whose folder is deleted is listed with `edited: true` and `deleted: true`. `leftOut` holds `{ path,
  reason }`. `instructions.list` returns `{ files }`, each `{ kind, path, shipped, edited, missing }`, in REQ-007's
  order, the workspace's parent folders included.
- **Commands.** `skills` and `instructions` leave `RESERVED_GROUPS` in `command_line.ts`. A shadowed copy prints on an
  indented line under the copy in use; marks print as words. No command prints file text.
- **Pages.** The Skills panel reads `skills.list` and again after a `skills_changed` delta for its conversation, a
  `settings_changed` delta, or a `files_changed` delta. The editor reads with `files.read`, keeps the token, and on a
  `conflict` keeps the typed text and offers the disk text from a new `files.read`, whose token it then keeps. The Job
  page renders an `intern.skills` entry in the activity as it renders a seat record. The Schedules page opens the panel
  for the entry's role, or `bob`.

### The manual and the `about-the-intern` skill

The skill folder holds a `SKILL.md` written by hand, which says what each page covers and how to load it with `skill`
and `file`, and a `manual/` folder of byte copies of the manual pages it draws from, under their names in
`docs/manual/`. `test/unit/about_the_intern_skill.test.ts`, which `npm run check` runs through `test:unit`, fails naming
the page when a copy differs from `docs/manual/<page>`, when a copied page no longer exists, or when `SKILL.md` doesn't
name a copied page. Updating the skill is copying the page. A new manual page, `docs/manual/skills_and_instructions.md`,
covers REQ-017's topics and says that `shipped-files.json` is the daemon's own record. The manual's figures
(`docs/manual/images/`) aren't copied: an agent reads text, and each figure's text alternative says what it shows.

### Tests

The tests are the files S-008's acceptance criteria name. The upgrade tests (AC-003.1, AC-003.2) run a daemon on a
package root whose `src/shipped/` a test changes: `SkillsComponentOptions.shippedRoot` is a test-only switch, passed as
the schedules component's clock is. The crash test of AC-006.4 kills the daemon child before and after the handoff's
one commit, as S-001's seat crash tests do. `npm run test:live:skills` runs `test/live/live_skills.ts`, as
`test:live:desk` runs its file.

## Email

This is how S-009's behaviour is built. A requirement number with no spec named in this section is S-009's. The
durable parts are decided in ADR-010 (the accounts layer and the secrets store), ADR-011 (saved mail in the
database), ADR-001 decision 4 (the third bounded exception: the intake record, job threads, the outbox and connection
retries), ADR-002 decisions 1 and 5 (owned addresses are a way in; the instance keeps account secrets) and ADR-004
decisions 3 and 5 (the email follow-up). Library answers are in [tech_stack.md](tech_stack.md), Email. Everything else
here can change inside its module.

```
 bob mail · Mail page                      owned inbox (IMAP, IDLE)
        │ mail.* operations                       │ new UIDs, one at a time
        ▼                                         ▼
 config.toml [mail] [[mail_account]]    intake ──► intern_mail_messages ──► copy in <state dir>/mail/<id>/
        │ secrets the calls carry          │ route by job thread
        ▼                                  ├─► createJob (key mail:<id>) ──► triage job E-n
 accounts layer (src/accounts/)            └─► follow-up to the lead (request id mail:<id>) ──► job resumes
   secrets store <state dir>/secrets/
   sign-in, refresh, status, retries    block or complete job write + outbox row (mail text or answer)
        │ a credential for each login                │ after the commit
        ▼                                            ▼
 IMAP and SMTP logins ◄─────────────── outbox, one sender per account ──► SMTP ──► sender or notice address
        ▲                                            │ sent, held back, may not have gone out
        │                                            ▼
 agents: mail tools (intern.mail)            job history (mail entries) ──► instance feed
```

### Modules

| Part | Where | Holds |
|---|---|---|
| Secrets store | `src/accounts/secrets_store.ts` | ADR-010 decision 2: one file per account key, the serial queue, the atomic write, the removal of keys no account holds |
| Sign-in | `src/accounts/sign_in.ts`, `src/accounts/oauth.ts`, `src/accounts/providers.ts`, `src/accounts/loopback_answer.ts` | The credential each login asks for; the three OAuth flows and refresh; the providers' endpoints; Google's one-time listener on `127.0.0.1` |
| Account status | `src/accounts/account_status.ts` | Status, last error and its time, last check, the retry timer, and the change hub the feed listens to |
| Accounts layer | `src/accounts/accounts.ts` | The daemon's one store, status hub and sign-in layer, with the clock they read; the core's part (ADR-017 decision 6) |
| Pure model | `src/mail/mail_model.ts` | The rules of REQ-001 that need no other component, allowlist matching (REQ-012), the notice pairing (REQ-013), the route of an email, the subject of a question, the request text, the header list of REQ-016 |
| Configuration | `src/mail/mail_section.ts` | The `mail` and `mail_account` sections |
| Adapters | `src/mail/imap_client.ts`, `src/mail/smtp_client.ts`, `src/mail/mime.ts`, `src/mail/html_text.ts` | The only importers of `imapflow`, `nodemailer` and `postal-mime`; HTML to text |
| Mail store | `src/mail/mail_store.ts` | The `intern_mail_` tables, read and written in a job store transaction of the component API (`writeMail`, `readMail`), with its `mail` history entries |
| Mail policy | `src/mail/mail_policy.ts` | The policy's types, `MailTextRequiredError`, and `registerMailPolicy`, which registers the policy as the jobs' status-change and read hooks |
| Intake | `src/mail/intake.ts` | The intake connection, the check, and taking in one email |
| Outbox | `src/mail/outbox.ts` | The mail policy's rules (`createMailPolicy`), the sender of each account, the Sent folder copy |
| Saved copy | `src/mail/saved_copy.ts` | Writing a saved email out, and the paths `jobs.get` returns |
| Tools | `src/mail/mail_tools.ts` (lists the tools and holds the read tools), `src/mail/mail_sort_tools.ts` (move, set flags, save draft), `src/mail/mail_send_tool.ts` (send), `src/mail/mail_tool_support.ts` (what they share), `src/mail/tool_connection.ts` | The mail component's `InternTool` values, which `src/host/intern_tools.ts` installs as the pi-durable extension `intern.mail`, and the tools' connection per account |
| Component | `src/mail/mail_component.ts` | The daemon hooks, the holds on roles, the test switches |
| Operations | `src/mail/mail_operations.ts` | `mail.*` |
| Status | `src/mail/mail_status.ts` | The `mailAccounts` field of `daemon.status` and the `mail_account_status` delta, which the component publishes through the component API |
| Accounts layer terms | `src/mail/mail_auth.ts` | The owner `mail`, an account's `auth` settings and the IMAP and SMTP scopes the component and its operations ask the accounts layer with |
| Commands | `src/cli/mail_commands.ts` (list, show, test, remove, notices), `src/cli/mail_setup_commands.ts` (create, change, signin), `src/cli/mail_command_kit.ts` (what they share), `src/cli/mail_text.ts`, `src/cli/secret_prompt.ts` | S-005's conventions, on the client library |
| Pages | `web/ui/pages/mail.ts` (the list of accounts and the notice settings), `web/ui/pages/mail_add.ts`, `web/ui/pages/mail_account.ts`, `web/ui/pages/mail_triage.ts`, `web/ui/pages/mail_entries.ts` (the add sequence and the account's page, as the section "Email triage settings (CR-013)" lists them), `web/ui/components/mail_fields.ts` (the form fields and buttons), `web/ui/components/folder_box.ts`, `web/ui/model/mail.ts`, `web/ui/components/job_email.ts` | The Mail page, its pure model, the Job page's email section |
| Shipped text | `src/shipped/instructions/roles/triage.md` | The `triage` role's instructions (REQ-019) |

`serve.ts` places the mail component after the desk component and before the schedules component and the listeners, so
its `start` hook removes the secrets of removed accounts before any other component starts at step 8 (S-002 REQ-002).
The daemon reads its sections and operations from its definition. It reaches the role catalog, `createJob`, the job's
lead and steering through the component API (see Daemon internals). `serve.ts` creates the accounts layer with
`createAccounts` and hands it to `runDaemon`, which opens its secrets store in `<state dir>/secrets/` at step 3, once it
holds the ownership, and puts it on the `CoreApi` as `accounts`; a daemon given none makes its own. `serve.ts` also
hands the layer and the logger to the mail component as options, because the component builds its operations and
account status when it is created, before any hook runs.

### Startup and stop

- **Step 1.** Two sections, `mail` and `mail_account`, each parse what needs only its own table: keys, names and
  their uniqueness, kinds, ports, security, `auth` and its companions, the check interval and the allowlist entries
  (REQ-001). A failure is a `ConfigError` naming the file, the account and the key (REQ-002). `mail_account` is a
  top-level array, written back as `[[mail_account]]` sections, as `[[schedule]]` is.
- **Step 5.** The component registers the mail policy as the jobs' status-change and read hooks
  (`registerMailPolicy`, see Job hooks), which `stop` removes, and `roles.addReferenceSource` naming each account whose
  triage role, or one of whose categories, names the role, so `roles.remove` refuses it `conflict` (REQ-001).
- **Step 6.** `ensureWorkspaces` checks what needs both sections or the catalog: each account's triage role
  and its categories' roles exist, `notice_from` names an owned account with an SMTP host, and `notice_to` is no owned
  account's address, no address of a monitored account whose triage is on and on no blocked list (REQ-013), each failure
  a `ConfigError` naming the key. The operations make the same checks inside `ConfigStore.update`, where they read both
  sections.
- **Step 7, `repair`.** Before `host.resume()`, first the kind check (REQ-001, REQ-002): Email's migration 3 adds
  `intern_mail_account_kind (account, kind)`, the kind each account had when it was created or first started. An
  account whose `kind` in the file differs from the stored one stops startup with a `ConfigError` naming the file and
  `mail_account.<name>.kind`; an account with no stored kind has its kind recorded, and the stored kind of an account
  the file no longer holds is forgotten, so an account removed by hand can come back with the other kind. Then each
  outbox row left `sending` turns `may_not_have_gone_out` with its history entry; the intake rows of accounts the file
  no longer holds are removed and their `owed` rows are settled as a removal does (A removed mail account holds the
  mail its jobs owe (CR-011)); each saved email whose copy folder is missing is written out (ADR-011
  decision 2).
- **Step 8, `start`.** The accounts layer removes the secret files of accounts the file no longer holds, then each
  account starts: an owned one, and a monitored one whose triage is on, connects for intake, another monitored one makes
  a login check, and each sender drains its
  owed rows once the account is ready.
- **Stop.** Each account closes its connections and its sign-in listener, and the sender waits for a send in flight
  within the daemon's stop bound. A send cut off by the stop is a row left `sending`, which the next start settles.

### Accounts and sign-in

The accounts layer (ADR-010) knows an account by its key, `mail/<name>`, and by its `auth` settings. Every login asks
it for a credential:

- `password`: from the store. `password_command`: the command's output, run at each login; a failure turns the
  account `failing` with the exit status.
- `google` and `microsoft`: the access token, refreshed first when it expires within 5 minutes. One refresh runs at a
  time per account, so IMAP and SMTP logging in together can't spend one rotated refresh token twice.
- `microsoft_app`: a token from the client credentials flow, kept in the store until it expires.

`mail.accounts.signin` starts the account's flow and returns at once:

- **`microsoft`.** It asks for a device code and returns the code and the address, then polls the token endpoint at
  the interval the provider names until the code is entered, refused or expired. The tokens go to the store, the
  account turns `ready` and intake starts.
- **`google`.** It makes a PKCE verifier and a `state` value, listens on `127.0.0.1` on a port the system picks, and
  returns the address to open and the port. The listener answers only a `GET` whose `state` matches, exchanges the
  code, writes the tokens and closes. It closes after 10 minutes in any case, and the account stays `needs_sign_in`.

A second sign-in of one account replaces the first. A pending sign-in lives in memory, so a restart ends it and the
account stays `needs_sign_in`.

**Status.** After a start, an add or a change, an account is `connecting` until its first check ends, and the change
to the check's outcome reaches the feed (REQ-005, AC-005.2). An account whose `auth` needs a secret the store lacks is
`needs_sign_in` at once instead (REQ-002). Neither waits for a connection, so readiness and the account operations
never wait for a slow server. Each connection
reports its outcome to the accounts layer: a refused password, an unreachable server, a certificate that doesn't
verify and an SMTP failure turn the account `failing`, and a token the provider refuses turns it `needs_sign_in`.
The layer's timer tries a `failing` account again after its check interval, then at doubling pauses of at most 30
minutes (REQ-005). Connections set the mail clients' connection timeout, 30 seconds, as the limit on connecting, the
greeting and each answer, so a server that hangs fails its own account only. A test starts the daemon with a shorter
one (Daemon internals, Start values for tests).

**Writes.** `mail.accounts.create`, `mail.accounts.change`, `mail.accounts.remove` and `mail.notices.set` use
`ConfigStore.update`, so the checks and the write are one step in the store's queue (REQ-003). Inside it: the
fingerprint check and the rules, then the secret a call carries goes to the store, then the file is written. A crash
after the secret and before the file leaves a secret no account holds, which step 8 removes. A remove writes the file,
then removes the secret, then stops the account. A create records the account's kind and a remove forgets it, in the
mail tables, so the next start's kind check (Startup and stop, step 7) refuses a hand edit of `kind`. The intake row
records the account's identity (`imap_host`, `login` and `address`), so an account whose identity changed, by an
operation or a hand edit, starts afresh at its next connection (REQ-003, REQ-006).

### Intake

Each `ready` owned account, and each monitored one whose triage is on, holds one IMAP connection with `INBOX` selected,
apart from the tools' connection, so a tool's folder never breaks the inbox's IDLE. When the server offers IDLE, an
`exists` event runs a check at once; a check also runs at every check interval, and imapflow's `maxIdleTime` is set to
it (REQ-023). A check's commands end IDLE, and imapflow starts it again by itself only after 15 quiet seconds, so intake
starts IDLE again at the end of every check; otherwise mail that arrives just after a check would not be taken in on its
announcement (REQ-023). The `exists` listener is registered once, after the first check, since the server announces new
mail only to a connection with `INBOX` selected. A UID the inbox no longer holds, moved or deleted before intake reached
it, reads as no message, not as a failure, and intake passes over it.

A check reads `INBOX`'s UIDVALIDITY and UIDNEXT:

- No intake row, or one whose identity differs: the row records UIDVALIDITY, UIDNEXT as the next UID to take, and the
  identity. Nothing is taken (REQ-006).
- UIDVALIDITY differs from the row's: the row moves to the new UIDVALIDITY and UIDNEXT, nothing is taken, and the
  account's last error says the server could no longer tell old mail from new (REQ-021). The account status hub sets
  that last error and its time and leaves the status `ready`: the account never shows `failing`, not even for one
  `mail_account_status` delta, because nothing stops it (REQ-005).
- Otherwise each UID from the next UID on is taken in, in ascending order, one at a time, read with `BODY.PEEK[]` so
  nothing is flagged on the server. A reminder email The Intern sent is passed over (see Reminders (S-011), What Email
  gives Reminders).

Taking in one email:

1. **Save.** One transaction inserts the `intern_mail_messages` row, unique by account, UIDVALIDITY and UID, with the
   parsed headers and the route: the newest `Message-ID` of `In-Reply-To`, then `References`, that `intern_mail_thread`
   holds names the job. A job that isn't Done gives `input`, a Done one `related`, and none gives `new` (REQ-009). An
   existing row is kept with its route, so a repeat follows the first decision.
2. **Copy.** The copy is written out (ADR-011 decision 2).
3. **Route.** `new` and `related` call `createJob` in-process with the caller `{ kind: "team_member", wayIn: "email",
   observed: { account, messageId, sender } }`, the account's triage role, the request text from `mail_model.ts`, the
   idempotency key `mail:<savedId>` in the `mail.intake` key space, the saved row as the job's email, and for `related`
   the Related link (S-004 REQ-009). The job, its key and its thread rows are one commit: the thread row is the
   request's `writeOnCreate` (`emailJobFields`). `input` calls
   `steerConversation` on the lead with an `intern.steer` follow-up, the same actor and the request id `mail:<savedId>`
   (ADR-004); the existing `resumeAfterLeadInput` resumes a Blocked job. A `ConversationClosedError` or `JobDoneError`
   turns the route to `related` and repeats this step.
4. **Record.** One transaction writes what the email became, its `received` history entry, its thread row and the
   next UID.

No listener can stamp the way in `email` (S-003 REQ-007), so only this in-process path creates an `E` job, and a team
member's or agent's `jobs.create` naming an origin stays refused (S-002 AC-012.5).

### Job threads and email details

Job schema version 6 adds, as one migration (the four tables are Email's own since ADR-017 decision 3: Email's
migration 1 adopts them in an older file and creates them in a new one, see Runtime shape, Schema ownership and
versions):

- `intern_mail_intake (account, uidvalidity, next_uid, identity)`.
- `intern_mail_messages (id, account, uidvalidity, uid, message_id, in_reply_to, refs, sender, subject, date, raw,
  size, attachments, route, job, outcome)`, unique on `(account, uidvalidity, uid)` (`account_kind` added by Email's
  migration 6, see Reminders (S-011)).
- `intern_mail_thread (message_id, job, direction)`, indexed on `message_id`.
- `intern_mail_outbox (id, key, job, account, kind, recipients, subject, mail_text, in_reply_to, refs, message_id, raw,
  state, server_answer, copied)`, unique on `key` and indexed on `message_id`. `job` is null for mail that belongs to
  no job (see Reminders (S-011), What Email gives Reminders).
- `intern_jobs.mail_account`, `intern_jobs.mail_message` and `intern_jobs.request_mark`, with an index on
  `mail_account` for `jobs.list`'s filter. No backfill: no job has come by email.

`jobs.get` builds a job's email details from these: the account, sender and subject of its first email, the copy's
paths computed at the read, the thread with each email's direction, sender, recipients, subject and date, and the
request mark. Nothing in it is a secret.

### Owed mail and the outbox

The jobs component asks its status-change hooks, never a mail module, and the mail component registers its policy as
one (see Job hooks). Without a mail component nothing is required or owed.

- **Block.** For a block by the lead, the policy names the destination: the sender, in the job thread, from the
  account the job came through, when the job came by email, that account has an SMTP host and its allowlist allows the
  sender; otherwise the notice address from the notice account, in a thread of its own for the job, when one is set;
  otherwise none, and then the tool needs no mail text (REQ-014). A question to the notice address replies to the
  job's first one there, so the job keeps one notice thread. The subject is the starting email's, or the mail text's
  first line. A mail text equal to the job's newest question row that wasn't held back owes nothing, and a block by
  the daemon owes nothing. The owed row's key is `question:<jobId>:<n>`, with `n` the job's block count.
- **Complete.** A job that came by email through an account with an SMTP host, with the request mark, completed with
  an answer, owes a result reply to its sender in the job thread, key `result:<jobId>`, with the answer's text as its
  mail text; the reply attaches the answer's kept copies (see A job's answer, The result reply). Completed by a team
  member without an answer, the same transaction writes the `not_sent` history entry instead (REQ-015). The allowlist is
  the sender's to check (REQ-012).
- **One transaction.** The hook's work inserts the owed row, or writes the `not_sent` entry, in the transaction of the
  job write, and wakes the senders after its commit (ADR-001 decision 4). A block by the lead that needs
  a mail text and has none is refused by the hook with `MailTextRequiredError` before anything is written (S-009
  REQ-014).

Each account has one sender, which takes its `owed` rows oldest first after each commit that adds one and whenever
the account turns `ready`:

1. The allowlist is checked again for every recipient; the notice address is always allowed. A recipient that isn't
   allowed turns the row `held_back` with its history entry, and owes one held-back notice, key `notice:<rowId>`, in
   the same transaction (REQ-012).
2. One transaction composes the message, turns the row `sending` and adds its thread row. The composer writes only
   the headers `mail_model.ts` lists (`From`, `To`, `Subject`, `Date`, `Message-ID`, `In-Reply-To`, `References`,
   `MIME-Version`, the MIME part headers and, on a reminder's email, `Auto-Submitted`), and the `Message-ID` is a random
   UUID at the account address's domain, so nothing the daemon adds names an internal (REQ-016).
3. The SMTP client sends the bytes as `raw`, with the envelope of the row's recipients.
4. One transaction turns the row `sent` with its `sent` history entry.

A row with no job writes no thread row and no history entry, here and in the paragraphs below.

An SMTP failure before the message begins to go to the server, such as a refused connection or login, and a
temporary refusal (a `4xx` answer) at any point, puts the row back to `owed` and turns the account `failing`, so the row
goes out once the account is ready again. A connection lost or timed out with no answer once the message has begun to
go to the server, even if only part of it arrived, leaves the outcome unknown: the row turns `may_not_have_gone_out`
with its history entry. A daemon crash while the row is `sending`, which it is from before the connection opens, leaves
it unknown too, and so does a stop that cuts the send off; a send that ends within the daemon's stop bound is recorded
with its outcome.

A permanent refusal (a `5xx` answer to the sender, a recipient or the message) is never tried again (REQ-022). One
transaction turns the row `refused` with the server's answer, writes the `refused` history entry ("refused by the
server" and that answer), and, unless the row went to the notice address or is a pi agent error's email, owes one
refused-mail notice to it, key `refused:<rowId>`, written by `mail_model.ts` in the daemon's own words with no internal
(REQ-013, REQ-016). nodemailer sends to the recipients a server accepts when it refuses only some: the row then turns
`sent` for those, and the refused ones get the `refused` entry and the notice in the same transaction.

Removing an account settles its `owed` rows, each of a job with its history entry ("not sent: account removed"), in the
transaction after the file write; step 7 finishes this after a crash. The rows of jobs that came by the account turn
`held`, and the others `account_removed`, as A removed mail account holds the mail its jobs owe (CR-011) describes. The
sender only takes `owed` rows, so an account added again under the name sends neither by itself (REQ-003).

**The send tool** checks the account and its SMTP host first, then the allowlist: a recipient that isn't allowed
writes a `held_back` row with its history entry and its notice, as in step 1, and the agent gets an error result
naming the recipients (AC-012.1). Otherwise the tool writes its row as `sending`, key
`tool:<conversationId>:<toolCallId>`, with the composed bytes and its thread row in one transaction, and sends. A row
with that key already there returns its outcome, so the same tool call id acts once (REQ-011). A failure before the
message begins to go to the server, or a temporary refusal at any point, puts the row to `owed`, so it goes out once the
account is ready again (REQ-022), and the agent's result says it waits for the server. A permanent refusal is handled as
above, and the agent's result names the server's answer. An unknown outcome is recorded as above, and the agent's result
says that the email may not have gone out.

After the send, the tool's message gets one copy in the account's Sent folder: by IMAP APPEND, unless the account's
IMAP host is `imap.gmail.com` or `outlook.office365.com`, whose servers file SMTP submissions themselves, or the folder
already holds that `Message-ID`. The row's `copied` mark records the copy, and a sent row without it gets it when its
account is next ready.

### Mail tools

The mail component installs the pi-durable extension `intern.mail` with eight tools: `mail_list_folders`,
`mail_search`, `mail_read`, `mail_save_attachments`, `mail_move`, `mail_set_flags`, `mail_save_draft` and `mail_send`.
`mail` in a role's tools is a tool-set entry: `isKnownTool` accepts it, and `resolveSeat` turns it into the eight
names, `set_email_reminder` and `read_clock` (see Reminders (S-011)) for a job's conversation, and into none for the
front desk (REQ-011; S-001 REQ-003).

- **Connection.** One tools' connection per account, opened at the first call and closed after 5 idle minutes. Calls
  on one account wait in imapflow's mailbox lock. Read-only calls open a folder with EXAMINE.
- **Messages** are named by folder, UIDVALIDITY and UID, and a call whose UIDVALIDITY no longer matches is refused.
- **Replay.** `mail_list_folders`, `mail_search` and `mail_read` are `replay: "safe"`; the others aren't.
- **Acting once.** `mail_send` keys its outbox row by the tool call. `mail_save_draft` takes a `Message-ID` hashed from
  `<conversationId>:<toolCallId>`, which names nothing internal, and appends nothing when Drafts already holds it.
  `mail_move` and `mail_set_flags` leave the same end state when repeated, and a repeated `mail_save_attachments`
  is refused because its files exist, so they are written once.
- **No permanent deletion.** `mail_move` needs the MOVE capability and refuses without it. `mail_set_flags` sets only
  `\Seen`, `\Flagged` and `\Answered`. No code path sends EXPUNGE or CLOSE (tech_stack.md, Email).
- **Folders.** Drafts, Sent and Trash are found by their SPECIAL-USE attribute, then by their usual names.
- **Monitored accounts.** `mail_send` is refused before any connection (REQ-010).
- **Files.** `mail_save_attachments` resolves a relative folder against the conversation's workspace, writes each file
  with the `wx` flag and refuses a folder that doesn't exist.

`mark_request` joins `JOB_TOOL_NAMES`, offered and refused as `block_job` and `complete_job` are, and is also refused
for a job without an email. It writes `request_mark` through the job store's update, so the history records it.
`block_job` takes `mailText`, and refuses a call without one when the policy says it is required. `complete_job` takes
an answer instead (see A job's answer (CR-004)).

### Operations, feed and status

- **Operations.** `src/mail/mail_operations.ts` holds the `mail.*` operations. Results are built from a type
  with no secret field. `mail.accounts.test` opens fresh IMAP and SMTP connections, logs in and logs out, and reports
  each server's answer.
- **Feed.** From `start` to the end of `stop`, the component publishes each change of a mail account in the change hub
  of the accounts layer as `mail_account_status` (`src/mail/mail_status.ts`), and its `currentDeltas` gives a new
  subscriber each account's status. Configuration changes arrive as `settings_changed` from the existing listener. Mail
  history entries arrive as the existing job deltas.
- **Status.** The component's `status` adds `mailAccounts` to `daemon.status`, each with its name, status, last error
  and its time, and last check.

### Commands and pages

- **Commands.** `mail` leaves `RESERVED_GROUPS`. `bob mail signin` follows the instance feed until the account's
  `mail_account_status` is `ready` or the sign-in ends, as `followFeed` follows it for `bob follow`.
- **Mail page.** It reads `mail.accounts.list` and `mail.notices.get`, again after a `settings_changed` delta, and
  applies `mail_account_status` deltas. A secret field starts empty and is cleared after the call.
- **Job page.** `job_email.ts` shows the email details from `jobs.get`, with each attachment's name and size and no
  link: no route or operation sends an email attachment to a browser (REQ-018). The answer file route sends only the
  kept copies of a job's answer (CR-004).

### Tests

The fakes are in [tech_stack.md](tech_stack.md), Email. `createAccounts` takes the test-only `clock` and
`endpoints`, `MailComponentOptions` the test-only `afterWrite`, and `daemon_child.ts` takes a switch for each, as for
the schedules component. The
mail rig's `timings` starts the daemon with a shorter connection timeout, so AC-005.1's outage fails each check
without a long wait. The fake server's `commandsAnswered` counts the IMAP commands it answered: AC-023.1 counts the
`SELECT` of each check to show that none ran before the test clock moved by the interval. The
write points `mail-saved`, `mail-routed`, `mail-skipped`, `mail-sending` and `mail-sent` mark the steps above, so the
kill tests of AC-021.1, AC-022.1 and AC-022.2 stop the daemon between them. AC-020.1 searches the database file's bytes,
the export, the logs, the recorded feed, command output and every request the fake model received for each secret.
`npm run test:live:mail` runs `test/live/live_mail.ts`, a real low-cost model against the fake mail server, for
AC-008.2 and AC-016.2.

## Reminders (S-011)

This is how S-011 is built, with the amendments of S-000, S-001, S-002, S-004, S-005, S-006, S-008 and S-009 it
carries. A requirement number with no spec named is S-011's. The durable part is the fourth bounded exception of
ADR-001 decision 4; everything else can change inside its module.

```
 front desk tools ─┐                                   Reminders page · card · bob reminders
 set_email_reminder┴─► intern_reminders_entries ◄──────── reminders.list, get, cancel
   (reads the original email through Email)  │ waits, and its due time has passed
                                             ▼
                      look: each minute, and when an account turns ready
                                             │ recipient and account from the settings as they are now
                                             ▼
                      Email: send(key) ──► outbox row with no job: sending ──► SMTP ──► sent, refused, unknown
                                             │ the outcome
                                             ▼
                      the reminder's row: last outcome, next due time or end ──► reminder_changed
```

### Modules

| Part | Module | Holds |
|---|---|---|
| Pure model | `src/reminders/reminder_model.ts` | Reading a date or a cron (REQ-002), the recipient table (REQ-005), the refusals (REQ-006, REQ-015), late and the latest missed due time, the email's subject and body (REQ-008). No I/O and no clock: the time is an argument |
| Store | `src/reminders/reminders_schema.ts`, `src/reminders/reminder_store.ts` | The table and its queries, in job store transactions of the component API |
| Sender | `src/reminders/reminder_sender.ts` | The look and the settling of outcomes |
| Tools | `src/reminders/reminder_tools.ts` | The six tools and the guidance in their descriptions (REQ-016) |
| Operations and feed | `src/reminders/reminder_operations.ts`, `src/reminders/reminder_feed.ts` | `reminders.*` and the `reminder_changed` delta |
| Component | `src/reminders/reminders_component.ts` | The wiring of the above, the interface it needs from Email, the test-only hook |
| Email's side | `src/mail/reminder_mail.ts` | What Email gives Reminders (below) |
| Due times | `src/time/due_times.ts`, re-exported by `src/core/api/time.ts` | Cron reading, the next due time, the local time text |

- **Wiring.** `serve.ts` creates Reminders after Email and Schedules and before the listeners, with
  `accounts.clock` and `mail.reminderMail` as options (ADR-017 decision 5). Reminders declares the type of the second
  itself, so neither component imports the other, not even a type; the type check of `serve.ts` proves they fit. The
  folder joins `COMPONENT_FOLDERS`, and the schema joins `COMPONENT_SCHEMAS`.
- **One clock.** Reminders reads the accounts layer's clock, as Email does, so one test clock moves due times and
  retries together.
- **The cron reader moves.** `src/schedules/schedule_time.ts` becomes `src/time/due_times.ts`, unchanged, because two
  components need it and neither may import the other's. Schedules imports it through `src/core/api/time.ts`.
  Reminders' own rule, that minute and hour are one number each, stays in its model: after `parseCron`, the first two
  fields must be plain digits.

### The reminder's row

`intern_reminders_entries`, created by Reminders' migration 1:

| Column | Holds |
|---|---|
| `number` | `INTEGER PRIMARY KEY`: the reminder number. No row is ever deleted, so none is reused |
| `call_key` | `UNIQUE`: `<conversationId>:<callId>` of the set call |
| `text`, `at`, `cron` | The text, and one of the two dates |
| `due_at` | The due time that comes next or is owed; null once the reminder has ended |
| `state` | `waiting`, `sent`, `not_sent` or `cancelled` |
| `recipient_kind`, `recipient_address` | The kind, and the address a `sender`, `mailbox` or `address` reminder was set with |
| `origin` | JSON: the front desk and its way in, or the job's id and short number, asked or decided, and the original email's account, `Message-ID`, `References`, sender, subject and date |
| `origin_key` | The account and the original email's identity, for REQ-006's repeat rule; null for the front desk |
| `late_since`, `late_reason` | `late_since` is set when a look finds it can't send, or at the start when the due time passed while the daemon wasn't running, then with no reason; both are cleared when the due time ends or a change of the date drops it. The reminder is late exactly while `late_since` is set |
| `last` | JSON: the last outcome. Beside it, `sending`: where an email goes and the sending account's address, written before Email is asked and gone once the due time ends. An outcome settled after a crash takes its addresses from it, because the settings may have changed and Email's row holds only the account's name |
| `created_at` | When it was set |

- **Setting once.** One transaction looks up `call_key`, applies the repeat rule and inserts. A call run again finds
  its row and returns it (REQ-019). The change and cancel tools use `jobs.resultOnce`.
- **The thread headers are copied** into `origin` when the reminder is set. So a reply in the thread needs neither the
  saved email nor the mailbox at the due time, after a removal or an import too.
- **What is worked out, not stored:** the address and the account it would go to now, and whether it owes an email.
  `nextDueAt` of a late recurring reminder is the first due time after now. The count `notSent` compares the time of
  each last outcome with the clock at the read, so nothing has to run when its 7 days end.

### What Email gives Reminders

`MailComponent` gains `reminderMail`, an object with four functions. It exists from the component's creation, and each
call reads the component's context, as the mail tools do.

| Function | Does |
|---|---|
| `settings()` | The accounts (name, address, kind, whether each can send, an owned account's trusted list, its status and last error), the notice settings, and `allows(account, address)`, which is the allowlist rule of `mail_model.ts` |
| `readOriginal(which)` | Reads one email and returns its account and the account's kind, `Message-ID`, `References`, sender, subject, date, and three facts: it is automatic, it is a reminder email, it answers one |
| `outcomeOf(key)` | The outcome of a send with that key, or nothing |
| `send(mail)` | Sends once and returns `sent`, `refused` with the server's answer, `unknown`, or `waiting` with a reason |

- **The original email** is the job's first saved email, another saved email of the job named by its saved path, or a
  mailbox message named as the mail tools name one (account, folder, UIDVALIDITY, UID). The first two are read from the
  `intern_mail_messages` rows, and the third over the tools' connection. A mailbox message is refused to an agent whose
  seat has no mail tools; `conversations.read` of the component API gains the seat's tool names for this check.
- **`send` keeps ADR-001's order.** It returns a known key's outcome first. An account that isn't `ready` answers
  `waiting` and writes nothing. Otherwise it composes, writes the row as `sending`, calls `sendRaw`, and writes the
  outcome. `not_taken` deletes the row and reports the account failing, so S-009 REQ-005's retries decide when it is
  ready again. The row holds no raw bytes and no Sent folder copy is made, as for the daemon's other mail.
- **Refused for good.** The refusal and the notice to the notice address are one transaction, unless the email went to
  the notice address. The notice is an ordinary `owed` row with no job, which the account's sender sends.
- **The account's kind when the account is gone.** Intake writes the kind of the account an email came through on
  its saved row, `intern_mail_messages.account_kind` (`owned` or `monitored`), in the transaction that saves it; the
  kind of an account can't change while it exists (S-009 REQ-001), so it is never written again. Email's stored kind
  by account name, `intern_mail_account_kind`, can't serve: a removal forgets it, and the name may come back with
  the other kind. `readOriginal` of a saved email takes the kind from the row. A monitored one has the address of
  the account the file holds under its name when that account is monitored, and no address when the file holds none
  or an owned one: the account is gone. `recipientOf` makes a monitored email with no address a `notice` reminder
  with no account, whoever asked, so it goes to the notice address from the notice account and never to the sender
  (S-009 REQ-030, S-011 REQ-005). A mailbox message is read over a connection, so its account exists and its kind is
  the configured one.
- **The header.** `composeMessage` takes `autoSubmitted`, which adds `Auto-Submitted: auto-generated`;
  `MAIL_HEADERS` gains the name, and `parseMessage` returns the header's value.

**Email's tables.** A migration rebuilds `intern_mail_outbox`, because SQLite can't drop `NOT NULL` from a column: it
creates the new table with `job` nullable, copies every row with its `rowid`, which is the sending order, drops the old
table and renames the new one, then indexes `message_id`. A row with no job writes no history entry and no thread row,
also in `markAccountRemoved` and at step 7. No core table changes, so `JOB_SCHEMA_VERSION` stays. Email's migration 6
adds `account_kind TEXT NOT NULL DEFAULT 'owned'` to `intern_mail_messages`, after CR-013's migration 5
(`intern_mail_skips`). The default is right for every older row: no release before it saved a monitored account's
email.

**Intake.** Right after it parses an email, `takeIn` checks whether the `Message-ID` is that of an outbox row of the
kind `reminder`. If so, one transaction advances the highest UID, as for a message that is gone: nothing is saved,
routed or changed on the server (S-009 REQ-030).

### The look

- **The start comes first.** At step 8, before the listeners open, the component goes once through the `waiting`
  reminders whose `due_at` has passed, and sends nothing. It asks `outcomeOf` for the stored due time: a known outcome
  is settled, as after a crash between Email's write and the reminder's. Whatever is still overdue then passed while
  the daemon wasn't running, so it gets `late_since` with no reason, a recurring one at its latest passed due time. No
  client can be connected yet, so every first read shows it late. The next look sends it or adds the reason.
- The look runs at each whole minute of the clock and when a mail account turns `ready`, from step 8 on, and does
  nothing while the daemon isn't ready. Looks run one at a time, and a trigger during one runs another after it. A look
  starts sends and doesn't wait for them, so a server that hangs delays no later look (REQ-020). A stop ends the looks,
  begins no further send and waits for every send in flight within the stop bound, as the outbox does.
- For each `waiting` reminder whose `due_at` has passed and whose email isn't being sent, it settles a known outcome of
  that due time, moves a recurring one to its latest passed due time, and works out the recipient and account. Then it
  starts one run for each account that has reminders to send and no run yet.
- **An account's run** sends its reminders one after another, and the runs of different accounts go side by side, so a
  server that hangs holds up only its own. Before each send, the run claims the reminder: it reads the row again and
  passes over one that is no longer waiting and due, is already being sent, or now goes from another account. Then it
  calls `send` with the key `reminder:<number>:<due time in UTC>`, so two sends of one key never overlap. A look
  passes over an account whose run still goes, which makes none of its reminders late, and one more look follows when
  that run ends. A run that no look passed over starts no look when it ends, and a look that follows a run asks no
  busy account for another one, so failing accounts cause no loop of looks.
- **Settling.** An outcome is written to the reminder's row in one transaction, which also sets the state or the next
  due time, and publishes the delta after it. `waiting` sets `late_since` and the reason. A missing setting is found
  before `send` and handled the same way. With the owed due time and the reason unchanged, nothing is written or
  published. The next due time is the first one after the due time that ended, not after now, so later missed ones
  still send their one email.
- **A change during a send.** A recurring reminder may change while its email is being sent. If its `due_at` is no
  longer the one that was sent, settling writes the last outcome only, and a send that has to wait is dropped.
- **Cancel and change** are refused `conflict` for a one-time reminder named in the sender's in-memory set of sends in
  flight. The set needs no saving: after a crash, the outbox row says the same. The cancel's check and write, and the
  sender's claim of a reminder, run in one serial section, so no email starts after a cancel returned.
- **The sending account stays** the one the table names when the address falls back to the notice address: a `sender`
  reminder of the account `sales` that `sales` no longer allows goes to the notice address from `sales`.

### Tools and what agents are told

| Tool | Offered | Replay |
|---|---|---|
| `set_reminder`, `change_reminder`, `cancel_reminder` | the front desk | not replayed |
| `list_reminders` | the front desk | `safe` |
| `set_email_reminder` | a job's conversation: the lead when the job came by email, and every seat whose role names `mail` | not replayed |
| `read_clock` | wherever one of the two set tools is offered | `safe` |

- **Offering.** The front desk's names join `FRONT_DESK_TOOL_NAMES`. `set_email_reminder` and `read_clock` join what
  `resolveSeat` expands `mail` to in a job. For the lead of an email job, a request that came by email or a monitored
  account's triage job (origin `mail_triage`), `writeSeat` in `src/host/seating.ts` adds the two names, because only
  there are the conversation's origin and lead flag known; every seat change goes through it. So an agent that may not
  set a reminder isn't offered the tool, which S-004 REQ-013 asks for, where `mark_request` is offered to all and
  refused.
- **Seats written before this version.** A stored seat lists its tools by name, and the front desk is seated once, so
  an upgrade alone would never offer it a new tool. `offerPlaceTools` in `src/host/seating.ts` runs at step 7 beside
  `upgradeEnabledSkills`, at every start: each conversation that isn't closed gets the names its place offers and its
  seat lacks, in one commit, in the stored seat and in the agent's tool selection. A seat that lacks none commits
  nothing. A job's seat that holds a mail tool counts as one whose role names `mail`. It keeps no record of having
  run, so it also serves the next tool a version adds.
- **The way in.** The component API's `conversations` gains `latestWayIn`, the function the desk's tools use today, for
  the origin of a front desk reminder.
- **The guidance is in the tool descriptions.** They ship in the program, reach exactly the agents offered the tool in
  any role, also where the team edited an instruction file, and change no prompt bytes between requests. The shipped
  `desk` instructions gain one bullet, because they tell the front desk to turn every request for work into a job. The
  `triage` instructions don't change.
- **The date comes from `read_clock`**, which returns the local date, weekday and time of the component's clock. The
  system prompt can't hold it: its bytes must not change between requests (S-008 REQ-015). The set tools' descriptions
  say to call it before working out a date such as "Friday".

### Commands and pages

- **Commands.** `src/cli/reminders_commands.ts` and `src/cli/reminder_text.ts`, as the schedules group is built.
  `bob follow` prints nothing for `reminder_changed`.
- **The card** is `web/ui/components/reminders_card.ts`, placed in `DeskSide` after the next schedule fires. It reads
  `reminders.list` with the state `waiting` and the limit 3, whose answer also carries the counts, and reads again
  after a snapshot and after each `reminder_changed`, throttled as `useNextFires` is.
- **The page** is `web/ui/pages/reminders.ts` with the pure model `web/ui/model/reminders.ts` and a style file of its
  own. `routes.ts` gains the address and `LINKS` in `shell.ts` gains nothing.
- **Documentation.** The module structure and the durability rules of `coding_guidelines.md` gain Reminders with the
  code. `docs/manual/reminders.md` is also copied into the `about-the-intern` skill and named in its
  `SKILL.md`, and joins the page list of `test/unit/about_the_intern_skill.test.ts`.

### Seams and deferred decisions

- **Volatile: what a reminder is sent through.** Email is the only channel today. `send` takes a key, a recipient, a
  subject and a text and returns an outcome, so another channel would be another function at the wiring.
- **Volatile: how well agents choose asked or decided, and when to set one.** Only tool descriptions hold it.
- **Stable:** due times. They get the plain function Schedules already uses, and no seam.
- **Deferred:** setting reminders on the page and from the command line (REQ-017, REQ-018); the set rule is a function
  apart from the tools, so an operation can call it. Also retention of old rows, for which no spec has a rule yet.

### Checks

| Criteria | Method and scope | What the product exposes |
|---|---|---|
| AC-002.1, AC-002.2, AC-005.2 | Unit tests of `reminder_model.ts` with `process.env.TZ` set, as `schedule_time.test.ts` does; one service test of a refusal | The time as an argument |
| AC-001.1, AC-003.1, AC-004.1, AC-004.2, AC-006.1 to AC-006.3, AC-010.1, AC-016.2 | Service tests on the fake model with the mail rig | Each model request, which the fake model records already |
| AC-005.1, AC-005.3, AC-007.1, AC-007.2, AC-008.1, AC-009.1 to AC-009.3, AC-010.2, AC-011.1, AC-015.1, AC-015.2, AC-020.1, S-009 AC-030.1, AC-030.2 | Service tests against the fake mail server under the test clock | The accounts layer's test clock |
| AC-019.1, AC-019.2 | Service tests that kill the daemon process | `RemindersComponentOptions.afterWrite`, test-only, with the points `reminder-set` and `reminder-due` (found due, before Email is asked), and Email's `mail-sending` and `mail-sent` |
| AC-021.1 | A service test with two instances, as `mail_export_import.test.ts` | Nothing new |
| AC-012.1 | A command-line service test | Nothing new |
| AC-013.1 | A web test; the daemon counts the 7 days, so the test moves the daemon's clock, not the browser's | The accounts layer's test clock |
| AC-014.1 | A web test | Nothing new |
| AC-016.1, AC-022.1 | Inspection | Nothing new |
| The rebuilt outbox | A service test that starts the daemon on a file of the version before, holding rows of every state, as `mail_removal_migration.test.ts`: every row, its order and its owed sending are kept | Nothing new |
| S-001 AC-003.8 (`offerPlaceTools`) | A service test that starts on a stored front desk seat and an open email job's seat without the new names, and on a job's seat that holds the mail tools | Nothing new |

## Installation and service setup

This is how S-010's behaviour is built. A requirement number with no spec named in this section is S-010's. The
durable parts are in
[ADR-012](../ai-team/decisions/ADR-012-the-service-runs-the-current-version-through-a-stable-link-and-a-hold-file-keeps-it-stopped.md)
(the registration and the hold file) and
[ADR-013](../ai-team/decisions/ADR-013-installed-versions-share-one-versioned-layout-and-resume-each-other-s-operations.md)
(the layout every version shares, the journal, the handed-down owner lock and the startup report), and the module rule
in [ADR-005](../ai-team/decisions/ADR-005-commands-load-no-daemon-code-unless-they-run-it.md) decision 2. The release
form is `docs/development/release_form.md`'s form B, which the product owner accepted for S-010.

```
 tag X.Y.Z on main ─► release workflow: verify ─► checks ─► bundles ─► publish: GitHub Release, 5 assets
                                                                                    │
 install.sh ── download, check, unpack ──► ~/.local/lib/the-intern/  ◄──────────────┘
                                            versions/0.1.0/  versions/0.2.0/      (bin/bob, node/, app/)
 ~/.local/bin/bob ─► current/bin/bob        current ─► versions/0.2.0   previous ─► versions/0.1.0
                                            service.json  service.hold  install.lock  operation.json
 systemd user unit or launchd daemon ─► current/bin/bob serve, with the directories service.json fixes
                                            │ writes
                                            ▼
 <state dir>/startup.json                   <state dir>/upgrades/: pre-upgrade copies, set-aside databases
```

### Modules

| Module | Holds |
|---|---|
| `src/cli/install_commands.ts` | The `service` group (`install`, `remove`, `status`) and the top-level `upgrade`, `rollback` and `uninstall`, as `CommandSpec` entries. Each `run` loads its code from `src/install/` by a dynamic `import()` (ADR-005 decision 2) |
| `src/install/install_model.ts` | Pure: version parsing and order, the platform check, each command's refusals, the step order of an upgrade and a rollback, the resume rule, and the classification of a startup report |
| `src/install/program_layout.ts` | The program folder's paths, the version folders and the atomic switch of `current` and `previous` (ADR-013 decisions 1 and 2) |
| `src/install/operation_journal.ts` | `operation.json`: written atomically, read, and resumed (ADR-013 decision 4) |
| `src/install/release_source.ts` | The download location: finding the latest release, downloading an asset, checking it against its `.sha256` file, and unpacking it with the system's `tar` |
| `src/install/service_manager.ts`, `systemd_service.ts`, `launchd_service.ts` | Register, remove, stop, start and read the state of the service; the unit and plist are rendered by pure functions; the supervisors' commands go through an injected command runner (ADR-012) |
| `src/install/state_copy.ts` | The pre-upgrade copy, setting a database aside, putting back the configuration file and the internal folder, and running the previous version's import step (ADR-013 decisions 5 and 7) |
| `src/install/ready_wait.ts` | The 60-second wait: `daemon.status` through the client library over the registration's runtime directory, and the startup report |
| `src/install/upgrade.ts`, `rollback.ts`, `uninstall.ts`, `service_commands.ts` | Each command's steps, the questions it asks, and what it prints |
| `src/daemon/startup_report.ts` | The startup report's format, written by the daemon and read by the installation commands (ADR-013 decision 6). Imports only Node modules |
| `src/daemon/ownership.ts` | The lock mechanism, shared by the owner lock and `install.lock`; a lock holding the checker's own pid is stale unless this process holds it through an unreleased handle (B-056); the owner lock is handed to the import step by `BOB_OWNER_LOCK_TOKEN`, which only `importDatabase` accepts |
| `release/` | Release tooling, outside `src/`, so no bundle carries it: `check_release.ts`, `build_bundle.ts`, `install.sh`, `release_notes.md`. `tsconfig.json` and `biome.json` include the folder |

### The bundle

- **Layout.** `the-intern-X.Y.Z-<platform>.tar.gz` unpacks to one folder holding `bin/bob`, `node/` and `app/`.
  `node/` is the official Node build for the platform (`bin/node` and its licence; no `npm`, headers or docs). `app/`
  holds `package.json`, `package-lock.json`, `README.md`, `src/`, `web/ui/` and the production `node_modules/`.
- **Launcher.** `bin/bob` is a POSIX `sh` script. It finds its own real folder through the links, then runs
  `exec <folder>/../node/bin/node <folder>/../app/src/cli/bob.ts "$@"`, so a command keeps its version's files while
  `current` moves (ADR-013 decision 1).
- **Node.** The version of the Node that runs the build job (`process.version`), which is the one CI tested with, from
  `https://nodejs.org/dist/`, checked against that release's `SHASUMS256.txt` before use.
- **Dependencies.** One `npm ci --omit=dev --ignore-scripts` serves both platforms. No production package is platform
  specific (no `os` or `cpu` field in the lockfile, checked on 2026-11-22), and the two packages with install scripts
  (`protobufjs`'s version notice and `@google/genai`'s `prepare`, which runs only for git installs) need neither.
  `@earendil-works/pi-tui`'s prebuilt files for every platform ride along unchanged.
- **Version.** `app/package.json`'s version is the release's, which the release workflow checks against the tag, so
  `bob status` reports it (S-002 REQ-020).
- **Build.** `release/build_bundle.ts <platform> [--version X.Y.Z] [--patch <file>]` stages the folder and writes the
  archive with GNU `tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=<commit time>`, then the `.sha256`
  file in `sha256sum` format. It fails when an archive is over 150 MB (REQ-015). Both platforms build on the Linux
  runner: only `node/` differs. `--version` and `--patch` are for test bundles only (see Tests).

### The program folder and the download location

- **Paths.** `~/.local/lib/the-intern/` on both platforms, and the link `~/.local/bin/bob` (ADR-013 decision 1). The
  install script and every installation command refuse a home path with a `node_modules` segment, and a program folder
  that overlaps an instance directory. Every folder they create is `0700` and every file owner-only (`umask 077`).
- **Download location.** Without `BOB_RELEASE_URL`, an asset is
  `https://github.com/aurora-firmware/the-intern/releases/download/X.Y.Z/<asset>`, and the latest version is the tag
  that `https://github.com/aurora-firmware/the-intern/releases/latest` redirects to. With it, an asset is
  `<BOB_RELEASE_URL>/X.Y.Z/<asset>` and the latest version is the tag written in the text file
  `<BOB_RELEASE_URL>/latest`. A value starting with `/` or `file:` is read from disk, `http:` and `https:` with
  `fetch` (with `curl` in the script).
- **Checking.** A bundle is downloaded into a `.staging-*` folder of the program folder, checked against its `.sha256`
  file (a missing file is a refusal), unpacked there, checked to hold `bin/bob` and the expected version, and renamed
  into `versions/` (REQ-013). A failure removes the staging folder.

### The install script

`release/install.sh` is POSIX `sh`, so it runs under `dash` and macOS's `sh`. The release workflow writes the release's
version into the copy it publishes, so the script installs its own version unless `--version` names another. Its checks
are functions that take the platform facts as arguments: the system and machine (`uname -s`, `uname -m`), the C library
(`getconf GNU_LIBC_VERSION`, which fails on musl), systemd as the init system (`/run/systemd/system`), and the user id
(`id -u`). It runs `main` only when `BOB_INSTALL_LIB` is unset, so unit tests source it and call each check. Installed
means `current` exists; a `~/.local/bin/bob` that isn't the script's own link is a refusal too. It downloads with
`curl -fsSL`, checks with `sha256sum -c` or `shasum -a 256 -c`, and removes its temporary folder on every exit
(`trap`). It never runs `sudo`.

### Service registration

ADR-012 gives the unit, the plist, the hold file and the record. Every installation command but `bob service status`
takes `install.lock` first and then finishes any operation `operation.json` shows (ADR-013 decisions 3 and 4);
`bob service status` takes no lock and changes nothing. The rest:

- **`bob service install`.** It resolves the instance directories (S-002 REQ-006) and the pi agent folder from its
  environment, or takes them from `service.json` when it exists (REQ-004: run again, it changes nothing else). On
  Linux it checks `systemctl --user` reaches the user manager, turns lingering on (as itself, then through `sudo` on a
  terminal, `sudo -n` without one), then writes the unit and the record, runs `systemctl --user daemon-reload`,
  `enable` and `start`. On macOS it writes `<state dir>/service.log` and the record, then runs one `sudo /bin/sh -c`
  that installs the plist as root and runs `launchctl bootstrap system`. A refusal at any of these steps undoes the
  ones before, so nothing stays registered. It then waits for ready.
- **The log command** it names on failure: `journalctl --user -u the-intern.service` on Linux,
  `tail -n 100 <state dir>/service.log` on macOS.
- **`bob service status`.** `registered`: the unit file exists and `systemctl --user is-enabled` answers, or the plist
  exists. `startsAtBoot`: registered and enabled, and on Linux lingering is on (`loginctl show-user <user> -p Linger`);
  on macOS the label isn't in `launchctl print-disabled system`. `running` and `version`: `daemon.status` over the
  record's runtime directory. The directories come from `service.json`. The text form also names the current and
  previous versions, a hold, and an operation `operation.json` shows was cut off.
- **`bob service remove`** stops the service, removes the unit (`disable`, then `daemon-reload`) or the plist
  (`launchctl bootout system/<label>` and the file, in one `sudo` call), and removes `service.json` and the hold file.

### Upgrade and rollback

Both commands take the lock and finish a cut-off operation first, as every installation command does. The journal's
step names are also the names the test hook takes.

- **`bob upgrade`.** It refuses when `service.json` is missing, when the owner lock's pid isn't the service's daemon
  (ADR-012 decision 6), and for an older version; an equal version is "already on". It downloads and checks the bundle
  into `versions/`, asks, writes the journal, then runs `held` (create the hold file), `stopped` (stop the service),
  `owned` (take the owner lock), `copied` (the pre-upgrade copy, ADR-013 decision 7), `switched` (`previous`, then
  `current`), `released` (remove the startup report, release the lock, remove the hold file, start the service), and
  `ready`. On ready it removes the older copies that REQ-008 doesn't keep, and the journal.
- **A step fails before the switch.** `runSteps` (`src/install/upgrade_steps.ts`) catches the error of `held` to
  `switched`, of the journal writes between them and of the owner lock's retake on a resume, when `current` still names
  `journal.from`. `recoverOldVersion` (`src/install/abort_recovery.ts`) then sets `previous` back to
  `journal.previousBefore` when the switch had begun, rewrites the journal with `lastStep: null` (a kill during the
  recovery resumes from `held`), releases the lock and the hold file, starts the old version and waits, removes the
  journal, and renames and removes the unused new version. `takeCopy` removes its own `.partial-` folder when it fails and
  never a completed copy. Each recovery step records its own failure in the message and goes on, so the original error
  stays first. When the old version isn't ready, the hold file stays off and the message holds the log command. When the
  lock or hold file can't be removed, the journal stays and the next installation command resumes. A failure after the
  switch isn't covered here; `ready` follows the next bullet.
- **A resume after a kill in `released`.** `released` removes the hold file and starts the service before the journal
  records it, so a kill there leaves a running daemon that holds the owner lock. `runSteps` retakes the lock on a
  resume; when it is refused and the hold file is gone, it holds, stops the service and takes the lock again, then
  runs `released` and `ready`. A refusal with the hold file present is a foreign owner and stays a refusal.
- **Free space.** `checkFreeSpace` (`src/install/free_space.ts`) runs after the version checks and the download and
  before the question and the journal: it refuses when the state directory's free bytes are fewer than the bytes to
  write plus the database's `-wal` size, with no margin. `bob upgrade` writes the database file's size, `bob rollback`
  the copy's database size. The refusal names both numbers, removes a version this run downloaded and never stops the
  service. An unreadable free space lets the command go on. `readFreeSpace` on the inputs replaces `statfs` in a test.
- **Not ready.** The wait ends on ready or after 60 seconds, whatever the supervisor's restarts do in between. The
  command then reads the report (ADR-013 decision 6), holds the service again (`held`, `stopped`, `owned`) and
  branches:
  REQ-008's question when the database was refused as unreadable (yes on no terminal); otherwise, and on yes,
  REQ-007's switch-back: set the database aside when it was opened, switch `current` and `previous` back, run the
  previous version's import step, put back the configuration file and the internal folder, start, wait, and remove the
  failed version. On no: set the database aside, mark the copy kept in `copy.json`, start the new version and wait.
  A start that the service manager refuses in `released`, once `current` names the new version, is the same branch: `runSteps`
  releases the owner lock and returns the error as a not-ready outcome that did not open the database, and the switch-back follows.
- **`bob rollback`.** It refuses without a previous version, without a copy whose `from` and `to` match `previous` and
  `current`, and without a terminal or `--yes`. It reads the copy's time for the warning, asks, writes the journal, and
  runs `held`, `stopped`, `owned`, `set-aside`, `switched`, `imported`, `restored`, `released`, `ready`, then removes
  the version it left and the `previous` link. A step that fails in `held`, `stopped` or `owned` is recovered with the
  same `recoverOldVersion`, which restarts the current version and removes no version and no copy. From `set-aside` on
  nothing restarts, since a start could create an empty database: the hold file and the journal stay, and the message
  says `bob rollback` continues once the cause is fixed.
- **Putting files back.** The configuration file is replaced by a copy written beside it and renamed; when the copy
  holds none, the file is moved into the upgrades folder beside the set-aside database. `instructions/` and `skills/`
  are copied into a staging folder in the data directory, the current ones are renamed aside, the copies renamed in,
  then `shipped-files.json` is replaced, then the aside folders are removed. Each part is a journal step, so a resume
  repeats only what was cut off.
- **Questions** go to standard error and read standard input only on a terminal (S-005, Command line rules).

### `bob uninstall`

It finishes a cut-off operation, stops and removes the service as `bob service remove` does, turns lingering off when
`service.json` says it turned it on, asks whether to keep the data, removes `~/.local/bin/bob` when it is the program's
link, and removes the program folder last, since the command runs from it. With removal chosen, it removes the four
instance directories `service.json` names (the environment's when there is no record), the instance's own pi agent
folder with the state directory, and never an external pi agent folder (S-010 REQ-010).

### Releases

- **`.github/workflows/deploy.yml`** becomes the release workflow, on tags `[0-9]*`. `verify` runs
  `release/check_release.ts`: the tag is `package.json`'s version (a pre-release part such as `-rc.1`
  included), and the tagged commit is an ancestor of `origin/main` (checkout with `fetch-depth: 0`). `checks` calls
  `build.yml` (which gains `workflow_call`), so a release runs the same checks as a change, the installation cycle
  included. `bundles` builds both bundles, their `.sha256` files and the stamped `install.sh`, and uploads them as an
  artifact. `publish` needs all of them and runs `gh release create X.Y.Z <the 5 assets> --verify-tag --title X.Y.Z
  --notes-file release/release_notes.md`, with `--prerelease` for a tag with a pre-release part. The GitHub CLI comes
  from Debian's packages in the job's container.
- **Permissions.** The workflow sets `contents: read`; only `publish` sets `contents: write`, with `GH_TOKEN` from
  `GITHUB_TOKEN`. A failure in any job before it publishes nothing, and a tag that already has a release fails
  `gh release create`.
- **Release notes** say that macOS on Apple silicon isn't yet verified on a real Mac (S-010 Exclusions).

### Tests

- **Unit tests** (`test/unit/`) cover `install_model.ts`, the unit and plist renderers, every supervisor command path
  on both platforms with a fake command runner (refusals of AC-004.3 included), the lock and its handover, the journal
  and resume, the startup report, `check_release.ts`, and `install.sh`'s checks, sourced in `sh` with the facts as
  arguments.
- **The installation cycle** (`test/install/`, `npm run test:install`, not part of `npm test`) runs the commands of
  real bundles under systemd. `test/install/build_test_bundles.ts` builds linux-x64 bundles from the checkout with
  `release/build_bundle.ts`: `0.1.0`, `0.2.0`, and variants of `0.2.0` made by `--patch` files of exact text
  replacements (each must match once), for a startup that fails before the database and a job schema older than the
  database's. The product carries no failure switch. It lays them out for `BOB_RELEASE_URL` with a `latest` file.
- **The rig.** `test/install/Dockerfile` is a `debian:bookworm` image with systemd, `dbus-user-session`, `curl` and
  `ca-certificates`, and no Node. `test/install/run_cycle.sh` builds the bundles in `node:26.15.1-bookworm`, starts the
  image privileged with `/sbin/init`, creates an account `tester` without `sudo`, turns its lingering on as root (the
  setup step), and runs the tests as `tester` with `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` set. The test
  runner is the test bundle's own `node`, at a path not on the `PATH` the commands get, so the commands find no Node
  (AC-002.1).
- **The fake model.** `test/install/fake_model_server.ts` answers OpenAI-style chat completions on the loopback, each
  reply a pure function of the transcript. The test's pi agent folder names it in `models.json` and `settings.json`, so
  the shipped daemon reaches ready and runs jobs with no test code inside it.
- **The test hook.** `BOB_INSTALL_TEST_STOP_AFTER=<step>` makes an upgrade or rollback write `stopped after <step>` to
  standard error after that journal step and wait for SIGUSR2 to go on. The cut-off cases (AC-012.1) kill it there
  with `kill -9`; AC-006.4 starts `bob serve` there, then sends SIGUSR2. The manual doesn't mention it.
- **CI.** `build.yml` gains the job `Installation Cycle`. It runs on the self-hosted runner's host, without a job
  container, because it starts the privileged rig with Docker, and runs `test/install/run_cycle.sh`. It blocks a merge
  like the other checks, and uploads `.tmp/test-logs/install.log` when it fails. Its last step removes the rig's
  container by name, also after a cancelled run, which kills the script before its own clean-up. `build.yml` runs on
  pushes to `dev-pi-durable`, `main` and `release/` branches, not on `pull_request`: the repository's policy refuses that event, which keeps
  a fork's code off the self-hosted runner. A pull request from `dev-pi-durable` into `main` shows the checks of the push.
- **B-056.** Its fix, a lock that holds the checker's own pid counts as stale unless the checking process holds it
  through a handle it has not released (known by the lock's token), is part of the shared lock mechanism, so it lands
  before or with `install.lock`, and before the cycle kills and restarts processes. The held-handle exception keeps a
  second acquisition in the same process refused, as the in-process service tests and `readOwnerLock` rely on.

## Work without a model

This is how CR-002 is built: the daemon starts, answers and accepts work when pi agent's settings name no default
model, and runs that work once they do (S-001 REQ-003, REQ-027; S-002 REQ-002, REQ-003; S-004 REQ-023; S-005
REQ-008 to REQ-010; S-006 REQ-011, REQ-023; S-007 REQ-006, REQ-008; S-009 REQ-007; S-010 REQ-004).
[ADR-014](../ai-team/decisions/ADR-014-a-conversation-with-no-model-waits-after-a-no-model-run-and-runs-once-the-daemon-seats-pi-agent-s-default.md)
records the design, and ADR-001 decision 4 lists its fact and its release.

```
 pi agent folder ──(read every 10 s)──► model runtime: current ModelRuntime, default model or none
                                             │ default appears                     │ noDefaultModel
                                             ▼                                     ▼
 input ──► Conversation.submit ──► run ──► no model? pi-durable ends it `no_model`   daemon.status, startup report
                                             │ (input stays in the transcript)
                                             ▼
                  run-end queue: seat has a model now? ──yes──► release
                                             │ no
                                             ▼
                  waitingForModel fact + intern.notice (one commit, once per period)
                                             │ the role has a model: daemon seats it, in `order`
                                             ▼                  team member reseats with a model
                  release: pending compaction, then a `continue` submission, in `order`
```

- **Seats with no model.** `resolveSeat` in `src/roles/role_model.ts` returns `model: null` when no override, role
  default or pi agent default names one, instead of throwing. `Seat.model` and `SeatSummary.model` are `string | null`,
  and seating stores `null` in the `intern.conversation` document and `model: null` in the pi-durable agent
  (`toAgentSpec` takes no model). A role's model that the registry doesn't hold gives no model either (Unknown
  configured models). Step 6 creates the front desk with no model like any seat. A schedule fire checks the resolved
  seat. A `null` model is the "no model" skip, and a run now creates its job as usual.
- **The model runtime watches by reading.** `src/models/model_runtime.ts` keeps the current pi `ModelRuntime` and the
  default it read. A 10-second timer reads `settings.json` and the size and modification time of `auth.json` and
  `models.json`. When any of them changed, it opens a new `ModelRuntime`, with pi's own credential store once
  `auth.json` exists and the no-login store before, and re-reads the default. A named default counts even when the
  registry doesn't resolve it: that is an unknown model (S-001 Definitions). The harness
  is opened with `models: () => current`, so later requests use the new runtime and requests already streaming keep
  the old one. `defaultChoice`, `checkModelChoice` and `listModels` read the current runtime too. After every reading
  that succeeded, the runtime tells its `onReading` listeners whether something changed, and the agents component
  follows with the unknown models' errors and the take-up (below). The timer stops with the
  daemon's stop hooks.
- **Status.** `daemon.status` carries `noDefaultModel`: `null` while a default exists, otherwise
  `{ piAgentDir, own, message }`. The message names the folder and says how to sign in through The Intern, or, for an
  external folder, that it is managed with pi. `bob status` prints the message, and the Status page and the banner on
  every page show it. The banner reads it from the `daemon.status` call the shared worker already makes every 10 seconds
  (ADR-007 decision 6), so it needs no feed delta.
- **Taking a run's input.** Nothing in the submit paths changes. pi-durable places the input, starts a run, and ends it
  in `prepare` with `no_model`, before the admission hook, so no worker thread is taken and the admission grant
  writes no start (S-004 REQ-005). The run's submissions settle `unanswered` with reason `no_model`.
- **The run-end queue.** Report delivery's serial run-end queue (`startReportDelivery` in `src/host/reports.ts`) sees a
  generation that failed with `detail.reason: "no_model"` first. If the seat has a model by now that the registry
  resolves, it releases the conversation at once. If the seat names a model the registry doesn't resolve, the run stays
  failed and gets the `unknown_model` notice. If the seat model is `null`, it commits `waitingForModel` and an
  `intern.notice` entry in one commit, unless the fact is already set. A `no_model` end that leaves the agent waiting
  delivers no report; a run that named an unknown model, on a seat that has a model, is reported as a failed run
  (CR-014). The turn-end rule (`src/jobs/turn_end_rule.ts`) hears run ends in a queue of its own, so the fact may not be
  committed yet when it checks: it skips a run end whose newest generation failed `no_model` with no model named, and
  counts a set fact as something to wait for. A run that named an unknown model is a turn end (Model errors and the jobs
  they block). A lead stopped by an abort is checked through `leadStopped`, not as a run end, so it still blocks. The
  fact is `{ order, compaction? }`: `order` is read in the fact's commit by a descending entry scan that stops at the
  newest `pi.assistant` or `intern.notice` entry: the smallest id among the entries passed that carry model messages
  (the first waiting input, or a handoff's tool result), or the notice's entry id when there is none. `compaction` is
  `{ instructions? }`. The run-end queue hears run ends through `watchInstance` only; it reads nothing from the commit
  that ended the run.
  A crash before the `unknown_model` notice of a failed run is repaired by `recoverWaiting` at startup step 7: it
  appends the notice when the conversation's newest run ended for an unknown model and no notice follows that run.
- **Compaction with no model.** `compactConversation` (team member) and the Compact mode of a handoff
  (`compactWithNote`) or an invocation check the seat first. With no model they set the fact with `compaction`, and
  the notice for a new period, in their own host commit. They create no compaction task. An invocation then submits
  its job prompt as usual.
- **Release.** `releaseWaiting(conversationId)` in a new host module, `src/host/model_wait.ts`, runs only when the
  seat has a model. It runs a pending compaction with `Conversation.compact` and waits for it. Then one commit reads
  `pi.live`, and when no run is active it admits pi-durable's `continue` submission (`Conversation.admit` with
  `{ type: "continue" }`), which starts a run with no new input, and clears the fact. When a run is already active, it
  only clears the fact, because that run reads the same transcript. It runs inside `inOpenConversation`, so a closed
  conversation is never released.
- **Taking up a model.** `takeUpModels` in the agents component runs after a reading that changed something and after a
  role change. It lists open conversations whose seat model is `null`: waiting ones in `order`, then the rest. For each
  whose role has a model now (`modelOf` in the role catalog: its own, or pi agent's default when it names none) it
  commits an ordinary seat write (`changeSeat`) with the same role and workspace, that model, and the daemon as actor.
  The seat keeps its thinking level, also one the model doesn't support. A seat with none gets the role's, or pi agent's
  default when the role names none. The write resets the enabled set to the role's defaults (S-008 REQ-006). Then it
  releases the waiting ones one at a time, starting the next once the admission lists the previous one as active or
  waiting, or its run has ended, and last it runs the rerun of the jobs a pi agent error blocked. A team member's
  `conversations.seat` or reset with a new seat that gives a waiting conversation a model releases it after the seat
  commit.
- **Abort and close.** An abort's commit and the closed-mark commit clear `waitingForModel`. The waiting input stays
  in the transcript, and its submission is already settled. After Ctrl-C, `bob chat` names each line it submitted that
  is still unanswered, `no_model` included, as dropped (S-005 REQ-009). A `no_model` submission keeps that state after
  its release answers it, so `bob chat` counts such a line as answered once the transcript it has read holds an
  assistant entry after the line's `intern.steer` entry, and doesn't name it.
- **Startup.** At step 7, before `host.resume()`, the agents component's repair hook sets the fact and the notice for
  each open conversation with no model and no fact that has an entry the model sees (an input, or a handoff's tool
  result) after its newest assistant entry and its newest `intern.notice` entry (`firstWaitingEntryId` in
  `src/host/model_wait.ts`), so input whose wait an abort ended is not set waiting again. It then gives each seat with
  no model its role's, and reconciles the unknown models' errors. Its `afterResume` releases each conversation with a
  fact whose seat has a model, in `order`. Job repair rule 1 already finds the `lead:<jobId>` submission of a waiting
  lead.
- **The notice entry.** `intern.notice`, data `{ notice: "no_default_model", text }` or
  `{ notice: "unknown_model", model, text }`, display-only, so the model never sees it. `model_wait.ts` asks the role
  catalog for the unknown model through a lookup that the agents component registers for the host.
  `conversations.entries`, the conversation feed (ADR-008), `bob chat`, `bob jobs follow`, the Front desk page and the
  Job page show its text like the other the-intern entries.
- **`bob chat`.** It reads `desk.get` when it opens. A seat with model `null` means the front desk has no model. Without
  a terminal it then submits every line without waiting, prints the notice from `daemon.status`'s `noDefaultModel`
  message (or a fixed text when it is `null`) once on standard error, and exits 1. When `modelErrors` holds the model
  that `roles.list` or `defaultModel` names for the desk's role as unknown, the notice names that model instead. On a
  terminal it prints the same notice and stays open. A piped line that ran on a seat with an unknown model has its
  `intern.notice` entry printed on standard error. When that entry doesn't come within a bound, `bob chat` prints a
  text of its own, so no such line ends silently. The text says only that the front desk had no model it could use for
  the line: by then the seat can have changed, and the line can wait or have an answer. A later `intern.notice` entry on
  the feed prints it again, and the answers stream once the front desk runs. A submission settled `no_model` is shown as
  waiting, never as an error.
- **`bob service install`.** It reads `noDefaultModel` from the ready startup report (ADR-013 decision 6) and prints
  the notice on standard error before exiting 0. It calls no operation for it. The daemon writes the field with its
  ready write from the model runtime's state.
- **Web pages.** Every page shows the no-model banner while `daemon.status` has `noDefaultModel`. A submission settled
  `no_model` is shown as waiting. No action is disabled for it.

## A job's answer (CR-004)

This is how CR-004's job's answer is built: S-004 REQ-025, S-003 REQ-017, S-005 REQ-004, REQ-006, REQ-009, REQ-010 and
REQ-015, S-006 REQ-003, REQ-004, REQ-008 and REQ-014, and S-009 REQ-015 and REQ-016.
[ADR-016](../ai-team/decisions/ADR-016-a-job-s-answer-keeps-its-files-in-the-database-and-front-desk-notices-are-rebuilt-from-the-jobs.md)
holds the durable decisions; this section adds the local design.

```
 lead's complete tool ── answer, files ──► stage each file: 1 MiB chunk per transaction (no position)
                                             │ unreadable path → error result, staged rows removed
                                             ▼
                      one job store transaction: answer_text, positions, Done, owed result reply
                                             │
        ┌────────────────────────┬───────────┴──────────────┬───────────────────────────────┐
        ▼                        ▼                          ▼                               ▼
  jobs.get, "job done"    jobs.answer.read ──► GET /jobs/<job>/answer/<n>   outbox: reply   desk_notices.ts
  (text, path, size)      (chunks, in order)   (network listener only)     with kept copies (page, bob chat)
```

### The job store

- **Schema version 8.** `intern_jobs` gains `answer_text`. `intern_answer_files (id, job, position, path, size)` holds
  one row per file, unique by job and position, and `intern_answer_chunks (file, seq, bytes)` its bytes, keyed by file
  and sequence. A partial index on `intern_jobs` covers the jobs whose origin names the front desk, for `jobs.list`'s
  `frontDesk` filter. The migration writes no answer, so every stored job has none (S-004 REQ-025).
- **The answer field.** `answer` is `{ text, files: [{ path, size }] }`, built from `answer_text` and the rows with a
  position, in position order. `jobs.get`, `jobs.list` and the `job_done` change carry it, and the instance feed's
  `job_done` delta passes it on (S-004 REQ-015). A Done job with no `answer_text` has no `answer`.
- **Not editable.** `answer` is outside `EDITABLE_FIELDS`, so `jobs.update` refuses it by name (S-004 REQ-004).

### Completing with an answer

- **The tool.** The complete tool takes `justification`, `answer` (text, required) and `files` (paths, optional), in
  place of `mailText`. An empty `answer` is an error result naming the answer, for every origin (S-004 REQ-013).
- **Staging.** Each path is resolved against `api.env.cwd`, the lead's workspace, as `readAttachments` in
  `src/mail/mail_send_tool.ts` resolves the send tool's paths. The tool `stat`s it, refuses anything but a regular file,
  then streams it with a 1 MiB `highWaterMark`, writing each chunk through a job store write of its own. A read error
  refuses the call with the path named. The original path stored is the resolved absolute path.
- **The completion.** `completeJob` passes the staged ids with the answer text to the job store's `complete` write,
  which checks that each staged row belongs to the job and has no position, sets the positions in the order the lead
  gave the paths, and writes `answer_text` with the resolution and the owed row (ADR-001 decision 4). A refusal or a
  failure before the commit removes the staged rows in a write of their own; a failed removal is logged.
- **A team member's `jobs.complete`** takes `answer` as text, in place of `mailText`. `bob jobs complete --answer` and
  the Job page's complete action pass it (S-005 REQ-004, S-006 REQ-004). It stages nothing.
- **Start.** The jobs component's start hook removes every `intern_answer_files` row with no position, with its chunks,
  in one transaction before the repair rules (ADR-016 decision 2).

### The answer file read and route

- **`jobs.answer.read`.** It reads the job by reference, then the file row at the position, and returns `name` (the
  original path's last part), `size` and `content`. `content` is an async generator that reads chunk `seq` 0, 1, 2 and
  on, one read each, in no transaction. The answer of a Done job never changes, so the reads need no snapshot.
- **The route.** `src/listeners/answer_route.ts`, a fallback of the network listener next to the export route, answers
  `GET /jobs/<job>/answer/<n>`. A path that doesn't match, or an `<n>` that isn't a whole number from 1, gets `404
  not_found` with the operations' error body. It calls `jobs.answer.read` with the listener's caller, so a refusal
  comes with its code: `not_found` (`404`) and `unavailable` (`503`) during startup and shutdown.
- **The response.** `200`, `application/octet-stream`, the size as `Content-Length`, `Cache-Control: no-store`, and
  `Content-Disposition: attachment` with `filename="<name>"`, where each character outside letters, digits, `.`, `-`,
  `_` and space becomes `_`, and `filename*=UTF-8''<name>` percent-encoded (RFC 5987). The body is
  `Readable.from(content)` piped to the response with back-pressure. A failure after the first byte destroys the
  response, as the export route does.
- **The log line.** `answer file download` with `wayIn`, `remoteAddress`, `remotePort`, the job's short number and the
  file's name (S-003 REQ-017).
- **Stop.** The route keeps its running responses. The network listener's stop hook destroys each, then waits for them
  to close, within the stop bound. The idle timeout stays on, so a stalled client ends as at `GET /export`.
- **The operation route.** `STREAM_ROUTES` gains `jobs.answer.read`, so `POST /operations/jobs.answer.read` is refused
  `invalid_input` with a message naming `GET /jobs/<job>/answer/<n>` on the network listener.

### The result reply

- **Owing it.** The mail policy's complete rule reads the answer where it read the mail text: a job with the request
  mark completed with an answer owes the result reply, key `result:<jobId>`, with the answer's text as `mail_text`;
  one completed without an answer writes the `not_sent` entry (S-009 REQ-015).
- **Composing it.** At step 2 of the sender, a `result:` row reads the kept copies of the job's answer through the job
  store and passes them to `composeMessage` as attachments under their names, `application/octet-stream`. Before the
  write, the outbox compares the composed bytes with the database's value limit, 1,000,000,000 bytes. A message over
  it turns the row `refused` with the daemon's reason in place of a server's answer, its `refused` history entry and
  the refused-mail notice, in one transaction, and is never sent (ADR-016 decision 5). A row sent once before keeps
  its stored bytes, as today.
- **The bound in tests.** The figure is `MAX_STORED_MAIL_BYTES` in `src/mail/outbox.ts`. `OutboxDeps` takes a
  test-only `maxStoredMailBytes` that replaces it, so S-009 AC-015.3 lowers it to a few KiB instead of attaching a
  gigabyte, as `readFreeSpace` stands in for the export route's free space.

### Front desk notices

`src/client/desk_notices.ts` imports only the client's types, so the page and `bob chat` load the same module (ADR-006
decision 4). It is given an `invoke` and the entries shown, and returns the notices to show, each with its place.

- **A notice.** `{ key, number, kind, at, reason?, resolution?, answer? }`, where `kind` is `blocked` or `done`, `at`
  the history entry's time and `key` the number, the kind and `at`. A Blocked notice comes from each `status` history
  entry whose `new` is `blocked`, with the `blockedReason` entry of the same `at`; a Done notice from the `status`
  entry whose `new` is `done`, with the job's resolution kind and its answer when it has one.
- **Tracking.** At start the model reads every page of `jobs.list` with `frontDesk: true` for `to_do`, `in_progress`
  and `blocked`, applying the deltas that came in meanwhile. `bob chat` starts it at the instance feed's first
  snapshot. The Front desk page starts it when the page opens, not at a snapshot, because the shared worker usually
  sends the first snapshot before the page is drawn; a later snapshot starts the catch-up, or runs a start that failed
  again. A `job_created` delta adds a job whose origin is a request with `frontDesk`, or a scheduled run the front desk
  started (CR-012). A job tracked at start keeps its
  `updatedAt` then as its baseline, in every mode. A `job_status_changed` to `blocked` or a `job_done` of a tracked job
  leads to `jobs.get`, which gives only the notices after the baseline; a `job_done` stops tracking it. The first page
  of `jobs.list` with `frontDesk: true` and no status gives the newest front desk job at start, which the catch-up
  stops at.
- **Rebuilding.** The model reads `jobs.list` with `frontDesk: true` and no status, newest first, every page, and
  `jobs.get` for each job whose `updatedAt` isn't before the history's bound (ADR-016 decision 6). Loading older
  entries on the page lowers the bound, and the model reads the jobs the new bound adds.
- **Placing.** ADR-016 decision 7. History times are ISO strings and entry times milliseconds, so the model compares
  `Date.parse(at)` with the entry's `at`.
- **Catching up.** A new instance snapshot after a `lagging` or lost feed starts ADR-016 decision 6's catch-up. The
  shown keys stay in memory for the page's or the command's life; a reload or a new `bob chat` rebuilds instead.
- **The Front desk page.** The page runs the model in its tab. It asks the shared worker for the instance feed, as
  the Board does, and gets its `instance-snapshot` and `instance-delta` messages. A notice renders as its own item
  among the entries, never as a transcript entry, with Download and Copy path for each file as on the Job page. The
  page holds its notices by key, so a notice that both a rebuild and a delta give shows once.
- **`bob chat` on a terminal.** It merges the rebuilt notices into the history it read before it cuts the history to
  its last `HISTORY_LINES` lines, and prints a live notice as it prints the front desk's entries. Its feed comes from
  `followFeed`, whose new snapshot after `lagging` starts the catch-up.
- **`bob chat` without a terminal.** It follows the instance feed while it runs and writes each new notice to standard
  error. It rebuilds nothing, so the baselines alone keep older notices out.
- **Text.** The command line prints a notice, `bob jobs show` and `bob jobs follow` through `job_text.ts`: the short
  number, how it ended or the Blocked reason, the answer's text, and each file's original path and size. Data an agent
  wrote goes through the same terminal-text cleaning as other agent text.

### The pages

- **Job page.** A Done job's answer renders first in the page's reading order, before the resolution's justification,
  the worklog and the history. Each file shows its original path, its size and two buttons.
- **Download.** It points a hidden same-origin `<iframe>` at the route, as the export download does, so a refusal
  before the first byte loads as a document and its `message` shows in place. The export download's frame logic is
  shared, not copied.
- **Copy path.** ADR-016 decision 8. The hidden text area is added to the page, used and removed within the click
  handler. The fallback field stays until the team member leaves it.
- **Tests.** AC-003.2's clipboard check clicks Copy path on `intern.test`, focuses a field the test adds and presses
  `ControlOrMeta+V`, then reads the field. The download check compares the saved file with the file at completion.

## One spelling of the thinking option (CR-009)

This is how CR-009 is built. The
command-line design above (Command line) and the command-line rules in
[coding_guidelines.md](coding_guidelines.md) cover it; it needs no ADR.

- **The option.** `ENTRY_OPTIONS` in `src/cli/schedules_commands.ts` declares `thinking`, and `INPUT_OF_OPTION` maps
  it to `thinkingLevel`, the input of `schedules.create` and `schedules.change`. `jobs_commands.ts`,
  `roles_commands.ts` and `conversations_commands.ts` already use that spelling and that mapping.
- **No alias.** `thinking-level` leaves both maps. `parseCommandLine` parses in strict mode, so `--thinking-level` is
  an unknown option: the `schedules` group's usage on standard error, exit 2, and no operation called (S-005 REQ-001).
  The group's usage lists its commands, not their options; `bob schedules create --help` and
  `bob schedules change --help` list `--thinking`.
- **No shared option table.** Each group keeps its own option entries, because each describes the thinking level in
  its own words. `--thinking` is a contract option name (S-005 REQ-001 as CR-009 amends it); the first check below
  keeps the spelling the same in every group.
- **Checks.** Both tests below verify S-005 AC-001.4, at unit scope; the product exposes nothing new for them.
  - One spelling: a unit test over `COMMANDS` (`src/cli/commands.ts`) that `jobs create`, `conversations seat`,
    `roles create`, `roles change`, `schedules create` and `schedules change` each declare `thinking`, none declares
    `thinking-level`, and the `--help` of each lists `--thinking <value>`.
  - The mapping and the refusal: a unit test of the `bob schedules` commands that runs `main` against the fake daemon
    socket (`test/support/fake_daemon_socket.ts`), as `test/unit/jobs_commands.test.ts` does. `create` and `change`
    with `--thinking low` send `thinkingLevel: "low"`; with `--thinking-level low` each exits 2 with the group's usage
    on standard error, nothing on standard output and no recorded call.
  - The manual: S-005 AC-017.1's inspection of `docs/manual/commands.md`, and S-008 REQ-017's unit test, which
    compares the copies in `src/shipped/skills/about-the-intern/manual/` with `docs/manual/`. The line in
    `release/release_notes.md`: inspection.

## Notices of the runs the front desk started (CR-012)

This is how CR-012 is built. ADR-016
decision 6, amended for CR-012, and the design of A job's answer (CR-004) above, Front desk notices, cover it; the
notice model, its rebuild, its placing and its catch-up stay as they are.

- **Which jobs.** A job is the front desk's when its origin names the front desk: a request with `frontDesk`, which the
  create job tool writes, or a scheduled run whose `onDemand` has `frontDesk`, which `schedules.run` writes for the
  front desk's run tool (The origin, under Schedules). A run a team member starts has `onDemand` without `frontDesk`,
  and a fired run has no `onDemand`, so neither is the front desk's.
- **The filter.** `jobs.list`'s `frontDesk` condition in `src/jobs/job_store.ts` becomes
  `coalesce(json_extract(origin, '$.frontDesk'), json_extract(origin, '$.onDemand.frontDesk')) IS NOT NULL`, with no
  check of the origin's kind. A follow-up origin has neither field. The column is unqualified: a partial index's
  `WHERE` cannot name the list query's alias `j`, and that query reads `intern_jobs` alone, so the one text serves both.
- **The index.** The partial index `intern_jobs_by_front_desk` covers `$.frontDesk` only, and SQLite uses a partial
  index only for a query whose conditions imply the index's own. A new core migration, job schema version 10, drops it
  and creates it again on `created_at` with the filter's condition as its `WHERE`, so the filter reads the index as
  before and the S-006 speed budgets (AC-018.2, AC-019.4) keep their cost. The migration writes no data: stored runs
  the front desk started already carry it in their origin. A release from before CR-012 then refuses the file by its
  newer version (S-004 REQ-001); the pre-upgrade copy covers a rollback (ADR-013).
- **One condition.** The filter's condition is one exported constant of the job store, `FRONT_DESK_ORIGIN_SQL`, and
  migration 10 writes the same text. A service test reads `EXPLAIN QUERY PLAN` of the filter's query and checks that
  it names `intern_jobs_by_front_desk`, so a change of either text that stops the index from serving fails a test.
- **Watching.** `src/client/desk_notices.ts` gains one exported function, `isFrontDeskOrigin(origin)`, true for the two
  origins above. The `job_created` delta tracks a job when it holds, in place of the check for a request with
  `frontDesk`. Everything else in the model reads `jobs.list` with `frontDesk` `true`, so it gets the runs through the
  filter.
- **The notice.** A run's notice is built as any notice: its short number `S-n`, its Blocked reason, or how it ended
  with its answer and files. The front desk agent gets nothing, as before (S-001 REQ-020).
- **Volatility.** Which jobs get a notice has changed twice by product owner decision (CR-004 left the runs out,
  CR-012 brings them in). The two places that decide it, the job store's constant and `isFrontDeskOrigin`, are the
  only ones to change next time; no other code tests an origin for the front desk.
- **Checks.**
  - S-004's new filter criterion: a service test of `jobs.list` with `frontDesk` `true`, extending
    `test/service/job_front_desk_filter.test.ts`, over a job the front desk created, a run its run tool started on the
    fake model, a run started with `schedules.run` and a job a team member created; with the query plan check above.
  - The migration: a service test that opens a database at job schema version 9 holding a run the front desk started,
    and finds it in the filter after the daemon migrates the file to version 10.
  - The delta: a unit test of `createNoticeWatcher` in `test/unit/desk_notices_watch.test.ts`, whose `job_created`
    delta of a scheduled run with `onDemand.frontDesk` is tracked and gives its Blocked and Done notices, and one with
    `onDemand` without `frontDesk` gives none.
  - S-006 AC-008.4 and AC-008.5: browser tests, with the fake model calling the front desk's run tool on an entry of
    the test clock's schedules, as `test/web/schedules.test.ts` sets them up. The product exposes nothing new.
  - S-005 AC-009.5 and AC-009.6: service tests driving `bob chat` on a pseudo-terminal on the fake model, as today.
  - The manual: every page that says which jobs get a notice or what the `frontDesk` filter keeps, today
    `docs/manual/front_desk.md` (Notices of the jobs it created, and On the web), `jobs.md` (the answer, and
    `jobs.list`'s `frontDesk`), `web_interface.md` (Front desk) and `commands.md` (`bob chat`), each with its
    `about-the-intern` copy, and `index.md` (Talking to the front desk), which has none: inspection, and S-008
    REQ-017's unit test comparing the copies. The pages link to the anchor `#notices-of-the-jobs-it-created`, so a
    new heading for that section changes the links with it.

## A removed mail account holds the mail its jobs owe (CR-011)

This is how CR-011 is built.
ADR-001 decision 4 (Held mail) and ADR-017 decision 2 (A hook may hold a change), both amended for CR-011, hold the
durable part; the Email design above (Owed mail and the outbox) and the job hooks (Daemon internals, Job hooks) cover
the rest. A requirement number with no spec named is S-009's.

- **The hold, in the core.** A core migration adds `intern_jobs.hold`, JSON or null: `{ line, then, reason?,
  completion? }`. `then` is `complete`, `block` or `resume`; `reason` is the Blocked reason before the line, for
  `block`; `completion` is `{ justification, author }`, for `complete`. It takes the next job schema version after
  CR-012's 10, whichever of the two is built later taking the higher one. A release from before it refuses the file
  (S-004 REQ-001); the pre-upgrade copy covers a rollback (ADR-013). `jobs.get` and `jobs.list` return `hold` as
  `{ line, then }`, the shape S-004 names, and only for a Blocked job: the core sets the column only with a block, or
  on a job already Blocked, and clears it at the release and at a cancel. A Done job whose reply is held, and an In
  progress job holding an owed email before its turn end, have none.
- **The delta of a hold (Gate 2 ruling, 2026-12-13).** It follows S-004 v0.26: REQ-015 and the "job changed" row of
  Interfaces, Exposed: feed events. A hold set with a block, a release that completes the job and a cancel publish the
  status deltas they publish today. Two writes change a job that stays Blocked: a removal's hold on a Blocked job
  (`holdBlocked`) and the release of a `then` `block` hold. Each changes the Blocked reason with no status change, and
  publishes "job changed" with the short number and the field `blockedReason`, the new reason, as the request mark's
  change already publishes a field the team doesn't edit (`JobChange`'s `fields` gain `blockedReason`). The Board sets
  the card's reason from it, an open Job page reads the job again (its `hold`, mail account and history, S-006
  REQ-003), and `bob jobs follow` prints it as any edit, `<n> edited: blockedReason`; `bob follow` prints no line for
  "job changed", as today (S-005 REQ-007), and the front desk notices ignore it, so a hold on a Blocked job is not
  told to the requester as a new block. The release of a `then` `resume` hold leaves the reason as it is and
  publishes nothing of its own: the resume `jobs.resume` writes next publishes the status change.
- **What the core does with it.**
  - Input: the check beside the closed check in `src/host/job_section.ts`, inside the job's serial section, refuses
    input to the lead of a held job with `JobHeldError`, `conflict`, naming the hold's line. `conversations.submit`,
    the `steer` tool, the front desk's steering tool and the component API's `conversations.steer` all pass through
    it, so nothing reaches a held lead and repair rule 3 never resumes a held job. The check guards the paths that
    place a team member's or an agent's input: the three paths of `src/host/steering.ts` (the steer, the held message
    and the continue of a parked lead) and the reject branch of `conversations.submit`, which calls `submitInput`
    directly and must pass the check in the section too. It is not part of every `inOpenConversation` call: an abort,
    a compaction or a model wait on a held lead goes on, as the abort of a held lead's run needs. It admits no input at
    all, `jobs.resume`'s included: the release clears the hold before `jobs.resume` delivers anything (below).
  - `jobs.resume`, checked in this order after the status check (a job that isn't Blocked stays `conflict`, as
    S-004 REQ-005 states) and before the hooks, so nothing is sent: with `mailAccount` on a Blocked job that isn't
    held, `invalid_input`; on a held job, without `mailAccount`, `conflict`, whatever its `text`; then, with a `text`
    on a held job whose `then` isn't `resume`, `invalid_input` (S-004's failed guard). With both, the job store asks the status-change hooks with the
    action `resume` and the account; a hook refuses with `JobChangeRefusedError`, which gains a code so the operation
    answers `invalid_input`.
  - The release transaction: the hooks' work, `mail_account` set to the named account, the hold cleared, and then, as
    `then` says: `complete`, the resume (the team member) and the complete (the hold's author, its justification, the
    answer already written), with the conversations closed after the commit as any complete; `block`, the Blocked
    reason set back to `reason`, whoever wrote it, and the job left Blocked and parked; `resume`, nothing more: the job
    is left Blocked, no longer held, its reason still the hold's line.
  - Release first, input after (Gate 2 ruling, 2026-12-13). Today `jobs.resume` delivers its text to the parked lead
    before it writes the resume. On a held job it delivers nothing before the release has committed: the hooks refuse
    an account inside the release, and a text that reached the lead of a job that stays held would break "no input
    reaches a held lead". For `then` `resume`, once the release has committed, `jobs.resume` goes on exactly as for a
    Blocked job that isn't held: it delivers the team member's text, or the note, with the resume's request id, then
    writes the resume by the team member. For `complete` and `block` nothing is delivered. A crash between the release
    and the delivery leaves an ordinary Blocked job, not held, its mail owed from the named account; a team member
    answers it as any Blocked job, and a repeated `jobs.resume` with `mailAccount` is refused `invalid_input`, as for
    any job that isn't held. A crash between the delivery and the resume is the case repair rule 3 already resumes.
  - `jobs.cancel` ends a held job as any Blocked job, and clears the hold.
- **Holding a change.** A status-change hook's answer may carry `hold: { line }`. For a lead's block, the core writes
  the block with the reason the lead gave, a blank line and the hold's line, `then` `block` and `reason` the lead's.
  For a complete, the lead's or a team member's `jobs.complete`, it writes a block in place of Done, with the daemon
  as author and the line as the reason, `then` `complete`, and writes `answer_text`, the staged files' positions and
  `completion` as the completion would; `answer` stays absent until the job is Done, and `jobs.answer.read` refuses a
  job that isn't Done `not_found`. A complete that would be held has the block's guard, checked before the write: an
  invoked conversation still running or awaited refuses the lead's tool with an error result, as S-004 AC-006.3, and
  a team member's `jobs.complete` with `invalid_input`, S-004's failed guard, so nothing but the lead is left to stop.
  The complete tool still ends the lead's run at its call. For `jobs.complete`, the core parks the lead as a block
  does and, after the commit, aborts the lead's run if it runs, with the internal abort the complete uses today, not
  the stop tool's, so no stop mark is set; the job is already Blocked, so the abort keeps its reason (S-004 REQ-008).
- **A held lead never runs.** At startup, beside rule 4, the repair aborts the unfinished run of a held job's lead,
  marked before `host.resume()` as rule 4's aborts are. It covers a crash between a held `jobs.complete` and its
  abort, and between a held tool call's write and the end of its run (S-004 REQ-018 as CR-011 amends it). A held
  complete's commit passes the `job-blocked` write point, before the park and the abort, so the crash tests stop the
  daemon there.
- **Holding at a turn end.** The jobs component offers a turn-end hook, `jobs.onTurnEnd`, asked by
  `src/jobs/turn_end_rule.ts` after a live stop mark and before REQ-008's rule, for an In progress lead that waits for
  nothing. A hook that answers a line makes the daemon block the job with it, held. The startup check of the rule asks
  it too.
- **The mail facts.** Email's next migration adds `intern_mail_removed_jobs (job PRIMARY KEY, account, address)`. The
  outbox gains the state `held`; `state` is text, so no migration changes it. Rows an earlier version turned
  `account_removed` stay so, final, and their jobs aren't held (CR-011, Existing instances: confirmed).
- **Removing an account.** The removal's transaction after the file write, `markAccountRemoved` in
  `src/mail/mail_store.ts`, writes a removed-account record for each job of the account that isn't Done, then, for
  each `owed` row of the account:
  - of a Blocked job of the account: the row turns `held` and the job is held in the same transaction, through the job
    transaction, `then` `block` and `reason` the reason it had, whoever wrote it, and the new reason that reason with
    the line;
  - of an In progress job of the account: the row turns `held`; the turn-end hook holds the job;
  - of a Done job of the account: the row turns `held` and the job's number joins the removal's result;
  - of a job that didn't come by the account: the row turns `account_removed`, as today;
  - of no job: the row turns `account_removed`.

  Each row of a job gets the `account_removed` history entry. At startup step 7, `settleMailRows` in
  `src/mail/mail_component.ts` does the same for each account that a job not Done, or an `owed` row, names and the
  file no longer holds, and logs a warning naming each Done job whose reply it held. Because a job that isn't Done
  still names the removed account, that step runs again at every later start, so the removal is idempotent: a job
  that already has a removed-account record gets no second one, and a rerun turns no row and logs no warning.
- **The mail policy** (`src/mail/outbox.ts`). A job with a removed-account record or a `held` row is the case:
  - a lead's block whose question would go to the sender: the mail text is required as today, the `question:` row is
    written `held` to the sender with the job thread's headers, and the hook answers a hold;
  - a lead's block of a job with a `held` row, with no question to the sender: nothing is written, and the hook
    answers a hold;
  - a complete, the lead's or a team member's `jobs.complete`, that owes a result reply, or of a job with a `held`
    row: the `result:` row, if owed, is written `held`, and the hook answers a hold;
  - a resume naming an account: refused unless the account is in the file, `owned`, with an SMTP host and not
    removed; the work turns the job's `held` rows `owed` with that account, deletes the record, and wakes the senders
    after the commit. The sender composes each row at step 2 from the named account and checks its allowlist again
    (REQ-012), so a sender the named account doesn't allow is held back with its notice.

  `mail_model.ts` writes the line from the account's name and the mail the job owes, as the CR's example reads
  (`heldMailLine`): its middle sentence names each held mail in the order held, "the result reply to …", "the
  question to …" or "an email to …"; the recipients of one mail are joined with ", ", and the mails as an English
  list, "A and B", "A, B and C".
- **Email replies.** Intake's `input` route treats `JobHeldError` as it treats `ConversationClosedError`: the route
  turns `related` and the email becomes a new triage job related to the held job, as the product owner decided
  (CR-011, Resolved 11). Once the hold is cleared, a reply reaches the lead again.
- **Surfaces.** `bob jobs answer --mail-account <name>` calls `jobs.resume` with the account and the text, if any.
  The Job page's answer form of a held job reads `mail.accounts.list`, offers the owned accounts with an SMTP host,
  shows the text box only when the hold's `then` is `resume`, and calls `jobs.resume`. `mail.accounts.remove` returns
  `{ heldResultReplies: [<short number>, …] }`, the numbers of the Done jobs whose reply it held, empty when none;
  `bob mail remove` prints them and the Mail page shows them.
- **Volatility.** Which mail a removal holds, and what a release does, rest on product owner answers of the same day
  (CR-011, Resolved 1 to 13). The hold is generic in the core and every mail rule sits in the mail policy and
  `markAccountRemoved`, so a change there leaves the core alone.
- **Checks.**
  - S-009 AC-003.3, AC-003.4, AC-003.6, AC-003.7 and AC-003.8: service tests on the fake model against the fake
    mail server, extending `test/service/mail_account_removal.test.ts`. "No model turn" is the fake model's request
    count after the release; a running invocation is the fake model holding the invoked agent's reply until the test
    releases it.
  - S-009 AC-009.3: a service test against the fake mail server; "transcript unchanged" is the lead's entry count.
  - S-009 AC-017.2 and AC-018.2: a command-line service test and a web test of the removal's result.
  - S-009 AC-003.5: a service test that stops the daemon, removes the account from `config.toml` and starts it again.
  - The core: a unit test of the hold's decisions in `job_model.ts`, and a service test of a held lead refusing
    `conversations.submit`, the `steer` tool and the front desk's steering tool `conflict`.
  - S-005 AC-005.3: a service test running `bob` as a child process.
  - S-006 AC-004.5: a browser test of the Job page.
  - S-009 AC-003.9, the migrations: a service test that opens a file at the earlier versions and finds its jobs
    unheld and its `account_removed` rows unchanged.
  - S-009 AC-003.10, the held lead's abort at startup: a crash-point service test that holds a `jobs.complete` of a
    running lead, kills the daemon at the `job-blocked` write point through `daemon_child.ts`'s `afterWrite` switch,
    as the REQ-018 tests do, and finds the lead's run aborted, the job held and no further fake model request for the
    lead after the start.
  - The manual pages the CR lists and their `about-the-intern` copies: inspection, and S-008 REQ-017's unit test
    comparing the copies.

## One owner for the job lifecycle (CR-008)

This is how CR-008 is built. ADR-009,
amended for CR-008 (The job-lifecycle instructions), holds the durable part; the Skills and instructions design above
covers the rest. A requirement number with no spec named is S-008's. The earlier sections it changed (Schedules, "What
the lead is told"; Skills and instructions, "The system prompt" and "Modules") were brought in line with it at CR-008's
completion.

- **The files.** `src/shipped/instructions/job-lifecycle/lead.md` and `part.md` are shipped files: the start rule
  seeds, upgrades and records them with no change to `src/skills/internal_folder.ts`'s rule, which walks the whole
  shipped tree. `internal_folder.ts` gains `jobLifecyclePath(dataDir, "lead" | "part")`. The shipped skill folder
  `skills/carry-out-a-part/` goes, so the start rule removes an unedited copy and keeps an edited one, which stays in
  the catalog as any internal skill. `bob`'s defaults in `src/roles/shipped_roles.ts` become `about-the-intern` and
  `bob-command-line`.
- **`lead.md` in the system prompt.** `readPromptParts` in `src/prompt/prompt_sources.ts` reads `lead.md` in its
  parallel read when the document says `isLead`, and not otherwise, through `readPromptFile`, so a missing or empty
  file gives the diagnostic a missing common prompt gives. `PromptParts` gains `leadDuty?: string`, and
  `renderPromptSections` renders the `intern-lead-duty` section from it, left out when the conversation isn't a lead
  or the file gave no text. The section keeps its key and its place after `intern-role`, so an unedited file keeps
  the prompt byte-identical from one request to the next (REQ-015). `LEAD_DUTY` goes from `src/prompt/role_prompt.ts`.
  A handoff keeps the conversation and its `isLead`, so the new lead's first request holds the section in every
  context mode, and a compaction, which never touches the system prompt, keeps it (S-001 REQ-006 and S-004 REQ-008
  as CR-008 amends them). A handoff inside an invoked conversation needs no code: its `isLead` is false, so the new
  agent gets no section, and the handoff path never reads `part.md`; the new agent has what its context mode gives.
- **The lead's first input.** `leadStartFor` in `src/service/job_operations.ts` builds the job's number and its
  request, and for a scheduled run a blank line and the scheduled run notice, with nothing after it. Repair rule 1
  builds the same text, so a start cut short by an upgrade gets the new one.
- **`part.md` with the job prompt.** The coordination extension's options gain
  `partInstructions(): Promise<string | undefined>`, which `createAgentsComponent` wires to a new
  `readPartInstructions({ dataDir, diagnostics })` in `prompt_sources.ts`, reading the file the way `readPromptFile`
  does with the agents component's diagnostic log. The
  `invoke` tool reads it once per call, after the seats resolve, and gives each `InvocationRequest` its text as
  `partText`. `submitJobPrompt` in `src/host/invocation.ts` submits one input, the job prompt, a blank line and the
  part text, or the job prompt alone when there is none; a Compact context is still compacted with the job prompt
  alone as instructions. One input keeps one run per invocation and one request id, so the crash rule (submit only
  when no submission carries the request id) holds unchanged; a crash before the submission reads the file again.
  The text the agent got is the input the transcript shows, so the Job page shows the part text after the job prompt.
- **Volatility.** Where the lifecycle text reaches an agent changed three times in CR-008's own questions (first
  input, system prompt, a resume input). The text is data in the internal folder; the two delivery points are each
  one function, `renderPromptSections` for `lead.md` and `submitJobPrompt`'s composition for `part.md`, so moving
  either changes one function and its reader. No other code names the files.
- **Listing, restore and the feed.** `instructions.list` for a conversation whose document says `isLead` lists
  `lead.md` after the role's file, with the kind `job-lifecycle`; for a role, or a conversation that isn't a lead, it
  lists no lifecycle file, because neither prompt holds one. `instructions.restore` with the name `job-lifecycle`
  restores every shipped file under `instructions/job-lifecycle/` through a new `restoreShippedFiles` in
  `internal_folder.ts`: one step of the file store's queue copies each file atomically, then writes the manifest once,
  then announces each path. `files_changed` gives the kind `job-lifecycle` for a file of that folder, in place of
  `instructions`. The name `job-lifecycle` is checked after `common` and before the shipped role names; no shipped
  role has that name. Every `instructions.restore` returns `{ files: InstructionFile[] }`, one entry for `common` or a
  role and two for `job-lifecycle`, each built by the `internalFile` helper `instructions.list` uses, with the kind
  `job-lifecycle` for both lifecycle files. `bob instructions restore` prints one line per entry, as it prints the
  one file today, and `--json` prints the result as returned.
- **The Roles page.** `readSkillsData` in `web/ui/pages/roles_skills.ts` already takes the common prompt's path from
  `instructions.list` for a shipped role. It derives the two lifecycle paths from it: the folder of `common.md` with
  `job-lifecycle/lead.md` and `job-lifecycle/part.md` appended, the layout S-008's internal folder contract fixes. The
  Skills and instructions section shows the two files beside the common prompt, each with an Open button for the
  existing `FileEditor`, and one Restore button that calls `instructions.restore` with `job-lifecycle`. `files.read`
  and `files.write` already accept any file under the internal folder's `instructions` folder (REQ-010), and the page
  already reads again on `files_changed`. A deleted file opens as the common prompt's does: the editor shows the
  `not_found` refusal, and Restore brings the file back. A new operation or a lifecycle entry in `instructions.list`
  for a role was rejected: either changes an interface S-008 REQ-009, as CR-008 amends it, fixes, and the contract
  path already gives the page what it needs.
- **The reminder.** `REMINDER_TEXT` in `src/jobs/turn_end_rule.ts` names the lead's duty in the instructions and
  names no file. CR-011 also changes `turn_end_rule.ts` (its turn-end hook), so the two breakdowns order their tasks
  on that file.
- **The shipped text.** `common.md`, `bob.md` and `triage.md` lose the parts CR-008 moves; `bob-command-line` loses
  every option. CR-009 changes the option spelling in that skill, so the two breakdowns order their tasks on that file.
  The `about-the-intern` copies of `skills_and_instructions.md` and `roles_and_agents.md` follow the manual pages.
- **Checks.**
  - S-004 AC-008.9: a service test on the fake model, reading the system prompt of each request through the skills
    rig (`test/support/skills_rig.ts`) and the compaction through `test/support/compaction_rig.ts`: the first request
    and one after a compaction hold `lead.md`'s text, the first input doesn't, an edit by hand reaches the next request,
    and a deleted file leaves the section out with a diagnostic in the captured log while the lead runs. The product
    exposes nothing new.
  - S-001 AC-006.3: the existing handoff service test also reads the new lead's first request for the section.
  - S-001 AC-008.8 (and AC-008.1 as amended): a service test on the fake model in `test/service/invocation.test.ts`
    that invokes in each context mode and reads each invoked conversation's input: the job prompt with `part.md`'s
    text; an edit between two invocations reaches the second only; a deleted file gives the job prompt alone and a
    diagnostic.
  - S-008 AC-003.4: a service test in `test/service/internal_folder.test.ts` that starts on a shipped root with
    `carry-out-a-part` and without the lifecycle folder, then on one with the folder and without the skill, through
    `SkillsComponentOptions.shippedRoot`, once with the skill edited and once not, and a role whose `skills` names it;
    the role starts, `skills.list` marks the name missing when the skill is gone, and an agent it invokes gets
    `part.md`.
  - S-008 AC-001.1 and S-001 AC-002.1's unit check: the existing tests with the new defaults. AC-002.1, AC-004.1,
    AC-008.2, AC-011.1 and AC-012.1: the existing tests with `bob-command-line` as the fixture skill.
  - S-008 AC-009.1: `test/service/skill_operations.test.ts`, for a conversation that leads a job.
  - S-008 AC-003.5: a service test in `test/service/skill_operations.test.ts`, beside AC-003.3, that edits `lead.md`
    and deletes `part.md` by hand, runs `bob instructions restore job-lifecycle --json` and `bob instructions restore
    common --json` through the command runner the file already uses, and reads the exit codes, the `files` lists (two
    entries, then one, each not edited) and both files' text against the shipped root. The product exposes nothing
    new.
  - S-008 AC-013.4: a web test in `test/web/roles.test.ts` that opens `lead.md` from the Skills and instructions
    section, saves an edit, reads the file on disk, clicks the lifecycle Restore and reads the file again against the
    shipped root; "not edited" is read with `shippedFileStates` from `src/skills/internal_folder.ts` on the test
    instance's data folder, the function `instructions.list` reads its marks with. The product exposes nothing new.
  - S-008 AC-001.2, S-001 AC-002.1 and S-009 AC-019.1: inspection of the shipped text. S-009 AC-016.2 and S-008
    AC-008.3 keep their live checks over the pi agent login.
  - The manual pages and their `about-the-intern` copies: inspection, and S-008 REQ-017's unit test comparing the
    copies. The line in `release/release_notes.md`: inspection.

## Sign in to pi through The Intern (CR-010)

This is how CR-010 is built.
[ADR-018](../ai-team/decisions/ADR-018-the-instance-signs-in-to-model-providers-through-pi-s-login-into-a-pi-agent-folder-of-its-own.md)
holds the durable part, with the CR-010 amendments of ADR-002 decision 5, ADR-010 decision 2, ADR-012 decision 1 and
ADR-014 decision 6. Where "Work without a model" (the diagram's folder box and the model runtime bullet) and "Service
registration" (`bob service install`) say something else about the pi agent folder, this section holds. The names below
are the ones CR-010's Interfaces fix; the sign-in's rules are the product owner's decisions of 2026-12-13 (CR-010,
Resolved 8 to 13).

```
 bob models signin ─┐                       ┌─► ModelRuntime.login / logout (pi's store, pi's lock)
 Models page ───────┼─► models.signin.* ──► src/models/signin.ts (one session, steps in memory)
                    │   models.signout        ├─► writeDefault: settings.json, owner-only
                    │                         └─► readNow(): the folder reading at once
 the steps ◄────────┘ (models.signin.wait, only to the session's callers)

 PI_CODING_AGENT_DIR set and not <state dir>/pi-agent ─► external folder: read only, as today
 otherwise ────────────────────────────────────────────► own folder <state dir>/pi-agent: read, and written as above
```

- **The folder in use.** `resolvePiAgentFolder(env, stateDir)` in `src/models/model_runtime.ts` replaces
  `resolvePiAgentDir` and returns `{ path, isOwn }`: the variable's value resolved, or `<state dir>/pi-agent`, with
  `isOwn` true when the path is `<state dir>/pi-agent` (ADR-018 decision 1). The comparison is of `path.resolve`d
  paths, so a trailing slash or a `.` segment names the own folder too (S-002 AC-021.2); a symbolic link to it counts
  as external, which only refuses the writes. `InstanceDirs` in `src/daemon/state_layout.ts` gains `piAgentDir`, the
  own folder, and `ensureInstanceDirs` creates and checks it after the secrets directory, owner-only, like the secrets
  directory (S-002 REQ-006, AC-006.2): it is part of the state directory whether or not it is the folder in use. An
  external folder is never created, checked or changed by the daemon: it is only read, and a missing one reads as no
  login (S-002 AC-002.3). The daemon passes the result to `createModelRuntime` and to the status sources. No code
  reads pi's own default folder any more (`getAgentDir` goes from the import).
- **The runtime.** `openRuntime` gives the own folder pi's file credential store always, so `login` on the current
  `ModelRuntime` can create `auth.json`; an external folder keeps the no-login store until `auth.json` exists, as
  today. `InternModels` gains `folder` (the path and `isOwn`), `readNow()`, which runs `reread` now, and
  `writeDefault(choice | null)`. `reread` runs on one promise chain, so the timer's reading and `readNow()` never
  overlap. `writeDefault` lives in a new `src/models/pi_settings_file.ts`: it reads `settings.json` (a file that
  doesn't parse fails the step with the parse error), sets or deletes `defaultProvider`, `defaultModel` and
  `defaultThinkingLevel`, and writes a temporary file `0600`, `fsync`, then renames it (ADR-018 decision 2). It throws
  for an external folder.
- **The sign-in session.** `src/models/signin.ts` is the only module that calls `login` or `logout` or knows pi's
  `AuthInteraction` (the seam below). A session holds an id from `randomUUID()`, the provider and method, a numbered
  list of steps, the open prompt and the outcome. `notify` appends an event step and `prompt` appends a prompt step and
  returns a promise the answer resolves. Each step has `step` (its number from 1) and `kind`, and pi's fields map to
  CR-010's names: `auth_url` (`url`, and pi's `instructions` as `message`), `device_code` (pi's `userCode` as `code`,
  `verificationUri` as `url`), `info` (`message`, and pi's `links` as `links`, each `{ url, label }`) and `progress`
  (`message`); the prompts `text`, `secret` and `manual_code` (`message`, `placeholder`, `open`) and `select`
  (`message`, `options`, each `{ id, label }`, and `open`), whose answer is the chosen option's `id`. A prompt whose
  `signal` aborts (the loopback answer won the race) gets `open: false`. Once `login` resolves, the session runs
  `readNow()`, then asks two `select` prompts of its own: the default model, options `provider/id` from
  `current().getAvailable(provider)`, with "keep the current default" (id `keep`) first when a default is set; and,
  unless `keep` was chosen, the thinking level, from `getSupportedThinkingLevels` of that model. It then calls
  `writeDefault` (nothing for `keep`) and `readNow()` again, and ends `signed_in`. When the provider makes no model
  available, a choice with no option can't be answered, so the session asks neither prompt, leaves `settings.json` as
  it was, and ends `signed_in`: the credential is stored. A refusal or an error of pi's ends
  it `failed` with pi's message; a cancel ends it `cancelled`. An end before `login` resolves leaves `auth.json` and
  `settings.json` as pi left them, which for a refused or cancelled flow is unchanged. An end at the default-model or
  thinking-level prompt, by a cancel, the idle limit, a replacing start or the daemon's stop, ends `cancelled`, keeps
  the credential pi already stored, so the provider is signed in, and leaves `settings.json` as it was; The Intern
  never removes or rewrites `auth.json` to undo it (ADR-018 decision 2; CR-010, Resolved 13).
  The session's `AbortController` is passed to pi as the interaction's `signal`, and aborts on cancel, on the idle
  limit, on a replacing start and on the daemon's stop hook. A new start ends a running session `cancelled` and
  replaces it, as a second mail sign-in replaces the first. The idle timer restarts at each step and each answer, so a
  device-code flow that polls the provider and reports progress isn't cut short; a session with neither for 10
  minutes ends `cancelled`. The idle limit is a start value, `signInIdleMs` in `DEFAULT_TIMINGS` (Daemon internals,
  Start values for tests). An ended session stays readable until the next start or the idle limit, so the last
  `wait` reads its outcome.
- **Operations.** A new `src/service/model_signin_operations.ts`, registered with the core's operations as
  `models.list` in `src/service/runtime_read_operations.ts` is. The names and shapes are CR-010's Interfaces:
  - `models.providers.list` (read): `{ folder: { path, own }, defaultModel, providers }`, each provider with its `id`,
    `name`, `methods` (`oauth` with pi's flow name, `api_key`) and `signedIn`, from `current().getProviders()` and
    `listCredentials()`. The list is pi-ai's, read at run time: The Intern names no provider in its code.
  - `models.signin.start` (control): `provider`, `method`; returns the session's state
    `{ session, provider, method, state, error, steps }`, `state` one of `running`, `signed_in`, `failed` and
    `cancelled`. Refused `invalid_input` for an unknown provider or method, and for an external folder, with the
    reason that the folder is external and managed with pi; the refusals come before pi is called and before a running
    session is replaced.
  - `models.signin.wait` (read): `session`, `after` (the last step number read), `timeoutMs` up to 5 minutes; returns
    once a step after `after` exists or the session ended, else at the timeout, as `submissions.wait` does;
    `not_found` for a session that is gone. The listeners' timeouts already exceed 5 minutes (S-003 REQ-012).
  - `models.signin.answer` (control): `session`, `prompt` (its step number), `value`; `not_found` for a session that
    is gone, `conflict` for a prompt that isn't open, `invalid_input` for a `select` value that is no option's `id`.
  - `models.signin.cancel` (control): `session`; returns the session's state, ended `cancelled`, and `not_found`
    for a session that is gone.
  - `models.signout` (control): `provider`; refused `invalid_input` for an external folder, `not_found` when the own
    folder holds no credential for it. It runs `logout`; when the default model's provider is the one signed out, it
    also removes the default with `writeDefault(null)`; then `readNow()`. It returns
    `{ provider, defaultModelRemoved }`.
  - `models.default.set` (control): `model` (`provider/id`), `thinkingLevel`; refused `invalid_input` for an external
    folder, then checked with `checkModelChoice` against the providers the own folder holds a credential for and the
    model's supported thinking levels, then `writeDefault` and `readNow()`. It returns the new `defaultModel`, in the
    shape `daemon.status` gives it.
- **Secrets.** The value of a `secret` prompt goes from `models.signin.answer`'s input to pi's promise and nowhere
  else: no step holds it, an operation's error never echoes its input, the listeners log no input, and nothing of the
  session reaches the feed or the database (ADR-018 decision 3). pi writes the credential to `auth.json` only. The
  one log line a session writes names the provider, the method and the outcome.
- **Status.** `noDefaultModel` in `daemon.status` gains `own`, and the message in `src/service/status_operation.ts`
  names The Intern's sign-in for the own folder, and for an external folder says that it is managed with pi and links
  to pi's documentation. `bob status`, the Status page and the banner print the message they get, as today. The
  ready startup report keeps its `noDefaultModel` boolean: `bob service install` prints its own notice, as today, and
  chooses the own folder's or the external folder's text from its registration record, the way `piAgentDirOwn` is
  decided, since the record names the folder the service runs on. The exact words are the spec's. pi's documentation
  is `https://docs.pi.dev`, the address pi's own site links as its documentation (it leads to the latest version);
  `PI_DOCUMENTATION_URL` in `status_operation.ts` holds it, and the Models page, the install notice and the manual
  give the same address.
- **Command line.** `bob models providers`, `bob models signin <provider>`, `bob models signout <provider>` and
  `bob models default <provider/id> --thinking <level>` join `bob models list` in the `models` group, in a new
  `src/cli/model_signin_commands.ts`, which imports only the client library and the path layout (ADR-005).
  `--thinking` is the contract spelling of the thinking option (CR-009); on `bob models default` it is required, and
  a missing one is a usage error (exit 2). `signin` without `--method` reads `models.providers.list`: a provider with
  one method uses it; with several, a terminal asks with a numbered choice, and without a terminal the command exits 1
  naming the methods, before any sign-in starts. It then calls `start` and loops on `wait`: it prints each event on
  standard error (an address, a code and where to enter it, a message and its links), and answers each prompt.
  `--secret-stdin` answers a `secret` prompt from standard input, and `--model` and `--thinking` answer the
  default-model and thinking-level prompts, with or without a terminal; a prompt no option answers is asked on a
  terminal (a line for `text` and `manual_code`, a numbered choice or an option's `id` for `select`, and `readSecret`
  of `src/cli/secret_prompt.ts`, without echo, for `secret`), and without one ends the sign-in with `cancel` and exits
  1 naming the prompt. Ctrl-C calls `cancel` and exits 1, as for any sign-in that ends `cancelled`. `signin` takes no
  `--json`; `providers`, `signout` and `default` print the operation's answer unchanged with `--json`.
- **Web interface.** A new page module, `web/ui/pages/models.ts`, at `/ui/#/models`, shows the folder in use and whether
  it is the own one, the providers with Sign in and Sign out, and the default model with Change, which calls
  `models.default.set`. Its sidebar link sits between Mail and Status; that place is design direction, not contract
  (S-006 Alternatives Considered, "Layout requirements for the pages", CR-003). A sign-in opens a panel whose first line
  is the warning that the credentials entered are sent over the network to the daemon; it is in the panel from the
  start, so it is shown before any prompt of every method. The panel renders each step: an address as a link, a device
  code with its address, an `info` message with its links, a text field for `text` and `manual_code`, a
  `type="password"` field with `autocomplete="off"` for `secret`, which the page clears after the answer and never
  renders back, and a choice list for `select`. It loops on `models.signin.wait` through the page client and calls
  `cancel` when it closes. After a sign-in, a sign-out or a change of the default, the page and the Status page read
  again from `models.providers.list` and `daemon.status`. For an external folder the page shows the folder and the link
  to pi's documentation, with no sign-in, sign-out or change of the default.
- **Installation.** `newRecord` in `src/install/service_commands.ts` records `PI_CODING_AGENT_DIR` when set, and
  `<state dir>/pi-agent` otherwise; the unit and the plist set the variable from the record as today, and an earlier
  record is kept as today (ADR-012 decision 1 as amended). `bob service status` shows the folder and whether it is
  the own one, and `--json` gives it as `piAgentDirOwn`: `true` when `piAgentDir` resolves to the record's
  `<state dir>/pi-agent`, `false` otherwise, `null` when the service isn't registered. `bob uninstall` and the
  pre-upgrade copy need no change: the copy takes named parts only (`takeCopy` in `src/install/state_copy.ts`), and
  `--remove-data` removes the state directory with the own folder in it.
- **Upgrade of an instance.** No code (product owner, 2026-12-13). A service registered by 0.22.0 or earlier keeps
  `PI_CODING_AGENT_DIR` set to pi's default folder, so it keeps working on that folder as an external one and The
  Intern's sign-in is refused for it; `bob service remove` then `bob service install` without the variable moves it
  to its own folder. An instance started by hand without the variable, such as the development instance of
  `AGENTS.md`, moves to its own, empty folder. The release notes say both. `docs/development/local_runs.md` says to
  set `PI_CODING_AGENT_DIR` to use your own pi login; the live checks already set it. They find that login in test
  code: `resolvePiAgentDir` leaves `src/models/model_runtime.ts` and becomes a helper of `test/live/` (the variable's
  value, else pi's `getAgentDir()`), which the seven live check files import, so pi's default folder is read by the
  live checks only and never by the product.
- **Seams.** pi's interaction API may change with any pi release (rechecked in 1.12.0, which only adds to it):
  `src/models/signin.ts` is the seam, and everything after it, the operations, the command line and the page, sees The
  Intern's step shape only. The provider list is pi-ai's at run time, so a pi upgrade that adds a provider adds it with
  no change. For tests, `ModelRuntimeOptions.providers` (and `DaemonOptions.testProviders`) registers extra pi-ai
  providers with `registerNativeProvider` on every runtime the model runtime opens; `bob serve` never sets it. A new
  `test/support/fake_sign_in_provider.ts` offers an OAuth flow with a device code, one with an address and a
  `manual_code` prompt, one pi refuses, and an API key, and records nothing of the key but the stored credential. The
  idle limit is the start value `signInIdleMs`. These are the testability seams; nothing else is exposed.
- **Checks.** Each acceptance criterion of CR-010 is checked this way:
  - S-002 AC-021.2: a unit test of `resolvePiAgentFolder` in `test/unit/model_runtime.test.ts`. AC-006.2, for the
    own folder: `test/unit/state_layout.test.ts`, and a startup with an external folder that is group-readable,
    which starts.
  - S-002 AC-018.1: a service test in `test/service/credentials.test.ts` on an external folder: a sign-in, a sign-out
    and a default write are refused and the folder's bytes are unchanged.
  - S-002 AC-018.2: a service test on the fake provider that signs in with an API key, then searches the database
    file, the daemon's captured log, the captured instance feed, an export and every file of the instance directories
    outside the own folder and the secrets store for the key, and reads `auth.json`'s mode.
  - S-002 AC-023.1 to AC-023.7: service tests in a new `test/service/model_signin.test.ts` on the fake provider and
    the fake model, driving the operations; AC-023.5's idle case with a short `signInIdleMs`, its stop case through
    the daemon's stop, with the outcome read from the session's one log line, since the session is gone after the
    stop, and each case reading `auth.json` and `settings.json` against their bytes before. AC-023.5's cancel at the
    default-model prompt reads `auth.json` holding the credential, `settings.json` unchanged and
    `models.providers.list` showing the provider signed in.
  - S-002 AC-023.8: a service test that `models.providers.list` names the providers, with their methods, of a
    `ModelRuntime` opened on an empty folder with the same test providers. A real provider's sign-in is not a loop
    test; at most a live check.
  - S-001 AC-027.9: in `test/service/model_signin.test.ts`, a conversation waiting for a model, on a daemon started
    with a `piAgentReadPeriodMs` of an hour, runs once `models.signin.wait` reports `signed_in`: only the reading at
    once can have started it.
  - S-002 AC-003.3, S-005 AC-008.2, S-006 AC-011.2 and AC-023.1: the existing tests with the new text, for an own and
    an external folder.
  - S-005 AC-018.1 to AC-018.4: service tests in `test/service/models_commands.test.ts` that run `bob` as a child
    process against the fake provider, on a pseudo-terminal (`test/support/pty.ts`) for the key without echo and for
    Ctrl-C, and without a terminal for `--secret-stdin`, `--model` and `--thinking`; usage errors in a unit test.
  - S-006 AC-028.1 to AC-028.3: web tests in `test/web/models.test.ts` on the fake provider.
  - S-010 AC-004.4, AC-004.5 and AC-010.2: the installation cycle test, with unit tests of `newRecord` and of the
    `piAgentDirOwn` value.
  - The manual pages, the `about-the-intern` copies and the release notes: inspection, and S-008 REQ-017's unit test
    comparing the copies.

## Email triage settings (CR-013)

This is how CR-013 is built, from S-009 and the specs as CR-013 amends them (approved 2026-12-18). The durable parts
are the CR-013 amendments of ADR-002 decisions 1 and 2 (who reaches the email way in, and the sender lists), ADR-001
decision 4's third exception (monitored intake and the skip record) and ADR-009 decision 6 (the account's instruction
file in the triage lead's prompt). A requirement number with no spec named is S-009's as CR-013 amends it. Decisions
11 to 18 are those of CR-013's Context. A follow-up to a Done job with no lead turns `related` in
`src/mail/intake.ts`, which changes nothing below.

```
 config.toml [[mail_account]]: triage switch, triage role, blocked, trusted, allow, [[...categories]]
 <data dir>/instructions/accounts/<name>.md: the account's instructions (an instruction file, ADR-009)
        │ read before each model request of the triage lead
        ▼
 lead prompt part "intern-mail-account" (Email) ──► system prompt, after intern-role
 inbox (owned, or monitored with triage on) ──► intake: sender on the blocked list? ──yes──► skip record + next UID
                                                        │ no
                                                        ▼
                                              save, copy, route, record (as today)
 lead: set_category / mark_request ──► jobs' lead-mark check (Email) ──► intern_jobs.mail_category / request_mark
 category folder missing ──► created at save (account ready) or when the account turns ready
 front desk ──► desk mail settings tools ──► mail.* operations (no secret field, no sign-in)
```

### Where each setting lives

- **The configuration file.** The triage switch, the triage role (now also on a monitored account), the blocked and
  trusted lists, the allowlist and the categories are keys of the account's `[[mail_account]]` section. The categories
  are sub-tables, `[[mail_account.categories]]`, each with a name, a description, an action, a role for a hand-off
  and a folder. `categories = []` is a list written empty, and a missing key is the default set; smol-toml 1.9.1
  writes the sub-tables and reads the two apart (checked on 2026-12-18). The key names are the contract S-009's
  Interfaces fix. A write through an operation renders every value as smol-toml does, so a
  description written by hand over several lines comes back as one string with `\n` escapes; descriptions are short,
  and the Mail page edits them.
- **The instructions are an instruction file**, `<data dir>/instructions/accounts/<name>.md` (ADR-009 decision 6 as
  amended). The product owner's S-008 ruling puts the text the team edits in files edited in place, not in
  `config.toml`; a hand edit reaches the lead at its next model request with no restart; and a configuration write
  would turn a long text written by hand into one escaped string. An account name holds only letters, digits and
  hyphens and can't change, so it is a safe file name that never moves.
  - `mail.accounts.create` with instructions writes the file through the file store, then the configuration; without
    them it removes a file left there by a removed account of that name. A crash between the two leaves a file no
    account holds, which nothing reads, and the next create of the name replaces or removes it, as `roles.create` does
    for a role's file.
  - `mail.accounts.get` returns the text and its version token (`instructionsVersion`). `mail.accounts.change` with
    instructions needs the token and is refused `conflict` when the file changed since, as `roles.change` is (S-008
    REQ-007). Empty text leaves an empty file: the account has no instructions.
  - `mail.accounts.remove` deletes the file after the configuration write and the removal's transaction. An account
    removed from the file by hand leaves its file, which nothing reads until an account of that name exists again;
    the manual says so.
  - `files.read` and `files.write` accept the file already, since it lies below `<data dir>/instructions` (S-008
    REQ-010). `files_changed` and `instructions.list` give it the kind `account`. `instructions.list` for the triage
    lead's conversation lists it after the role's file, and for a role or any other conversation lists none.
- **The default categories** are data in `src/mail/triage_categories.ts`: one list for an owned account and one for a
  monitored account, as CR-013 part 5 names them. They are a default value of the configuration, as `triage_role =
  "triage"` is, not shipped content in the internal folder: the manifest doesn't record them, and nothing seeds them
  into the file. A create writes no `categories` key. An account with none uses the running version's default set of
  its kind, and `mail.accounts.get` returns that set with `categoriesDefault: true`. The first change of an account's
  categories through any operation writes the whole list, as `skills.enable` writes a shipped role's full list.
- **Rules.** `mail_model.ts` holds the pure rules: a category's name is unique in its account without regard to letter
  case and a description is required; an action is one the account's kind allows; a role only with the hand-off
  action; a folder as text; list entries as the allowlist's (REQ-012); the triage switch on a monitored account only.
  A category's role must exist, checked where the triage role is (step 6 and inside `ConfigStore.update`), and
  `roles.addReferenceSource` names each account whose triage role or one of whose categories names the role, so
  `roles.remove` refuses it `conflict`.
- **The notice pairings** (REQ-013, decision 14). `checkNotice` in `mail_model.ts`, which step 6 and every operation
  that writes either side already run, also refuses `invalid_input` a notice address that is the address of a
  monitored account whose triage is on, and a notice address that an account's blocked list matches. So turning
  triage on, adding a blocked entry, `mail.notices.set` and loading the file each refuse the pairing, from either side.

### Sender lists at intake

- **One matching rule.** `senderMatches(entries, address)` in `mail_model.ts` is the allowlist's rule (REQ-012), and
  the three lists use it. The sender is the first address of the `From` header as `postal-mime` parses it, the value
  the saved row's `sender` holds; an email with no `From` address matches no list. A sender on both lists is blocked.
- **The check.** Intake reads the message as today, parses it and checks the sender before step 1 (Save) of taking in
  one email. A blocked sender's email goes no further: one transaction adds it to the skip record and advances the
  highest UID past it (ADR-001 decision 4, as amended). It is neither saved nor written out, so no job and no lead is
  given it; intake doesn't touch it on the server, where an agent with the mail tools can still find it. The check
  comes before routing, so a reply in the thread of an open, Done or held job is skipped the same way.
- **The skip record** is Email's table `intern_mail_skips (account, count, last_at)`, added by an Email migration and
  removed with the account's intake row, by a removal or at step 7. `mail.accounts.list` and `mail.accounts.get`
  return it as `skipped: { count, lastAt }`. After each skip's commit, the component publishes the account's
  `mail_account_status` delta carrying the new count, so the Mail page updates without a read.
- **The trusted list at intake** (decision 13). Step 1 (Save) decides the route, and records it with the saved row
  so a repeat follows it. When that route is `input` in an owned inbox, the account the email arrives in has a
  non-empty trusted list, and the sender is neither on it nor the notice address, the route becomes `related`: the
  email becomes a new triage job Related to the open job and never reaches its lead. The list is read from
  `ConfigStore` at that step, as the blocked list is. Otherwise the trusted list decides only the request mark
  (below).

### Monitored accounts with triage on

- **Intake.** An owned account, and a monitored account whose triage is on, hold the intake connection; a monitored
  account with triage off keeps today's login check. A settings change that turns the switch on starts the
  connection, and one that turns it off stops it and removes the intake row in the transaction after the file write
  (ADR-001 decision 4 as amended). With no row, the next check records the starting point and takes nothing, so mail
  already in the inbox starts nothing.
- **The job's origin** (decision 11). Intake creates the job as an in-process job source, with letter `E` and the
  origin `{ kind: "mail_triage", account, sender }`; the first input names no team member, and the request text is
  the one `mail_model.ts` builds today. The origin carries no `Message-ID`: the job's email details and its thread
  already hold it (S-004's `email` field, REQ-009), and nothing reads it from the origin. Only this caller differs
  from an owned account's.
- **Threads** (decision 12). A monitored account's email always becomes a new triage job. When it
  names a recorded `Message-ID` of a job of the same account, the new job is Related to it. It never reaches a lead as
  input, so `steerConversation` is never called for it, and ADR-004's email follow-up stays an owned account's.
- **Sending.** Nothing changes: a monitored account has no SMTP host, so the mail policy already sends a blocked
  question of such a job to the notice address (REQ-014), and a job without the request mark owes no result reply.
  The hold of CR-011 never applies to a monitored account's job, since it owes no mail through its own account.
  `markAccountRemoved` records no job whose saved email's `account_kind` is `monitored` (Reminders (S-011), "The
  account's kind when the account is gone"), so this holds at a removal and at step 7 after any restart, also for an
  account removed by hand: the stored kind by account name, which a removal forgets, isn't read for it.

### What the triage lead is told

- **A lead prompt part.** `CoreApi` gains `agents.addLeadPromptPart({ key, read })`, a need the component API grows
  for (ADR-017 decision 1). For a conversation whose document says `isLead`, `readPromptParts` calls each registered
  part's `read({ jobId, conversationId, seatRole })` in its parallel read, and `renderPromptSections` renders each text
  as its own section after `intern-role` and before `intern-lead-duty`. A part that returns nothing leaves no section.
- **Email's part, `intern-mail-account`.** It reads the job through the job store: it returns nothing unless the job
  came by email, its account is in the configuration, and the seat's role is the role the job's `lead_start` names,
  the role intake seated. It then reads the account's file through the file store's read, with no diagnostic when the
  file is missing or empty, and the account's categories from `ConfigStore`. `renderAccountSection` in
  `src/mail/triage_prompt.ts`, a pure function, writes: the account's name, kind and address; that where these
  instructions and the role's differ, these win for this account; the instructions; the categories in their order,
  each with its name, description, action, role and folder; how to record one with `set_category`, or none when none
  fits; for a monitored account, that the email is no request to The Intern, so the mark is refused and nothing is
  sent, and that the lead creates no follow-up job and hands off to no role, which nothing enforces (decision 16);
  and, for an account whose list is written empty, that it triages by its instructions alone.
- **Stable bytes.** The section is a pure function of the file and the account's values, so it changes only when they
  do, and only its own bytes change (S-008 REQ-015 as CR-013 amends it).
- **After a handoff** (decision 15), the new lead's role differs from `lead_start`'s, so the
  section leaves the prompt. A lead seated back with the triage role gets it again.
- **Why the system prompt.** The request text of the first input would freeze the instructions at intake and put team
  text beside the untrusted text of the email; a tool the lead must call can be skipped. The system prompt holds the
  team's trusted text (S-008 REQ-016) and every edit reaches the next model request.

### The category on the job

- **The field.** `intern_jobs.mail_category TEXT`, with an index on `(mail_category, created_at)` for `jobs.list`'s
  filter, is a core column added by a core migration that raises `intern_schema`'s version, as
  `request_mark` is (ADR-017 decision 3): S-004 defines it as part of the job record. The job keeps the category's
  name as text, so a category renamed or removed later leaves the jobs it named as they are.
- **The tool.** `set_category`, `{ category: string | null }`, joins `JOB_TOOL_NAMES` and is offered and refused as
  `mark_request` is: to the lead of a job that came by email, whatever its role's tool set, until the job is Done.
  The job store's `setMailCategory(jobId, name, author)` writes it with a history entry for the field `mailCategory`,
  and the "job changed" delta carries it. `jobs.get` and `jobs.list` return `mailCategory`; `jobs.list` and the front
  desk's `list_jobs` take a `mailCategory` filter, an exact match combined with the others, and `list_jobs` also the
  mail account filter `jobs.list` already has. A job's conversation has no list jobs tool (S-004 job tools), and none
  is added: an agent of a job reads another job with read job, or lists jobs with `bob jobs list --category` when its
  role names `bash`.
- **The lead-mark check.** The jobs' hooks gain `checkLeadMark(job, change)`, asked by `mark_request` and
  `set_category` before their write; it returns nothing or a reason, which the tool returns as an error result while
  the run goes on. It writes nothing, so it pairs no write with a job change (ADR-001 decision 4). Email's policy
  registers it with its status-change and read hooks (`registerMailPolicy`), and reads the configuration at the call:
  - the mark is refused for a monitored account's job, and for a job whose sender the account's non-empty trusted list
    doesn't name; the notice address always counts as trusted (decision 13); clearing the mark is never refused;
  - a category is refused when its name isn't one of the account's categories in force, and the reason lists them;
    clearing it is never refused.
- **The folder move.** The lead moves the email with `mail_move`, as the category's action and the shipped `triage`
  instructions direct it. The daemon moves nothing: it evaluates the sender lists only (CR-013, Context).

### Category folders

- **The adapter.** `imap_client.ts` gains `createFolder(path)` on imapflow's `mailboxCreate`, beside the folder
  listing `mail_list_folders` uses. A folder is named by the text the team member typed, with the server's
  hierarchy delimiter as it is.
- **`ensureCategoryFolders(account)`** lists the folders on the tools' connection and creates each category folder
  that is missing. It runs in `mail.accounts.create` and `mail.accounts.change` after the file write, when the account
  is `ready`, before the result returns; and each time the account turns `ready`, from the status hub listener that
  wakes the sender. It lists first, so a repeat creates nothing, and no fact is kept. A folder the server refuses goes
  into the operation's result, as `folders: [{ folder, created | refused, message }]`, and into the account's last
  error through the status hub, which leaves the status `ready`, as for a UIDVALIDITY change. No other path creates a
  folder, and `mail_move` still takes existing folders only (REQ-011).
- **Suggestions.** `mail.accounts.folders` (read, input `name`) returns a `ready` account's folder names from the
  tools' connection; `not_found` for an unknown account, `invalid_input` naming the status for one that isn't
  `ready`. The Mail page calls it when the Triage tab of a `ready` account opens.

### The front desk's mail settings tools

`src/desk/desk_mail_tools.ts` adds eight tools to `FRONT_DESK_TOOL_NAMES`, built as the schedule tools are: each acts
through its `mail.*` operation of the catalogue, so the desk component imports nothing of Email; the tools that act
take the front desk's caller with `latestWayIn` and are refused while no team member has written; a refusal is an
error result and the run goes on.

| Tool | Acts through | Replay and repeats |
|---|---|---|
| `list_mail_accounts` | `mail.accounts.list` | `replay: "safe"` |
| `read_mail_account` | `mail.accounts.get`, with the instructions and their token | `replay: "safe"` |
| `create_mail_account` | `mail.accounts.create` | `settingsResultOnce`, keyed `<tool>:<conversationId>:<callId>` |
| `change_mail_account` | `mail.accounts.change`: any setting, the instructions with their token, the lists and the categories as whole lists | `settingsResultOnce` |
| `test_mail_account` | `mail.accounts.test` | not replayed; a new call tests again and changes nothing |
| `remove_mail_account` | `mail.accounts.remove` | `settingsResultOnce`; a new call after an interrupted one is `not_found` |
| `read_mail_notices` | `mail.notices.get` | `replay: "safe"` |
| `set_mail_notices` | `mail.notices.set` | `settingsResultOnce` |

- **No secret.** Each tool's parameters are a TypeBox object with `additionalProperties: false` that lists the
  account's keys without `password`, `clientSecret` and `password_command`, and each tool builds the operation's input
  field by field from its parameters, so no value it is given can reach a secret field or name a command the daemon
  runs (S-001 REQ-022). No tool calls `mail.accounts.signin`. The operations' results have no secret field today
  (REQ-020).
- **A removal.** `remove_mail_account` gets the same refusals and history entries as a team member's removal, because
  it is the same operation (CR-011).
- **What the agent knows.** The `about-the-intern` skill's copy of the manual's email page explains the triage
  settings. The rule never to ask for a password, and to say why before a team member offers one, is an instruction
  to the agent and goes in the shipped `desk` instructions (S-001 REQ-002).

### Operations, feed and commands

- `mail.accounts.list` returns each account's settings with its triage summary values (switch, role, number of
  categories, `skipped`) and no instructions; `mail.accounts.get` adds the instructions, `instructionsVersion`, the
  categories in force and `categoriesDefault`. `mail.accounts.create` and `change` take the new keys and return
  `folders` when they tried to create one. The catalogue gains `mail.accounts.folders` (S-002's operation table).
- `settings_changed` covers every configuration change, `files_changed` the instruction file, and
  `mail_account_status` the skip count.
- `bob mail` takes the new keys as flags on `create` and `change`; a `change` that gives instructions calls
  `mail.accounts.get` first for the token, as `bob roles change` calls `roles.list`. `bob mail show` prints the
  instructions as `bob roles show` prints a role's (S-008 Exclusions). `bob jobs list` passes
  `--category` to `jobs.list`.
- `bob mail change <name> --categories <file>` (decision 18) reads the file, or standard input for `-`, as one JSON
  list of category objects, the value of `categories` in `bob mail show <name> --json`, and sends it as the whole list
  in one `mail.accounts.change`. The command checks only that the text is a JSON list; the operation applies every
  rule of REQ-001, so a bad category is refused `invalid_input` naming it and the key, as from any other caller. The
  show output's other values, `categoriesDefault` included, are not read from the file.

### The Mail page

- **Addresses.** `#/mail` is the list with "Add an account" and the notice settings; `#/mail/new` is the add sequence;
  `#/mail/<name>/<tab>` is an account's page with the tab `triage`, `senders`, `sending` or `connection` in the
  address, so a tab can be linked and the browser's back button works.
- **Modules.** `web/ui/pages/mail.ts` (the list), `mail_add.ts` (the add sequence), `mail_account.ts` (the account
  page and its tabs), `mail_triage.ts` (switch, role, instructions and the category list), `mail_entries.ts` (one list
  editor for the blocked, trusted and allow lists), `web/ui/components/mail_fields.ts` (what the parts share: the text
  and choice fields, the fields each `auth` needs, the buttons, the hook that holds one call at a time, and the answers
  of a test and of a sign-in's start), `web/ui/components/folder_box.ts` (a category's folder field) and
  `web/ui/model/mail.ts` (pure: the known providers' server values for Google and Microsoft, the triage summary, the
  order of categories and the key of each refusal). They replace `mail_cards.ts` and `mail_form.ts`. ADR-006 holds:
  TypeScript modules with no build step.
- **Saving.** A save sends one `mail.accounts.change` with its own fields only. The Senders, Sending and Connection
  tabs each save as one. As built, the Triage tab differs from the one save per tab designed here: it saves in three
  parts, each with its own button, the switch with the role, the instructions, and the categories. So a refused
  category doesn't hold back the instructions, and the instructions' version token travels only with them. A
  refusal names the key (REQ-001), which the model maps to the box that holds it, and the page shows the message
  beside that box; the instructions follow S-008 REQ-013's conflict rule (typed text kept, the disk text offered).
- **Tabs with addresses.** `web/ui/components/tabs.ts` takes the optional `shown` and `onShow`: a page that passes them
  decides which tab shows and is told when another is chosen, so the account's page keeps the tab in the address. A
  page that passes neither keeps the tab in the component, as before.
- **The add sequence** keeps its values in the page until its last step, which calls `mail.accounts.create`, then
  `mail.accounts.signin` or the secret, then `mail.accounts.test`.
- **Categories** are an ordered list with "Move up", "Move down", "Edit" and "Remove" buttons, all reachable from the
  keyboard (S-006 REQ-020). They are edited as a draft in the page and sent whole by "Save categories". The folder box
  (`folder_box.ts`) is a combobox drawn in the page, a text box with a list of the folders `mail.accounts.folders`
  returns, and says "is a new folder, created when you save" when the typed name isn't among them. It is not a
  `datalist`, as first designed: a pick from a `datalist` with the keyboard does not work in headless Chrome, where
  AC-018.4's test runs.
- **The Job page** shows the category as "Mail category" in its details card (`web/ui/components/job_record.ts`),
  beside the mail account and the request mark, not in `job_email.ts` as first designed. The Board's search (S-006
  REQ-002) runs in the page over the jobs it holds: `matchesSearch` in the Board's model also matches the
  `mailCategory` that `jobs.list` returns, and the Board adds no filter control and no call.

### Seams and deferred decisions

- **Volatile: the default categories' wording.** It rests on the unconfirmed assumption that four categories match
  what triage decides today. It is one data module, and accounts without a `categories` key follow the running
  version, so a better wording reaches them with an upgrade.
- **Volatile: folder creation on outside servers.** Delimiters and what a server refuses differ; `createFolder` in the
  IMAP adapter is the only code that meets them.
- **Volatile: what a monitored triage job may do** (decisions 11, 12 and 16, taken for an MVP and expected to move
  with use). Its origin is one caller in intake, its
  routing one branch of the route, and what it may not do is the lead-mark check and the prompt part's text.
- **Deferred:** the Triage tab's "try it" check, front desk tools for roles, workspaces, skills and models, and
  editing the default set itself. No requirement of CR-013 needs them. Reminders about a monitored email are S-011's.
  `takeIn` checks for a reminder email (S-009 REQ-030, Reminders (S-011), Intake) before the blocked check, for an
  owned account and for a monitored one, so the monitored route of this section leaves it alone too.

### Checks

| Area | Method and scope | What the product exposes |
|---|---|---|
| Configuration rules, sender matching, category rules, the prompt section's text and its stable bytes | Unit tests of `mail_model.ts` and `triage_prompt.ts` | Nothing new |
| Blocked senders skipped and counted, in a new email and in a reply to an open, Done or held job; nothing saved | Service tests against the fake mail server | The skip record through `mail.accounts.get` |
| A skipped email counted once across a kill | The kill test of AC-021.1, extended with blocked senders | The existing write points; a skip is one transaction |
| Monitored triage on and off, mail already there, the job's origin, the question to the notice address, no reply | Service tests on the fake model against the fake mail server | Nothing new |
| The mark refused for a monitored or untrusted job; a category recorded, refused and filtered | Service tests on the fake model | Nothing new |
| An untrusted reply and the notice address's reply in an owned job's thread; a reply in a monitored thread | Service tests on the fake model against the fake mail server | Nothing new |
| The notice pairings refused from either side | Service tests of the account operations, and a start with a hand edit | Nothing new |
| `bob mail change --categories` from a file and from standard input | Command-line service test | Nothing new |
| The Board's search matching a category | Web test | Nothing new |
| The account section in the triage lead's request, an edit by hand reaching the next request, gone after a handoff | Service tests on the fake model through the skills rig, which captures each request's system prompt | Nothing new |
| A category folder created at save and at the next connection; a refused one reported | Service tests against the fake mail server | The fake server gains a switch that refuses CREATE of a named folder |
| The front desk's tools: offered, acting, no secret field, a removal's refusals | Service tests on the fake model | Nothing new |
| `bob mail` and `bob jobs list --category` | Command-line service tests | Nothing new |
| The Mail page's list, add sequence, tabs, refusals beside their box, keyboard reordering, folder suggestions; the Job page and board | Web tests | Nothing new |
| The shipped `triage` and `desk` instructions, the manual, the `about-the-intern` copies | Inspection, and S-008 REQ-017's unit test | Nothing new |

## Model errors and the jobs they block (CR-014)

This is how CR-014 is built.
[ADR-019](../ai-team/decisions/ADR-019-a-pi-agent-error-is-kept-per-model-and-the-jobs-it-blocked-rerun-once-their-lead-s-model-has-none.md)
holds the durable part, with the CR-014 amendments of ADR-001, ADR-004, ADR-014 and ADR-017.

```
 a run ends model_error, or no_model naming a model      a model in use isn't in the registry
                    │                                        (start, reading, role change)
                    ▼                                                     ▼
             intern_model_errors (one row per model) ──► daemon.status ──► Status page, sidebar, bob status
                    │  (in the same transaction: Email's outbox row)
 lead's turn end ───┴──► job Blocked with model_error
                                   ▲ │
 check button, reading, seat change ─┘ └──► no row for the lead's model ──► daemon resumes the job
```

### How each failure reaches The Intern

Read in pi-durable, `pi-ai` and `pi-coding-agent` 1.12.0. Each pi upgrade rechecks it.

| Case | How the run ends | Retried by pi-durable |
|---|---|---|
| No login for the provider | `model_error`, "Provider is not configured: ..." | No |
| A login whose refresh fails | `model_error`, "OAuth refresh failed for ..." with the provider's reason | Only when the reason reads as a network failure |
| A model the provider no longer offers | `model_error` with the provider's text | No |
| A Codex usage limit | `model_error`, "You have hit your ChatGPT usage limit ..." | No |
| A rate limit that reads as temporary, or a network failure | `model_error` after the last retry | Yes |
| A seat whose model isn't in the registry | `no_model`, "Model ... is not available"; no request is sent | No |

A failure while a login or a provider is set up is an error message of the stream, never a throw, so no case faults the
task.

### Modules

| Module | What it does |
|---|---|
| `src/host/model_failure.ts` | Reads a finished generation and returns the model and message when it failed with a model error. It takes over `failedRequests` of `host_observation.ts` and the text comparison of `model_wait.ts`, so one module knows pi-durable's shapes |
| `src/jobs/job_store.ts` | Core migration 13: the table `intern_model_errors (model PRIMARY KEY, kind, message, since)` and the flag `intern_jobs.model_error`, set by a block for a model error. A resume and a cancel clear it |
| `src/models/model_errors.ts` | The one owner of the rows: record, reconcile the unknown models, check, list, and the rerun. Its writes and reruns share one serial queue |
| `src/service/model_error_operations.ts` | The control operation `models.check` |

### Recording and blocking

- The commit listener that logs a failed request today also records its row. A second failure on the model updates the
  message and keeps `since`. It covers the front desk and invoked agents, which have no job to block.
- It also records a compaction that fails on its own request, a team member's or a background one. Its model is the
  seat's. It ends no turn, so it blocks nothing. A run that fails at its compaction ends `model_error` as any other.
- A `no_model` text names its model, and the row takes the model from it, never from the seat: a seat change can come
  between the run's end and the reading.
- A run that named an unknown model gets the `unknown_model` notice in its transcript (ADR-014 decision 9).
- The turn-end rule skips a run end only when the generation had no model at all. A run that named an unknown model is
  a turn end, and report delivery handles it as any failed run.
- The rule keeps its order: the lead still waits for something, the stop mark, a component's hold, then the model error,
  then the definition of done and the reminder. So a lead that still awaits an invoked agent isn't blocked until it has
  nothing left to wait for, and S-004 REQ-005's guard holds. The startup check applies the same order.
- A run on an unknown model ends before the admission hook, so a new job's lead can fail while its job is still To do.
  The turn-end rule and the startup check then write `start` and go on in the same order. A stop mark leaves the job To
  do, and so does a lead that waits for a model.
- The listener usually writes the row before the job blocks, so the block's transaction adds it only when a crash came
  between the two.
- `blockJob` takes the model and the message. The Blocked reason names both and says that the job reruns by itself.
- An invoked agent whose run fails with a model error reports that error to its invoker in place of an empty answer.

### Unknown configured models

- `seatFor` returns a seat with no model when the role's own model, or the default for a role with none, isn't in the
  registry. An override that names an unknown model is still refused.
- `checkConfigured` no longer fails on an unknown model. It still fails on a thinking level that a known model doesn't
  support, and it checks no level against an unknown model.
- A role change checks the model only when the change names another one, so a role with an unknown model stays
  editable, also in a form that sends every setting back.
- One function lists the models in use, as ADR-019 decision 1 defines it. Reconciling and the check both read it.
- Reconciling adds a row for each model in use that the registry doesn't hold, so an idle conversation seated on one
  shows before anyone writes to it. It removes each `unknown` row that no longer applies. It runs at startup step 7,
  after a reading that changed something, after a role change, and at every reading while an `unknown` row exists. The
  last covers a seat change and a job that ends. The take-up of ADR-014 decision 9 follows it.
- A schedule fire whose seat has no model for this reason is skipped as "no model".

### The check

`models.check` takes no input. It reads the pi agent folder, reconciles, then checks every remaining row in parallel:

1. A model that is not in use loses its row.
2. An unknown model that is in use keeps its row.
3. Any other model gets one request, `completeSimple` with one short user message and the harness's stream settings. An
   answer that ends any way but `error` or `aborted` removes the row, unless a conversation's request on the model
   failed since the check's request began: the row then stays with that failure's message. Anything else updates the
   message.

The call returns what cleared and what stayed. A second call while one runs gets the same result. The request is bounded
at 60 seconds by `modelCheckTimeoutMs` in `DEFAULT_TIMINGS`.

### Rerun

One function lists the Blocked jobs with `model_error` set and no hold, oldest block first. It resumes each one whose
lead's seat names a model that has no row. It runs after rows are removed, after a seat change or a reset with a new
seat, after a mail hold is released, and at step 7 after the host has resumed. A lead whose seat has no model keeps its
job Blocked. The take-up that gives the seat a model is a seat change, so the function runs after it too. It also runs
right after a block for a model error: a team member can move the lead between the run's end and the block, and the seat
change then came too early to resume the job. The jobs then take worker threads in arrival order as any other work. Jobs
blocked before the upgrade have no mark and stay Blocked.

The note to the lead has a request id of its own, `rerun:<jobId>:<n>`, so a team member's `jobs.resume` text that
arrives between the note and the resume is delivered as well. The job resumes once: the second resume finds it In
progress and changes nothing.

### Status, pages and command line

- `daemon.status` gains `modelErrors`, empty when there is none: each with the model, the kind, the message, since when,
  the jobs with the `model_error` flag whose lead is seated on it, the affected conversations, and what to do. Those
  are the front desk and the conversations of open jobs that are seated on it, or that wait because it is the unknown
  model their role resolves to. They are listed only while a row exists, so a healthy instance pays nothing.
- No feed delta is added. The shared worker already calls `daemon.status` every 10 seconds (ADR-007 decision 6) and
  passes the errors to every tab for the sidebar's light, as it does for the no-model banner. The Status page reads the
  status as it does today, and once more when a check returns.
- `web/ui/model/health.ts` adds one blocking condition per error. `bob status` prints each.

### The email, a separate part

Email registers `modelErrors.onStarted` and owes one row to the notice address, kind `notice`, key
`model-error:<model>:<since>`, with no job. The text holds the model, the provider's message, since when and what to do.
It holds no short number or conversation id (S-009 REQ-016). It gives no number of blocked jobs: the error is recorded
before the job it blocks, so the number would nearly always be 0. With no job there is no history to write to, so a
refused or uncertain sending is only logged.

Nothing else in this section uses the hook.

### Seams and deferred decisions

- **Volatile: how pi-durable reports a failed run.** It rests on outcome shapes and one text that a pi upgrade may
  change. `src/host/model_failure.ts` is the only reader.
- **For tests: the check's request** goes through the same `Models` the harness gets, so the fake model answers it.
- **For tests: the check's time bound** is a start value, `modelCheckTimeoutMs`.
- **Deferred: moving all affected conversations to another model at once.** CR-014 leaves it out. The rerun already
  follows each lead's seat, so such an operation would only write seats.

### Checks

| Area | Method and scope | What the product exposes |
|---|---|---|
| Which run ends count as a model error, both texts of `no_model` included | Unit test of `model_failure.ts` on stored outcomes, and one service test that runs pi-durable for each | Nothing new |
| A lead's failed request blocks at once with the error, with no reminder, also with no definition of done; a stop and a mail hold keep their reasons | Service tests on the fake model | Nothing new |
| A seat whose model left the registry blocks its job with the error | Service test that restarts the daemon with a changed `models.json` | Nothing new |
| A failed compaction shows an error and blocks nothing | Service test on the fake model | Nothing new |
| An idle conversation seated on an unknown model shows the error at startup; the error goes within one reading once its job ends | Service test with a changed `models.json` | The reading period, an existing start value |
| Affected jobs and conversations follow the seats, waiting ones included | Service test on the fake model | Nothing new |
| An invoked agent's failed request reaches its invoker as an error report | Service test on the fake model | Nothing new |
| The error survives a restart, with its first time; the block and mark commit together, and the row is there | Service test that kills the daemon at the `job-blocked` write point | The existing write point |
| The check clears, keeps and drops errors; two calls share one run; a silent model ends at the bound | Service tests on a fake model whose answer the test switches or holds | `modelCheckTimeoutMs` |
| Only jobs with the mark rerun; a held job and a job blocked with a question stay; a reseated lead's job reruns | Service tests on the fake model | Nothing new |
| Startup with an unknown default and an unknown role model; the waiting work runs once each is fixed; no fallback | Service tests with a changed pi agent folder and a role change | The reading period, an existing start value |
| One email per error, none without a notice address, a new one after it clears and starts again; no internals in it | Service tests against the fake mail server; the scan of S-009 AC-016.1 covers its text | Nothing new |
| The Status page's condition and button, the sidebar's light without a reload | Web tests; a unit test of `health.ts` | Nothing new |
| `bob status` prints each error | Command-line service test | Nothing new |
| The manual pages and their `about-the-intern` copies | Inspection, and S-008 REQ-017's unit test | Nothing new |

## Rejected approaches

Implementation approaches weighed and rejected. ADR-001, Alternatives Considered, gives the full reasoning for the ones
it records.

- **pi agent's skill loader for the catalog, or its `formatSkillsForPrompt` for the listing.** See
  [tech_stack.md](tech_stack.md), Skills and instructions.
- **A skill cache cleared by file watches, or a per-seat cache as before S-008.** See ADR-009, Alternatives Considered,
  "A cache cleared by file watches".
- **The `read` tool for the front desk, or skill text inlined in the prompt.** S-008, Alternatives Considered.
- **The enabled set inside the seat.** S-008 REQ-006 makes it no part of the seat, and a change records no seat change;
  it sits beside the seat in the same document, so a seat write still resets it in the same commit.
- **A scheduling library, or one timer per entry.** See [tech_stack.md](tech_stack.md), Schedules. One tick reads the
  entries as they are, so a change needs no timers rebuilt, and a clock jump needs no special case.
- **Skipped fires as pi-durable documents or a file.** S-004 chose tables for saved job data (ADR-001, Alternatives
  Considered, "The job record in pi-durable documents"), and skips must travel with the database and be read
  in order with jobs.
- **The open run check in the scheduler, before `createJob`.** Two starts could both pass it. REQ-006 asks for one step,
  and only the store's transaction gives it.
- **A notice stored in the job, or a new input kind for it.** Storing it risks the Request's exactness, and ADR-004
  decision 5 keeps a first input `pi.user`.
- **Noticing a machine's sleep by comparing the wall clock with a monotonic one.** It would also drop a due time that
  passed while awake in the same minute, against REQ-015.
- **One database per session or conversation** (durable-pi's layout). Rejected: S-001 fixes one database per
  instance, and the daemon keeps its own state as documents in that database, not in a second store.
- **Several processes sharing one database, or operating-system threads or worker processes per agent run.**
  Rejected: pi-durable allows one owner per storage. Worker threads stay a logical capacity unit
  (S-002 REQ-009).
- **A retry loop, intake table or recovery code of the daemon's own.** Rejected: durability belongs to pi-durable,
  with the five bounded exceptions under Daemon internals (ADR-001 decision 4).
- **himalaya as the mail engine, or `bob mail` commands that agents call from `bash`.** See
  [tech_stack.md](tech_stack.md), Email, and S-009, Alternatives Considered.
- **The providers' sign-in libraries, the secrets in the database or the keyring, or encrypted secret files.** See
  ADR-010, Alternatives Considered.
- **Saved mail as files exported in an archive, or each attachment stored twice.** See ADR-011, Alternatives
  Considered.
- **One connection per account for intake and the tools together.** The tools select other folders and would break
  the inbox's IDLE, so a new email could wait for a tool call to end.
- **Sending the owed mail inside the job write.** No network call may run inside a transaction, and the job write
  must not wait for a mail server; the outbox row is the intent, sent after the commit.
- **Deciding at send time whether a blocked question goes to the sender or the notice address.** The choice belongs
  to the block, so it is made in the block's job write; the allowlist is checked again before sending, because the
  account may have changed in between.
- **pi-durable document families as the tables.** Atomic with conversation changes and watchable with no extra code,
  so no repair rules would be needed. Rejected by the product owner on 2026-11-02: the job record would be stored in
  pi-durable's format, which has no compatibility promise across versions, it can't be indexed or read with standard
  SQLite tools, and every filter scans a whole family.
- **The status in pi-durable documents and the other fields in tables.** Rejected: one job kept in two places.
- **Next.js, or a compile step for the pages.** Rejected: see ADR-006, Alternatives Considered.
- **A feed stream in each browser tab, or a whole view in each delta.** Rejected: see ADR-007 and ADR-008, Alternatives
  Considered.
- **An npm package, OS packages or a single executable as the release.** Rejected: see
  [release_form.md](release_form.md) and S-010, Alternatives Considered.
- **Rewriting the service registration at each upgrade, or holding the service through the owner lock alone.**
  Rejected: see ADR-012, Alternatives Considered.
- **Handing the owner lock to the import step by releasing it, or undoing a cut-off upgrade.** Rejected: see ADR-013,
  Alternatives Considered.
- **Prebuilt release tooling such as a third-party release action or a bundler.** Rejected: the GitHub CLI, `tar` and
  a script of our own build and publish the bundles, and the release runs the files the tests run.

- **Holding input for a model outside pi-durable, waiting in the admission hook, or a seat that follows pi agent's
  default.** See ADR-014, Alternatives Considered.
- **Watching the pi agent folder.** See ADR-014 and ADR-009, Alternatives Considered.

## Components and owning specs

The components are those of S-000, Components, Solution. This table gives the responsibility in one line and the spec
that defines it.

| Component | Responsibility | Spec |
|---|---|---|
| Intern service | The one long-running process: saved state, many jobs at once, resume after a restart, models, the shared operations, the feed, the listeners | S-002 (process, service layer, feed); S-003 (listeners, client library) |
| Agents and roles | Roles, seats, the lead and handoff, invoking specialist agents, monitoring of who works on what, the front desk, closed conversations | S-001 (the front desk's tools and job operations also S-004) |
| Jobs | The job record and the life of a job, blocked jobs and answers, history, export and import | S-004 |
| Schedules | Starts jobs at set times, with run history and on-demand runs | S-007 |
| Email | Owned mail accounts as a way in and out, monitored ones that agents read, sort and draft in, and the mail tools. The accounts layer that signs in and keeps account secrets is the core's (ADR-017 decision 6) | S-009 |
| Reminders | Reminders with a date, sent by email without an agent, once or recurring | S-011 |
| Web interface | The team's browser view and configuration, built only on service operations | S-006 for jobs, conversations, the front desk, roles, workspaces, models, status, the usage report and the export download; the other specs add their own pages |
| Command line | The `bob` commands, built only on service operations | S-005 |
| Skills and instructions | The common prompt, the roles' instruction files and the shipped skills in the internal folder, the skill catalog and its search paths, each agent's enabled set, and the `skill` tool | S-008 |
| Installation and service setup | The release bundles and workflow, the install script, the service registration, upgrade, rollback and uninstall | S-010 |
| Team knowledge | Reaching, reading and updating the wiki and other knowledge sources | No spec yet |

Development infrastructure components (S-000, Components, Development infrastructure) are not part of the runtime and
are not described here.

## Module rule

- **Pure core.** Decision logic imports neither pi-durable nor I/O and is tested without a harness.
- **Jobs.** `src/jobs/job_model.ts` is the pure core of the job model (statuses, actions, letters, the turn-end
  decision) and imports nothing. `src/jobs/job_store.ts` imports no pi package: it uses only the host's `HostDatabase`
  type and never touches pi-durable's tables. Other files in `src/jobs/` reach pi-durable only through the host
  modules, except the `intern.jobs` extension, which is one of the-intern's own pi-durable extensions.
- **Schedules.** `src/schedules/schedule_model.ts` and `src/time/due_times.ts` import nothing with I/O or a clock, so
  REQ-005's rules are tested without a daemon. `scheduler.ts` imports no pi package.
- **Reminders** (with S-011). `src/reminders/reminder_model.ts` and the due times in `src/time/due_times.ts`
  import nothing with I/O or a clock. Reminders imports no mail library and nothing of Email.
- **pi-durable only behind the host.** Only the harness host module and the-intern's own pi-durable extensions import
  pi-durable. The service layer and every other component depend on the host's interface, so an upgrade of the pi
  packages touches a few files.
- **Skills and instructions.** `src/skills/skill_resolution.ts` and `src/prompt/role_prompt.ts` import nothing with
  I/O. Only `src/host/skill_set.ts` and `src/host/seating.ts` write the enabled set, and in the daemon only the skills
  component's file store writes an instruction or skill file (ADR-009 decision 5). Outside it, only an installation
  command's restore of a pre-upgrade copy writes them, while no daemon runs (ADR-009 decision 2, ADR-013).
- **Accounts and mail.** `src/accounts/` imports no mail library and no pi package, and only it reads or writes the
  secrets store (ADR-010). `src/mail/mail_model.ts` imports nothing with I/O, so the rules of S-009 REQ-001, REQ-012,
  REQ-013 and REQ-016 are tested without a server. Only the adapters `src/mail/imap_client.ts`, `smtp_client.ts` and
  `mime.ts` import the mail libraries. `src/mail/mail_store.ts` imports no pi package and writes only through a job
  store transaction of the component API. The mail tools are `InternTool` values of `src/core/api/tool.ts` and import no pi-durable
  module; `src/host/intern_tools.ts` adapts them to the extension `intern.mail` (ADR-017 decision 4).
  The `intern_mail_` rows a job write carries come from the job hooks the mail component registers
  (`src/mail/mail_policy.ts`) and from the request's `writeOnCreate`. Email creates and migrates its `intern_mail_`
  tables in its own migrations, `src/mail/mail_schema.ts` (ADR-017 decision 3).
- **Components reach the core only through the component API** (ADR-017 decisions 5 and 7). A component folder,
  `src/mail/`, `src/schedules/` or `src/reminders/` today, imports nothing of `src/` but its own files and
  `src/core/api/`. The core imports no component file, except the wiring, `src/cli/serve.ts` and
  `src/cli/component_schemas.ts`, and an `import type` in `src/cli/`, which erases before the code runs (ADR-005).
  `test/unit/component_boundaries.test.ts` checks both on every unit run and names each violation by file
  and line; its `COMPONENT_FOLDERS` lists the component folders. Biome's
  `noRestrictedImports` can't tell an `import type` apart, so the check is a test, not a lint rule.
- **Every job source ends in the same service operation.** Every way in and job source submits through the service layer.
- **The command table imports no daemon module besides the path layout.** A `bob` command reaches the daemon only
  through the client library, except `serve` and `import`, which load the daemon's code by a dynamic import inside
  `run` (S-005 REQ-016, ADR-005). The path layout, `src/daemon/state_layout.ts`, is the one daemon file every command
  loads (`connection.ts` uses it for the runtime directory); it imports only Node modules. The installation commands
  load `src/install/` the same way, and from the daemon only `ownership.ts` and `startup_report.ts`, which import only
  Node modules (ADR-005 decision 2).
- **Installation.** `src/install/install_model.ts` imports nothing with I/O, so version order, platform checks, the
  refusals, the classification of a startup report and the resume rule are tested without a machine. Only
  `systemd_service.ts` and `launchd_service.ts` run the supervisors' commands, through an injected command runner.
  Nothing in `src/install/` imports the host, a pi package or the service layer.
- **Web pages stay in the browser's own world.** Modules in `web/ui/` import only each other, `preact`, `preact/hooks`
  and the three browser-safe client modules, `client.ts`, `browser_transport.ts` and `desk_notices.ts`, by relative
  path in a worker (ADR-006). They use no secure-context API (ADR-007 decision 8). Decision logic such as the board's
  columns, the catch-up of entries and the worker's feed loop sits in pure modules with no DOM, which `test/unit` runs
  on Node.
- **Listeners and the client library use only the service layer.** Listener and client library code imports neither
  the harness host nor any pi package. Listeners reach the daemon's state only through the catalogue, the feed and the
  lifecycle hooks, and import the daemon and feed modules only as types (S-003 REQ-013, ADR-001 decision 2). No service
  operation takes a request or connection as input (S-002 REQ-016, ADR-001 decision 2).

See [coding_guidelines.md](coding_guidelines.md), Module structure, for the full rules.

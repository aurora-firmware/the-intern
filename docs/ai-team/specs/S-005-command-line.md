---
id: S-005
title: Command line
version: '0.24'
status: approved  # draft | review | approved | superseded
created: '2026-11-03'
author: planner
---

# Command line

## Purpose

This spec covers S-000's **Command line** component. Today `bob` only runs the daemon (`bob serve`): a team member on
the machine has no command to talk to The Intern, create or answer a job, watch work, steer an agent, shape roles or
move the database, although the Intern service (S-002, S-003), the job record (S-004) and the front desk (S-001
REQ-021 to REQ-025) already offer every operation those need. S-004 left the presentation of jobs on the terminal and
the name of the import command to this spec. When it is done, `bob` has one command group per component, each command
calls Intern service operations through S-003's client library and prints readable text or, with `--json`, the
service's answer unchanged, and scripts can rely on its command names, `--json` output and exit codes (Success
Criteria).

## Definitions

This spec uses the Definitions of S-001 to S-004 (team member, job, short number, front desk, conversation, seat,
role, workspace, way in, service operation, observation feed, client library, local socket) and the shared vocabulary
of `docs/system_overview.html`. It adds these terms:

| Term | Meaning in this spec |
|---|---|
| Command | One thing `bob` does: a group and a verb (`bob jobs list`), or a top-level command (`bob chat`). |
| Group | The first word of a grouped command, one noun per S-000 component or service area: `jobs`, `conversations`, `roles`, `workspaces`, `models`, and the groups later specs add, such as `skills` and `instructions` (S-008 REQ-012) and `mail` (S-009 REQ-017). |
| Top-level command | A command with no group: `chat`, `follow`, `status`, `usage`, `serve`, `export`, `import`, and S-010's `upgrade`, `rollback` and `uninstall`. |
| Installation command | One of S-010's commands that manage the program and the service: `bob service install`, `remove` and `status`, `bob upgrade`, `bob rollback` and `bob uninstall`. S-010 owns their behaviour, output and exit codes. |
| Reserved group | A group name kept for a later spec (`knowledge`). It has no command yet (REQ-001). |
| Data command | A command that prints data from the service: every command except `serve`, `import` and the installation commands (REQ-003). |
| Following command | A command that keeps printing changes until it ends or the team member stops it: `bob chat`, `bob follow`, `bob jobs follow` (REQ-015). |
| Text output | The readable lines a data command prints by default. Its wording is not a contract. |
| JSON output | What a data command prints with `--json`: the service's answer unchanged, one JSON value per line when following (REQ-003). |
| Terminal | Standard input and output connected to a terminal (a TTY). |
| Job's answer | The Answer of the shared vocabulary and S-004 REQ-025: the text a job's lead writes for the person who asked, with the files it attaches. This spec writes "the job's answer" for it, apart from the front desk's answers in the chat and from answering a Blocked job (REQ-005). |
| Front desk notice | A notice `bob chat` shows when a job the front desk created, or a scheduled run it started, is Done or Blocked. It is built from the instance feed and the jobs, not from the front desk's transcript, and the front desk agent doesn't see it (REQ-009). |

## Users and Journeys

| Actor | Goal |
|---|---|
| Team member on the machine | Talks to The Intern, gives and manages jobs, watches work, steers agents, shapes roles and workspaces, and runs, backs up and moves the instance, all from a shell on the machine. |
| A script, run by hand or by cron | Calls `bob` with `--json` and acts on its JSON output and exit code. |
| Later specs (downstream) | Team knowledge adds its command group under the name and conventions this spec reserves; S-007 adds `schedules`, S-008 adds `skills` and `instructions`, S-009 adds `mail`, and S-010 adds `service` and the top-level `upgrade`, `rollback` and `uninstall`. |
| Developer | Tests every command against a test daemon on the fake model, and checks the manual's command reference against `bob --help`. |

Journeys, in priority order:

1. **Talk to The Intern.** `bob chat` opens the front desk, shows its recent history and reads lines; a line typed while
   it is busy queues, Ctrl-C stops the current turn and drops the queued lines, naming them, Ctrl-D leaves, and the chat
   reconnects when the daemon restarts. When a job the front desk created, or a scheduled run it started, is Done or
   Blocked, the chat shows the job's answer or its question (CR-004, CR-012). Without a terminal it answers the lines
   piped to it and exits. Delivered by REQ-009, REQ-010, REQ-015.
2. **Give and manage jobs directly.** `bob jobs create`, `list`, `show`, `update`, `answer`, `complete`, `cancel` and
   `relate`; jobs created here have the origin letter `C`, and `bob jobs show` prints the job's answer. Delivered by
   REQ-004, REQ-005.
3. **Watch work.** `bob jobs follow C-7` until the job is Done, with the job's answer, `bob follow` for the whole
   instance, `bob status` and `bob usage`. Delivered by REQ-006, REQ-007, REQ-008, REQ-015.
4. **Steer agents.** `bob conversations list`, `show`, `send`, `stop`, `reset`, `seat` and `compact`. Delivered by
   REQ-011.
5. **Shape the team.** `bob roles`, `bob workspaces` and `bob models list`. Delivered by REQ-012. Sign the instance
   in to a model provider, sign it out and set the default model with `bob models providers`, `signin`, `signout` and
   `default`. Delivered by REQ-018.
6. **Run and move the instance.** `bob serve`, `bob export` while the daemon runs and `bob import` while it is
   stopped. Delivered by REQ-013, REQ-014.
7. **Script against `bob`.** Every data command takes `--json`, prints errors on standard error and exits with a
   documented code. Delivered by REQ-001, REQ-002, REQ-003.

## Exclusions

What this specification explicitly does NOT cover:

- **A full-screen terminal interface.** `bob` prints plain lines, `bob chat` included. A pi-style full-screen view is
  left to a later change, if ever.
- **Remote daemons.** `bob` reaches only the daemon on the machine, through the local socket. Reaching The Intern
  from elsewhere is the web interface's, through the network listener; `bob` has no `--host` option and no login.
- **State or logic of its own.** `bob` keeps no configuration file, cache or local history, and resolves no short
  number itself: the service validates, resolves and refuses (REQ-016). The installation commands are the exception:
  they manage the program, the service and the upgrades folder as S-010 specifies.
- **Commands for later components.** Knowledge sources get only their reserved group name here (REQ-001); their spec
  adds the commands. S-007 adds `bob schedules`, S-008 adds `bob skills` and `bob instructions`, S-009 adds
  `bob mail`, and S-010 adds `bob service`, `bob upgrade`, `bob rollback` and `bob uninstall`.
- **Shell completion and colour themes.** This version prints plain output, with colour only on a terminal.
- **A raw operation command.** There is no `bob call <operation> <json>` and no command generated from the operation
  catalogue (Alternatives Considered).
- **An install launcher.** S-010's install script puts `bob` on the `PATH`; from a checkout it runs as
  `node src/cli/bob.ts`.
- **Mail to the front desk and presentation in the browser.** Email doesn't reach the front desk (S-001), and the web
  chat and board belong to the Web interface spec.

## Alternatives Considered

- **Commands generated from the operation catalogue** (`bob jobs.create --title …`). Rejected: almost no code per
  operation, but the output is raw, the names follow operations instead of what a team member does (no
  `bob jobs answer`), short numbers need special cases anyway, and it fights the decision to print text by default and
  JSON for scripts.
- **Curated commands plus a raw `bob call <operation> <json>` escape hatch.** Rejected: full reach for scripts and
  debugging, but a second, unpolished way to do everything, and the manual would have to explain which to use.
- **Verb, then noun** (`bob list jobs`). Rejected: the top level crowds as later groups arrive.
- **JSON-only or text-only output.** Rejected: team members read text, scripts need a stable shape, so both exist.
- **A full-screen terminal interface for chat and follow.** Rejected for this version: plain lines work in pipes,
  scripts and any terminal.
- **`bob jobs export` and `bob jobs import`.** Rejected: the copy holds the whole database, conversations included,
  not only jobs, so the commands are top-level.

## Interfaces

### Exposed: the `bob` commands

**Contract** (command names and the operations each calls; `<job>` is a job ID or short number in any letter case,
resolved by the service, S-004 REQ-002):

| Command | Operations called | Requirement |
|---|---|---|
| `bob jobs create <text>` | `jobs.create`, with the title, role, model, thinking level, workspace and stated name the team member gives (S-004 REQ-007) | REQ-004 |
| `bob jobs list` | `jobs.list`, filtered by status, origin letter, Related job, with `--schedule`, schedule entry (S-007 REQ-011), with `--mail`, mail account (S-009 REQ-017) and, with `--category`, mail category (S-009 REQ-017, REQ-028), with a limit and a cursor (S-004 REQ-014) | REQ-004 |
| `bob jobs show <job>` | `jobs.get`, then `jobs.worklog.list` and `jobs.history.list` (S-004 REQ-010, REQ-011, REQ-014); `jobs.get` carries the job's answer (S-004 REQ-025), and the email details, request mark and mail category of a job that came by email (S-009 Interfaces) | REQ-004 |
| `bob jobs update <job>` | `jobs.update`: title, description, definition of done (S-004 REQ-004) | REQ-004 |
| `bob jobs relate <job> <job>`, `bob jobs unrelate <job> <job>` | `jobs.relate`, `jobs.unrelate` (S-004 REQ-009) | REQ-004 |
| `bob jobs complete <job> <justification>`, `bob jobs cancel <job> <justification>` | `jobs.complete`, `jobs.cancel` (S-004 REQ-005, REQ-007); `bob jobs complete --answer <text>` passes `jobs.complete`'s `answer`, the job's answer (S-004 REQ-025; S-009 REQ-015) | REQ-004 |
| `bob jobs answer <job> <text>`, `bob jobs answer <job> [<text>] --mail-account <name>` | `jobs.get` for the lead conversation, then `conversations.submit` to it (S-001 REQ-020; S-004 REQ-006); with `--mail-account`, `jobs.resume` with `mailAccount` and the text, if any, in place of `conversations.submit` (S-009 REQ-003) | REQ-005 |
| `bob jobs follow <job>` | `jobs.get`, `conversations.list` and `conversations.get` for the job's conversations, the instance feed filtered to the job, and the conversation feed and `conversations.entries` of each of its conversations (S-002 REQ-014; S-004 REQ-015); `jobs.get` and the "job done" delta carry the answer (S-004 REQ-025) | REQ-006 |
| `bob follow` | the instance feed (S-002 REQ-014) | REQ-007 |
| `bob status` | `daemon.status` (S-002 REQ-003) | REQ-008 |
| `bob usage` | `usage.get` for the total, `conversations.list`, then `usage.get` for each conversation (S-002 REQ-012) | REQ-008 |
| `bob chat` | `desk.get`, whose seat's model is `null` when the front desk has no model (S-001 REQ-027), `daemon.status`, read for the no-model notice's text, and, when it reports an unknown model, `roles.list` for the model of the front desk's role (S-001 REQ-003), `conversations.entries`, the conversation feed, `conversations.submit` for each line, `conversations.abort` and `submissions.get` on Ctrl-C, `submissions.wait` after Ctrl-D, and `submissions.wait` and `conversations.entries` after each line without a terminal (S-001 REQ-021; S-002 REQ-012); for the front desk notices, the instance feed (S-002 REQ-014; S-004 REQ-015), `jobs.list` with `frontDesk` `true` and `jobs.get` (S-004 REQ-014, REQ-025) | REQ-009, REQ-010, REQ-015 |
| `bob chat --reset` | `desk.get`, `conversations.reset` (S-001 REQ-024), then as `bob chat` | REQ-009 |
| `bob conversations list` | `conversations.list`, optionally for one job, with `jobs.get` first to name that job (S-001 REQ-016) | REQ-011 |
| `bob conversations show <id>` | `conversations.get`, `conversations.entries`, `conversations.invocations` (S-001 REQ-016) | REQ-011 |
| `bob conversations send <id> <text>` | `conversations.submit`, busy mode steer unless the team member names follow-up or reject (S-001 REQ-020) | REQ-011 |
| `bob conversations stop <id>` | `conversations.abort` (S-001 REQ-008) | REQ-011 |
| `bob conversations reset <id>` | `conversations.reset` (S-001 REQ-011) | REQ-011 |
| `bob conversations seat <id>` | `conversations.seat`: role, model, thinking level, workspace, optional reset and note (S-001 REQ-004, REQ-011) | REQ-011 |
| `bob conversations compact <id>` | `conversations.compact`, with optional instructions (S-002 REQ-012) | REQ-011 |
| `bob roles list`, `bob roles show <name>` | `roles.list` (S-001 REQ-003) | REQ-012 |
| `bob roles create`, `change`, `remove`, `restore` | `roles.create`, `roles.change`, `roles.remove`, `roles.restore` (S-001 REQ-003; S-002 REQ-022); a `change` that gives instructions calls `roles.list` first for the instructions' version token (S-008 REQ-007) | REQ-012 |
| `bob workspaces list`, `register`, `unregister` | `workspaces.list`, `workspaces.register`, `workspaces.unregister` (S-001 REQ-018) | REQ-012 |
| `bob models list` | `models.list` (S-002 REQ-012) | REQ-012 |
| `bob models providers [--json]` | `models.providers.list` (S-002 REQ-023) | REQ-018 |
| `bob models signin <provider> [--method <oauth\|api_key>] [--secret-stdin] [--model <provider/id>] [--thinking <level>]` | `models.providers.list` when `--method` is missing; `models.signin.start`, then `models.signin.wait` and `models.signin.answer` until the sign-in ends; `models.signin.cancel` on Ctrl-C and on a prompt nothing answers (S-002 REQ-023) | REQ-018 |
| `bob models signout <provider> [--json]` | `models.signout` (S-002 REQ-023) | REQ-018 |
| `bob models default <provider/id> --thinking <level> [--json]` | `models.default.set` (S-002 REQ-023) | REQ-018 |
| `bob skills list`, `enable`, `disable`, `paths`, `add-path`, `remove-path`, `restore`; `bob instructions list`, `restore` | the `skills.*` and `instructions.*` operations, as S-008 Interfaces lists them | S-008 REQ-012 |
| `bob mail list`, `show`, `create`, `change`, `signin`, `test`, `remove`; `bob mail notices`, `notices set`, `notices clear` | the `mail.accounts.*` and `mail.notices.*` operations, as S-009 Interfaces lists them | S-009 REQ-017 |
| `bob reminders list`, `show`, `cancel` | `reminders.list`, `reminders.get`, `reminders.cancel`, as S-011 Interfaces lists them | S-011 REQ-012 |
| `bob export <file>` | `jobs.export`, with the file made absolute against the current directory (S-004 REQ-016) | REQ-013 |
| `bob import <file>` | none: S-004's import step, in-process (S-004 REQ-017) | REQ-013 |
| `bob serve` | none: runs the daemon (S-002 Interfaces, the `bob serve` command) | REQ-014 |
| `bob service install`, `remove`, `status`; `bob upgrade`, `bob rollback`, `bob uninstall` | none, apart from `daemon.status`: `bob service status` reads the running version with it, and the ready wait of `bob service install`, `bob upgrade` and `bob rollback` reads the phase and the version with it. S-010 Interfaces and REQ-004 to REQ-011 own them | S-010 |

The names of the options other than `--json`, `--runtime-dir`, `--thinking`, `--help` and the options of the `bob
models` rows above (REQ-018), and the layout of text output, are not contract; the tasks fix them and the manual's
command reference records them (REQ-017). Every option a command takes maps to the input of the same meaning in the
operation it calls.

### Exposed: conventions every group follows

**Contract:**

- `bob <group> <verb> [arguments] [options]`; the verbs `list`, `show`, `create`, `change` and `remove` where they
  apply.
- `--json` on every data command; `--help` on `bob`, every group and every command.
- `--thinking <value>` on every command that takes a thinking level.
- `--runtime-dir <dir>`, else the environment variable `BOB_RUNTIME_DIR`, else the runtime directory S-002 REQ-006
  resolves, names the directory of the daemon's `bob.sock` (REQ-002).
- Data on standard output; errors, notices and hints on standard error.
- Exit codes: `0` success; `1` the service refused or failed, with its error code and message on standard error; `2`
  a usage error, or a reserved group; `3` the daemon can't be reached (REQ-003). `bob chat` without a terminal also
  exits `1` when the front desk has no model, with the no-model notice on standard error (REQ-010). `bob models signin`
  also exits `1` when the sign-in ended `failed` or `cancelled`, Ctrl-C included, and, without a terminal, for a prompt
  nothing answers or a provider with several methods and no `--method`, each named on standard error (REQ-018).
- With `--json`, standard output holds the service's answer unchanged. A `show` command that calls several
  operations prints one JSON object keyed by operation name, each value that operation's answer unchanged (for
  example `{ "jobs.get": …, "jobs.worklog.list": …, "jobs.history.list": … }`). `bob usage` prints
  `{ "total": …, "conversations": { "<id>": … } }`, each value a `usage.get` answer unchanged. A following command
  prints one JSON value per line: each feed snapshot or delta, or each answer it waits for.
- Reserved groups: `knowledge`.

### Consumed

- S-003's client library over the local socket (S-003 REQ-009), with its socket override, its "unreachable" error and
  both feed scopes; the local socket records way in `command line` for every call (S-003 REQ-001, REQ-007).
- The operation catalogue, its error codes and the observation feed of S-002 (REQ-012, REQ-013, REQ-014, REQ-015),
  including `desk.get` (S-002 v0.10).
- S-004's import step (REQ-017) and the instance directories of S-002 REQ-006.

## Workflow

A command, from the shell to its exit code:

```
bob <group> <verb> … or bob <top-level command> …
  ↓
Unknown command, flag or missing argument → the group's usage on standard error, exit 2      REQ-001
Reserved group → "not available yet", exit 2                                                REQ-001
  ↓
serve → runs the daemon (S-002)                                                             REQ-014
import → S-004's import step, daemon stopped; refused while a daemon owns the instance, exit 1  REQ-013
  ↓
Socket: --runtime-dir, else BOB_RUNTIME_DIR, else the default runtime directory             REQ-002
  ↓
Call the operation(s) through the client library                                            REQ-004 to REQ-013
  (no daemon answers → "The Intern isn't running here (<path>); start it with bob serve", exit 3)  REQ-002
  (service refusal → its code and message on standard error, exit 1)                         REQ-003
  ↓
Print text, or the answer unchanged with --json; exit 0                                     REQ-003
```

A following command (`bob chat`, `bob follow`, `bob jobs follow`):

```
Subscribe: snapshot, then deltas, printed as lines                                          REQ-006, REQ-007, REQ-009
  ├─ chat: each typed line → conversations.submit (queued while busy); Ctrl-C → abort the
  │        turn, queued lines dropped and named, chat stays open; Ctrl-D → exit 0            REQ-009
  ├─ chat with no model: the no-model notice, chat stays open; lines answered once a model
  │        is available                                                                      REQ-009
  ├─ chat: a job the front desk created, or a scheduled run it started, is Done or Blocked
  │        → a front desk notice; at start, the notices rebuilt among the history by time    REQ-009
  ├─ chat without a terminal: submit each line, wait until it settles, print its answer,
  │        exit 0 at end of input; notices of jobs Done or Blocked meanwhile on
  │        standard error, none rebuilt                                                      REQ-010
  │        (no model → submit every line, notice once on standard error, nothing on
  │         standard output, exit 1)                                                         REQ-010
  └─ jobs follow: exits 0 when the job is Done, printing its resolution and the job's answer  REQ-006
Daemon unreachable or unavailable → notice on standard error, reconnect when it is back      REQ-015
Feed ends "lagging" → subscribe again                                                       REQ-015
  → fresh snapshot, then entries read from the last one seen, then deltas                   REQ-015
  → chat: the front desk notices missed in between, once                                    REQ-015
```

## Behavioral Requirements

The service tests run `bob` as a child process against a test daemon on the fake model (S-002 Definitions), with its
runtime directory named by `--runtime-dir`.

### REQ-001 — Command shape, help and reserved groups

`bob` SHALL take a group and a verb (`bob jobs list`) or a top-level command (`chat`, `follow`, `status`, `usage`,
`serve`, `export`, `import`, and S-010's `upgrade`, `rollback` and `uninstall`), with the groups and commands of
Interfaces. `bob --help`, `bob <group> --help` and
`bob <group> <verb> --help` SHALL print the usage of that level on standard output and exit 0. An unknown command or
flag, or a missing argument, SHALL print the usage of the group concerned on standard error and exit 2. The reserved
groups SHALL NOT appear in help; a command in one of them SHALL print that the group isn't available yet and exit 2.
A command that takes a thinking level (a seat's, a role's default or a schedule entry's) SHALL take it as `--thinking`,
in every group.

#### AC-001.1 — Help at each level

- **Given:** `bob`
- **When:** a team member runs `bob --help`, `bob jobs --help` and `bob jobs list --help`
- **Then:** each prints the usage of that level and exits 0, and none lists a reserved group

**Verification:** test — a unit test of argument parsing and a service test running `bob` as a child process.

#### AC-001.2 — Usage errors

- **Given:** `bob`
- **When:** a team member runs `bob jbos list`, `bob jobs list --bogus` and `bob jobs show` with no job
- **Then:** each prints the usage of the group concerned on standard error, prints nothing on standard output, calls no
  operation and exits 2

**Verification:** test — a unit test of argument parsing and a service test running `bob` as a child process.

#### AC-001.3 — A reserved group

- **Given:** `bob`
- **When:** a team member runs `bob knowledge list`
- **Then:** it prints on standard error that knowledge isn't available yet and exits 2

**Verification:** test — a service test running `bob` as a child process.

#### AC-001.4 — One spelling of the thinking option

- **Given:** `bob`
- **When:** a team member runs `bob jobs create --help`, `bob conversations seat --help`, `bob roles create --help`,
  `bob roles change --help`, `bob schedules create --help` and `bob schedules change --help`, then
  `bob schedules create --thinking-level low` and `bob schedules change --thinking-level low` with the arguments each
  otherwise needs
- **Then:** each `--help` lists `--thinking`, and each command accepts it; each `--thinking-level` command prints the
  `schedules` group's usage on standard error, prints nothing on standard output, calls no operation and exits 2

**Verification:** test — a unit test of argument parsing over the command table, and a unit test of the
`bob schedules` commands against the fake daemon socket.

### REQ-002 — Reaching the daemon

Every command that calls the service SHALL use the socket `bob.sock` in the runtime directory named by
`--runtime-dir`, else by the environment variable `BOB_RUNTIME_DIR`, else resolved as S-002 REQ-006 resolves it, and
SHALL pass it to the client library's socket override (S-003 REQ-009). When no daemon answers on that socket, the
command SHALL print "The Intern isn't running here (<path>); start it with `bob serve`" on standard error, naming the
socket path, and exit 3.

#### AC-002.1 — The runtime directory is chosen in order

- **Given:** a test daemon whose runtime directory is a temporary folder
- **When:** `bob status` runs with `--runtime-dir` naming it, with only `BOB_RUNTIME_DIR` naming it, and with both set
  to different folders
- **Then:** the first two reach the daemon, and the third uses the folder `--runtime-dir` names

**Verification:** test — a service test running `bob` as a child process.

#### AC-002.2 — No daemon

- **Given:** a runtime directory with no daemon
- **When:** any command that calls the service runs, for example `bob jobs list`
- **Then:** it prints "The Intern isn't running here (<path>/bob.sock); start it with `bob serve`" on standard error
  and exits 3

**Verification:** test — a service test running `bob` as a child process.

### REQ-003 — Output and exit codes

Every data command SHALL print text output by default and, with `--json`, the service's answer unchanged on standard
output, one JSON value per line for a following command. Errors, notices and hints SHALL go to standard error and data
to standard output. A command SHALL exit 0 on success; 1 when the service refuses or fails, printing the service's
error code and message on standard error; 2 on a usage error; 3 when the daemon can't be reached (REQ-002). The
installation commands exit 2 on a usage error and otherwise exit as S-010 states. Text output
SHALL use colour only when standard output is a terminal. Command names, `--json` output and exit codes are a
contract: changing them needs an amendment of this spec.

#### AC-003.1 — Text and JSON

- **Given:** a test daemon
- **When:** `bob jobs create "Check why the nightly build is slow"` runs, then the same with `--json`
- **Then:** the first prints `C-n created (To do)` and the second prints exactly the job `jobs.create` returns, whose
  origin letter is `C`; both exit 0

**Verification:** test — a service test running `bob` as a child process, comparing the JSON with the operation's
answer.

#### AC-003.2 — A service refusal

- **Given:** job `C-7` In progress
- **When:** `bob jobs complete C-7 ""` runs with an empty justification
- **Then:** it prints the service's `invalid_input` code and message on standard error, nothing on standard output,
  and exits 1

**Verification:** test — a service test running `bob` as a child process.

#### AC-003.3 — The JSON shape and exit codes per group

- **Given:** a test daemon
- **When:** one read command and one control command of each group, and each top-level data command, run with
  `--json`, and each once with input the service refuses
- **Then:** each JSON output equals the answer of the operation it calls, or for a command that calls several
  operations has the shape Interfaces names, and each exit code is 0 or 1 as the call succeeded or was refused

**Verification:** test — a service test running `bob` as a child process.

#### AC-003.4 — No colour outside a terminal

- **Given:** a test daemon
- **When:** `bob jobs list` runs with its output piped
- **Then:** the output holds no terminal control sequence

**Verification:** test — a unit test of output formatting and a service test running `bob` as a child process.

### REQ-004 — Job commands

`bob jobs create`, `list`, `show`, `update`, `relate`, `unrelate`, `complete` and `cancel` SHALL call the operations of
Interfaces with the arguments and options given and print the result. `bob jobs create` SHALL print the new job's short
number and status. `bob jobs list` SHALL print one line per job with its short number, status, title and, when Blocked,
its Blocked reason. `bob jobs show` SHALL print the job's title, status, Blocked reason or resolution, description,
definition of done, Related jobs, latest worklog entries and history, and, for a job that came by email, its account,
sender, subject, saved message with its attachments, job thread, request mark and mail category (S-009 REQ-007 to
REQ-009, REQ-028). For a job with a job's answer (S-004 REQ-025), `bob jobs show` SHALL print the job's answer and each
attached file's original path and size; a Done job without one prints none. `bob jobs complete` SHALL take an optional
`--answer`, passed as `jobs.complete`'s `answer`, text with no files (S-004 REQ-025; S-009 REQ-015). It replaces
`--mail-text`, which is gone with no alias: the product makes no compatibility promise before 1.0, and the release notes
say so (product owner, 2026-12-01, CR-004). A job created with `bob` has the origin letter `C`, because the local socket
records way in `command line` (S-003 REQ-007; S-004 REQ-002).

#### AC-004.1 — Create, list and show

- **Given:** a test daemon with jobs in each status
- **When:** a team member runs `bob jobs create "Check why the nightly build is slow"`, `bob jobs list --status
  blocked` and `bob jobs show c-7`
- **Then:** the first prints `C-n created (To do)`; the second prints one line per Blocked job with its number,
  status, title and Blocked reason; the third prints `C-7`'s definition of done, status, latest worklog and history,
  whatever the letter case given

**Verification:** test — a service test running `bob` as a child process.

#### AC-004.2 — Update, relate, complete and cancel

- **Given:** jobs `C-7` and `W-9` In progress, `C-7` with a definition of done
- **When:** a team member updates `C-7`'s title, relates it to `W-9`, completes `C-7` with the job's answer
  given with `--answer` and cancels `W-9`, each with a justification where one is needed
- **Then:** each command prints the changed job, exits 0, and `jobs.get` shows the same changes, `C-7`'s answer included

**Verification:** test — a service test running `bob` as a child process.

#### AC-004.3 — The job's answer on the command line

- **Given:** a Done job whose lead completed it with a job's answer attaching two files, a cancelled job, and a job In
  progress with a definition of done
- **When:** a team member runs `bob jobs show` on the first two, and `bob jobs complete` on the third with
  `--mail-text`
- **Then:** the first prints the job's answer and each file's original path and size; the second prints none and exits
  0; the third prints the usage on standard error, calls no operation and exits 2

**Verification:** test — a service test running `bob` as a child process on the fake model.

### REQ-005 — Answering a job

`bob jobs answer <job> <text>` SHALL read the job with `jobs.get` and submit the text to its lead conversation with
`conversations.submit`, so the input is recorded with way in `command line`, and print that it was sent to the job's
lead. Input to the lead of a Blocked job resumes it (S-001 REQ-020; S-004 REQ-006). A Done job's lead
conversation is closed, so the service refuses the input `conflict` (S-001 REQ-026); an unknown job is refused
`not_found`. Either way the command exits 1 and prints the service's error. When `jobs.get` returns no
`leadConversation`, the command submits nothing, prints that the job has no lead conversation and exits 1.

`bob jobs answer <job> [<text>] --mail-account <name>` SHALL call `jobs.resume` with the account and the text, if any,
in place of `conversations.submit`, and print that the job was resumed (S-009 REQ-003; CR-011). Without
`--mail-account`, `<text>` stays required: a missing one is a usage error, exit 2, as REQ-001 states; with a text, a
held job's refusal is printed and the command exits 1, as for any refusal.

#### AC-005.1 — An answer resumes a Blocked job

- **Given:** job `W-3` Blocked, its lead conversation parked
- **When:** a team member runs `bob jobs answer W-3 "use the staging database"`
- **Then:** it prints `sent to W-3's lead` and exits 0, the lead's transcript holds the text with way in
  `command line`, and `W-3` is In progress

**Verification:** test — a service test running `bob` as a child process on the fake model.

#### AC-005.2 — An answer the job can't take

- **Given:** a completed job, a job cancelled before its lead conversation was created, and a job ID no job has
- **When:** a team member runs `bob jobs answer` with each
- **Then:** each exits 1: the completed job with `conflict`, the cancelled one with the message that the job has no
  lead conversation, and the unknown one with `not_found`; no input is submitted

**Verification:** test — a service test running `bob` as a child process on the fake model.

#### AC-005.3 — Answering a held job

- **Given:** job `E-7`, held for the removed account `intern` with its result reply, and job `E-8`, held for it at a
  turn end
- **When:** a team member runs `bob jobs answer E-7 "any news?"`, then `bob jobs answer E-7 --mail-account helpdesk`,
  then `bob jobs answer E-8 "go on" --mail-account helpdesk`
- **Then:** the first exits 1 with `conflict`; the second exits 0, the held reply is sent from `helpdesk`, and `E-7` is
  Done; the third exits 0 and `E-8`'s lead's transcript holds "go on"

**Verification:** test — a service test running `bob` as a child process on the fake model against the fake mail
server.

### REQ-006 — Following a job

`bob jobs follow <job>` SHALL print the job's current status, then, as lines, the job's status changes, edits and
worklog entries from the instance feed and the activity of each of the job's conversations from their conversation
feeds, subscribing to each conversation of the job as it appears. It SHALL exit 0 when the job is Done, printing its
resolution and, when the job has one, the job's answer with each attached file's original path and size (S-004
REQ-025), or when the team member presses Ctrl-C. A job that is already Done prints its resolution and the job's answer
and exits 0.

#### AC-006.1 — Follow until Done

- **Given:** job `C-7` whose lead invokes an agent and then completes the job with a job's answer attaching a file
- **When:** a team member runs `bob jobs follow C-7`
- **Then:** it prints the status changes and the activity of the lead and the invoked agent in order, prints the
  resolution and the job's answer, with the file's original path and size, when `C-7` is Done, and exits 0

**Verification:** test — a service test running `bob` as a child process on the fake model.

### REQ-007 — Following the instance

`bob follow` SHALL print the instance feed as lines: jobs created, changing status, blocked with their reason and
done, and agents starting and stopping runs, until the team member presses Ctrl-C, when it exits 0.

#### AC-007.1 — The instance as lines

- **Given:** a running `bob follow`
- **When:** a job is created, blocks, resumes and completes
- **Then:** one line appears for each, with the Blocked reason on the block and the resolution on the completion, and
  lines for the lead's runs starting and stopping

**Verification:** test — a service test running `bob` as a child process on the fake model.

### REQ-008 — Status and usage

`bob status` SHALL print the daemon status (`daemon.status`: phase, versions, start time, instance directories,
worker threads in use and waiting), and `bob usage` the usage per conversation and in total (`usage.get`). With
`--json`, `bob usage` SHALL print one object that holds both, in the shape Interfaces names. While `daemon.status`
reports that there is no default model (S-002 REQ-003), `bob status` SHALL print that notice with the status's text,
which names The Intern's sign-in, or, for an external pi agent folder, says that the folder is managed with pi, with a
link to pi's documentation, and it SHALL print neither once the status stops reporting it. For each pi agent error that
`daemon.status` reports (S-002 REQ-024), `bob status` SHALL print the model, the message, since when, the affected jobs
and conversations, and what to do (product owner, 2026-12-30, CR-014).

#### AC-008.1 — Status and usage

- **Given:** a ready test daemon with one finished run
- **When:** a team member runs `bob status` and `bob usage`, each also with `--json`
- **Then:** the text names the phase "ready" and the worker threads, and the usage of that run; the `bob status` JSON
  equals the `daemon.status` answer, and the `bob usage` JSON holds the `usage.get` answers for the total and for each
  conversation, unchanged

**Verification:** test — a service test running `bob` as a child process.

#### AC-008.2 — Status with no model

- **Given:** a ready test daemon whose isolated pi agent folder names no default model, once as the instance's own
  folder and once as an external folder
- **When:** a team member runs `bob status` and `bob status --json`, then the folder comes to name the fake model as
  the default and, after the daemon's next reading of the folder (S-001 REQ-027), they run `bob status` again
- **Then:** the first text says that there is no default model and names The Intern's sign-in for the own folder, or,
  for the external folder, says that it is managed with pi, with a link to pi's documentation, and exits 0; the JSON
  equals the `daemon.status` answer; the last text, with no restart of the daemon, holds no such notice

**Verification:** test — a service test running `bob` as a child process.

#### AC-008.3 — Status with a pi agent error

- **Given:** a ready test daemon with a job blocked for a pi agent error
- **When:** a team member runs `bob status` and `bob status --json`
- **Then:** the text gives the model, the message, since when, the job, its lead conversation and what to do, and exits
  0; the JSON equals the `daemon.status` answer

**Verification:** test — a service test running `bob` as a child process.

### REQ-009 — Chat on a terminal

On a terminal, `bob chat` SHALL open the front desk (`desk.get`), print its recent history (`conversations.entries`)
and a prompt, and then:

- submit each line the team member types with `conversations.submit` as a follow-up, so a line typed while the front
  desk is busy queues and is answered after the current one (S-001 REQ-020)
- print the front desk's answers from the conversation feed as they stream
- on Ctrl-C, stop the current turn with `conversations.abort` and keep the chat open. The abort also withdraws the
  input still queued (S-001 REQ-008), so `bob` reads the state of each line it submitted and not yet answered
  (`submissions.get`) and prints on standard error, as dropped, every line it submitted that is still unanswered,
  so the team member can send it again. That includes lines settled `unanswered` with reason `no_model` that waited
  for a model, whose wait the abort ends (S-001 REQ-027). Such a line keeps that state after a model answers it, so
  `bob` counts a line settled `no_model` as answered once the front desk's transcript holds an answer after it
- on Ctrl-D, exit 0

`bob chat --reset` SHALL reset the front desk with `conversations.reset` (S-001 REQ-024), then open it as above.

While the front desk has no model (S-001 REQ-027), `bob chat` on a terminal SHALL show the no-model notice and stay
open. It submits each line as above; the lines wait for a model in the front desk's transcript, and their answers
stream once a model is available (product owner, 2026-11-24, CR-002).

`bob chat` SHALL show a front desk notice for each job the front desk created with its create job tool, whose origin
names the front desk (S-004 REQ-003, REQ-021), and for each scheduled run the front desk started with its run tool
(S-007 REQ-013), at the time the instance feed reports the job Done or Blocked (S-004 REQ-015) (product owner,
2026-12-01, CR-004; 2026-12-13, CR-012):

- A Done notice names the job by its short number and says how it ended, completed or cancelled, with the job's
  answer and each attached file's original path and size when it has one. A cancelled job, a job a team member
  completed without one, and a job completed before the job's answer existed get the notice without one.
- A Blocked notice names the job and gives its question: the job's Blocked reason, as the feed's status change carries
  it, for every block of the job, the daemon's own blocks included.

When it starts on a terminal, `bob chat` SHALL rebuild the notices from those jobs and show each in its place, by time,
among the history entries it prints, so no notice is lost. A job a team member created directly, and a scheduled run
a team member started or the schedule fired, get no notice: their answers stay with the job (S-004 REQ-025). Nothing
is written into the front desk's transcript, and the front desk takes no model turn for a notice (S-001 REQ-020). A
team member answers a Blocked question by asking the front desk to pass the answer on (S-001 REQ-022).

#### AC-009.1 — A chat with a queued line

- **Given:** the front desk with earlier messages
- **When:** a team member runs `bob chat`, types "what's running?" and, while the answer streams, a second line
- **Then:** the chat shows the last messages and a prompt, streams the first answer, then answers the second line,
  and both lines are in the front desk's transcript with way in `command line`

**Verification:** test — a service test driving `bob chat` on a pseudo-terminal on the fake model.

#### AC-009.2 — Ctrl-C and Ctrl-D

- **Given:** a running `bob chat` whose front desk is answering, with a second line queued
- **When:** the team member presses Ctrl-C, types another line, then presses Ctrl-D
- **Then:** the turn stops and the chat stays open, the queued line is not answered and `bob` names it as dropped on
  standard error, the line typed after Ctrl-C is answered, and `bob chat` exits 0

**Verification:** test — a service test driving `bob chat` on a pseudo-terminal on the fake model.

#### AC-009.3 — Reset

- **Given:** the front desk with entries
- **When:** a team member runs `bob chat --reset`
- **Then:** `desk.get` names the same conversation, its next context is empty, and the chat opens

**Verification:** test — a service test running `bob` as a child process on the fake model.

#### AC-009.4 — A chat with no model

- **Given:** a test daemon whose isolated pi agent folder names no default model, and a `desk` role with no configured
  model
- **When:** a team member runs `bob chat` on a terminal and types "what's running?"
- **Then:** the chat shows the no-model notice and stays open, and the line is in the front desk's transcript with way
  in `command line`; once the folder names the fake model as the default, the answer to the line streams in the same
  chat

**Verification:** test — a service test driving `bob chat` on a pseudo-terminal on the fake model.

#### AC-009.5 — Notices of the front desk's jobs

- **Given:** `bob chat` on a terminal, a front desk on the fake model that creates a job when asked and starts a
  scheduled run when asked, and a job a team member creates directly with `bob jobs create`
- **When:** the front desk creates `C-n`, its lead blocks it with a reason, a team member answers it, and its lead
  completes it with a job's answer attaching a file; the front desk starts a run `S-m` of a schedule entry, which
  completes with a job's answer; the direct job's lead completes it too, and so does a run of the same entry started
  with `bob schedules run`
- **Then:** at the block the chat shows a Blocked notice for `C-n` with the reason, and at the completion a Done notice
  saying it completed, with the job's answer and the file's original path and size; it shows a Done notice for `S-m`
  saying it completed, with its job's answer; it shows no notice for the direct job or for the run started with
  `bob schedules run`; the front desk's transcript holds no notice, and the front desk took no model turn after it
  created the job or started the run

**Verification:** test — a service test driving `bob chat` on a pseudo-terminal on the fake model.

#### AC-009.6 — Notices rebuilt at start

- **Given:** jobs the front desk created: one completed with a job's answer, one cancelled, one a team member
  completed without one, and one Blocked; and a scheduled run the front desk started, completed with a job's answer
- **When:** a team member runs `bob chat` on a terminal
- **Then:** the history shows, each in its place by time among the front desk's entries, a Done notice saying completed
  with the job's answer, a Done notice saying cancelled and one saying completed, both with none, a Blocked notice
  with the reason, and the run's Done notice saying completed with its job's answer

**Verification:** test — a service test driving `bob chat` on a pseudo-terminal on the fake model.

### REQ-010 — Chat without a terminal

When standard input or output isn't a terminal, `bob chat` SHALL show no prompt, history or colour; it SHALL submit
each line of standard input in turn and wait for the submission to settle, calling `submissions.wait` again each time
a wait ends with the submission still unsettled (each wait lasts at most 5 minutes, S-002 REQ-012). It SHALL then read
the front desk's answer with `conversations.entries`, print it and, at the end of input, exit 0.

Without a terminal, `bob chat` SHALL keep standard output for the front desk's answers (AC-010.1). It SHALL write to
standard error, where notices go, the front desk notice (REQ-009) of each job the front desk created, and of each
scheduled run it started, that is Done or Blocked while it runs, and SHALL rebuild none at start (CR-004, CR-012).

When the front desk has no model (S-001 REQ-027), `bob chat` without a terminal SHALL submit every line of its input,
each accepted into the front desk's transcript, without waiting for answers. It SHALL print the no-model notice once on
standard error and nothing on standard output, and exit 1. The lines are answered in the front desk once a model is
available (product owner, 2026-11-24, answering the Architect's Q2 on CR-002).

#### AC-010.1 — A piped question

- **Given:** jobs, two of them Blocked
- **When:** a script runs `echo "what's blocked?" | bob chat`
- **Then:** it prints the front desk's answer and nothing else on standard output, and exits 0

**Verification:** test — a service test running `bob` as a child process on the fake model.

#### AC-010.2 — An answer longer than one wait

- **Given:** a client whose first `submissions.wait` for the piped line returns the submission unsettled, and whose
  second returns it settled
- **When:** `bob chat` reads "what's running?" from a pipe
- **Then:** `bob` waits a second time, reads the answer with `conversations.entries`, prints it once, and exits 0

**Verification:** test — a unit test of `bob chat` with a client whose waits are scripted.

#### AC-010.3 — Standard output redirected

- **Given:** a terminal on standard input and standard output redirected to a file
- **When:** a team member runs `bob chat`, types a line and presses Ctrl-D
- **Then:** the file holds only the front desk's answer, with no prompt, history or control sequence, and `bob` exits 0

**Verification:** test — `test/service/bob_chat_terminal.test.ts` ("bob chat with standard output redirected").

#### AC-010.4 — A piped chat with no model

- **Given:** a test daemon whose isolated pi agent folder names no default model, and a `desk` role with no configured
  model
- **When:** a script runs `printf 'first\nsecond\n' | bob chat`
- **Then:** standard output is empty, standard error holds the no-model notice once, `bob` exits 1, and the front
  desk's transcript holds, in this order, `first`, one no-model notice and `second`, both lines with way in `command
  line`; once the folder names the fake model as the default, the front desk answers them with no line sent again

**Verification:** test — a service test running `bob` as a child process on the fake model.

#### AC-010.5 — Notices without a terminal

- **Given:** a job the front desk created and already Done, and a second one In progress
- **When:** a script runs `echo "what's running?" | bob chat`, and the second job's lead blocks it while `bob chat`
  waits for the front desk's answer
- **Then:** standard output holds only the front desk's answer; standard error holds the Blocked notice of the second
  job with its reason, and no notice of the first

**Verification:** test — a service test running `bob` as a child process on the fake model, holding the front desk's
answer until the block.

### REQ-011 — Conversation commands

`bob conversations list`, `show`, `send`, `stop`, `reset`, `seat` and `compact` SHALL call the operations of
Interfaces and print the result: `list` one line per conversation with its id, job and lead flag or the front-desk
mark, seat, status and last activity; `show` the conversation, its transcript with seat records and attribution,
and the conversations it invoked, recursively (`conversations.invocations`); `send` that the message was submitted,
steered or held. A closed conversation (S-001 REQ-026) lists with status `closed`, and `send`, `stop`, `reset`,
`seat` and `compact` on it are refused `conflict` by the service and exit 1.

#### AC-011.1 — Steer a conversation

- **Given:** a job whose lead conversation runs
- **When:** a team member runs `bob conversations list --job C-7`, `bob conversations send <id> "check the logs
  first"`, `bob conversations show <id>` and `bob conversations stop <id>`
- **Then:** the list shows `C-7`'s conversations, the transcript holds the steer with way in `command line`, and the
  conversation is aborted; each exits 0

**Verification:** test — a service test running `bob` as a child process on the fake model.

#### AC-011.2 — Seat, reset and compact

- **Given:** a conversation seated as `bob`, and a team role `helper` with the tools `read`, `write`, `edit` and `bash`
- **When:** a team member runs `bob conversations seat <id>` naming `helper`, then `reset` and `compact` on it, and
  once more `seat` naming an unknown role
- **Then:** the seat record names `helper` and way in `command line`, the reset and compaction appear in the transcript,
  and the unknown role is refused with exit 1 and the seat unchanged

**Verification:** test — a service test running `bob` as a child process on the fake model.

#### AC-011.3 — Invoked conversations

- **Given:** a lead conversation that invoked two agents, one of which invoked its own
- **When:** a team member runs `bob conversations show` on the lead conversation, also with `--json`
- **Then:** the output lists the three invoked conversations under their invokers, and the JSON holds the answer of
  `conversations.invocations` unchanged

**Verification:** test — a service test running `bob` as a child process on the fake model.

#### AC-011.4 — A closed conversation

- **Given:** a conversation of a Done job
- **When:** a team member runs `bob conversations list`, then `send`, `stop`, `reset`, `seat` and `compact` on it
- **Then:** the list shows it with status `closed`, and each of the other commands exits 1 with `conflict`

**Verification:** test — a service test running `bob` as a child process on the fake model.

### REQ-012 — Roles, workspaces and models

`bob roles list`, `show`, `create`, `change`, `remove` and `restore`, `bob workspaces list`, `register` and
`unregister`, and `bob models list` SHALL call the operations of Interfaces and print the result. `bob roles show
<name>` SHALL print that role from `roles.list`, and exit 1 naming the role when the list holds none of that name.

#### AC-012.1 — Shape a role and a workspace

- **Given:** a test daemon and an owner-only folder
- **When:** a team member registers the folder, creates a role with it as default workspace, changes the role, shows
  it, removes it, unregisters the folder, and tries to remove `bob`
- **Then:** each change is listed by `bob roles list` and `bob workspaces list`, and the removal of `bob` is refused
  with exit 1

**Verification:** test — a service test running `bob` as a child process.

#### AC-012.2 — Models

- **Given:** a test daemon on the fake model
- **When:** a team member runs `bob models list`
- **Then:** it prints the models and thinking levels `models.list` returns

**Verification:** test — a service test running `bob` as a child process.

### REQ-013 — Export and import

`bob export <file>` SHALL call `jobs.export` with the file made absolute against the current directory and print the
path and size written (S-004 REQ-016). `bob import <file>` SHALL run S-004's import step in-process for the instance its
directory flags or defaults name, the same flags as `bob serve`, under single ownership of the instance, and SHALL
refuse, with the step's message and exit 1, while a daemon owns the instance or in any other case S-004 REQ-017 refuses
(S-002 REQ-001).

#### AC-013.1 — Back up and restore

- **Given:** a test daemon running jobs
- **When:** a team member runs `bob export backup.db`, stops the daemon, and runs `bob import backup.db` for a new
  instance
- **Then:** the export prints the absolute path and size and the jobs go on; the import succeeds, and the new
  instance starts with every job of the export

**Verification:** test — a service test running `bob` as a child process with two temporary instances.

#### AC-013.2 — Import while running

- **Given:** a running daemon
- **When:** a team member runs `bob import backup.db` for its instance
- **Then:** it prints the step's message on standard error, changes nothing and exits 1

**Verification:** test — a service test running `bob` as a child process.

### REQ-014 — Running the daemon

`bob serve` SHALL keep the contract of S-002 Interfaces: its flags, its log on standard error, nothing on standard
output and its exit statuses. It is not a data command and takes no `--json`.

#### AC-014.1 — serve is unchanged

- **Given:** the existing `bob serve` tests
- **When:** they run after the command groups are added
- **Then:** they pass unchanged, except that the cases that run `bob` with no command or an unknown one expect the
  top-level usage, as REQ-001 and AC-001.2 require; those cases test the top level, not `bob serve`

**Verification:** test — the existing `bob serve` service tests.

### REQ-018 — Model provider sign-in commands

`bob models providers`, `bob models signin`, `bob models signout` and `bob models default` SHALL call the operations of
Interfaces (S-002 REQ-023) and follow the conventions every group follows (product owner, 2026-12-13, CR-010):

- `bob models signin` prints each event on standard error: an address to open, a code with the address to enter it
  at, a message and its links. `--secret-stdin` answers a `secret` prompt from standard input, and `--model` and
  `--thinking` answer the default-model and thinking-level prompts, with or without a terminal.
- On a terminal it asks each prompt no option answers: a line for `text` and `manual_code`, a numbered choice or an
  option's `id` for `select`, and a `secret` without echo, never shown back. Without a terminal, such a prompt ends the
  sign-in with `models.signin.cancel`, and the command exits 1 naming the prompt. Without `--model`, it stores the
  credential, then exits 1 at the default-model prompt, with the provider signed in.
- Without `--method`, it reads `models.providers.list`: a provider with one method uses it; with several, a terminal
  asks with a numbered choice, and without one the command exits 1 naming the methods, before any sign-in starts.
- Ctrl-C cancels the sign-in with `models.signin.cancel`, and the command exits 1.
- `bob models signin` takes no `--json`. `bob models providers`, `signout` and `default` print the operation's answer
  unchanged with `--json`. On `bob models default`, `--thinking` is required, and a missing one is a usage error.
- Exit codes: `0` signed in, signed out or set; `1` the service refused or failed, the sign-in ended `failed` or
  `cancelled` (Ctrl-C included), or, without a terminal, a prompt nothing answers or a provider with several methods
  and no `--method`, naming it; `2` a usage error; `3` the daemon can't be reached.
- A secret is never read from a flag or the environment (as S-009 REQ-017).

Each scenario below runs `bob` as a child process against a test daemon on a fake provider.

#### AC-018.1 — An API-key sign-in on a terminal

- **Given:** a test daemon on its own pi agent folder, and `bob models signin` on a terminal
- **When:** a team member signs in with an API key, typing the key and choosing the default model and thinking level
- **Then:** the key is not echoed, the command asks for the default model and thinking level and exits 0, and
  `bob models providers` shows the provider signed in

**Verification:** test — a service test running `bob` as a child process.

#### AC-018.2 — An OAuth sign-in with a device code

- **Given:** a test daemon on its own pi agent folder
- **When:** a team member runs `bob models signin` for an OAuth flow with a device code, and the fake provider reports
  the code entered
- **Then:** the command prints the code and its address, and exits 0

**Verification:** test — a service test running `bob` as a child process.

#### AC-018.3 — Without a terminal, and Ctrl-C

- **Given:** a test daemon on its own pi agent folder
- **When:** without a terminal, a team member runs `bob models signin` with `--secret-stdin`, `--model` and
  `--thinking`; then without `--secret-stdin`; then with `--secret-stdin` and without `--model`; and, on a terminal,
  presses Ctrl-C during a sign-in
- **Then:** the first signs in and exits 0; the second exits 1 naming the secret prompt; the third stores the
  credential and exits 1 naming the default-model prompt, and `bob models providers` shows the provider signed in; the
  Ctrl-C cancels the sign-in and exits 1

**Verification:** test — a service test running `bob` as a child process.

#### AC-018.4 — Sign-out, default model, and an external folder

- **Given:** a test daemon on its own pi agent folder with a signed-in provider, and a test daemon on an external pi
  agent folder
- **When:** a team member runs `bob models signout` and `bob models default` on the first, and `bob models signin`,
  `signout` and `default` on the second
- **Then:** on the own folder each changes the folder and exits 0; on the external folder each exits 1 with the reason
  that the folder is managed with pi

**Verification:** test — a service test running `bob` as a child process.

## Quality Requirements

### REQ-015 — Following survives restarts and lag

When the daemon can't be reached during `bob chat`, `bob follow` or `bob jobs follow`, or answers `unavailable`
because it is starting or stopping (S-003 AC-009.2), the command SHALL print a notice on standard error, keep trying,
and when the daemon answers again subscribe again. When a feed ends with `lagging` (S-002 REQ-015, 1000 undelivered
deltas), the command SHALL subscribe again. Each new subscription starts from a fresh snapshot; for each conversation
it shows, the command SHALL then read `conversations.entries` from the last entry it printed and print the entries
it missed, before the new deltas. Events of the instance feed missed in between are not replayed: the snapshot shows
the state they led to, so `bob chat` SHALL then show, once, the front desk notices (REQ-009) of the jobs that were
Done or Blocked in between, and none it already showed (CR-004). A line submitted to the chat survives a restart and is
answered after it (S-001 REQ-021); only a Ctrl-C withdraws queued lines (REQ-009).

#### AC-015.1 — A restart while watching

- **Given:** a running `bob chat` with a line submitted and not answered, and a running `bob follow`
- **When:** the test daemon is killed and started again
- **Then:** both print a notice on standard error, reconnect, the chat prints each front-desk entry written while
  it was away, including the answer to the line, once, and `bob follow` goes on printing new events; neither exits

**Verification:** test — a service test running `bob` as a child process and restarting the test daemon.

#### AC-015.2 — A lagging feed

- **Given:** a running `bob follow`, and a running `bob jobs follow` on a job whose conversation feed ends with
  `lagging` after entries it hasn't printed
- **When:** each feed ends
- **Then:** each subscribes again without exiting; `bob jobs follow` prints the missed entries once, read from the last
  entry it printed, then the new deltas

**Verification:** test — a unit test with a client whose feed ends with `lagging`.

#### AC-015.3 — A daemon that is stopping

- **Given:** a running `bob follow`
- **When:** the daemon stops and the client gets `unavailable`, then the daemon starts again
- **Then:** `bob follow` prints a notice, waits as for an unreachable daemon, and resumes when it is ready

**Verification:** test — a service test running `bob` as a child process and restarting the test daemon.

#### AC-015.4 — Notices missed while away

- **Given:** a running `bob chat` on a terminal, and two jobs the front desk created, In progress
- **When:** its instance feed ends with `lagging`, and before it subscribes again one job is completed with a job's
  answer and the other is blocked
- **Then:** after it subscribes again it shows the Done notice with the job's answer and the Blocked notice with the
  reason, once each, and shows again no notice it showed before

**Verification:** test — a unit test with a client whose instance feed ends with `lagging`.

### REQ-016 — Thin and quick

`bob` SHALL keep no state of its own: no configuration file, cache or local history, and no short-number resolution or
validation the service does. The installation commands are outside this rule: they write the program folder, the
upgrades folder and the service registration as S-010 specifies. A command that only calls the service SHALL NOT load
the daemon's code, as ADR-005 states. As a reference, not an acceptance threshold, `bob jobs list` answers in under
half a second on a development machine.

#### AC-016.1 — No state and no daemon code

- **Given:** the `bob` entry point and its command modules, apart from the installation commands
- **When:** a reviewer reads them, and runs `bob jobs list` with module loading traced
- **Then:** no file is written outside standard output and standard error, and the modules loaded follow ADR-005

**Verification:** inspection — the `bob` entry point and its command modules, and the module trace of one run.

#### AC-016.2 — Reference timing

- **Given:** a ready test daemon with 100 jobs
- **When:** `bob jobs list` runs on a development machine
- **Then:** the time it took is reported beside the half-second reference, and the test passes whatever it is

**Verification:** test — a service test that prints the timing.

### REQ-017 — The command reference and the vocabulary

The user manual SHALL hold a command reference page that lists every command, its arguments and options, its JSON
output and the exit codes, matching `bob --help` for each group, and the page SHALL change in the same change as a
command. Help and messages SHALL say team member, job and invokes, and never user, subagent or task in its general
sense.

#### AC-017.1 — The reference matches the help

- **Given:** the manual's command reference page
- **When:** a reviewer compares it with `bob --help` for `bob` and each group
- **Then:** every command and option in the help is on the page with the same meaning, and the page names the exit
  codes and `BOB_RUNTIME_DIR`

**Verification:** inspection — the command reference page in `docs/manual/` against `bob --help` for each group.

#### AC-017.2 — The words of help and messages

- **Given:** the help texts and messages of `bob`
- **When:** a reviewer reads them
- **Then:** none says user, subagent or task in its general sense

**Verification:** inspection — the help texts and messages of the `bob` command modules.

## Configuration Requirements

- **Runtime directory for clients.**
  - **What:** which daemon a command reaches: the runtime directory holding its `bob.sock` (REQ-002).
  - **Where:** the `--runtime-dir` flag, else the environment variable `BOB_RUNTIME_DIR` (**Contract**: the variable
    name), else the runtime directory S-002 REQ-006 resolves.
  - **Constraints:** an absolute path, as for `bob serve`'s directory flags.
  - **Missing:** the default runtime directory; when no daemon answers there, exit 3 (REQ-002).
- **Instance directories for `bob import`.**
  - **What:** which instance's database the import step writes (REQ-013).
  - **Where:** the same directory flags as `bob serve` (S-002 REQ-006, REQ-021).
  - **Constraints:** absolute paths.
  - **Missing:** the default instance directories.

`bob` reads no configuration file of its own.

## Assumptions and Dependencies

- **S-003's client library exposes every operation and both feed scopes over the local socket.** Confirmed in
  `src/client` (S-003 REQ-009): it calls any operation by name, subscribes to the instance and conversation feeds,
  takes a socket override, and fails "unreachable" naming the socket path.
- **The service resolves short numbers in any letter case.** Confirmed in `src/service/job_record_operations.ts`
  (S-004 REQ-002).
- **Node's built-in argument parsing and line reading are enough; no new dependency.** Confirmed with the pinned
  Node 26.15: `parseArgs` from `node:util` with `allowPositionals` returns the group and verb as positionals and, in
  strict mode, fails an unknown option with `ERR_PARSE_ARGS_UNKNOWN_OPTION`, which REQ-001 needs; `node:readline` and
  `node:readline/promises` provide `createInterface` and keypress events for `bob chat`. `bob serve` already uses
  `parseArgs`.
- **S-001 v0.14, S-002 v0.13 and S-004 v0.12.** The front desk, `desk.get`, closed conversations and the job operations
  exist as specified.
- **S-004's import step** (REQ-017) runs in-process and holds single ownership of the instance (S-002 REQ-001).
- **S-004 v0.21** (CR-004) gives a job's answer through `jobs.get` and the "job done" delta, and `jobs.complete` takes
  an `answer`.
- **Installation and service setup** (S-010) puts `bob` on the `PATH`; from a checkout the manual shows
  `node src/cli/bob.ts`.
- **Later specs.** Team knowledge adds its group under the reserved name and follows the conventions of Interfaces.
  S-007 adds `schedules`, S-008 adds `skills` and `instructions`, S-009 adds `mail`, and S-011 adds `reminders`,
  following those conventions.
  S-010 adds the installation commands, which follow REQ-001 and own their output and exit codes.

## Success Criteria

1. Every command of Interfaces runs against a test daemon on the fake model with the result its acceptance scenarios
   name, and `npm test` passes (REQ-001 to REQ-018).
2. For each group, `--json` output equals the answer of the operation it calls, and the exit codes are 0, 1, 2 and 3
   as REQ-003 states. Measured by `npm test`.
3. Live check: `bob chat` on a real model creates a job through the front desk and prints its short number, and
   `bob jobs follow` on that job prints its activity until it is Done (REQ-006, REQ-009). Measured by a live check in
   `test/live/`.
4. The manual's command reference lists every command and option `bob --help` shows for each group (REQ-017).
   Measured by inspection.
5. `bob chat` and `bob follow` survive a daemon restart without exiting (REQ-015). Measured by `npm test`.
6. In `bob chat`, the job's answer of a job the front desk created, or of a scheduled run it started, appears when
   the job is Done, and again when `bob chat` starts later; `bob jobs show` and `bob jobs follow` print a job's
   answer (REQ-004, REQ-006, REQ-009). Measured by `npm test`.

## Implementation Order

| Phase | Outcome | Depends on |
|---|---|---|
| 1 | The command framework: groups, help, usage errors, reserved groups, the runtime directory, text and `--json` output, exit codes, `serve` kept as it is | S-003's client library |
| 2 | Job commands, `jobs answer`, `status`, `usage`, `export` and `import` | Phase 1, S-004 delivered |
| 3 | Conversations, roles, workspaces and models commands | Phase 1 |
| 4 | The following commands: `follow`, `jobs follow` and `chat`, with reconnection and lag handling | Phases 1 and 2, the front desk of S-001 v0.8 and `desk.get` of S-002 v0.10 |
| 5 | The command reference in the user manual, the live check and the spec map | Phases 1–4 |
| 6 | `bob status` and `bob chat` with no default model, on a terminal and without one (CR-002) | Phases 1–5, S-001 phase 8, S-002 phase 6 |
| 7 | A job's answer: `bob jobs show`, `bob jobs follow` and `bob jobs complete --answer`, and the front desk notices in `bob chat`, rebuilt at start and after a reconnect (CR-004) | Phase 6, S-004 phase 9 |
| 8 | The model provider sign-in commands `bob models providers`, `signin`, `signout` and `default`, and `bob status` naming The Intern's sign-in (CR-010) | Phase 7, S-002 phase 8 |
| 9 | `bob status` with each pi agent error (CR-014) | Phase 8, S-002 phase 9 |

## Open Questions

None. Resolved in CR-002's Feature Architecture: `bob chat` learns that the front desk has no model from `desk.get`,
whose seat's model is `null` (Interfaces, the `bob chat` row).

## Amendment Log

| Date | What changed | Why | Affected tasks |
|------|-------------|-----|----------------|
| 2026-11-03 | v0.2. Clarifications, no change of scope: AC-014.1, the cases that run `bob` with no command or an unknown one expect the top-level usage (REQ-001); Interfaces, a `show` command that calls several operations prints one JSON object keyed by operation name; Design Principles, a command calls the operations Interfaces names, not "one or two". | Product owner approval of the keyed `--json` shape, 2026-11-03 (finding F14 of the S-001 v0.9 consistency review). Architect ruling on T-162 (AC-014.1). Reviews of T-165 (the keyed JSON) and of the plan (the number of operations). | T-162, T-165 (built as clarified) |
| 2026-11-03 | v0.2. REQ-005: a Done job's lead conversation is closed (S-001 v0.9 REQ-026), so `bob jobs answer` is refused `conflict`, and an unknown job `not_found`. REQ-011: a closed conversation lists as `closed`, and `send`, `stop`, `reset`, `seat` and `compact` on it exit 1. Architecture consistency review (finding F10), same version: REQ-005, when `jobs.get` returns no `leadConversation` the command submits nothing, prints that the job has no lead conversation and exits 1; new AC-005.2 for a completed job, a job cancelled before its lead started and an unknown job; new AC-011.4 for a closed conversation. | Product owner decision of 2026-11-03 on T-166. Architecture consistency review of the closed-conversation amendment, 2026-11-03. | T-166, T-167 |
| 2026-11-03 | v0.2, still. AC-005.2: the cancelled job is one cancelled before its lead conversation was created (S-004 REQ-007, S-001 AC-026.8). | Architecture consistency review of S-001 v0.9, 2026-11-03. | T-166, T-167 |
| 2026-11-04 | v0.3. Interfaces: the Contract names the operations `bob jobs follow`, `bob usage` and `bob conversations list --job` call. Interfaces, REQ-008, AC-008.1 and AC-003.3: `bob usage --json` prints `{ "total", "conversations" }`, holding the usage per conversation and the total. The `bob chat` row names `submissions.wait` after Ctrl-D. REQ-010: chat without a terminal also applies when standard output isn't a terminal, as Definitions and Design Principles state; new AC-010.3. Assumptions: current versions; the breakdowns are done. | PR #148 review findings, product owner decision of 2026-11-04. | None; fixed on the PR branch |
| 2026-11-05 | Same version, format only; no requirement changed. Restructured to the ai-team 0.19.0 spec layout: `## Architecture` is gone and `## Alternatives Considered` is a top-level section holding solution alternatives only. The design principles are dropped: each is a requirement, its rationale or an implementation constraint already recorded elsewhere. All alternatives stay: each is a different interface for the same need. | ai-team 0.20.0 upgrade; specs say what, the architecture documents and ADRs say how | T-185 |
| 2026-11-05 | v0.4. No behaviour changes (CR-001): technology and implementation words leave the requirement text, and each REQ keeps its guarantee. Changed: REQ-013, AC-013.2, REQ-016, AC-016.1, with the copies in Workflow and Assumptions. Moved statements live in ADR-005 (which modules a command may load) and ADR-001 decision 1 (the lock file). No identifier added or retired. | CR-001, approved by the product owner. | T-202 (inspects AC-016.1); spec text otherwise |
| 2026-11-05 | v0.5. No behaviour changes. Assumptions: the dependency on S-001, S-002 and S-004 names their current versions, v0.14, v0.13 and v0.12. | spec-truth reconciliation: a stale assumption (D4). | None; spec text only |
| 2026-11-05 | spec-truth reconciliation — PASS | Work in 8e1eaa08..HEAD confirmed against v0.5; pinned spec versions corrected; no requirement drift found; its task logs not read | none |
| 2026-11-07 | spec-truth reconciliation — PASS | REQ-003 still true after ADR-008: each following line is the feed's value unchanged; spec read in part | none |
| 2026-11-07 | v0.6. Definitions, Users, Exclusions, Interfaces, AC-001.3 and Dependencies: `triggers` is no longer reserved, and `schedules` leaves the reserved groups because S-007 adds its commands. Interfaces: `bob jobs list` gains `--schedule` (S-007 REQ-011). | Product owner ruling in the S-007 brainstorm: no job starts on an event; agents create jobs. Decisions confirmed section by section. | S-007's tasks |
| 2026-11-13 | v0.7. Definitions (Group, Reserved group), Users, Exclusions (Commands for later components), Interfaces (the conventions' reserved groups) and Dependencies: `skills` and `instructions` leave the reserved groups because S-008 adds `bob skills` and `bob instructions`; `knowledge` and `mail` stay reserved. Interfaces, the command table: one row names S-008's commands by reference to S-008 Interfaces and REQ-012, which own them; the `bob roles change` row calls `roles.list` first for the instructions' version token when the change gives instructions, because `roles.change` writes instructions only with that token (S-008 REQ-007). AC-001.3: the reserved-group example becomes `bob knowledge list`. No identifier added or retired. | Product owner decisions of the S-008 brainstorm, 2026-11-13; S-008 architecture consistency review, finding B7. The `bob roles change` row follows from S-008 REQ-007. | S-008's tasks |
| 2026-11-15 | spec-truth reconciliation — PASS | v0.7 confirmed: knowledge and mail stay reserved, bob skills and bob instructions exist, bob roles change reads the token first (T-366 to T-369) | none |
| 2026-11-18 | v0.8. Definitions (Group, Reserved group), Users (Later specs), Exclusions (Commands for later components), Interfaces (the conventions' reserved groups) and Dependencies: `mail` leaves the reserved groups because S-009 adds `bob mail`; only `knowledge` stays reserved. Interfaces, the command table: one row names S-009's `bob mail` commands by reference to S-009 Interfaces and REQ-017, which own them; `bob jobs list` gains `--mail`, the account filter; `bob jobs show` prints the email details and request mark that `jobs.get` carries; `bob jobs complete` gains `--mail-text`, sent as `jobs.complete`'s `mailText`. REQ-004: `bob jobs show` prints a job's email details and request mark, and `bob jobs complete` takes `--mail-text`. No identifier added or retired. | Cross-spec amendment carried by S-009 Email; approved by the product owner at Gate 1 with S-009, 2026-11-18. | S-009's tasks |
| 2026-11-22 | v0.9. Definitions: "Top-level command" adds S-010's `upgrade`, `rollback` and `uninstall`; new "Installation command" for S-010's commands that manage the program and the service; "Data command" leaves them out. REQ-001: the top-level commands include S-010's. REQ-003: the installation commands exit 2 on a usage error and otherwise as S-010 states, which owns their output. REQ-016, AC-016.1 and Exclusions (State or logic of its own): the installation commands are outside the no-state rule. Users (Later specs), Exclusions (Commands for later components, An install launcher), Interfaces (the command table) and Assumptions: S-010 adds the `service` group and the three top-level commands, and its install script puts `bob` on the `PATH`. No identifier added or retired. | Cross-spec amendment carried by S-010 Installation and service setup; S-010 architecture consistency review, findings B3 and B4, 2026-11-22. | S-010's tasks |
| 2026-11-24 | v0.10. The daemon starts and stays reachable without a pi login (CR-002). REQ-008 and new AC-008.2: `bob status` prints the no-model notice and how to sign in to pi while `daemon.status` reports it, and stops once it doesn't. REQ-009 and new AC-009.4: on a terminal, `bob chat` with a front desk that has no model shows the notice and stays open, and the lines are answered once a model is available. REQ-010 and new AC-010.4: without a terminal, it submits every line, prints the notice once on standard error and nothing on standard output, and exits 1; the lines are answered once a model is available. Interfaces (the exit-code convention), Workflow and Open Questions (which operation `bob chat` reads, for CR-002's Feature Architecture). No identifier changed or retired. | CR-002, approved by the product owner on 2026-11-24, with the answer to the Architect's Q2 of that day. | CR-002's tasks |
| 2026-11-24 | v0.10, same version, revised on the planning branch after the Architect's consistency review (corrections C1, C2, C5, C13) and CR-002's settled details of the same day. REQ-008 and AC-008.2: `bob status` says there is no default model, and the notice is gone 30 seconds after a default model appears. REQ-009: Ctrl-C withdraws lines waiting for a model and `bob` names those it drops. AC-010.4: the transcript holds one no-model notice, after the first line. Implementation Order: new phase 6. No identifier added or retired. | Architect's consistency review of 2026-11-24; product owner, CR-002 settled details, 2026-11-24. | CR-002's tasks |
| 2026-11-24 | v0.10, same version, revised on the planning branch with CR-002's Feature Architecture (ADR-014; Spec findings SF4, SF7). REQ-009: after Ctrl-C, `bob chat` names as dropped every submitted line still unanswered, including those settled `no_model` that waited for a model. Interfaces, the `bob chat` row: `desk.get` tells it the front desk has no model, its seat's model being `null`. Open Questions: resolved. No identifier added or retired. | CR-002 Feature Architecture, ADR-014, 2026-11-24. | CR-002's tasks |
| 2026-11-26 | v0.11. REQ-009, the Ctrl-C bullet: `bob` reads each unanswered line's state with `submissions.get`, and a line settled `no_model` counts as answered once the front desk's transcript holds an answer after it, since its submission keeps that state after a model answers it. Interfaces, the `bob chat` row: `bob chat` also reads `daemon.status`, for the no-model notice's text. Both state the behaviour as built. No identifier added, changed or retired. | CR-002 completion reconciliation (spec-truth reconciliation) of 2026-11-26: S-005 REQ-009 and the `bob chat` Interfaces row stale. | CR-002's tasks (T-521, T-522) |
| 2026-11-26 | v0.12. Interfaces command table, the installation commands' row: `daemon.status` is also read by the ready wait of `bob service install`, `bob upgrade` and `bob rollback`, for the phase and the version. | S-010 v0.4, from the spec-truth reconciliation of 2026-11-26 (finding F2); the built work was right. | none |
| 2026-12-01 | v0.13. A job's answer and the front desk notices (CR-004). REQ-004 changed: `bob jobs show` prints a job's answer and each attached file's original path and size; `bob jobs complete --answer` passes `jobs.complete`'s `answer`, replacing `--mail-text` with no alias. AC-004.2 changed (`--answer`); new AC-004.3. REQ-006 and AC-006.1 changed: `bob jobs follow` prints the answer when the job is Done. REQ-009 changed: `bob chat` shows a notice when a job the front desk created is Done, with how it ended and its answer and files, or Blocked, with its Blocked reason, for every block; it rebuilds them at start in their place by time; a job created directly and a schedule run get none; nothing reaches the front desk's transcript. New AC-009.5 and AC-009.6. REQ-010 changed: without a terminal the notices go to standard error, none rebuilt; new AC-010.5. REQ-015 changed: after a reconnect `bob chat` shows the notices it missed, once; new AC-015.4. Definitions (Front desk notice), journeys 1 to 3, Interfaces (the rows of `bob jobs show`, `bob jobs complete`, `bob jobs follow` and `bob chat`), Workflow, Assumptions (S-004 v0.21), Success Criterion 6 and Implementation Order (phase 7) follow. No identifier retired. | CR-004, approved by the product owner on 2026-12-01 (no alias for `--mail-text`, the same day), with the Architect's consistency review (corrections C1, C3, C4, C8, C17). | CR-004's tasks |
| 2026-12-01 | v0.13, same version, revised on the planning branch with CR-004's Feature Architecture (ADR-016). Interfaces, the `bob chat` row: the front desk notices are read with `jobs.list` with `frontDesk` `true` and `jobs.get`. Definitions: new Job's answer; journeys 1 and 3, Workflow, REQ-004, AC-004.2, AC-004.3 (retitled), REQ-006, AC-006.1, REQ-009, AC-009.5, AC-009.6, AC-015.4 and Success Criterion 6 write "the job's answer" for CR-004's answer, apart from the front desk's answers and answering a Blocked job. No behaviour change; no identifier added, changed or retired. | CR-004 Feature Architecture, ADR-016 decision 6, Spec findings 5 and 6, 2026-12-01. | CR-004's tasks |
| 2026-12-03 | v0.14. AC-008.2: the last `bob status` runs after the daemon's next reading of the pi agent folder (S-001 REQ-027), in place of "30 seconds after the change". No behaviour changes. | Product owner, 2026-12-03, after the test review of 2026-12-02: a requirement that names a duration says whether it is a period the product keeps, an order of events or a speed budget, so that no test measures or waits out wall-clock time. | The test rewrite on `chore/testable-timing-requirements` |
| 2026-12-04 | spec-truth reconciliation — PASS | S-005 v0.14 checked after CR-004's reconciliation against ed00f06d (AC-008.2 restated), B-072 (a created job's origin is read from its request, so live notices show, AC-009.5), B-074 and B-080 (tests only) and B-079 (raw mode before the secret prompt, no interface change); no drift. Fixed waits B-075 deferred remain in bob_chat_notices and bob_restart tests, tracked as B-081 | none |
| 2026-12-12 | v0.15. AC-011.2 seats a team role `helper` that the scenario creates, in place of the shipped role `gp`, which is retired (S-001 v0.22). No behaviour changes. | Product owner decision, 2026-12-12, outside the ai-team process: `gp` is retired (S-001 v0.22). | none |
| 2026-12-12 | v0.15, same version. Interfaces: `bob jobs follow` no longer reads `jobs.history.list`. The command had printed, at the job's end, the status changes it missed while the daemon was away, read from the history; REQ-015 says missed instance-feed events are not replayed, and the command now follows it. No requirement changed. | Product owner decision, 2026-12-12: the code follows the spec. | none |
| 2026-12-13 | v0.16. One spelling of the thinking option (CR-009). Interfaces, the closing paragraph of "Exposed: the `bob` commands": `--thinking` joins `--json`, `--runtime-dir` and `--help` as a contract option name. Interfaces, "Exposed: conventions every group follows": new bullet, `--thinking <value>` on every command that takes a thinking level. REQ-001 changed: a command that takes a thinking level (a seat's, a role's default or a schedule entry's) takes it as `--thinking`, in every group. Added: AC-001.4. No identifier retired. | CR-009, approved by the product owner on 2026-12-13: "The product owner decided in a review that the command line spells the thinking level option one way: `--thinking`. … After the change, `bob schedules create` and `bob schedules change` take `--thinking <value>`, with the same meaning: the thinking level of the run's lead. … `--thinking-level` is dropped, with no alias … `--thinking` becomes a contract option name of the command line, like `--json`, `--runtime-dir` and `--help`." | CR-009's tasks |
| 2026-12-13 | v0.17. The front desk notices of the scheduled runs it started (CR-012). REQ-009 changed: `bob chat` shows a front desk notice for each job the front desk created with its create job tool and for each scheduled run the front desk started with its run tool (S-007 REQ-013); a job a team member created directly, and a scheduled run a team member started or the schedule fired, get none. AC-009.5 and AC-009.6 changed: they gain the run case, a Done notice for a run the front desk started, live and rebuilt at start, and none for a run started with `bob schedules run`. REQ-010 changed: without a terminal, `bob chat` writes to standard error the notice of each job the front desk created, and of each scheduled run it started, that is Done or Blocked while it runs. AC-010.5 unchanged. Definitions (Front desk notice), journey 1, Workflow (the chat line) and Success Criterion 6 follow. No identifier added or retired. | CR-012, approved by the product owner on 2026-12-13: "A scheduled run the front desk starts with its run tool (S-007 REQ-013) gets the front desk notices that a job the front desk created with `create_job` gets today (S-006 REQ-008, S-005 REQ-009) … A run a team member starts with `bob schedules run` or the Schedules page, and a run the schedule fires itself, get no notice." | CR-012's tasks |
| 2026-12-13 | v0.18. Answering a job held for a removed mail account (CR-011). REQ-005 changed: `bob jobs answer <job> [<text>] --mail-account <name>` calls `jobs.resume` with the account and the text, if any, in place of `conversations.submit`, and prints that the job was resumed; without `--mail-account`, `<text>` stays required, a missing one a usage error (exit 2), and a held job's refusal is printed with exit 1. Interfaces, the `bob jobs answer` row follows. Added: AC-005.3. No identifier retired. | CR-011, approved by the product owner on 2026-12-13: "the command line: `bob jobs answer <job> [<text>] --mail-account <name>` calls `jobs.resume` with the account and the text, if any, in place of `conversations.submit`" | CR-011's tasks |
| 2026-12-13 | v0.19. Model provider sign-in commands (CR-010). Added: REQ-018 "Model provider sign-in commands" with AC-018.1 to AC-018.4; the `bob models providers`, `signin`, `signout` and `default` rows of the commands table; their options join the contract names; the exit-code convention names the cases where `bob models signin` exits `1`. Changed: REQ-008 and AC-008.2 (`bob status` prints the status's text, naming The Intern's sign-in, or the external pi agent folder with a link to pi's documentation); journey 5; Success Criteria 1; Implementation Order phase 8. No identifier retired. | CR-010, approved by the product owner on 2026-12-13: "we should sign in through the intern. We give the option to use an existing pi installation credentials, but the-intern shall not explain how to login there." and "the-intern does not modify the existing pi folder. It shall keep its own pi folder if it needs to. … The authentication of pi is kept internally but giving the option for the user to use an existing pi folder external to the-intern." | CR-010's tasks |
| 2026-12-18 | v0.20. Reminders (S-011). Interfaces, the commands table: new row for `bob reminders list`, `show` and `cancel`, which S-011 REQ-012 owns. Assumptions and Dependencies (Later specs) names the group. No REQ or AC identifier added, changed or retired. | Cross-spec amendment carried by S-011 Reminders, approved with it at Gate 1 on 2026-12-18 by the main session as the product owner's delegate. The product owner asked for reminders on 2026-12-18 and agreed the summary the same day. | S-011's tasks |
| 2026-12-18 | v0.21. Per-account email triage instructions and a configurable triage (CR-013). Changed: REQ-004 (`bob jobs show` prints the mail category of a job that came by email; AC-004.1 unchanged, S-009 AC-017.1 verifies the command line). Interfaces: the `bob jobs list` row gains `--category`, and the `bob jobs show` row names the mail category. Unchanged, checked: the `bob mail` row refers to S-009 Interfaces, which lists the new flags. No identifier added or retired. | CR-013, approved by the product owner on 2026-12-18: "`jobs.get`, `bob jobs show` and the Job page show it. `jobs.list`, `bob jobs list --category` and the front desk's list jobs tool filter by it" | None: the product owner decided on 2026-12-18 that CR-013 is built from the amended specs, with no task files |
| 2026-12-19 | spec-truth reconciliation — PASS | Reminders work (T-714) agrees with Interfaces and the command conventions. | none |
| 2026-12-29 | spec-truth reconciliation — PASS | CR-013 (reviewed in T-719) agrees with REQ-004 and Interfaces: `bob jobs show` prints the mail category of a job that came by email, and `bob jobs list --category` filters `jobs.list` by it; no drift | none |
| 2026-12-30 | v0.22. A pi agent error turns the status red (CR-014). Added: AC-008.3 (`bob status` with a pi agent error) and Implementation Order phase 9. Changed: REQ-008 (`bob status` prints each pi agent error). REQ-009 and REQ-010 don't change: the no-model notice they show is S-001's, which names an unknown model since S-001 v0.29. Retired: none. | CR-014, approved by the product owner on 2026-12-30: "`bob status` prints each error." | tasks of CR-014 |
| 2026-12-30 | v0.23. Interfaces, the `bob chat` row: when `daemon.status` reports an unknown model, `bob chat` also reads `roles.list`, to name the model the front desk's role waits for. It states what was built; no behaviour changes. Added or retired: none. | T-724's review by the Architect: the no-model notice names an unknown model (S-001 REQ-027), and the work was right. | T-724 |
| 2026-12-30 | v0.24. Assumptions and Dependencies: argument parsing and line reading are confirmed with Node 26.15. States facts about the pinned versions; no required behaviour changes. No identifier added, changed or retired. | T-727: release 0.27.0 (pi 1.12.0, Node 26) merged; the Architect checked each statement against the installed versions. | none |

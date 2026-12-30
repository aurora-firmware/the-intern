---
title: Daemon and host runtime
version: '0.31'
status: approved  # draft | review | approved | superseded
created: '2026-10-16'
author: planner
id: S-002
---

# Daemon and host runtime

## Purpose

This spec covers the **Intern service** component of S-000. S-001 defines conversations, roles and agents, but leaves
out the process that runs them: who owns the database, how it starts, stops and recovers, where its files live, how it
reaches models, and what a worker thread is. Every later spec (control endpoint, jobs, schedules, email,
web interface) plugs into that process, so its shape has to be fixed first, and it has to serve the command line on
the machine and the web interface over the team's network alike. This spec fixes one durable daemon that owns the
database, a transport-free service layer every caller uses, bounded capacity, and an observation feed for clients.
Success Criteria lists the observable outcomes.

## Definitions

This spec uses S-001's Definitions. It adds these terms:

| Term | Meaning in this spec |
|---|---|
| Daemon | The single long-running process of the-intern (`bob serve`). It owns the database and runs every agent run. |
| Database | The one durable store of an instance (S-001), holding every conversation, entry, pi-durable task, submission and document, plus the daemon's own documents and the job store's tables (S-004 REQ-001). |
| Instance | One daemon together with its state directory. Two instances share nothing. A second instance with its own state directory is the only hard wall between sets of conversations. |
| Service layer | The set of service operations. It is the only way for clients and job sources to read or change the daemon's state. |
| Service operation | One named capability of the daemon, such as "submit input" or "reset a conversation". It is either a **read** operation (it observes) or a **control** operation (it changes state or starts work). |
| Caller | Whatever invokes a service operation: a client through a listener, a job source (a schedule fire, or Email's intake starting a monitored account's triage job, S-009 REQ-007), Email's intake passing a team member's request through the `email` way in (S-009), or an agent tool. The caller states the actor that S-001 attribution records. |
| Listener | A transport that exposes service operations to clients. Listeners belong to S-000's Intern service and are defined in the control-endpoint spec (S-003), not here. |
| Client | A separate program that uses the daemon through a listener: the `bob` commands and the web interface in a team member's browser. A client holds no work. |
| Observation feed | The stream of changes the daemon publishes for a scope (the whole instance or one conversation). A subscription gets a snapshot, then deltas. |
| Admission | The daemon's decision on when an agent run may take a worker thread (S-001 REQ-010). |
| Supervisor | The operating system's startup manager (systemd on Linux, launchd on macOS). It starts the daemon when the machine starts, without anyone logging in, and restarts it when it exits with an error. |
| Service account | The operating-system account the daemon runs as. In v1 it is the account of the person who installed the-intern. Its keys and account credentials are the-intern's. The pi agent login the-intern uses is the one in the pi agent folder in use (REQ-021). |
| pi agent error | A reason The Intern cannot run model requests on a model: a failed request, or an unknown model (S-001 Definitions). There is one error for each model (REQ-024). |
| Fake model | A deterministic model whose replies are a pure function of the transcript. Used only by tests. |

pi-durable terms (Harness, task, submission, document, extension, registry) keep the meanings given in S-001 and in
`docs/research/pi-durable-knowledge.md`. "pi agent login" and "pi agent settings" are the credentials and
`settings.json` in the pi agent folder the instance uses (REQ-021): the instance's own folder, or an external one.

## Users and Journeys

| Actor | Goal |
|---|---|
| Team member | Uses the-intern through clients (the `bob` command line on the machine, the web interface over the network), and relies on work surviving restarts. |
| Supervisor (systemd, launchd) | Starts the daemon at machine startup without a login and restarts it after an error exit. |
| Callers (downstream systems) | Clients through listeners, job sources and agent tools call service operations and subscribe to the observation feed. |
| Later specs (downstream systems) | The control endpoint, Jobs, schedules, email and the web interface plug into the daemon's startup, service layer and feed. |
| Developer | Runs the whole daemon, including kills and restarts, on the fake model without a network. |

Journeys, in priority order:

1. **The daemon starts and becomes ready.** The supervisor starts `bob serve`; it validates its configuration and
   directories, takes single ownership, opens the database, resumes work and reports ready, or exits non-zero naming the
   failing step. A missing pi login doesn't stop it: it reaches ready, its listeners answer, and its status says that
   there is no default model and how to sign in through The Intern, or, for an external pi agent folder, that the folder
   is managed with pi, with a link to pi's documentation. An unknown model doesn't stop it either: its status reports
   the pi agent error. Delivered by REQ-002, REQ-003, REQ-004, REQ-006, REQ-021, REQ-001, REQ-024.
2. **Work survives every stop.** A shutdown, a storage failure or a kill at any point loses no committed work, and the
   next start resumes it. Delivered by REQ-005, REQ-007, REQ-008.
3. **A caller drives work through the service layer.** Every capability is a named read or control operation with
   validated input, a stated actor and fixed error outcomes, callable in-process. Delivered by REQ-012, REQ-013,
   REQ-016,
   REQ-017.
4. **Capacity is bounded and visible.** At most the worker-thread count of runs are active; the rest wait in a durable
   order that status and the feed show. Delivered by REQ-009, REQ-010, REQ-011.
5. **Clients watch live without affecting work.** Subscribers get a snapshot then deltas, and a slow one is dropped.
   Delivered by REQ-014, REQ-015.
6. **The team changes settings while it runs.** Role and workspace settings change through operations, are written to
   the file and apply at once. Delivered by REQ-022.
7. **The service account's credentials are used in place,** except the account secrets the instance keeps (S-009).
   Delivered by REQ-018, REQ-019, REQ-020. A team member signs the instance in to a model provider through The Intern,
   into the instance's own pi agent folder. Delivered by REQ-018, REQ-023.
8. **The team sees why a model can't be used.** Each pi agent error is kept, shown in the status and checked when a team
   member asks. Delivered by REQ-003, REQ-024.

## Exclusions

What this specification explicitly does NOT cover:

- **Listeners.** The local socket for the command line and the network listener for the web interface, the control
  protocol, routes and the client library belong to S-003. This spec defines the operations those surfaces expose,
  not how they are carried. No listener authenticates callers (S-000; REQ-016).
- **Several devices, a hub, a device registry, tokens and provisioning.** The-intern runs on one machine, serving the
  team that can reach it.
- **Discovering and loading extensions at runtime.** Only the-intern's own pi-durable extensions, shipped in the
  package, are installed. pi agent extensions, the service account's extensions and workspace extensions are never
  loaded (S-001; knowledge base §4.3).
- **Picking up hand edits of the configuration file while running.** The daemon reads the file at startup. A hand
  edit takes effect at the next restart, which is cheap because every run resumes. Settings changed through service
  operations apply at once (REQ-022).
- **Configurable capacity limits.** The worker-thread count and the invocation depth cap are built-in constants
  (REQ-009), not settings.
- **Jobs, skills and instructions, schedules, email, the web interface and team knowledge.** Each has
  its own spec. This spec gives them the daemon, the service layer and the observation feed they build on.
- **Installation.** Release form and the supervisor registration that REQ-004 requires belong to S-010, Installation
  and service setup.
- **Approval rules for actions.** S-000 excludes them; no policy component exists.
- **Retention and archiving of old conversations.** Storage only grows. A retention policy is a later decision.
- **Compatibility across pi-durable versions.** The pi packages are pinned, and no backwards compatibility of the
  database is promised (AGENTS.md). The daemon records the versions that opened the database (REQ-020) and migrates
  only the job store's own tables (S-004 REQ-001), never pi-durable's; export and import copy the whole database and
  don't convert it (S-004).
- **Windows, Linux arm64 and Intel macOS.** These remain unsupported.

## Alternatives Considered

- **durable-pi's device model: several devices, a hub, a device registry, tokens and provisioning.** Rejected: these
  make up most of durable-pi's weight, and the-intern runs on one machine.

## Interfaces

### Exposed: the `bob serve` command

**Contract:** `bob serve [--config-dir <dir>] [--state-dir <dir>] [--data-dir <dir>] [--runtime-dir <dir>]
[--verbose]`. The directory flags take absolute paths (REQ-006, REQ-021). The daemon runs in the foreground, writes its
log to standard error and nothing to standard output, and `--verbose` adds debug lines. Exit status: 0 after a
requested shutdown, 1 for any failure, 2 for a usage error (REQ-004, REQ-005).

### Exposed: the service operation catalogue

Every operation is called with an input and a caller that names its actor, and ends with a result or one of the error
outcomes `not_found`, `invalid_input`, `busy`, `conflict`, `unavailable` or `internal`, each with a message naming what
failed (REQ-013). **Contract** (operation names and kinds):

| Operation | Kind | Purpose |
|---|---|---|
| `daemon.status` | read | Phase, versions, start time, instance directories, worker threads in use and waiting, each mail account's status, the default model (`defaultModel`: its `provider/id` and thinking level, or `null` while pi agent's settings name none), and, while pi agent's settings name no default model, that fact, whether the pi agent folder in use is the instance's own (`own`), and how to sign in through The Intern, or, for an external folder, that it is managed with pi, with a link to pi's documentation; and each pi agent error (`modelErrors`, empty when there is none): the model, the message, since when, the affected jobs and conversations, and what to do (REQ-003, REQ-011, REQ-020, REQ-024; S-009 REQ-005) |
| `conversations.list`, `conversations.get` | read | Conversations with seat, enabled set, origin, status, depth and invocation links; the list marks the front desk; a seat with no model shows its model as `null` (REQ-012; S-001 REQ-016, REQ-021, REQ-027; S-008 REQ-006) |
| `desk.get` | read | The front desk's conversation id and seat, whose model is `null` when the seat has no model (REQ-012; S-001 REQ-021, REQ-027) |
| `conversations.invocations` | read | The conversations a conversation invoked, recursively (S-001 REQ-016) |
| `conversations.entries` | read | Stored entries, paged, including entries from before resets and compactions |
| `conversations.context` | read | The current context |
| `submissions.get`, `submissions.wait` | read | A submission's state; wait up to 5 minutes for it to settle |
| `roles.list` | read | Roles with their instructions, read from their instruction files with a version token, tools, default skill names and defaults; a team role whose file is missing is marked missing (S-008 Interfaces, REQ-007) |
| `workspaces.list` | read | Registered workspaces |
| `models.list` | read | Available models and thinking levels |
| `models.providers.list` | read | The pi agent folder in use and whether it is the own one, the default model, and the providers with their sign-in methods and whether the folder holds a credential for each (REQ-023) |
| `models.signin.wait` | read | Wait up to 5 minutes for a sign-in's next step or its end (REQ-023) |
| `models.signin.start`, `models.signin.answer`, `models.signin.cancel` | control | Start a sign-in to a model provider into the own folder, answer its open prompt, or cancel it (REQ-023) |
| `models.signout` | control | Remove a provider's credential from the own folder (REQ-023) |
| `models.default.set` | control | Set the default model and thinking level in the own folder (REQ-023) |
| `models.check` | control | Check the connection for each pi agent error, and return which errors cleared and which stay (REQ-024) |
| `usage.get` | read | Usage per conversation and in total |
| `usage.list` | read | Input `{ limit }`: the `limit` conversations with any usage that cost most, each with its usage, and `count`, the number of conversations with any usage (REQ-012) |
| `tasks.live` | read | Live pi-durable tasks per conversation |
| `feed.subscribe` | read | Subscribe to the instance or a conversation (REQ-014) |
| `jobs.get`, `jobs.list`, `jobs.worklog.list`, `jobs.history.list` | read | Jobs, their worklogs and their histories (S-004 REQ-010, REQ-011, REQ-014) |
| `jobs.counts`, `jobs.changes.list` | read | The number of jobs in each status, and the recent changes across all jobs, newest first (S-004 REQ-024) |
| `jobs.answer.read` | read | The kept copy of one file of a job's answer, its result a stream like `feed.subscribe`'s, served only at the network listener's answer file route (S-004 REQ-025; S-003 REQ-017) |
| `jobs.create` | control | Create a job and start its lead conversation (S-004 REQ-007; S-001 REQ-012) |
| `jobs.update`, `jobs.worklog.add`, `jobs.relate`, `jobs.unrelate` | control | Edit a job, add to its worklog, relate or unrelate two jobs (S-004 REQ-004, REQ-009, REQ-010) |
| `jobs.resume`, `jobs.complete`, `jobs.cancel` | control | A job's actions open to team members (S-004 REQ-005) |
| `jobs.export` | control | Export the whole database to a new file (S-004 REQ-016) |
| `conversations.submit` | control | Submit input with a request id and a busy mode (`followUp`, `steer`, `reject`) |
| `submissions.withdraw` | control | Withdraw a queued input |
| `conversations.abort`, `conversations.reset`, `conversations.compact` | control | Abort (with S-001's cascade), reset or compact a conversation |
| `conversations.seat` | control | Change a conversation's seat (S-001 REQ-004) |
| `roles.create`, `roles.change`, `roles.restore`, `roles.remove` | control | Role settings (S-001 REQ-003; REQ-022) |
| `schedules.list`, `schedules.get`, `schedules.runs` | read | Schedule entries and their run history (S-007 REQ-009) |
| `schedules.create`, `schedules.change`, `schedules.remove` | control | Schedule settings (S-007 REQ-003; REQ-022) |
| `schedules.run` | control | Run a schedule entry now (S-007 REQ-008) |
| `workspaces.register`, `workspaces.unregister` | control | Workspace registration (S-001 REQ-018; REQ-022) |
| `skills.list`, `skills.paths.list` | read | The skill catalog of a role or an agent, and the skill search paths (S-008 REQ-004, REQ-009) |
| `skills.enable`, `skills.disable` | control | Change a role's default skills (REQ-022) or an agent's enabled set (S-008 REQ-005, REQ-006) |
| `skills.paths.add`, `skills.paths.remove` | control | Skill search paths (S-008 REQ-004; REQ-022) |
| `skills.restore` | control | Restore a shipped skill (S-008 REQ-003) |
| `instructions.list` | read | The instruction files that build a role's or an agent's prompt (S-008 REQ-009) |
| `instructions.restore` | control | Restore the common prompt, the job-lifecycle instructions or a shipped role's instructions (S-008 REQ-003) |
| `files.read` | read | The text of a skill file or an instruction file, with a version token (S-008 REQ-010) |
| `files.write` | control | Replace the text of a skill file or an instruction file (S-008 REQ-010) |
| `mail.accounts.list`, `mail.accounts.get` | read | Mail accounts with their settings, triage settings, status, last error, last check and skip count, and for `mail.accounts.get` the instructions (S-009 REQ-005, REQ-026, REQ-027, REQ-028) |
| `mail.accounts.folders` | read | The folder names of a `ready` mail account's mailbox (S-009 REQ-029) |
| `mail.accounts.create`, `mail.accounts.change`, `mail.accounts.remove` | control | Mail account settings (S-009 REQ-001, REQ-003; REQ-022) |
| `mail.accounts.signin`, `mail.accounts.test` | control | Sign in a mail account, or test its connections (S-009 REQ-003, REQ-004) |
| `mail.notices.get` | read | The notice address and its sending account (S-009 REQ-013) |
| `mail.notices.set` | control | The notice settings (S-009 REQ-013; REQ-022) |
| `reminders.list`, `reminders.get` | read | Reminders with their state, recipient and origin (S-011 REQ-011) |
| `reminders.cancel` | control | Cancel a waiting reminder (S-011 REQ-010) |

The tests register `test.createConversation` and `test.failStorage` (`test/support/test_operations.ts`); they are not
part of the product's catalogue.

### Exposed: the model sign-in operations

**Contract** (REQ-023; CR-010). Each operation acts on the instance's own pi agent folder only (REQ-021).

| Operation | Kind | Input | Result and refusals |
|---|---|---|---|
| `models.providers.list` | read | none | `{ folder: { path, own }, defaultModel, providers }`. `defaultModel` has the shape `daemon.status` gives it. Each provider has its `id`, `name`, `methods` (`oauth`, with the name pi gives the flow, or `api_key`) and `signedIn`, whether the folder in use holds a credential for it. The list is the pinned `pi-ai`'s, read at run time |
| `models.signin.start` | control | `provider`, `method` (`oauth` or `api_key`) | The sign-in's state (below). Refused `invalid_input` for an unknown provider, a method the provider doesn't offer, and an external folder, with the reason that the folder is external and managed with pi. A running sign-in ends `cancelled` |
| `models.signin.wait` | read | `session`, `after` (the last step number read), `timeoutMs` (at most 5 minutes) | The sign-in's state, once a step after `after` exists, the sign-in has ended, or the time is up, as `submissions.wait` waits. `not_found` for a sign-in that is gone |
| `models.signin.answer` | control | `session`, `prompt` (the prompt's step number), `value` | The sign-in's state. `not_found` for a sign-in that is gone; `conflict` for a prompt that isn't open; `invalid_input` for a `select` value that is no option's `id` |
| `models.signin.cancel` | control | `session` | The sign-in's state, ended `cancelled`. `not_found` for a sign-in that is gone |
| `models.signout` | control | `provider` | `{ provider, defaultModelRemoved }`. Refused `invalid_input` for an external folder; `not_found` when the own folder holds no credential for the provider |
| `models.default.set` | control | `model` (`provider/id`), `thinkingLevel` | The new `defaultModel`. Refused `invalid_input` for an external folder, a model of a provider the own folder holds no credential for, and a thinking level the model doesn't support |

The sign-in's state is `{ session, provider, method, state, error, steps }`: `state` is `running`, `signed_in`,
`failed` or `cancelled`; `error` is pi's message for `failed`, else `null`. Each step has its number `step` and its
`kind`:

- events: `auth_url` (an address to open, with `url` and `message`), `device_code` (`code` and the `url` to enter it
  at), `info` (`message`, and optional `links`, each `{ url, label }`) and `progress` (`message`);
- prompts: `text`, `manual_code` (a pasted code or redirect address), `secret` (an API key) and `select` (with
  `options`, each `{ id, label }`), each with its `message`, an optional `placeholder` and `open`, whether it still
  waits for an answer. The answer to a `select` is the chosen option's `id`.

No step holds an answer. pi saves the credential when its login finishes, before the default-model prompt: a sign-in
that ends at the default-model or thinking-level prompt keeps the credential, leaves `settings.json` as it was, and
ends `cancelled`. An ended sign-in stays readable until the next sign-in starts or the idle limit passes.

### Exposed: the observation feed

A subscription names the scope `instance` or one conversation. Each delivers a snapshot, then deltas with increasing
sequence numbers in commit order, and ends with a reason (`lagging`, `unsubscribed`, `stopped`) (REQ-014, REQ-015). The
instance scope carries every conversation with its job, lead flag, seat, status and the worker threads, and the
deltas `conversation_created`, `run_started`, `run_finished`, `seat_changed`, `status_changed`, `admission_changed`,
`settings_changed`, S-008's `skills_changed` and `files_changed`, and S-009's `mail_account_status`; its snapshot
gives each conversation's enabled set beside its seat (S-008 Interfaces). A seat change is followed by a
`skills_changed` delta with the new role's defaults (S-008 REQ-006). It also carries S-007's schedule fire skipped
delta, S-011's `reminder_changed` delta, the jobs that aren't Done and S-004's job deltas, each published after its job
store commit and numbered in the same sequence (S-004 REQ-015). The conversation scope carries its live view and
entries.

### Consumed

- The pi agent folder: login, `settings.json` and model registry, of the folder in use: the instance's own folder,
  `<state dir>/pi-agent/`, or the external folder `PI_CODING_AGENT_DIR` names (REQ-021) (**Contract**: pi agent's
  variable name) (REQ-018, REQ-019). A default model that appears in it
  or disappears while the daemon runs is noticed at the daemon's next reading of the folder, without a restart
  (REQ-003; S-001 REQ-027).
- The XDG base directories `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_DATA_HOME` and `XDG_RUNTIME_DIR` (REQ-006).
- The configuration file `config.toml` in the config directory. Its keys are documented in the user manual
  (`docs/manual/running_the_intern.md`, `docs/manual/roles_and_agents.md`) (REQ-021).
- SIGTERM and SIGINT (REQ-005).

## Workflow

Daemon start, from supervisor to ready:

```
Supervisor starts bob serve at machine startup                                  REQ-004
  ↓
Load configuration → invalid? exit non-zero, naming file, key, reason           REQ-021, REQ-002
  ↓
Resolve directories, check permissions → unsafe? exit non-zero, naming path,    REQ-006
  reason
  ↓
Take single ownership → another live owner? exit non-zero, naming state dir     REQ-001
  and pid; a stale owner is taken over
  ↓
Seed and upgrade the internal folder, convert older configuration keys          S-008 REQ-002,
  → can't write or convert? exit non-zero, naming the path                      REQ-003, REQ-011
  ↓
Read job schema version → newer? exit non-zero, naming both versions            REQ-002
  ↓
Open database, create or migrate job store, ready the tools → check             REQ-002
  the thinking levels configured for roles → not supported? exit non-zero, naming the
  role and value (a role with no model or an unknown one has no model; that goes on)    S-001 REQ-003
  ↓
Ensure per-role default workspaces and the front desk, also with no model               S-001 REQ-021
  ↓
Restore admission order, apply the job repair rules (S-004 REQ-018), resume     REQ-010
  unfinished work (held worker threads first, then the queue), then submit the
  input those rules owe (S-004 REQ-018); before resuming, mark crash-cut waits   S-001 REQ-027
  and give each seat with no model its role's model; after, start the waiting
  conversations whose seat now has a model, and rerun the jobs blocked for a     S-004 REQ-018
  pi agent error that has cleared
  ↓
Remove the secrets of accounts the file no longer holds; start listeners,       REQ-003,
  scheduler and mail intake → status "ready"                                    S-009 REQ-002
```

Input from any caller, through to the observation feed:

```
Caller (client via listener, job source, agent tool) calls a control operation  REQ-012
  ↓
Service layer validates input, records the caller's actor                       REQ-013
  → invalid? error outcome, nothing changes; not ready? unavailable
  ↓
Submission committed (idempotent by request id); conversation becomes ready
  (parked for reports? the message is held, { held: true })                     REQ-012
  (seat has no model? accepted into the transcript, idle with the no-model     S-001 REQ-027
   notice; the input stays in the transcript, settled `no_model`)
  ↓
Admission: free worker thread? → run starts; else waits in arrival order        REQ-010, REQ-011
  ("waiting for a worker thread")
  ↓
Agent run: model turns and tool calls, each committed before it is shown
  ↓
Observation feed publishes deltas to every subscriber of the instance and the   REQ-014, REQ-015
  conversation; a lagging subscriber is dropped
  ↓
Conversation idle or parked → worker thread returns to admission → next
waiting run starts
```

Failure and stop while running:

```
Storage error closes the database → daemon exits non-zero within 10 s           REQ-007
  ↓
Supervisor restarts it → normal start → unfinished runs resume from their       REQ-008
checkpoints

SIGTERM / SIGINT → stopping → stop components in reverse order → close database → REQ-005
exit 0 (non-zero past the 10 s bound)
```

## Behavioral Requirements

Requirement identifiers before v0.6 were `R-n`. The number is kept: `R-n` is now `REQ-00n` (`REQ-0nn` from 10), so
`R-12` is `REQ-012`. REQ-001, REQ-007, REQ-008, REQ-015 and REQ-018 are under Quality Requirements. The deterministic
tests run on the fake model, with an isolated instance and an isolated pi agent folder, and no network.

### REQ-002 — Startup order

The daemon SHALL start in this order and stop at the first failure with an error that names the failing step and its
cause:

1. load and validate configuration (REQ-021), including the `[skills]` table and its search paths (S-008 REQ-004) and
   the older keys S-008 REQ-011 accepts
2. resolve the instance directories and check or create them (REQ-006)
3. take single ownership (REQ-001); then create, seed and upgrade the internal folder (S-008 REQ-002, REQ-003) and
   convert the older configuration keys (S-008 REQ-011)
4. read the job schema version, open the database, create or migrate the job store's tables, and make the-intern's
   tools ready, before anything resumes
5. check that every thinking level configured for a role is one the role's model supports (S-001 Configuration
   Requirements); a schedule entry's model is checked at a fire (S-007 REQ-002). A role that no setting names a model
   for, while pi agent's settings name no default model either, has no model (S-001 REQ-003); that doesn't fail this
   step. An unknown model doesn't fail it either, whether pi agent's settings or the configuration name it: the role
   has no model, no thinking level is checked against an unknown model, and the status reports the pi agent error
   (REQ-024)
6. ensure the per-role default workspaces (S-001 REQ-003) and the front desk (S-001 REQ-021), also when the front
   desk's seat has no model
7. restore admission (REQ-010), apply the job repair rules (S-004 REQ-018), resume unfinished work, then submit the
   input those rules owe (S-004 REQ-018). Before it resumes unfinished work, the daemon marks as waiting for a model,
   with the no-model notice, each conversation a crash left with work its seat's missing model couldn't take, and gives
   every seat with no model the model its role has, if any (S-001 REQ-027). After it resumes unfinished work, it starts
   each waiting conversation whose seat now has a model (ADR-014 decision 7), and reruns the jobs blocked for a pi agent
   error whose lead's model has none any more (S-004 REQ-018)
8. remove the secrets of every account the configuration file no longer holds (S-009 REQ-002), start the
   components that start after work resumes (listeners, scheduler, mail intake, reminders), then report ready

#### AC-002.1 — The steps run in order

- **Given:** a valid instance
- **When:** the daemon starts
- **Then:** the eight steps run in order, step 3 seeds the internal folder and converts the older keys only after
  ownership is taken, and status reports "starting" until step 8 has finished

**Verification:** test — `test/service/daemon_startup.test.ts`.

#### AC-002.2 — Each step fails with its name

- **Given:** an invalid configuration file, an unknown key, an invalid skill search path, an unsafe directory, a
  relative directory flag, a live owner, an internal folder that can't be written, an older role skill path that can't
  be converted (S-008 AC-011.2), an unopenable database, a newer job schema, a thinking level configured for a role
  that the role's known model doesn't support, a failing workspace or a component that fails to start in step 8
- **When:** the daemon starts
- **Then:** it exits non-zero naming the failing step and its cause, creates no database file where the step precedes
  step 4, releases ownership it took, and stops the components already started. A role with no model at all is not
  among these failures (AC-002.3), and neither is an unknown model (AC-002.4)

**Verification:** test — `test/service/daemon_startup.test.ts` ("runDaemon startup failures"),
`test/service/daemon_lifecycle.test.ts` ("startup failures"), `test/service/agents_startup.test.ts`.

#### AC-002.3 — No pi login

- **Given:** a valid instance and an isolated pi agent folder that is missing, and in a second case one whose
  `settings.json` names no default model, with no model configured for any role
- **When:** the daemon starts
- **Then:** it runs all eight steps, the front desk exists, status reports "ready", and both listeners answer
  `daemon.status` and `desk.get`

**Verification:** test — `test/service/daemon_startup.test.ts`, `test/service/agents_startup.test.ts`.

#### AC-002.4 — An unknown model

- **Given:** a valid instance whose isolated pi agent folder names an unknown model as the default, and in a second case
  one whose configuration names an unknown model for a role
- **When:** the daemon starts
- **Then:** it runs all eight steps, status reports "ready" and the pi agent error of the unknown model, and both
  listeners answer

**Verification:** test — a service test with the isolated pi agent folder.

### REQ-003 — Readiness

Until step 8 has finished, the status operation SHALL report "starting". Afterwards it reports "ready", and the daemon
writes one log line naming the instance, the versions in use and the worker-thread count. Listeners open in step 8,
so they can receive calls before the daemon is ready; until then every call but the status operation is refused as
`unavailable`, as for any other caller (S-003).

While pi agent's settings name no default model, the status operation SHALL report that there is no default model,
whether the pi agent folder in use is the instance's own (REQ-021), and how to sign in through The Intern (REQ-023),
or, for an external folder, that the folder is managed with pi, with a link to pi's documentation (product owner,
2026-11-24, CR-002 and its settled details; CR-010). Once the settings name one, the status
operation SHALL stop reporting it at the daemon's next reading of the pi agent folder, without a restart (S-001
REQ-027). When the settings stop naming a default model while the daemon runs, the status operation SHALL report it
again at the next reading. Reading the pi agent folder for this writes nothing into it (REQ-018).

The status operation SHALL also give the default model, as its `provider/id` and the thinking level the settings name
with it, or `null` while pi agent's settings name none (product owner, 2026-12-10, CR-006). No other operation gives the
default model's name.

The status operation SHALL also report each pi agent error (REQ-024), with the model, the message, since when, the
affected jobs and conversations, and what to do (product owner, 2026-12-30, CR-014).

#### AC-003.1 — Starting until ready

- **Given:** a daemon held in step 8
- **When:** callers call `daemon.status` and other operations
- **Then:** status answers "starting", every other operation is refused as `unavailable`, and after release status
  answers "ready"

**Verification:** test — `test/service/daemon_lifecycle.test.ts` ("readiness"), `test/service/daemon_startup.test.ts`,
`test/service/daemon_process.test.ts`.

#### AC-003.2 — The ready line

- **Given:** a daemon reaching ready
- **When:** its log is read
- **Then:** it holds one ready line naming the state directory, the versions and the worker-thread count

**Verification:** test — `test/service/daemon_startup.test.ts` ("logs one ready line naming the state directory, the
versions and the worker-thread count"), `test/service/bob_serve.test.ts`.

#### AC-003.3 — No model in the status

- **Given:** a ready daemon whose isolated pi agent folder names no default model, once as the instance's own folder
  and once as an external folder
- **When:** `daemon.status` is called, then the folder comes to name the fake model as the default while the daemon
  runs, and `daemon.status` is called again
- **Then:** the first answer reports that there is no default model and whether the folder is the own one, with how
  to sign in through The Intern for the own folder, or, for the external folder, that it is managed with pi, with a
  link to pi's documentation; after the daemon's next reading of the folder, with no restart, an answer no longer
  reports it; the pi agent folder holds only what the test wrote

**Verification:** test — `test/unit/status_operation.test.ts`, a service test changing the isolated pi agent folder
while the daemon runs.

#### AC-003.4 — The default model in the status

- **Given:** a ready daemon whose isolated pi agent folder names the fake model as the default, and a ready daemon whose
  isolated pi agent folder names none
- **When:** `daemon.status` is called on each
- **Then:** the first answer gives the fake model's `provider/id` as the default model; the second gives `null`

**Verification:** test — a service test with the isolated pi agent folder.

#### AC-003.5 — A pi agent error in the status

- **Given:** a ready daemon with no pi agent error
- **When:** `daemon.status` is called, then a job's lead has a request end in a model error and its job blocks, and
  `daemon.status` is called again
- **Then:** the first answer reports no error; the second reports one, with the model, the message, since when, that job
  and its lead conversation, and what to do

**Verification:** test — a service test on the fake model.

### REQ-004 — Supervision contract

The daemon SHALL run in the foreground and never fork itself into the background. It writes diagnostics to standard
error. It exits with status 0 only after a requested shutdown. Every other exit (startup failure, storage failure,
unexpected error) has a non-zero status. The supervisor restarts the daemon on a non-zero exit. Installation registers
the daemon with systemd and launchd so that it starts when the machine starts, without anyone logging in.

#### AC-004.1 — `bob serve` in the foreground

- **Given:** `bob serve` started with the directory flags
- **When:** it becomes ready, receives a signal, or fails to start
- **Then:** it writes the ready line to standard error and nothing to standard output, exits 0 on SIGTERM or SIGINT
  after ready, and exits non-zero naming the failed step when startup fails

**Verification:** test — `test/service/bob_serve.test.ts`.

#### AC-004.2 — Started and restarted by the supervisor

- **Given:** the daemon registered with systemd on Linux and launchd on macOS as installation does it
- **When:** the machine starts, and later the daemon is killed with a non-zero exit
- **Then:** it starts without a login, is restarted, and its run resumes

**Verification:** demonstration — S-002 live acceptance test 3 (Success Criteria 4), once Installation's supervisor
registration exists (`docs/development/release_form.md`, "What is still unverified").

### REQ-005 — Shutdown

On SIGTERM or SIGINT the daemon SHALL:

1. report "stopping" and stop accepting new calls
2. stop the started components, in reverse start order
3. close the database and every model connection
4. exit with status 0

Work running at that moment is not recorded as a team member's abort. It resumes on the next start, where calls that
aren't replay-safe come back as interrupted results. The stop bound is 10 seconds, a value the daemon is
started with so that a test can start it with a shorter one: if shutdown hasn't finished by then, because some code
doesn't honour its abort signal, the daemon exits with a non-zero status. No queued input, waiting work or parked
conversation is lost either way.

#### AC-005.1 — The shutdown sequence

- **Given:** a ready daemon with started components
- **When:** it receives SIGTERM
- **Then:** it reports "stopping", answers calls `unavailable`, stops components in reverse order, closes the database
  and exits 0

**Verification:** test — `test/service/daemon_shutdown.test.ts`, `test/service/daemon_process.test.ts` ("signals").

#### AC-005.2 — SIGTERM during a tool call

- **Given:** a run in the middle of a `bash` tool call
- **When:** the daemon receives SIGTERM, and is started again
- **Then:** it exits 0 within the stop bound, records no abort, and the restarted run resumes with an interrupted result
  and settles once

**Verification:** test — `test/service/daemon_shutdown_process.test.ts`, `test/service/daemon_shutdown.test.ts`.

#### AC-005.3 — The stop bound

- **Given:** a component that doesn't stop when asked
- **When:** the daemon shuts down
- **Then:** it exits non-zero once the stop bound has passed, not before, and logs an error

**Verification:** test — `test/service/daemon_shutdown.test.ts` on a daemon started with a shorter stop bound, which
shows the order: the bound passes, then the daemon exits. `test/unit/constants.test.ts` holds the bound at 10 seconds.

### REQ-006 — Instance directories

The daemon SHALL use four directories, resolved from the XDG base directories, each in a folder named `the-intern`:

- config (configuration file)
- state (database)
- data (per-role default workspaces, S-001 REQ-003, and the internal folder of instruction files and shipped skills,
  S-008 REQ-002)
- runtime (the socket's directory, S-003). When `XDG_RUNTIME_DIR` is unset, as on macOS and under launchd, the
  runtime directory is the `run` folder inside the state directory.

Each can be overridden by a command-line flag (REQ-021). A missing directory is created owner-only (mode 0700). An
existing one that isn't a directory, isn't owned by the service account, or is accessible to the group or others
stops startup with an error naming the path and the reason. The database file is owner-only. The instance
directories also hold the secrets store (S-009 REQ-002): its directory is owner-only like the others, and its files
are owner-only like the database file. The state directory also holds the instance's own pi agent folder, `pi-agent`
(REQ-021), created owner-only and checked like the secrets store's directory.

#### AC-006.1 — Resolution

- **Given:** XDG variables set, unset, empty or relative, and directory flags
- **When:** the directories are resolved
- **Then:** they are the XDG directories with `the-intern` appended, or the home defaults, or the flag value itself;
  the runtime fallback is inside the state directory; a relative flag is refused naming the value

**Verification:** test — `test/unit/state_layout.test.ts`.

#### AC-006.2 — Permissions

- **Given:** missing directories, and an existing path that is a file, group- or world-accessible, or owned by
  another account
- **When:** the daemon starts
- **Then:** missing directories are created 0700 and the database file 0600; each unsafe path stops startup naming the
  path and the reason, and nothing is created

**Verification:** test — `test/unit/state_layout.test.ts`, `test/service/daemon_lifecycle.test.ts` ("private
permissions"), `test/service/harness_host.test.ts` ("makes the database file and its wal and shm files owner-only").

### REQ-009 — Process model

The daemon SHALL be one process (Definitions), and a worker thread SHALL be a logical unit of capacity. How the daemon
runs agent runs and tool commands side by side follows ADR-001 decision 3.

- The number of worker threads is a built-in constant: **32**, the most concurrent agent runs the daemon is
  tested with. It changes only with a release, after load tests, and no one can configure it.
- The invocation depth cap (S-001 REQ-009) is a built-in constant: **10**. No one can configure it.

#### AC-009.1 — The constants

- **Given:** a release build with no test switch
- **When:** the constants and `daemon.status` are read
- **Then:** there are 32 worker threads and the depth cap is 10, and no setting changes them

**Verification:** test — `test/unit/constants.test.ts`, `test/unit/status_operation.test.ts`,
`test/service/admission_process.test.ts` ("no worker-thread switch").

### REQ-010 — Admission

S-001 REQ-010 SHALL hold, with these additions:

- An agent run takes a worker thread before its first model request, and gives it back when the conversation
  becomes idle, parked or aborted.
- The waiting order survives a restart. After a restart, runs that held a worker thread at the kill resume first, up
  to the worker-thread count. Waiting runs then start in that order.
- If more runs held a worker thread than the running release allows (a release lowered the count), the extra runs
  wait at the head of the queue in their original order.
- Admission never starves a waiting run: a run waits only for runs ahead of it in the queue or already active.

#### AC-010.1 — Arrival order

- **Given:** one worker thread (test switch)
- **When:** three submissions arrive for three conversations
- **Then:** they run one after another in arrival order, and a waiting conversation makes no model request

**Verification:** test — `test/service/admission.test.ts`, `test/service/admission_process.test.ts`,
`test/unit/admission_queue.test.ts`.

#### AC-010.2 — Release on abort

- **Given:** one running and one waiting conversation
- **When:** the running one is aborted, or the waiting one is
- **Then:** the head of the queue is granted, or the aborted waiting one leaves the queue without a model request

**Verification:** test — `test/service/admission.test.ts`.

#### AC-010.3 — The order survives a restart

- **Given:** one active and two waiting runs
- **When:** the daemon is killed with `kill -9` and restarted
- **Then:** the active run resumes first and the waiting runs start in their waiting order

**Verification:** test — `test/service/admission_process.test.ts`, `test/service/admission.test.ts`.

#### AC-010.4 — A lower count after a release

- **Given:** more held worker threads than the count after a restart
- **When:** the daemon starts
- **Then:** the extra runs wait at the head of the queue in their original order

**Verification:** test — `test/service/admission_process.test.ts`, `test/unit/admission_queue.test.ts`.

### REQ-011 — Visible capacity

The status operation and the instance feed SHALL report how many worker threads exist, how many are in use and which
conversations wait, with their queue positions. A conversation's status shows "waiting for a worker thread" while it
waits (S-001 REQ-016).

#### AC-011.1 — Status and feed report capacity

- **Given:** runs active and waiting
- **When:** `daemon.status`, `conversations.get` and the instance feed are read
- **Then:** they report the worker threads, the count in use and each waiting conversation with its position, and the
  waiting conversation's status is "waiting for a worker thread"

**Verification:** test — `test/unit/status_operation.test.ts`, `test/service/admission_process.test.ts`,
`test/service/instance_feed.test.ts`, `test/service/conversation_read_operations.test.ts`.

### REQ-012 — Operation catalogue

The service layer SHALL offer at least these operations, each marked **read** or **control** (Interfaces gives their
names):

- Read: daemon status; list conversations, marking the front desk; get one conversation (seat, enabled set, origin,
  status, depth, invocation links); get the front desk's conversation id and seat (S-001 REQ-021); read a
  conversation's stored entries, paged, including entries from before resets and compactions; read its current
  context; read a submission's state; wait for a submission to settle, for a time the caller chooses, at most 5
  minutes; list roles with their instructions and the instructions' version token, tools, default skill names and
  defaults (S-008 REQ-007); list registered workspaces; list available models and
  thinking levels; read usage per conversation and in total; list the conversations that cost most, with their usage;
  inspect live pi-durable tasks per conversation; subscribe to the observation feed (REQ-014).
- Control: submit input with a request id and a busy mode (follow-up, steer or reject); withdraw a queued input;
  abort a conversation (with S-001's cascade); reset a conversation; compact a conversation; change a conversation's
  seat (S-001 REQ-004); create, change, restore and remove a role (S-001 REQ-003); register a workspace and unregister
  one (S-001 REQ-018). The settings operations follow REQ-022.
- Jobs: the `jobs.*` operations of S-004, read and control as Interfaces marks them. Starting a job's lead
  conversation (S-001 REQ-012) isn't a catalogue operation: `jobs.create` calls it in-process.
- Schedules: the `schedules.*` operations of S-007, read and control as Interfaces marks them.
- Skills and instructions: the `skills.*`, `instructions.*` and `files.*` operations of S-008, read and control as
  Interfaces marks them. Those that change the configuration file (a role's default skills, the skill search paths)
  follow REQ-022.
- Mail: the `mail.*` operations of S-009, read and control as Interfaces marks them. Those that change the
  configuration file (mail accounts, the notice settings) follow REQ-022, and none returns a secret (S-009 REQ-020).
  The status operation reports each mail account's status (S-009 REQ-005).
- Reminders: the `reminders.*` operations of S-011, read and control as Interfaces marks them.
- Models: the `models.providers.list`, `models.signin.*`, `models.signout` and `models.default.set` operations of
  REQ-023, and the check of the connection, `models.check`, of REQ-024, read and control as Interfaces marks them.

Listing the conversations that cost most (`usage.list`, product owner, 2026-12-10, CR-006) takes `limit`, a positive
integer, 20 when not given; another value is refused as invalid input. It returns the `limit` conversations with any
usage, each with its usage, ordered by cost, highest first; equal costs by total tokens, highest first, then by
conversation id; and `count`, the number of conversations with any usage.

A submit to a conversation whose seat has no model (S-001 REQ-027) is accepted: the input is placed in the transcript
and its submission settles `unanswered` with reason `no_model`. The input is not lost: it is answered once a model is
available, with nothing sent again, and `submissions.get` and `submissions.wait` report that settled state. While that
run ends, the conversation lists briefly as running, then as idle.

A submit to a conversation parked for reports holds the message until the conversation continues (S-001 REQ-020),
whatever its busy mode, and returns `{ held: true }` with no submission id. A submit to a job's lead conversation
parked because its job is Blocked isn't held: the lead continues with it (S-001 REQ-020; S-004 REQ-006). The
submission read, wait and withdraw operations take a submission id, so they don't apply to a held message. The
message shows in the conversation's transcript as its hold record, and once the conversation continues it is an input
like any other. A repeated submit with the same request id while the message is held returns `{ held: true }` again
and holds nothing twice.

A conversation of a Done job is closed (S-001 REQ-026). `conversations.list` and `conversations.get` give it status
`closed`, and every read operation works on it. From the job's complete or cancel, a submit in any busy mode, the
withdrawal of one of its submissions (`submissions.withdraw`), an abort, a reset, a compaction and a seat change of a
conversation of the job are refused `conflict`, with a message naming the conversation as closed, and change nothing.

S-001's agent coordination capabilities (handoff, invoke, steer) are control operations of the same service layer.
Later specs add theirs the same way (for example creating and answering jobs in S-004 and running a schedule now in
S-007).

Creating a job (`jobs.create`) SHALL record an origin built from the caller, never taken from a team member or an
agent: a team member's call records a request with the caller's way in, an agent's call in a job's conversation
records a follow-up of the agent's own conversation, the front desk's call records a request with the way in of the
team member's input it answers and the front desk in its origin details (S-004 REQ-021), and only a job source (a
schedule fire, or a run on demand, S-007 REQ-008, or a monitored account's triage, which states the account and the
sender, S-009 REQ-007) states its own origin details. A team member's request records the
details its way in observes, which the caller carries: the remote address and port for the network listener, and the
message ID, the sender and the account name, which Email observes (S-009 REQ-007). A call from a team member or an
agent whose input names an origin is refused as `invalid_input` (S-004 Interfaces, `jobs.create`).

#### AC-012.1 — Every operation is callable in-process

- **Given:** a daemon with no listener
- **When:** every operation of the catalogue is called in-process
- **Then:** each returns its result, and the read operations leave every conversation unchanged

**Verification:** test — `test/service/conversation_read_operations.test.ts`,
`test/service/runtime_read_operations.test.ts`, `test/service/conversation_control_operations.test.ts`,
`test/service/role_operations.test.ts`, `test/service/workspace_operations.test.ts`,
`test/service/seat_operations.test.ts`, `test/service/job_operations.test.ts`, `test/service/instance_feed.test.ts`
("feed.subscribe"), `test/unit/status_operation.test.ts`.

#### AC-012.2 — Submissions

- **Given:** a conversation
- **When:** an input is submitted twice with one request id, with busy mode reject while busy, then withdrawn while
  queued, and read and waited on
- **Then:** it is admitted once, the reject is refused `busy` with nothing queued, the withdrawn input settles
  unanswered, and the wait returns the settled state or the current state at the timeout, which is at most 5 minutes

**Verification:** test — `test/service/conversation_control_operations.test.ts`,
`test/service/conversation_control.test.ts`, `test/service/runtime_read_operations.test.ts`.

#### AC-012.3 — A submit to a conversation parked for reports is held

- **Given:** a conversation parked for reports
- **When:** input is submitted in each busy mode, and one request twice
- **Then:** each returns `{ held: true }` with no submission id, holds the message once, and delivers it when the
  conversation continues

**Verification:** test — `test/service/steer.test.ts` ("a parked conversation").

#### AC-012.4 — Paged entries and the context

- **Given:** a conversation with a reset and a compaction
- **When:** its entries and its context are read
- **Then:** the entries page oldest first with a cursor and include those before the reset and the compaction, and
  the context holds only what the model sees now

**Verification:** test — `test/service/conversation_read_operations.test.ts`, `test/service/harness_host.test.ts`.

#### AC-012.5 — The origin comes from the caller

- **Given:** callers of each kind: a team member with a way in, a team member with none named, an agent, and a job
  source
- **When:** each creates a job with `jobs.create`; one team member's call names a request origin with another way in,
  and another names a schedule or follow-up origin
- **Then:** the team member's job records a request with the caller's way in; the team member's call with no way in
  named, whose way in is `in-process` (S-001 AC-007.1), is refused `invalid_input` (S-004 REQ-002); the agent's job
  records a follow-up of its own conversation; the job source's job records the origin it states; and each team
  member's call that names an origin, of any kind, is refused `invalid_input` and creates nothing

**Verification:** test — `test/service/job_operations.test.ts`.

#### AC-012.6 — The front desk

- **Given:** a started daemon with both listeners and several job conversations
- **When:** `desk.get` and `conversations.list` are called in-process and over each listener
- **Then:** `desk.get` returns the front desk's conversation id and its seat (role `desk`, model, thinking level,
  workspace), the same as `conversations.get` returns for that id, and `conversations.list` marks that conversation,
  and no other, as the front desk

**Verification:** test — a service test through both listeners on the fake model.

#### AC-012.7 — A closed conversation

- **Given:** a closed conversation (S-001 REQ-026)
- **When:** a team member submits input to it, withdraws one of its submissions, and aborts, resets, compacts and
  reseats it
- **Then:** each is refused `conflict` naming the conversation as closed, and the conversation is unchanged

**Verification:** test — the service test of S-001 AC-026.2.

#### AC-012.8 — The conversations that cost most

- **Given:** conversations with usage, some of which share a cost, and a conversation with none
- **When:** `usage.list` is called with a `limit` smaller than the number with usage, called again, and called with
  `limit` 0
- **Then:** it returns at most `limit` conversations in the order REQ-012 states, the same on every call, and `count` is
  the number of conversations with any usage; `limit` 0 is refused `invalid_input`

**Verification:** test — a service test on the fake model.

### REQ-013 — Operation contract

Every operation MUST:

- validate its input and refuse an invalid call without changing state
- name its caller's actor and, for a team member, the details its way in observed, which S-001 records where it
  requires attribution
- end with a result or one of a fixed set of error outcomes: not found, invalid input, busy (a reject-if-busy submit, or
  a resource in use for now), conflict, unavailable (the daemon isn't ready or is stopping), internal. Each outcome
  carries a message that names what failed.

A control operation that creates something (a job, a role, a workspace registration) accepts an
idempotency key. A repeated call with the same key returns the original result and creates nothing. Submits are
idempotent through their request id. Read operations never change state.

#### AC-013.1 — Validation and error outcomes

- **Given:** the catalogue
- **When:** operations are called with an unknown name, no actor, invalid input, outside their phases, or a failing
  run
- **Then:** each ends with `not_found`, `invalid_input`, `unavailable` or `internal` naming the failure, without
  running or changing state; a service error from the run passes through unchanged

**Verification:** test — `test/unit/operations.test.ts`, and the `invalid_input` and `not_found` scenarios of each
operation test in `test/service/`.

#### AC-013.2 — Idempotency keys

- **Given:** a create operation with an idempotency key
- **When:** it is repeated, concurrently, after a restart, or after a crash between creating and recording the key
- **Then:** the original result is returned and nothing is created twice; an empty or malformed key is refused

**Verification:** test — `test/service/idempotency.test.ts`, `test/service/role_operations.test.ts`,
`test/service/workspace_operations.test.ts`, `test/service/job_operations.test.ts`.

### REQ-014 — Snapshot, then deltas

A subscription SHALL name a scope: the instance (conversations with seat, enabled set, status and admission state,
plus started and finished events, S-007's schedule fire skipped delta, S-008's `skills_changed` and `files_changed`
deltas, S-009's `mail_account_status` delta, S-011's `reminder_changed` delta, and S-004's jobs and job deltas, each
published after its job store commit and numbered in the same sequence), or one conversation (its live view, events
and queued input). It first gets a snapshot, then deltas in commit order. A new subscription never replays earlier
deltas. A subscriber that reconnects starts from a fresh snapshot.

#### AC-014.1 — Conversation scope

- **Given:** a conversation with a run
- **When:** a client subscribes, then subscribes again
- **Then:** each subscription gets a snapshot and then deltas in commit order with increasing sequence numbers, and
  the second starts from a fresh snapshot without replaying

**Verification:** test — `test/service/conversation_feed.test.ts`, `test/service/host_observation.test.ts`.

#### AC-014.2 — Instance scope

- **Given:** several conversations
- **When:** a client subscribes to the instance
- **Then:** the snapshot holds every conversation with its job, lead flag, seat, enabled set, status and the worker
  threads, and the deltas report creations, runs, seat and status changes, admission and settings changes, and
  enabled-set and file changes (S-008 REQ-006, REQ-010) in order

**Verification:** test — `test/service/instance_feed.test.ts`, `test/service/host_observation.test.ts`.

### REQ-016 — Transport-free and complete

Everything a client can do, it SHALL do through a service operation (REQ-012), and every operation MUST be callable
in-process with no listener. No operation reads transport details, a connection or the caller's machine to decide its
outcome. No listener authenticates callers: whoever can reach a listener can call the operations it exposes (S-000).
Which operations a listener exposes is the listener's choice (S-003).

#### AC-016.1 — No transport in the service layer

- **Given:** the service layer's code and the operation tests
- **When:** a reviewer checks them
- **Then:** every operation is called in-process in the tests, and the service layer follows ADR-001 decision 2 on
  transports; observed caller details are recorded only, and no outcome depends on them

**Verification:** inspection — `src/service/`; test — AC-012.1's tests.

### REQ-017 — Classified operations and one feed

The read or control mark of each operation SHALL be part of the catalogue, so a listener can expose read operations
only, and add control operations later without changing the service layer. The observation feed is the only source of
live data for clients, so every client's live view is derived from it without a second path into the daemon's state.

#### AC-017.1 — Every operation is marked

- **Given:** the catalogue
- **When:** it is enumerated, or an operation is defined without a valid kind
- **Then:** every operation is listed with its read or control mark, and a definition without one is refused

**Verification:** test — `test/unit/operations.test.ts`.

### REQ-019 — Explicit settings mapping

Only the pi agent settings the-intern maps explicitly SHALL take effect. At least these are mapped: transport,
retry, steering and follow-up modes, compaction thresholds and stream timeouts. Every mapped setting has a test.
Unmapped settings have no effect, and the user manual lists the mapped ones.

#### AC-019.1 — One test per mapped setting

- **Given:** a `settings.json` with each mapped setting, an unmapped one, and wrong-typed values
- **When:** it is mapped
- **Then:** each mapped setting takes effect, unmapped and wrong-typed values have no effect, and valid
  siblings are kept

**Verification:** test — `test/unit/settings_mapping.test.ts`, `test/unit/model_runtime.test.ts`; inspection — the
user manual lists the mapped settings (`docs/manual/running_the_intern.md`, "Pi agent settings that take effect").

### REQ-020 — Versions

The status operation SHALL report the-intern's version and the pi package versions in use. The instance keeps, with its
database, which versions last opened it. When they differ from the running versions, the daemon logs the change at
startup and continues.

#### AC-020.1 — Versions are reported and changes logged

- **Given:** a database last opened by other versions, and a first start
- **When:** the daemon starts and status is read
- **Then:** status reports the versions; the change is logged and the daemon reaches ready, and a first start logs no
  change

**Verification:** test — `test/service/versions.test.ts`, `test/service/daemon_startup.test.ts`,
`test/unit/status_operation.test.ts`.

### REQ-021 — Configuration loading

Each setting SHALL have one source:

- the configuration file in the config directory holds the settings of S-001 (the team's roles, the changes to
  the shipped roles' settings other than their instructions, and the registered workspaces) and the sections later
  specs add, such as S-003's `[network]`, S-007's `[[schedule]]`, S-008's `[skills]`, and S-009's `[mail]` and
  `[[mail_account]]`. A role's instructions are its instruction file in the internal folder, not a key of this file
  (S-008 REQ-007); the older `instructions` key and skill paths are read as S-008 REQ-011 states. Mail secrets are
  never keys of this file (S-009 REQ-002)
- command-line flags set the instance directories (REQ-006)
- the environment sets the pi agent folder: `PI_CODING_AGENT_DIR` names it, and when the variable is unset or empty it
  is the instance's own folder, `<state dir>/pi-agent/`. The folder in use is the instance's own when its path is
  `<state dir>/pi-agent/`, however it is named, and external otherwise

Built-in defaults apply where a source gives nothing. The file is optional, and a missing one means built-in
defaults. A file that exists but can't be parsed, contains unknown keys or holds invalid values stops startup with
an error naming the file, the key and the reason. The daemon reads the file at startup only; hand edits take effect
at the next restart.

#### AC-021.1 — Loading and refusals

- **Given:** no file, a valid file, unparsable TOML, an unknown top-level or section key, and an invalid value
- **When:** the configuration is loaded
- **Then:** defaults apply for a missing file or section; each invalid file stops startup naming the file, the key and
  the reason

**Verification:** test — `test/unit/config_file.test.ts`, `test/unit/roles_section.test.ts`,
`test/service/daemon_lifecycle.test.ts`, `test/service/agents_startup.test.ts`.

#### AC-021.2 — The pi agent folder from the environment

- **Given:** `PI_CODING_AGENT_DIR` unset, empty, naming `<state dir>/pi-agent/`, naming `<state dir>/pi-agent/` by
  another spelling of the same path, and naming another folder
- **When:** the pi agent folder is resolved
- **Then:** it is the instance's own folder, `<state dir>/pi-agent/`, in the first four cases, and the named external
  folder in the last

**Verification:** test — a unit test in `test/unit/model_runtime.test.ts`.

### REQ-022 — Settings changed at runtime

The settings in the configuration file SHALL also be changeable through control operations (REQ-012), from any client.

- The daemon validates the change as at startup (S-001 REQ-018, Configuration Requirements). An invalid change is
  refused with a message naming the setting and the reason, and nothing changes. A change that sets a role's model to
  an unknown model is refused too, although an unknown model in the file doesn't stop startup. A role whose model is
  already unknown can have its other settings changed.
- A valid change is written to the configuration file first, atomically and owner-only, and applies at once. The
  file stays the single source of truth, so the change survives a restart.
- A change applies as S-001 states: a change to a role's tools, default skills, model, thinking level or workspace
  affects only agents seated after it, apart from a seat with no model, which gets its role's model once the role has
  one (S-001 REQ-027), while an edit to its instructions reaches running agents from their next model
  request (S-008 REQ-007); a change to the skill search paths is seen from the next catalog read (S-008 REQ-004); a
  newly registered workspace can be used at once, and unregistering follows S-001 REQ-018 (refused while a role's
  default workspace is that workspace or a schedule entry names it; seated agents keep it until their seat changes;
  new seats can't name it).
- If the file was changed on disk since the daemon last read it, the change is refused as a conflict naming the
  file, so a hand edit is never overwritten. A restart picks up the hand edit. A role's instruction file is guarded
  the same way, by the version token `roles.list` returns (S-008 REQ-007).
- If the file can't be written, the change is refused and nothing applies.
- Writing a change keeps every section and setting it doesn't change, including sections other specs own (S-003
  `[network]`).
- Each change appears in the instance feed.

#### AC-022.1 — A valid change is written and survives a restart

- **Given:** a running daemon
- **When:** a role is created or changed, or a workspace registered or unregistered, through the service
- **Then:** the file is written owner-only with no temporary file left, the change applies at once and appears in the
  instance feed, and it survives a restart

**Verification:** test — `test/unit/config_writer.test.ts`, `test/service/role_operations.test.ts`,
`test/service/workspace_operations.test.ts`, `test/service/instance_feed.test.ts`.

#### AC-022.2 — Refused changes leave the file as it was

- **Given:** an invalid change, a file edited by hand since it was read, an unwritable file, or an unregistration
  refused under S-001 REQ-018
- **When:** the change is requested
- **Then:** it is refused (`invalid_input`, `conflict` naming the file, or `internal`), and the file and the running
  settings are unchanged

**Verification:** test — `test/unit/config_writer.test.ts`, `test/service/role_operations.test.ts`,
`test/service/workspace_operations.test.ts`.

#### AC-022.3 — Seated agents keep their seat

- **Given:** an agent seated before a role change
- **When:** the role's tools, default skills, model, thinking level or workspace change through the service, and then
  its instructions
- **Then:** the agent keeps its seat and enabled set until its seat changes, and its next model request holds the new
  instructions

**Verification:** test — `test/unit/role_catalog.test.ts`, `test/service/role_prompt_extension.test.ts`,
`test/service/instruction_files.test.ts`.

#### AC-022.4 — An unknown model in a change

- **Given:** a running daemon, a role with a known model and a role whose configured model is unknown
- **When:** a change sets the first role's model to an unknown model, another reseats a conversation on an unknown
  model, and a third changes the second role's tools without naming a model
- **Then:** the first two are refused `invalid_input` naming the model and change nothing; the third applies and leaves
  the second role's model as it was

**Verification:** test — `test/unit/role_catalog.test.ts`, `test/service/role_operations.test.ts`,
`test/service/seat_operations.test.ts`.

### REQ-023 — Signing in to a model provider

The daemon SHALL sign the instance in to a model provider into its own pi agent folder (REQ-021), and into no other
folder, through the operations of Interfaces, "Exposed: the model sign-in operations" (product owner, 2026-12-13,
CR-010):

- The sign-in offers every provider the pinned `pi-ai` offers, with the sign-in methods it offers, OAuth and API key.
- A sign-in, a sign-out and a default-model write are refused `invalid_input` for an external folder, with a reason
  that says the folder is external and is managed with pi.
- pi saves the credential to the own folder's `auth.json`, in pi's own format, when its login finishes. The sign-in
  then asks for the default model, from the models the provider makes available, and then its thinking level, and
  writes them to the own folder's `settings.json`. When a default model is already set, the first choice is "keep the
  current default", which keeps the default and its thinking level and asks no thinking level. When the provider
  makes no model available, the sign-in asks neither prompt, leaves `settings.json` as it was, and ends
  `signed_in`.
- A sign-in that ends at the default-model or thinking-level prompt, by a cancel, the idle limit, a replacing start
  or a daemon stop, keeps the credential pi saved, so the provider is signed in. `settings.json` stays as it was, and
  the sign-in ends `cancelled`. The daemon never removes or rewrites `auth.json` to undo the saved credential.
- The instance runs at most one sign-in at a time. A second sign-in replaces the first, which ends `cancelled`.
- A sign-in with no new step and no answer for the idle limit ends `cancelled`. The idle limit is 10 minutes, a value
  the daemon is started with so that a test can start it with a shorter one. A daemon stop ends a running sign-in.
- The sign-in's addresses, codes and prompts go only to the callers of that sign-in's operations, never on the feed,
  in the database or in a log. No step and no operation result holds an answer.
- A sign-out removes the provider's credential from the own folder. Signing out the provider of the default model also
  removes the default model: new work for a seat with no model then waits with the no-model notice (S-001 REQ-027),
  and a seat that already took up the default keeps it, like any seat value (S-001 REQ-027, AC-003.7).
- `models.default.set` sets the default model and thinking level in the own folder, and refuses a model of a provider
  the own folder holds no credential for and a thinking level the model doesn't support.
- A sign-in, a sign-out and a default-model write take effect in `daemon.status` and in waiting work before the
  operation reports success, with no wait for the next reading of the folder.

Each scenario below runs on a fake provider.

#### AC-023.1 — An OAuth sign-in with a device code

- **Given:** a ready daemon on its own pi agent folder with no credential
- **When:** an OAuth sign-in with a device code is started, the code is entered at the fake provider, and the
  default model and thinking level are chosen
- **Then:** the sign-in ends `signed_in`; the own folder's `auth.json` holds the credential, owner-only;
  `models.providers.list` shows the provider signed in, and `daemon.status` gives the chosen default model

**Verification:** test — a service test on a fake provider.

#### AC-023.2 — An OAuth sign-in answered with a pasted redirect address

- **Given:** a ready daemon on its own pi agent folder
- **When:** an OAuth sign-in is started and its `manual_code` prompt is answered with the redirect address
- **Then:** the sign-in ends `signed_in`

**Verification:** test — a service test on a fake provider.

#### AC-023.3 — An API-key sign-in

- **Given:** a ready daemon on its own pi agent folder
- **When:** an API-key sign-in is started and its `secret` prompt is answered with a key
- **Then:** the sign-in ends `signed_in`, and no step and no operation result holds the key

**Verification:** test — a service test on a fake provider.

#### AC-023.4 — Keep the current default

- **Given:** a ready daemon whose own pi agent folder names a default model and thinking level
- **When:** a sign-in reaches the default-model prompt, once answered with "keep the current default" and once with
  another model and a thinking level
- **Then:** the first option of the prompt is "keep the current default"; keeping it leaves the default and its
  thinking level as they were, and the other choice replaces them

**Verification:** test — a service test on a fake provider.

#### AC-023.5 — A sign-in that ends without signing in

- **Given:** a ready daemon on its own pi agent folder
- **When:** a sign-in is cancelled, one is refused by pi, one is replaced by a second start, one passes the idle limit
  (the daemon started with a short one) and one is ended by a daemon stop, each before the credential is saved; and
  another sign-in is cancelled at the default-model prompt, after pi saved the credential
- **Then:** each of the first five leaves `auth.json` and `settings.json` as they were and ends `cancelled`, or
  `failed` with pi's message for the refusal; the last keeps the credential in `auth.json`, leaves `settings.json` as
  it was and ends `cancelled`, and `models.providers.list` shows the provider signed in

**Verification:** test — a service test on a fake provider.

#### AC-023.6 — A sign-out

- **Given:** a ready daemon whose own pi agent folder holds credentials for two providers, the default model being of
  one of them
- **When:** the other provider is signed out, then the default model's provider is signed out, and new work is
  submitted to a seat with no model
- **Then:** each sign-out removes its provider's credential; the second also removes the default model,
  `daemon.status` reports no default model, and the new work waits with the no-model notice

**Verification:** test — a service test on a fake provider.

#### AC-023.7 — Setting the default model

- **Given:** a ready daemon whose own pi agent folder holds a credential for one provider
- **When:** `models.default.set` is called with a model of that provider and a thinking level it supports, with a
  model of a provider that isn't signed in, and with a thinking level the model doesn't support
- **Then:** the first sets the default model and thinking level; the other two are refused `invalid_input` and change
  nothing

**Verification:** test — a service test on a fake provider.

#### AC-023.8 — The providers offered

- **Given:** a ready daemon on its own, empty pi agent folder
- **When:** `models.providers.list` is called
- **Then:** it names exactly the providers, with their sign-in methods, that the pinned `pi-ai` offers on an empty
  folder

**Verification:** test — a service test on a fake provider.

#### AC-023.9 — A provider with no model available

- **Given:** the instance's own pi agent folder, and a fake provider that makes no model available
- **When:** a sign-in to that provider is started and pi saves its credential
- **Then:** the sign-in asks no default-model prompt and no thinking-level prompt and ends `signed_in`; `auth.json`
  holds the credential, and `settings.json` is as it was before the sign-in

**Verification:** test, unit — `test/unit/signin_session.test.ts`.

### REQ-024 — Pi agent errors

The daemon SHALL record a pi agent error when it cannot run model requests on a model (product owner, 2026-12-30,
CR-014; ADR-019). There are two reasons:

- **A failed request:** a request on the model ends in a model error after pi-durable's own retries. Examples are a lost
  login or session, a model the provider no longer offers, and a usage limit. A compaction's own request counts too.
- **An unknown model:** the service's pi doesn't know a model that pi agent's settings name as the default, that the
  configuration names for a role, or that a conversation is seated on.

Recording follows these rules:

- There is one error for each model, kept across restarts. A later failure on the same model updates the message and
  keeps the time the error started.
- The message has its control sequences removed and its credentials redacted.
- The affected jobs are those blocked for a pi agent error whose lead is seated on the model (S-004 REQ-008).
- The affected conversations are the front desk and the conversations of open jobs that are seated on the model, or that
  wait because it is their role's unknown model or the unknown default (S-001 REQ-027).

A model is in use while pi agent's settings name it as the default, a role names it, or the front desk or a conversation
of an open job is seated on it.

`models.check` SHALL check the connection for every pi agent error. For each error it:

- sends one small request to the model, when the service's pi knows the model and it is in use
- clears the error when the request succeeds, or when the model is no longer in use
- keeps the error, with the message of the later failure, when a conversation's request on the model fails while the
  check's request runs, also when the check's own request succeeds
- otherwise keeps the error, with the latest message

It returns which errors cleared and which stay. The usage figures don't count the tokens of its requests.

No timer runs the check. A successful request elsewhere SHALL NOT clear an error: a job whose own context is refused
would otherwise block and rerun without end. The error of an unknown model SHALL also clear without the check, once the
service's pi knows the model or the model is no longer in use.

Clearing an error reruns the jobs blocked for it (S-004 REQ-006).

#### AC-024.1 — One error for each model, kept across restarts

- **Given:** a daemon on the fake model whose requests end in a model error
- **When:** the front desk has a request fail, a job's lead then has one fail on the same model with another message,
  and the daemon is stopped and started, and in a second case killed with `kill -9` and started
- **Then:** `daemon.status` reports one error for the model, with the time of the first failure and the message of the
  second, before and after each restart

**Verification:** test — a service test on the fake model.

#### AC-024.2 — The message is safe to show

- **Given:** a provider's error message that holds a terminal control sequence and an API key
- **When:** the request fails with it and `daemon.status` is read
- **Then:** the message holds neither the control sequence nor the key, and keeps the rest of the text

**Verification:** test — a unit test of the message's cleaning, and a service test on the fake model.

#### AC-024.3 — Affected jobs and conversations follow the seats

- **Given:** a pi agent error on a model, with the front desk and the leads of two open jobs seated on it, one job
  blocked for the error, and a third job blocked with a question whose lead is seated on it too
- **When:** `daemon.status` is read, then the lead of the job blocked for the error is moved to another model and
  `daemon.status` is read again
- **Then:** the first answer lists only the job blocked for the error as an affected job, and all four conversations as
  affected; the second lists neither that job nor its lead

**Verification:** test — a service test on the fake model.

#### AC-024.4 — An unknown model shows and clears by itself

- **Given:** an open job whose idle lead is seated on a model that the service's pi no longer knows after a restart
- **When:** the daemon starts, and then the job is cancelled; in a second case, the service's pi comes to know the model
  again
- **Then:** `daemon.status` reports the error with no message sent to the conversation; after the job ends, or the model
  is known, the error clears at the daemon's next reading of the pi agent folder, with no check asked for

**Verification:** test — a service test with a changed `models.json` in the isolated pi agent folder.

#### AC-024.5 — The check clears or keeps each error

- **Given:** pi agent errors on a model that answers again, on a model that still fails with a new message, on an
  unknown model still in use, and on a model no longer in use
- **When:** `models.check` is called
- **Then:** the first and the last error clear and the other two stay, the failing one with its new message; the result
  names each; the first two models got one request each and the other two got none; and usage is unchanged

**Verification:** test — a service test on fake models whose answers the test switches.

#### AC-024.6 — Nothing else clears a failed request's error

- **Given:** a pi agent error from a failed request, and a second conversation seated on the same model
- **When:** a request of the second conversation succeeds, and the daemon then reads the pi agent folder again
- **Then:** the error stays, with no check request sent

**Verification:** test — a service test on the fake model.

#### AC-024.7 — A failed compaction

- **Given:** an open job whose lead is idle and still waits for an invoked agent
- **When:** a team member compacts the lead's conversation and the compaction's request ends in a model error
- **Then:** `daemon.status` reports the error, and the job stays In progress

**Verification:** test — a service test on the fake model.

## Quality Requirements

### REQ-001 — Single owner

Starting a daemon for an instance whose database another live daemon owns MUST be refused before the database is
opened. The refusal names the instance's state directory and the owning process id, and exits with an error. If the
recorded owner is no longer alive, the new daemon takes ownership and starts normally.

#### AC-001.1 — A second daemon is refused

- **Given:** a daemon owning an instance
- **When:** a second daemon starts on the same state directory
- **Then:** it is refused naming the state directory and the first daemon's pid, and the first daemon still owns the
  instance

**Verification:** test — `test/service/daemon_lifecycle.test.ts` ("single ownership"), `test/unit/ownership.test.ts`.

#### AC-001.2 — A stale owner is taken over

- **Given:** an ownership record left by a daemon killed with `kill -9`, by an earlier boot, or unparsable
- **When:** a new daemon starts, or two race for it
- **Then:** exactly one takes ownership and starts normally

**Verification:** test — `test/unit/ownership.test.ts`, `test/service/daemon_lifecycle.test.ts`.

#### AC-001.3 — Separate instances run side by side

- **Given:** two state directories
- **When:** a daemon starts on each
- **Then:** both run

**Verification:** test — `test/service/daemon_lifecycle.test.ts`.

### REQ-007 — Storage failure

When the database closes because of a storage error, or a job store write fails (S-004 REQ-020), the daemon MUST log the
error, stop accepting calls and exit with a non-zero status within the stop bound (REQ-005). It doesn't try to reopen
the database itself. After the supervisor restarts it, unfinished work resumes from its last checkpoint.

#### AC-007.1 — Exit and resume

- **Given:** a run in progress
- **When:** a database write fails with a storage error, and the daemon is started again
- **Then:** it exits non-zero within the stop bound without reopening the database, and the run resumes from its last
  checkpoint and settles once

**Verification:** test — `test/service/daemon_shutdown_process.test.ts`, `test/service/daemon_shutdown.test.ts`,
`test/service/harness_host.test.ts`.

### REQ-008 — Crash recovery

After a kill at any point, including `kill -9` during a model request, a tool call, an admission decision or a service
operation, the next start MUST:

- resume every unfinished agent run, except one whose same model request four crashes in a row cut off: that run ends
  with the reason `interrupted`, and its input settles unanswered. The four are pi agent's default of 3 retries plus
  one; pi agent's retry settings change the number, and with retries off the first crash ends the run. A stop that
  isn't a crash never counts
- keep every queued input, parked conversation and waiting run
- leave every service operation that changes state either completed or not applied, never half-applied (S-001
  REQ-017); a job operation cut off part way is completed by S-004 REQ-018 at the next start, before any listener
  answers a call other than `daemon.status`

#### AC-008.1 — Kill at each point

- **Given:** a daemon during a model request, a `bash` tool call, queued follow-ups, an admission change and a create
  operation
- **When:** it is killed with `kill -9` and restarted
- **Then:** the run resumes and settles once, the tool call comes back as an interrupted result, every queued input is
  answered once, every run finishes, and a retried create holds exactly one conversation

**Verification:** test — `test/service/crash_recovery.test.ts`, `test/service/agents_crash.test.ts`,
`test/service/agents_crash_reports.test.ts`.

### REQ-015 — Viewers don't affect work

A subscriber that falls more than a bounded amount behind MUST be disconnected and has to subscribe again. Neither a
slow, disconnected or crashed subscriber nor any number of subscribers delays an agent run, holds a worker thread or
loses a committed change. The bound is 1000 undelivered deltas.

#### AC-015.1 — A lagging subscriber is dropped

- **Given:** a subscriber that stops reading
- **When:** more than 1000 deltas are undelivered
- **Then:** it is closed with reason `lagging`, a running agent run is not delayed, and the run's entries are the same
  as with no subscriber

**Verification:** test — `test/service/conversation_feed.test.ts`, `test/service/instance_feed.test.ts`.

### REQ-018 — Service account credentials

Models and their credentials MUST come from the pi agent folder the instance uses (REQ-021). Into an external folder
the daemon writes nothing except token refreshes made by the login itself, under pi agent's own lock, so a person's pi
under the same account and the daemon never log each other out. Into its own folder it writes only the model
credentials and the default model and thinking level a team member sets or removes through The Intern (REQ-023), and
the login's token refreshes. A model credential a team member gives The Intern SHALL never be logged, put on the feed,
given back in an operation result, or stored anywhere but the own folder. Every other
credential the-intern acts with (mail, wiki, repositories, other hosts) is the service account's, in that account's
usual places, with one exception: the instance keeps the passwords and client secrets a team member gives it for
the accounts it connects to, and the OAuth tokens it obtains for them, in its owner-only secrets store (S-009
REQ-002, REQ-020). Mail accounts are the only such accounts today; a later spec that adds another kind of account
keeps its secrets in the same store. No other credential is copied into the instance's directories, which hold
credentials only in the secrets store and the own pi agent folder, and no credential is kept in the database or
anywhere else.

#### AC-018.1 — An external pi agent folder is untouched

- **Given:** an isolated external pi agent folder with credentials
- **When:** a daemon runs, a sign-in, a sign-out and a default-model write are called, and the daemon is stopped
- **Then:** the sign-in, the sign-out and the default-model write are refused; every file in the folder is
  byte-identical apart from the login's own token file, no `auth.json` is created where there was none, and no
  credential string appears in the database, or in the instance directories outside the secrets store (S-009 REQ-020)

**Verification:** test — `test/service/credentials.test.ts`, `test/unit/model_runtime.test.ts`.

#### AC-018.2 — A model credential stays in the own folder

- **Given:** a ready daemon on its own pi agent folder and a fake provider
- **When:** a team member signs in with an API key
- **Then:** the key is in the own folder's `auth.json`, mode `0600`, and in none of the database, the daemon's log,
  the instance feed, an export, and any file of the instance directories outside the own folder and the secrets store

**Verification:** test — a service test on a fake provider.

## Configuration Requirements

- **Configuration file.**
  - **What:** the S-001 settings: the team's roles, the changes to the shipped roles' settings other than their
    instructions, and the registered workspaces. Later specs add their sections and say which of their settings
    change at runtime, such as S-008's `[skills]`, and S-009's `[mail]` and `[[mail_account]]`, which hold no
    secret (S-009 REQ-002). Role instructions are files in the internal folder (S-008 REQ-002, REQ-007).
  - **Where:** a TOML file in the config directory (REQ-006). Written by hand, or by the settings operations
    (REQ-022).
  - **Constraints:** a trusted, owner-only input. Unknown keys are refused.
  - **Missing:** built-in defaults for every setting. An invalid file stops startup (REQ-021).
- **Instance directories.**
  - **What:** the config, state, data and runtime directories (REQ-006), so several instances or tests can run side
    by side.
  - **Where:** the XDG base directories by default, overridable by command-line flags only.
  - **Constraints:** absolute paths. Owner-only directories owned by the service account.
  - **Missing:** the XDG defaults, created owner-only. An unsafe existing directory stops startup.
- **pi agent folder.**
  - **What:** where the pi agent login, settings and models are read. It is of two kinds: the instance's own folder,
    which the daemon writes through The Intern's sign-in (REQ-023), and an external folder, which the team manages
    with pi (REQ-018, REQ-021).
  - **Where:** the own folder is `<state dir>/pi-agent/`; an external folder is the one `PI_CODING_AGENT_DIR` names
    when it names another path (**Contract**: pi agent's variable name). The variable unset or empty means the own
    folder (REQ-021).
  - **Constraints:** an external folder is read-only for the daemon, apart from the login's token refresh; the own
    folder is written only as REQ-018 states (REQ-018). Tests always point it at an isolated folder.
  - **Missing:** a missing login, or settings that name no default model, doesn't stop the daemon. A role with no
    configured model then has no model, its work waits for one with the no-model notice, and the status operation says
    that there is no default model and how to sign in through The Intern, or, for an external folder, that it is managed
    with pi (REQ-003; S-001 REQ-003, REQ-027). Once the folder names a default model, the running daemon notices it at
    its next reading of the folder, without a restart (S-001 REQ-027). When it stops naming one while the daemon runs,
    the daemon notices that at its next reading too: a role with no configured model has no model again, and the status
    operation reports that there is no default model again. An unknown model, whether the folder's settings name it as
    the default or the configuration names it for a role, doesn't stop startup: the role has no model, and the status
    operation reports the pi agent error (REQ-024; S-001 REQ-003, Configuration Requirements). With a login that names a
    model but fails, model requests fail with an error the agent run shows, and that is a pi agent error too (REQ-024).
- **Fake model (test only).**
  - **What:** runs the daemon on the fake model with no network, for deterministic tests. A second test-only switch
    sets a smaller worker-thread count, so tests can fill every worker thread.
  - **Where:** test-only switches. They are not in the user manual and not in the configuration file.
  - **Constraints:** never enabled by default.
  - **Missing:** the real models.

Built-in constants, not configurable: 32 worker threads and an invocation depth cap of 10 (REQ-009), the 10-second stop
bound for shutdown and storage failures (REQ-005, REQ-007), a submission wait of at most 5 minutes (REQ-012), and a
sign-in wait of at most 5 minutes, like the submission wait (REQ-023). S-001 records the two capacity constants by
amendment.

## Assumptions and Dependencies

- **pi-durable** (the pinned version in `README.md`). Provides durable storage on one SQLite file with one owner per
  storage, recovery, exactly-once input by request id, queued input, checkpoints and interrupted results for calls that
  aren't replay-safe. The daemon relies on these instead of recovery code of its own (ADR-001); host writes during a
  running turn are queued (ADR-003). A pi-durable upgrade that changes them needs a review of REQ-001, REQ-005, REQ-007,
  REQ-008 and REQ-010.
- **pi agent login, settings and model registry** of the pi agent folder in use (REQ-021) (the `pi-coding-agent`
  package). The login refreshes its own token under its own lock (REQ-018).
- **Assumption, confirmed in pi-coding-agent 1.12.0 (ADR-018):** pi runs every provider's sign-in, OAuth and API key,
  with no pi command line (REQ-023).
- **Platforms.** Linux x64 and Apple silicon macOS, with the XDG base directories as resolved in REQ-006. The
  supervisor registration with systemd and launchd comes from S-000's Installation and service setup (REQ-004); until
  it exists, live acceptance test 3 can't run.
- **S-001** defines the conversations, roles, seats and coordination this daemon runs, and the settings the
  configuration file holds.
- **S-003, the control-endpoint spec**, defines the listeners that expose the catalogue.
- **S-008, the Skills and instructions spec**, defines the internal folder that startup step 3 seeds, the conversion
  of older configuration keys, the `[skills]` section, and the `skills.*`, `instructions.*` and `files.*` operations.
- **S-004, the Jobs spec**, defines the job store in the same database, the `jobs.*` operations, the job deltas on the
  instance feed and the job repair rules that startup step 7 applies.
- **Assumption, confirmed by ADR-002:** the team members who can reach a listener are trusted equally, and the service
  account bounds what agents can do, so no listener authenticates callers.

## Success Criteria

1. Every requirement's acceptance scenarios pass in `npm test` on the fake model, with an isolated instance, an
   isolated pi agent folder and no network, including the kill-and-restart scenarios (REQ-001 to REQ-024).
2. Live acceptance test 1: the daemon starts under the account running the test, answers a prompt in the lead
   conversation of a test job, and leaves `~/.pi` unchanged apart from a token refresh (REQ-002, REQ-003, REQ-012,
   REQ-018). Measured by `npm run test:live` (`test/live/live_daemon.ts`) against a real model.
3. Live acceptance test 2: a `kill -9` during a long `bash` call, then a restart by hand; the run continues with an
   interrupted result and its submission settles once (REQ-008). Measured by `npm run test:live`.
4. Live acceptance test 3: registered with systemd on Linux and launchd on macOS as installation does it, the daemon
   starts at machine startup without a login; killing it with a non-zero exit gets it restarted, and the run resumes
   (REQ-004, REQ-007, REQ-008). Measured by hand on each platform once Installation's supervisor registration exists.
5. Without the test switch, `daemon.status` reports 32 worker threads, and no operation exists outside the catalogue's
   read and control marks (REQ-009, REQ-017). Measured by `npm test`.

## Implementation Order

Delivered: phases 1 to 5 are implemented, apart from live acceptance test 3, which waits for Installation's
supervisor registration. Phase 6 comes with CR-002 and the v0.19 amendment, and phase 7 with CR-006 and the v0.23
amendment. Phase 8 comes with CR-010 and the v0.25 amendment, and phase 9 with CR-014 and the v0.29 amendment.

| Phase | What | Depends On |
|---|---|---|
| 1 | Lifecycle, configuration, instance directories and single ownership; the daemon on the fake model; status; kill and restart tests | Nothing |
| 2 | Real models: pi agent login, model validation, settings mapping, closing connections on shutdown; live test 1 | Phase 1 |
| 3 | Service layer with the read and control catalogue, and the observation feed | Phase 1 |
| 4 | Admission and worker threads, durable across restarts | Phase 3 |
| 5 | Supervision: storage-failure exit, shutdown bound, live tests 2 and 3 with the installed supervisor registration | Phases 1–4, the bootstrap plan's supervisor registration |
| 6 | Startup with no model, the no-default-model notice in the status, and noticing a default model that appears or disappears while the daemon runs (CR-002) | Phases 1–5 |
| 7 | The default model in `daemon.status` (`defaultModel`) and the read operation `usage.list` (CR-006) | Phase 6 |
| 8 | The instance's own pi agent folder and signing in to model providers through The Intern (CR-010) | Phase 7 |
| 9 | Pi agent errors: recording them, startup with an unknown model, `modelErrors` in `daemon.status`, and the check, `models.check` (CR-014) | Phase 8 |

S-001 phase 1 needs phases 1 to 3 of this spec. S-001 phase 4 needs phase 4.

## Open Questions

None affect the specified behaviour. Retention of old conversations is a later decision, recorded under Exclusions.
CR-004's Feature Architecture named the answer file read `jobs.answer.read` (ADR-016).

The two design questions CR-002 left to its Feature Architecture are resolved:

- **Resolved by ADR-014 decision 6. How the daemon notices a default model that appears or disappears:** it reads the
  pi agent folder every 10 seconds, writing nothing into it (REQ-003, REQ-018).
- **Resolved by ADR-014 decision 1 and the ADR-001 decision 4 amendment. Where input waiting for a model is held:** in
  the transcript, with its submission settled `no_model` (REQ-012; S-001 REQ-027). Admission is unchanged (REQ-010,
  REQ-011).

## Amendment Log

| Date | What changed | Why | Affected tasks |
|------|-------------|-----|----------------|
| 2026-10-30 | Aligned with the rewritten S-000: the spec covers S-000's Intern service; the daemon serves a team through the command line and a web interface over the network, and no listener authenticates callers; the daemon runs as one service account (the installing person's in v1) whose pi login and other credentials are used in place; the supervisor starts it at machine startup without a login; the root conversation, chat, policy, approvals and audit are removed; role operations cover creating, changing, restoring and removing roles; the job record crosses versions by export and import (Purpose, Definitions, Exclusions, Design Principles, System Diagram, Responsibility Separation, components 2 and 5, R-2, R-4, R-6, R-12, R-16 to R-18, R-21, R-22, Workflow, Configuration Requirements, Verification, Implementation Order). Consistency review: the plain "create a conversation" operation became "start the lead conversation of a job" (S-001 R-12); job sources replace entry points; listeners belong to S-000's Intern service; Installation is decided in the bootstrap plan; live test 3 covers launchd. | Product owner ruling: S-000 is the source of truth, and S-002 is aligned as part of creating S-000. | None; S-002 isn't broken down yet |
| 2026-10-31 | The runtime directory falls back to the `run` folder inside the state directory when `XDG_RUNTIME_DIR` is unset (R-6). | Product owner ruling during the breakdown: the XDG base directories give no default for the runtime directory, and macOS and launchd don't set it. | None; S-002 isn't broken down yet |
| 2026-11-01 | Design Principles: "Durability belongs to the runtime" names its bounded exception, the-intern's own facts about a conversation and redelivery from them. R-12: a submit to a parked conversation returns `{ held: true }` with no submission id in every busy mode, and the submission read, wait and withdraw operations don't apply to a held message; Verification item for it. | Spec-truth reconciliation of S-001 (findings F6 and F10). Driving ADR: ADR-001 decision 4, amended 2026-11-01. | T-034, T-071, T-073, T-075 (built as amended); follow-up T-086 |
| 2026-11-01 | Design Principles, "Durability belongs to the runtime": the-intern's own facts also include a conversation's parked state and its abort mark; an abort's facts are written in one commit just before pi-durable's abort, not in pi-durable's abort commit. | S-001 v0.3 R-8 and R-8a (product owner decision F3): a lone abort owes the invoker an "aborted" report, and an abort withdraws held messages and awaiting links. Driving ADR: ADR-001 decision 4, amended 2026-11-01. | T-084, T-085 |
| 2026-11-01 | v0.6, format only; no requirement changed meaning. Restructured to the ai-team 0.18.0 spec format: requirements renumbered `R-n` → `REQ-00n`/`REQ-0nn` with the same number; each requirement got acceptance scenarios with a Verification method, taken from the former Verification section and naming the tests that cover them; R-1, R-7, R-8, R-15 and R-18 moved to Quality Requirements; R-15's "bounded amount" names the implemented bound of 1000 undelivered deltas; Components merged into Responsibility Separation; rejected designs moved from Exclusions to Alternatives Considered; added Users and Journeys, Interfaces (the `bob serve` command, the operation catalogue's names and kinds and the feed, from the shipped code), Assumptions and Dependencies, Success Criteria (from the Purpose outcomes and the live acceptance tests) and Open Questions. Earlier rows keep their `R-n` identifiers. | Product owner request: S-002 must match the ai-team 0.18.0 format, keeping its meaning so the implementation stays valid. | None; references in code, docs and ADRs updated to the new identifiers |
| 2026-11-01 | v0.7. REQ-003: listeners open in step 8 and refuse every call but status as `unavailable` until ready. REQ-012 and new AC-012.5: a lead conversation's origin is built from the caller; only job sources state their own. REQ-021: the configuration file also holds sections later specs add. REQ-022: a settings write keeps sections it doesn't change. Assumptions: S-003 exists. | S-003 architecture consistency review (findings 2, 3, 6, 7, 13; re-run finding B); product owner decision 2026-11-01: the origin is built in the service from the caller. The current code takes the origin from the input and may drop unknown sections; a task investigates the deviations. | Investigation task to be created in the S-003 breakdown |
| 2026-11-02 | v0.8. Definitions, Database: the job store's `intern_` tables. Design Principles: "Durability belongs to the runtime" has two bounded exceptions, the second being ordered job writes and the four startup repair rules (S-004 REQ-018); "One owner per database" allows the import step under the single-owner lock (S-004 REQ-017). Exclusions: only the job store's tables migrate, and export and import copy the whole database without converting it. REQ-002 and AC-002.2: step 4 reads the job schema version first and creates or migrates the job store; step 7 applies the job repair rules before resuming work. REQ-007: a failed job store write is handled as a storage error. REQ-008: a job operation cut off between its job write and its pi-durable change is completed by S-004 REQ-018. REQ-012 and Interfaces: `jobs.startLead` leaves the catalogue and the `jobs.*` operations join it; creating a job records the origin, with the details a team member's way in observes; only a conversation parked for reports holds a submitted message (AC-012.3), and a lead parked for its Blocked job continues on the submit. AC-012.5: callers create jobs with `jobs.create`, and a call naming no way in is refused. REQ-013: the actor carries the observed way-in details; a job is the create example. REQ-014 and the feed in Interfaces: S-004's job deltas, published after their job store commit, in the same sequence. AC-016.1: observed caller details are recorded only. Assumptions: S-004. | S-004 architecture consistency review; product owner decisions 2026-11-02. Driving ADR: ADR-001, amended 2026-11-02 for the job store. | None yet; the code changes (startup steps 4 and 7, the catalogue, the held-message rule, the job deltas) come in the S-004 breakdown |
| 2026-11-02 | v0.9. REQ-012 and AC-012.5: a team member's or an agent's `jobs.create` call that names an origin of any kind is refused `invalid_input`, as S-004 Interfaces states. | Gate 2 review of the S-004 task plan. | T-117 |
| 2026-11-03 | v0.10. The front desk (S-001 v0.8). REQ-012, Interfaces and new AC-012.6: the read operation `desk.get` returns the front desk's conversation id and seat, and `conversations.list` marks the front desk; a job the front desk creates records a request with the way in of the input it answers and the front desk in its origin details. REQ-002: step 6 also ensures the front desk. | Product owner decisions of the front desk brainstorm, 2026-11-03. S-002 owns the catalogue. | None yet; the front desk comes in the breakdown of this amendment |
| 2026-11-03 | v0.11. REQ-012: a conversation of a Done job is closed (S-001 v0.9 REQ-026); the list and get give it status `closed`, every read works on it, and submit, abort, reset, compact and seat on it are refused `conflict`. Architecture consistency review (findings F2, F4 and F8), same version: REQ-012, the refusals apply from the job's complete or cancel and include `submissions.withdraw`; new AC-012.7, verified by the service test of S-001 AC-026.2. | Product owner decision of 2026-11-03, during the S-005 dev-loop (T-166). S-002 owns the catalogue and its error outcomes. Architecture consistency review of the amendment, 2026-11-03. | T-166 (blocked on it); T-186 to T-196 (Gate 2 passed 2026-11-03; the amendment merged into `dev-pi-durable-s005` before the preflight, by the product owner's approval of the in-flight amendment) |
| 2026-11-05 | Same version, format only; no requirement changed. Restructured to the ai-team 0.19.0 spec layout: `## Architecture` is gone and `## Alternatives Considered` is a top-level section holding solution alternatives only. The design principles are dropped: each is a requirement, its rationale or an implementation constraint already recorded elsewhere. The device-model alternative stays, because it is a different interface for the same need. The other three alternatives were implementation approaches: they, the system diagram, the responsibility table and the durability principle moved to `docs/development/architecture.md`, and ADR-001 records the reasoning. Configuration Requirements and Implementation Order no longer use the table's component names "state layout", "harness host" and "model runtime". | ai-team 0.20.0 upgrade; specs say what, the architecture documents and ADRs say how | T-185 |
| 2026-11-05 | v0.12. No behaviour changes (CR-001): technology and implementation words leave the requirement text, and each REQ keeps its guarantee. Changed: AC-001.1, AC-001.2, REQ-002 (the same eight steps and numbers), AC-002.1, AC-002.2, AC-003.1, REQ-005, AC-005.1, AC-005.3, REQ-007, AC-007.1, REQ-008, REQ-009 (constants unchanged), REQ-010, AC-010.3, REQ-013, AC-016.1, REQ-017, REQ-019, AC-019.1, REQ-020, with the copies in Definitions, Users, Exclusions, Workflow and Implementation Order. Moved statements live in ADR-001 decisions 1, 2, 3, 4 and 5 and `docs/development/architecture.md`. AC-016.1 points to ADR-001 decision 2. No identifier added or retired. | CR-001, approved by the product owner. | T-202 (inspects AC-016.1); spec text otherwise |
| 2026-11-05 | v0.13. No behaviour changes. Workflow and REQ-002 step 7: the daemon restores admission, applies the job repair rules, resumes unfinished work, then submits the input those rules owe (S-004 v0.12 REQ-018). REQ-008: a job operation cut off part way is completed by S-004 REQ-018 at the next start, before any listener answers a call other than `daemon.status`, in place of "before work resumes". | spec-truth reconciliation: the text was stale against the built behaviour, and the Architect found no behaviour change (D1). | None; spec text only |
| 2026-11-05 | spec-truth reconciliation — PASS | Work in 8e1eaa08..HEAD confirmed against v0.13; step 7, Workflow and REQ-008 corrected for input submitted after the resume, before listeners open; earlier task logs not read | none |
| 2026-11-06 | v0.14. No behaviour changes. REQ-013: the gloss of `busy` reads "a reject-if-busy submit, or a resource in use for now". No identifier added or retired. | S-006 second architecture consistency review, finding F3, product owner decision of 2026-11-06: `jobs.export` (S-004 REQ-016) and the export route (S-003 REQ-016) refuse `busy` for a resource in use, which the old gloss didn't cover. Approved with S-006 at Gate 1. | None; spec text only |
| 2026-11-07 | spec-truth reconciliation — PASS | v0.14 confirmed for the feed shape, the busy gloss and B-023's log line; spec read in part | none |
| 2026-11-07 | v0.15. Triggers leave the job sources (Purpose, Definitions, Users, Exclusions, REQ-012, AC-012.5). REQ-021: the configuration file holds S-007's schedule entries. Interfaces and REQ-012: the `schedules.*` operations. Interfaces and REQ-014: the schedule fire skipped delta. REQ-002, Workflow, AC-002.2 and Configuration: the startup model check covers roles, and an entry's model is checked at a fire. REQ-022: unregistering a workspace an entry names is refused. REQ-012: a run on demand states its origin. | Product owner ruling in the S-007 brainstorm: no job starts on an event; agents create jobs. Decisions confirmed section by section. | S-007's tasks |
| 2026-11-13 | v0.16. Skills and instructions (S-008). REQ-006: the data directory also holds the internal folder of instruction files and shipped skills. REQ-021 and Configuration Requirements, Configuration file: the file holds the shipped roles' changed settings other than their instructions, and S-008's `[skills]` section; instructions are files, and the older `instructions` key and skill paths are read as S-008 REQ-011 states. REQ-002, AC-002.1, AC-002.2 and Workflow: step 1 checks the `[skills]` table, its search paths and the older keys; step 3, after single ownership, seeds and upgrades the internal folder and converts the older keys; the step numbers stay. Interfaces and REQ-012: the catalogue adds `skills.list`, `skills.enable`, `skills.disable`, `skills.paths.list`, `skills.paths.add`, `skills.paths.remove`, `skills.restore`, `instructions.list`, `instructions.restore`, `files.read` and `files.write`; `roles.list` returns instructions with a version token and default skills as names; `conversations.get` and `conversations.list` return the enabled set. Interfaces, the feed, REQ-014 and AC-014.2: the instance snapshot carries each enabled set, and the new deltas `skills_changed` and `files_changed`. REQ-022 and AC-022.3: a role's tools, default skills, model, thinking level and workspace still apply only to agents seated afterwards, while an instructions edit reaches running agents from their next model request, and a role's instruction file is guarded by its version token. Assumptions name S-008. No identifier added or retired. The feed: a seat change is followed by a `skills_changed` delta with the new defaults. | Product owner decisions of the S-008 brainstorm, 2026-11-13; S-008 architecture consistency review, findings B1, B3 to B5, C1 and C2. S-002 owns the catalogue, the feed and startup. | S-008's tasks |
| 2026-11-15 | spec-truth reconciliation — PASS | v0.16 confirmed: startup steps 1 and 3, the eleven S-008 operations, enabled sets in reads and the snapshot, skills_changed and files_changed (T-331 to T-335, T-355 to T-364) | none |
| 2026-11-18 | v0.17. Email (S-009). REQ-018 and AC-018.1: credentials are used in place, except that the instance keeps the mail passwords and client secrets a team member gives it, and the OAuth tokens it obtains, in its owner-only secrets store, never in the database or anywhere else; AC-018.1 allows credential strings in that store only. REQ-006: the instance directories hold the secrets store, in an owner-only directory, with owner-only files. REQ-021 and Configuration Requirements, Configuration file: the file holds S-009's `[mail]` and `[[mail_account]]` sections, and no mail secret. REQ-012: the email origin holds the message ID, the sender and the account name, which Email observes. REQ-002 and Workflow: step 8 removes the mail secrets of accounts the file no longer holds, then starts the listeners, the scheduler and mail intake; the step numbers stay. Interfaces and REQ-012: the catalogue adds `mail.accounts.list`, `mail.accounts.get`, `mail.accounts.create`, `mail.accounts.change`, `mail.accounts.remove`, `mail.accounts.signin`, `mail.accounts.test`, `mail.notices.get` and `mail.notices.set`. Interfaces, the feed, and REQ-014: the instance feed adds the `mail_account_status` delta. Interfaces, `daemon.status`, and REQ-012: the status operation reports each mail account's status. No identifier added or retired. Revised 2026-11-19 on the same branch: the store is the instance's secrets store for every account it connects to, not for mail only; mail accounts are its only users today (product owner decision). | Cross-spec amendment carried by S-009 Email; approved by the product owner at Gate 1 with S-009, 2026-11-18 | S-009's tasks |
| 2026-11-22 | v0.18. Exclusions, Installation: release form and supervisor registration belong to S-010, in place of the bootstrap plan. Wording only; no identifier added or retired. | S-010 architecture consistency review, finding L5, 2026-11-22. | None |
| 2026-11-24 | v0.19. The daemon starts and stays reachable without a pi login (CR-002). REQ-002 steps 5 and 6: a role that nothing names a model for has no model, which doesn't fail step 5, and step 6 ensures the front desk also when its seat has no model; a configured model that can't be resolved still fails step 5. AC-002.2: a role with no model at all is not among the failures. New AC-002.3: with no pi login the daemon reaches ready and both listeners answer. REQ-003 and new AC-003.3: while pi agent's settings name no default model, `daemon.status` reports that no model is available and how to sign in to pi, and stops reporting it, without a restart, once they name one. Interfaces (the `daemon.status` row; Consumed, the pi agent folder), Users and Journeys (journey 1), Workflow, Configuration Requirements (pi agent folder, Missing) and Open Questions (two questions for CR-002's Feature Architecture; REQ-010 and REQ-011 change only if it holds waiting input at admission). No identifier retired. | CR-002, approved by the product owner on 2026-11-24. | CR-002's tasks |
| 2026-11-24 | v0.19, same version, revised on the planning branch after the Architect's consistency review (corrections C2, C3, C11, C13, C15) and CR-002's settled details of the same day. REQ-003 and AC-003.3: the status says there is no default model, with how to sign in to pi, which includes choosing a default model with `/model`; it stops within 30 seconds of a default model appearing, and reports it again within 30 seconds of one disappearing. Interfaces (the `daemon.status` row; Consumed), journey 1 and Configuration Requirements (pi agent folder, Missing) follow. Workflow: the no-model branch no longer says where input is held. Implementation Order: new phase 6, and the "Delivered" sentence names phases 1 to 5. No identifier added or retired. | Architect's consistency review of 2026-11-24; product owner, CR-002 settled details, 2026-11-24. | CR-002's tasks |
| 2026-11-24 | v0.19, same version, revised on the planning branch with CR-002's Feature Architecture (ADR-014; Spec findings SF2, SF4, SF5, SF6). Interfaces: `conversations.list`, `conversations.get` and `desk.get` show a seat's model as `null` when it has none. REQ-012: a submit to a conversation with no model is accepted, its input placed in the transcript and its submission settled `unanswered` with reason `no_model`, answered once a model is available; the conversation lists briefly as running. REQ-002 step 7 and Workflow: before resuming unfinished work the daemon marks the waits a crash left unwritten and takes up the folder's default model; after it, it starts the waiting conversations whose seat now has a model. Open Questions: both CR-002 questions resolved, and the sentence that REQ-010 and REQ-011 would change is gone. No identifier added or retired. | CR-002 Feature Architecture, ADR-014 and the ADR-001 decision 4 amendment, 2026-11-24. | CR-002's tasks |
| 2026-11-27 | v0.20. Interfaces, the operation catalogue: the read operations `jobs.counts` and `jobs.changes.list` of S-004 v0.20 (S-004 REQ-024) join the job rows. REQ-012 already takes every `jobs.*` operation of S-004. No identifier added, changed or retired. | Cross-spec amendment carried by CR-003, approved by the product owner on 2026-11-27; the Architect's consistency review of CR-003. S-002 owns the catalogue. | CR-003's tasks |
| 2026-12-01 | v0.21. Interfaces, the operation catalogue: the read operation that returns the kept copy of one file of a job's answer, which the network listener's answer file route calls (S-004 v0.21 REQ-025; S-003 v0.10 REQ-017), joins the job rows; Feature Architecture names it (Open Questions). REQ-012 takes the `jobs.*` operations of S-004; a name outside `jobs.*` would need REQ-012 to name it as well. No identifier added, changed or retired. | Cross-spec amendment carried by CR-004, approved by the product owner on 2026-12-01; the Architect's consistency review (correction C21): a listener reaches the daemon's state only through the catalogue (ADR-001 decision 2). S-002 owns the catalogue. | CR-004's tasks |
| 2026-12-01 | v0.21, same version, revised on the planning branch with CR-004's Feature Architecture (ADR-016). Interfaces, the operation catalogue: the answer file read is `jobs.answer.read`, a read whose result is a stream, like `feed.subscribe`, served only at S-003's answer file route; it is a `jobs.*` operation, so REQ-012 takes it unchanged. Open Questions: resolved. No identifier added, changed or retired. | CR-004 Feature Architecture, ADR-016, Spec finding 2, 2026-12-01. | CR-004's tasks |
| 2026-12-03 | v0.22. Interfaces, REQ-003, AC-003.3 and Configuration Requirements: a default model that appears or disappears is noticed at the daemon's next reading of the pi agent folder (S-001 REQ-027), in place of "within 30 seconds". REQ-005, AC-005.2, AC-005.3 and AC-007.1: the criteria name the stop bound, a value the daemon is started with, in place of 10 seconds; AC-005.3 is verified on a shorter bound by the order of events. No behaviour changes. | Product owner, 2026-12-03, after the test review of 2026-12-02: a requirement that names a duration says whether it is a period the product keeps, an order of events or a speed budget, so that no test measures or waits out wall-clock time. | The test rewrite on `chore/testable-timing-requirements` |
| 2026-12-04 | spec-truth reconciliation — PASS | S-002 v0.22 checked after CR-004's reconciliation against ed00f06d, 00b87523 and d6c9d10e: the stop bound is 10 s by default and only a test shortens it, and overrunning it logs an error and exits 1 (REQ-005, AC-005.3 on a shorter bound by the order of events); the outbox's wait at stop follows it; no drift | none |
| 2026-12-10 | v0.23. Two read additions for S-006's Status page and Usage report (CR-006). The change-request's approved statement: "`daemon.status` gains `defaultModel`: the default model's `provider/id` and thinking level, or `null` when pi agent names none"; "New read operation `usage.list {limit}`: the `limit` conversations that cost most, each with its usage, and `count`, the number of conversations with any usage. `limit` is a positive integer, 20 when not given. Conversations are ordered by cost, highest first; equal costs by total tokens, highest first, then by conversation id"; another value of `limit` is refused as invalid input. REQ-003 changed and new AC-003.4: the status operation gives the default model, or `null`. REQ-012 changed and new AC-012.8: the read operation that lists the conversations that cost most, its input rule and its order. Interfaces (the `daemon.status` row and a new `usage.list` row) and Implementation Order (phase 7) follow. No existing operation, caller or answer field changes; no identifier retired. | CR-006, approved by the product owner on 2026-12-10 (the Architect's findings F1 and F2), with the Architect's pass of the same day. | CR-006's tasks |
| 2026-12-13 | v0.24. One owner for the job lifecycle (CR-008). Interfaces, "Exposed: the service operation catalogue", the `instructions.restore` row changed: "Restore the common prompt, the job-lifecycle instructions or a shipped role's instructions (S-008 REQ-003)". No identifier added, changed or retired. | CR-008, approved by the product owner on 2026-12-13: "`instructions.restore` takes `job-lifecycle` beside `common` and the shipped role names, and restores both shipped files of `instructions/job-lifecycle/`." | CR-008's tasks |
| 2026-12-13 | v0.25. Signing in to model providers through The Intern (CR-010). Added: REQ-023 "Signing in to a model provider" with AC-023.1 to AC-023.8; AC-018.2; Interfaces, "Exposed: the model sign-in operations", and catalogue rows for `models.providers.list`, `models.signin.start`, `models.signin.wait`, `models.signin.answer`, `models.signin.cancel`, `models.signout` and `models.default.set`. Changed: REQ-018 (the folder in use; an external folder written only by token refreshes; the own folder written only through The Intern; a model credential stays in the own folder) and AC-018.1 (an external folder, the writes refused); REQ-021 and AC-021.2 (`PI_CODING_AGENT_DIR`, or `<state dir>/pi-agent/` when unset or empty; own or external); REQ-006 (the state directory holds the own folder `pi-agent`, owner-only); REQ-003 and AC-003.3 (the status names The Intern's sign-in, or says an external folder is managed with pi, and says whether the folder is the own one); REQ-012 (a Models bullet; the sign-in wait of at most 5 minutes); the `daemon.status` row; Interfaces, Consumed; Definitions; journeys 1 and 7; Configuration Requirements, pi agent folder; Assumptions; Success Criteria 1; Implementation Order phase 8. No identifier retired. | CR-010, approved by the product owner on 2026-12-13: "we should sign in through the intern. We give the option to use an existing pi installation credentials, but the-intern shall not explain how to login there." and "the-intern does not modify the existing pi folder. It shall keep its own pi folder if it needs to. … The authentication of pi is kept internally but giving the option for the user to use an existing pi folder external to the-intern." No migration code for an existing instance: "don't write anything in the code to migrate a previous version instance. … We only notify what the user shall expect to be broken in the release." | CR-010's tasks |
| 2026-12-14 | v0.26. REQ-023 states what a sign-in does when the provider makes no model available: it asks neither the default-model prompt nor the thinking-level prompt, leaves `settings.json` as it was, and ends `signed_in`. Added AC-023.9 "A provider with no model available". No identifier changed or retired; no behaviour changes. | CR-010; spec-truth reconciliation (completion mode), 2026-12-14: REQ-023 said the sign-in asks for the default model "from the models the provider makes available" and not what happens when there is none. The built sign-in (`src/models/signin.ts`, `chooseDefault`) asks no prompt and ends `signed_in`; the spec is brought in line with it. | T-706 (unit test of AC-023.9) |
| 2026-12-18 | v0.27. Reminders (S-011). REQ-012 changed: the catalogue gains `reminders.list`, `reminders.get` and `reminders.cancel`. REQ-014 changed: the instance feed gains the `reminder_changed` delta. REQ-002 changed: step 8 also starts the sending of reminders. Interfaces follow. No identifier added or retired. | Cross-spec amendment carried by S-011 Reminders, approved with it at Gate 1 on 2026-12-18 by the main session as the product owner's delegate. The product owner asked for reminders on 2026-12-18 and agreed the summary the same day. | S-011's tasks |
| 2026-12-18 | v0.28. Per-account email triage instructions and a configurable triage (CR-013). Changed: REQ-012 (a monitored account's triage is a job source that states its own origin details, the account and the sender; AC-012.5 unchanged). Definitions (Caller: Email's intake also starts a monitored account's triage job as a job source) and Interfaces, the service operation catalogue (the `mail.accounts.list`, `mail.accounts.get` row also returns the triage settings, the skip count and the instructions; new row `mail.accounts.folders`, read) follow. Unchanged, checked: REQ-014 and the feed in Interfaces name `mail_account_status` without its fields, which S-009's feed table gives. No identifier added or retired. | CR-013, approved by the product owner on 2026-12-18: "A monitored account's triage job is started by the team's standing request: switching triage on. Letter `E`; the origin names the account and the sender; it records no team member." | None: the product owner decided on 2026-12-18 that CR-013 is built from the amended specs, with no task files |
| 2026-12-19 | spec-truth reconciliation — PASS | Reminders work (T-708 to T-710) agrees with REQ-002, REQ-012 and REQ-014. | none |
| 2026-12-29 | spec-truth reconciliation — PASS | CR-013 (built outside the tracker, reviewed and fixed in T-719) agrees with REQ-012 (a monitored account's triage is a job source whose origin `mail_triage` names the account and the sender and no team member), Definitions (Caller) and the catalogue rows `mail.accounts.list`, `mail.accounts.get` and `mail.accounts.folders`; the range adds no other service operation; no drift | none |
| 2026-12-30 | v0.28, same version, revised on `main` for release 0.27.0; v0.29 is CR-014's on `dev-pi-durable`. REQ-008 changed: a run whose same model request is cut off by four crashes in a row ends as `interrupted` in place of resuming again. No identifier added, changed or retired. | pi-durable 1.12.0 counts a crash during a model request as a failed attempt under its retry policy, and offers no setting to turn that off. Accepted by the product owner on 2026-12-30. | none |
| 2026-12-30 | v0.29. A pi agent error turns the status red, and the jobs it blocked rerun when it clears (CR-014). Added: REQ-024 "Pi agent errors" with AC-024.1 to AC-024.7 (recording, the affected jobs and conversations, the check and clearing), AC-002.4 (an unknown model at startup), AC-003.5 (a pi agent error in the status), AC-022.4 (an unknown model in a change), the catalogue row `models.check`, `modelErrors` in the `daemon.status` row, and Implementation Order phase 9. Changed: Definitions, journeys 1 and 8, Workflow, REQ-002 steps 5 and 7, AC-002.2 (an unsupported thinking level in place of an unresolvable model), REQ-003, REQ-012, REQ-022, Configuration Requirements (pi agent folder) and Success Criterion 1. Retired: none. | CR-014, approved by the product owner on 2026-12-30: "There is one error for each model, kept across restarts. The daemon status reports each with the model, the message (control sequences removed, credentials redacted), since when, the affected jobs and conversations, and what to do." and "No timer runs the check, and a successful request elsewhere does not clear an error". | tasks of CR-014 |
| 2026-12-30 | v0.30. REQ-024: a request of a conversation that fails while a check runs keeps the error. States what was built; no identifier added or retired. | Spec-truth reconciliation of CR-014; T-723. | none |
| 2026-12-30 | v0.31. Assumptions and Dependencies: pi's sign-in is confirmed in pi-coding-agent 1.12.0. States facts about the pinned versions; no required behaviour changes. No identifier added, changed or retired. | T-727: release 0.27.0 (pi 1.12.0, Node 26) merged; the Architect checked each statement against the installed versions. | none |

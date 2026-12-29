---
id: ADR-017
title: Components reach the core through one component API and own their tables
status: accepted
created: '2026-12-06'
---

# ADR-017: Components reach the core through one component API and own their tables

## Context

The product owner plans more capabilities as components beside Email (S-009) and Schedules (S-007): a document
registry for Team knowledge (S-000), calendar and reminders, and later more mail and calendar providers. Each must be
addable without editing the core. Today the core names its components: `src/jobs/job_store.ts` imports the mail store
and creates the four `intern_mail_*` tables in the one job schema chain (`JOB_SCHEMA_VERSION`); `src/service/` holds
`mail_operations.ts` and `schedule_operations.ts`; owed mail joins a job write through the mail policy Email
registers with `setMailPolicy`, which also refuses a block without a mail text, writes the `not_sent` entry and gives
`jobs.get` a job's email details; and Email's own writes run through `JobStore.writeMail`. Components in turn import
core internals (`createJob`, `steerConversation`,
`readConversationMeta`, `JobStore`), receive the whole `ServiceContext`, and build tools on pi-durable's
`defineExtension` and `defineTool`, whose API changes between releases (ADR-001). The product owner asked on
2026-12-06 for the simplest structure that keeps components decoupled.

## Decision

The core (daemon, host, jobs, front desk, agents and roles, accounts, config, catalogue and listeners) offers one
component API, `src/core/api/`, and a component reaches the core only through it. Components stay in the one daemon
process and the one database file of ADR-001.

1. **One shape for every component.** A component is a `ComponentDefinition`: its name, configuration sections,
   tables and migrations, tools, catalogue operations, and the hooks of today's `DaemonComponent`, each at its
   S-002 REQ-002 startup step (`prepareFiles`, `checkModels`, `ensureWorkspaces`, `repair`, `afterResume`, `start`,
   `stop`). Its hooks receive one `CoreApi` object: jobs (create a job, find its lead conversation, add history, run
   in a job transaction, hook into a job status change and into a job's read), conversations (steer, read metadata),
   accounts, configuration and the logger. `CoreApi` grows only when a component needs something it lacks: Email's
   move adds a way for a component to publish its status to `daemon.status` and its changes to the instance feed,
   which the core publishes for Email today (S-002 Interfaces).
2. **Owed mail through a job hook.** Jobs offers a status-change hook that is asked before the job write, writes
   inside its transaction, and is called back after its commit. Email registers there what its mail policy does
   today, in place of `setMailPolicy`: the refusal of a block or complete that needs a mail text, which fails the call
   and is no failed write (S-009 REQ-014; S-004 REQ-020), the outbox row of the mail the change owes, and the
   `not_sent` entry (S-009 REQ-015). So the core imports nothing of Email, and a status change and the email it owes
   still commit together (S-004 REQ-018). Email adds a job's email details to `jobs.get` through the read hook (S-004
   Interfaces), and runs its own writes in a job transaction in place of `writeMail`. The hook doesn't widen ADR-001
   decision 4: a component that pairs a new write with a job change amends that decision first, as owed mail did.

   **A hook may hold a change** (amended 2026-12-13 for CR-011; until the product owner approves CR-011, a hook only
   refuses or adds work, as above). Asked about a lead's block or complete, or a team member's `jobs.complete`, a hook
   may return a hold: a line for the team. The core then writes the job Blocked with the hold, in the one transaction
   with the hook's work. A held block keeps the reason before the line, and a held complete keeps the answer, the
   justification and its author to complete with later; a held complete has the block's guard. A component also
   holds a Blocked job inside its own job transaction, keeping its reason, and the core asks a turn-end hook before
   S-004 REQ-008's rule, so a component can hold an In progress job at its lead's next turn end. The hold records
   what the job does once released, `then`: `complete`, `block` or `resume`, the shape S-004 shows. While a job is
   held, the core refuses every input to its lead `conflict`, refuses `jobs.resume` unless it names `mailAccount`
   (`conflict`) and, unless `then` is `resume`, with a `text` (`invalid_input`). A resume that names it asks the
   hooks, which check it and write their release in the resume's transaction; the core then sets the job's mail
   account, and completes the job, blocks it again with the reason it had before the hold, or resumes it, as `then`
   says. The core stores and shows the hold and names no component.
   **A hook on a model error** (amended 2026-12-29 for CR-014; until the product owner approves CR-014, there is none).
   `CoreApi` gains `modelErrors.onStarted`. The core calls it in the transaction that adds a model's error row
   (ADR-019 decision 8), with a `JobTransaction` and the error, and calls back after the commit. Email owes its
   notice mail there. The hook can't refuse the write. Email is its only user, so it goes if CR-014 is approved
   without the email.
3. **Each component owns its tables.** A component's tables are named `intern_<component>_*`, and its migrations and
   schema version are its own, kept in one row per component of a new table `intern_component_schema`.
   `intern_schema` keeps the core's version. Startup reads every component's version with the core's at step 4,
   before pi-durable opens the file, and the import step reads them too. Where the specs and earlier ADRs speak of
   the job store and its job schema version (S-002 REQ-002 step 4; S-004 REQ-001, REQ-017; S-010, Unreadable
   database; ADR-001 decision 1; ADR-013 decision 6), they mean, for a release, the core's tables and the tables of
   the components it has, with these versions together. So a core or component version newer than the release's
   stops startup with the file unchanged, is refused by the import step, and is an unreadable database. The tables and
   version row of a component the release doesn't have are no part of its job schema and are left untouched: they are
   neither refused nor migrated, so a release that drops a component still opens its own older files. A table moves
   out of the core only with a core migration that raises `intern_schema`'s version, as Email's move and Schedules'
   move do. A release that still reads the table as the core's then refuses the file, instead of leaving the new
   component's version unchecked and reading a table whose shape that component may change. The migration that
   adds `intern_component_schema` is a core migration that raises `intern_schema`'s version, so a release from before
   this decision, which reads only that version, refuses every file written after it. Email's existing tables move to
   Email's own migrations: its first migration records the tables an older file already holds, without creating them
   again. The columns of `intern_jobs` that S-004's job fields and `jobs.list` filters read (`mail_account`,
   `request_mark`, `schedule_entry`) stay the core's, because S-004 defines them as part of the job record.
   `intern_schedule_skips` stays a core table, written through `src/jobs/schedule_history.ts`, until Schedules moves
   onto the component API; that move renames it `intern_schedules_skips` in Schedules' own migrations.
4. **The intern's own tool type.** A component defines its agent tools as `InternTool` values (name, description,
   TypeBox parameters, replay, execute). `src/host/` adapts them to pi-durable, so components import no pi-durable
   module and a pi-durable upgrade changes only the host.
5. **Components meet only at the wiring.** A component that needs another one receives that one's interface as an
   option in `src/cli/serve.ts`, as mail receives `agents` and `jobs` today. For example, a calendar component
   receives a `notify` function that Email provides. No component imports another's files, and there is no registry.
6. **Providers stay inside the component.** An interface for outside services, such as a `MailProvider` (IMAP and
   SMTP, the Gmail API, Microsoft Graph) or a `CalendarProvider`, belongs to its component and is invisible to the
   core. Sign-in and secrets come from the accounts layer of ADR-010, which becomes part of the core so every
   component can use it.
7. **The rule is checked.** A check on imports, run with the unit tests, fails the quality checks when a component
   imports anything of the core but `src/core/api/`, or another component's files. It is a test, not a Biome rule,
   because Biome's import rule can't let through the command line's type-only imports of components (ADR-005).

## Consequences

- A new component is a folder, one `ComponentDefinition` and one line in `serve.ts`; the core needs no edit unless
  `CoreApi` lacks something. A component that keeps facts it recovers from at startup, or pairs a write with a job
  change, still amends ADR-001 decision 4 first.
- The front desk stays core: jobs arrive through it, and the host and roles depend on it.
- `src/core/api/` is internal. It changes in the same commit as its users and promises no compatibility, since S-000
  excludes code extensions and add-ons: The Intern is adapted through instructions, skills and knowledge sources only
  (Project exclusions).
- Owning tables per component changes what a database file holds. Startup and the import step, and with them the
  upgrade, switch-back and rollback of S-010 and ADR-013, read every component's version (decision 3). A release
  refuses a file with a newer core or component version, as it refuses a newer job schema today, and leaves the
  tables of a component it doesn't have alone.
- Email's move to its own migrations is the riskiest step and needs an upgrade test on a copy of a current file.
- ADR-010 decision 1's sentence that the accounts layer is part of S-000's Email component until another spec uses it
  no longer holds. Accepting this decision amended it in the same commit: the layer is part of the core.

**Provisional:** confirm or supersede at the MVP exit.

## Alternatives Considered

- **Separate services, one process per component:** rejected because ADR-001's exactly-once guarantees rest on one
  process and one SQLite file, and one service per component multiplies installs, upgrades and rollbacks (S-010) for
  one machine.
- **A capability registry that components look up by name:** rejected as more machinery than needed; passing an
  interface at the wiring is checked by the compiler and is already the pattern.
- **A narrowed `CoreApi` per component, from a declared list of needs:** rejected for now; the import rule already
  keeps components out of the core, and one object is simpler.
- **One package per component in npm workspaces:** deferred; the import rule gives the same boundary without the build
  and publishing setup.
- **A versioned, stable plugin API:** rejected because no component is built outside the repository.

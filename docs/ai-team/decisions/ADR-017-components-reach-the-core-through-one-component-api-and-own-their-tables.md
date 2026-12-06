---
id: ADR-017
title: Components reach the core through one component API and own their tables
status: proposed
created: '2026-12-06'
---

# ADR-017: Components reach the core through one component API and own their tables

## Context

The product owner plans more capabilities as components beside Email (S-009) and Schedules (S-007): a document
registry for Team knowledge (S-000), calendar and reminders, and later more mail and calendar providers. Each must be
addable without editing the core. Today the core names its components: `src/jobs/job_store.ts` imports the mail store
and creates the four `intern_mail_*` tables in the one job schema chain (`JOB_SCHEMA_VERSION`); `src/service/` holds
`mail_operations.ts` and `schedule_operations.ts`; owed mail joins a job write through `setMailPolicy` and
`JobStore.writeMail`. Components in turn import core internals (`createJob`, `steerConversation`,
`readConversationMeta`, `JobStore`), receive the whole `ServiceContext`, and build tools on pi-durable's
`defineExtension` and `defineTool`, whose API changes between releases (ADR-001). The product owner asked on
2026-12-06 for the simplest structure that keeps components decoupled.

## Decision

The core (daemon, host, jobs, front desk, agents and roles, accounts, config, catalogue and listeners) offers one
component API, `src/core/api/`, and a component reaches the core only through it. Components stay in the one daemon
process and the one database file of ADR-001.

1. **One shape for every component.** A component is a `ComponentDefinition`: its name, configuration sections,
   tables and migrations, tools, catalogue operations, and the startup hooks of today's `DaemonComponent` (`repair`,
   `start`, `stop`). Its hooks receive one `CoreApi` object: jobs (create a job, find its lead conversation, add
   history, run in a job transaction, hook into a job status change), conversations (steer, read metadata),
   accounts, configuration and the logger. `CoreApi` grows only when a component needs something it lacks.
2. **Owed mail through a job hook.** Jobs offers a status-change hook that runs inside the job write's transaction and
   a callback after its commit. Email registers its outbox write there, in place of `setMailPolicy` and `writeMail`,
   so the core imports nothing of Email and a status change and the email it owes still commit together (S-004
   REQ-018).
3. **Each component owns its tables.** A component's tables are named `intern_<component>_*`, and its migrations and
   schema version are its own, kept in one row per component of a new table `intern_component_schema`.
   `intern_schema` keeps the core's version. As for the job schema today (ADR-001 decision 1), a version newer than
   the release's stops startup with the file unchanged. Email's existing tables move to Email's own migrations: its
   first migration records the tables an older file already holds, without creating them again.
4. **The intern's own tool type.** A component defines its agent tools as `InternTool` values (name, description,
   TypeBox parameters, replay, execute). `src/host/` adapts them to pi-durable, so components import no pi-durable
   module and a pi-durable upgrade changes only the host.
5. **Components meet only at the wiring.** A component that needs another one receives that one's interface as an
   option in `src/cli/serve.ts`, as mail receives `agents` and `jobs` today. For example, reminders receives a
   `notify` function that Email provides. No component imports another's files, and there is no registry.
6. **Providers stay inside the component.** An interface for outside services, such as a `MailProvider` (IMAP and
   SMTP, the Gmail API, Microsoft Graph) or a `CalendarProvider`, belongs to its component and is invisible to the
   core. Sign-in and secrets come from the accounts layer of ADR-010, which becomes part of the core so every
   component can use it.
7. **The rule is checked.** A lint rule on imports fails the quality checks when a component imports anything of the
   core but `src/core/api/`, or another component's files.

## Consequences

- A new component is a folder, one `ComponentDefinition` and one line in `serve.ts`; the core needs no edit unless
  `CoreApi` lacks something.
- The front desk stays core: jobs arrive through it, and the host and roles depend on it.
- `src/core/api/` is internal. It changes in the same commit as its users and promises no compatibility, since S-000
  excludes add-ons from outside (Project exclusions).
- Owning tables per component changes what a database file holds. The upgrade, switch-back and rollback of S-010 and
  ADR-013 must read every component's version, and an older release refuses a file with a component version or a
  component table it doesn't know, as it refuses a newer job schema today.
- Email's move to its own migrations is the riskiest step and needs an upgrade test on a copy of a current file.
- ADR-010's sentence that the accounts layer is part of the Email component no longer holds.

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

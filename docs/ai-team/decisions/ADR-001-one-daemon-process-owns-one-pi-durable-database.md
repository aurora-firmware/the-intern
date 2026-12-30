---
id: ADR-001
title: One daemon process owns one pi-durable database
status: accepted
created: '2026-10-30'
---

# ADR-001: One daemon process owns one pi-durable database

## Context

The Intern runs many jobs unattended, and an interrupted job must pick up where it stopped (S-000). pi-durable gives
checkpointed tasks, resume, exactly-once admission by request id and durable queued input, with firm limits: one
process owns a storage and nothing locks across processes, a storage error closes the harness, nothing caps active
runs, and its API and schema change between releases (`docs/research/pi-durable-knowledge.md`, sections 1.4 and 5.5).

Some facts belong to the-intern and have no place in pi-durable: messages held for a parked conversation, the reports a
conversation still awaits, creation keys and similar marks (S-001 REQ-017, REQ-019, REQ-020). The job record lives in
the-intern's own SQL tables in the same file, by the product owner's choice of 2026-11-02 (S-004 REQ-001). pi-durable
runs each commit in its own transaction, so a job write and the pi-durable change it goes with are two commits, and a
crash can fall between them. Email (S-009) takes in and sends mail on an outside server, which no commit can include,
and must take in each email exactly once and send each at most once (S-009 REQ-021, REQ-022).

## Decision

The Intern is one daemon process that owns one SQLite file per instance, holding pi-durable's tables and the job
store. pi-durable sits behind a narrow host, and durability comes from pi-durable, apart from the five bounded
exceptions in decision 4.

1. **One process, one database per instance.** The file lives in the state directory, and nothing but the daemon reads
   or writes it, apart from the import step and S-010's upgrade, switch-back and rollback, which copy, set aside and
   restore it only while no daemon runs and while they hold the owner lock (S-010 REQ-006 to REQ-009). A lock file in the state directory records the owner: a second daemon is
   refused before it opens the file, and a stale lock is taken over (S-002 REQ-001). A second instance, with its own
   state directory, is the only wall between sets of conversations.
   - The job store keeps its tables, prefixed `intern_`, and its own schema version in that file, and never touches
     pi-durable's tables. The host reads the job schema version before pi-durable opens the file, and a newer one stops
     startup with the file unchanged.
   - The file has one connection, shared by pi-durable and the job store, so their transactions queue in call order.
     Neither runs inside the other's transaction. The job store reaches the connection through the host's interface and
     imports no pi package.
   - `jobs.export` copies the whole file with SQLite's online backup while work goes on, and is the only way to copy
     it while a daemon runs (S-004 REQ-016). With the daemon stopped, S-010's pre-upgrade copy produces the same
     one-file format under the owner lock, so the import step reads it. The import step runs while the daemon is stopped, under the owner lock, places a copy only
     where no database, `-wal` or `-shm` file exists, and refuses a copy with a newer job or pi-durable schema (S-004
     REQ-017). Neither converts the file, and the first start on a copy repairs it as after a crash.
2. **pi-durable sits behind a narrow host.** Only the harness host module (`src/host/`) and the-intern's own pi-durable
   extensions import pi-durable, and no other extension is loaded. Every other component uses the host's interface.
   - Listener and client library code imports neither the host nor `pi-durable`, `pi-ai`, `chord` or
     `pi-coding-agent`. Listeners reach the daemon's state only through the catalogue, the feed and the lifecycle
     hooks. They import the daemon and feed modules only as types, and may load only the path layout,
     `src/daemon/state_layout.ts`. Daemon components use `pi-ai`, `chord` and `pi-coding-agent` where they need them.
   - The export route `GET /export` (S-003 REQ-016) adds no operation: it calls `jobs.export` through the catalogue into
     a folder of its own under the state directory's `exports` folder, sends the file and removes the folder. Its
     removal of leftovers at start touches no state the daemon resumes from, so it is no recovery under decision 4.
     `docs/development/architecture.md`, The export route, gives its refusals and clean-up.
   - The service layer knows no transport, so every operation can be called in-process (S-002 REQ-016).
3. **Worker threads are logical capacity slots.** One event loop runs every agent run, and one active run holds one
   worker thread. Their number, 32, is built in and changes only with a release (S-002 REQ-009). Work beyond it waits
   in a stored arrival order (S-002 REQ-010). CPU-heavy work runs in child processes.
4. **Durability belongs to the runtime.** Resume, exactly-once admission, queued input and checkpoints come from
   pi-durable. The daemon writes no retry loop, intake table or recovery of its own, except the five bounded
   exceptions below. The host sets `settings.restartLimit` to `Infinity`, so no count of restarts ends a task; a finite
   limit needs S-002 amended first. A crash during a model request still counts as a failed attempt under pi-durable's
   retry policy, so with pi agent's default of 3 retries four in a row on the same request end the run as
   `interrupted`; pi agent's retry settings change the number, and with retries off the first crash ends it (S-002
   REQ-008; amended 2026-12-30 for pi-durable 1.12.0, accepted by the product owner). It also sets
   `settings.afterFailedRun` to `"continue"`: input queued during a run that fails, such as one that ends at a failed
   automatic compaction, is taken by the next run, as a follow-up is (S-001 Definitions, REQ-020), instead of waiting
   for another input under pi-durable's default `"keep"`. `"withdraw"` would drop that input unanswered.

   **First bounded exception: the-intern's own facts about a conversation, and redelivery from them.**
   - The facts are held messages (`held`), awaiting links (`awaiting`), the parked state (`parked`), the abort mark
     (`aborted`), the stop mark (`stopped`), the closed mark (`closed`), the enabled set (`enabledSkills`) and the
     waiting fact (`waitingForModel`, ADR-014) in the conversation's `intern.conversation` document, and creation keys
     in `intern.invocations` and `intern.idempotency`, the front desk's fixed key included. Each is written in the
     commit of the change it describes.
   - The abort mark records that an invoker is owed an "aborted" report. Only a lone abort of an awaited invoked
     conversation sets it, never a cascade or a job abort (S-001 REQ-019).
   - The stop mark holds the ID of the lead's newest transcript entry when a team member's abort, never a cascade,
     stops the lead of an In progress job that runs, has input queued, is parked or awaits a report. Nothing clears it.
     It is live until an input entry (`pi.user`, the steer record or an ADR-004 kind) follows that entry, and a live
     mark decides the turn-end rule first (S-004 REQ-008).
   - The closed mark records that the conversation's job is Done. The job's abort sets it on every conversation of the
     job, and nothing clears it. That commit also empties the conversation's pi-durable inbox, settling each item
     `unanswered`. Every operation and tool that would change a closed conversation refuses it, input included (S-001
     REQ-026, S-008 REQ-006), and no redelivery path submits input to one.
   - The enabled set holds the skills the agent has enabled. Every seat write resets it to the role's defaults in the
     same commit (S-008 REQ-006). One upgrade write at startup step 7 gives the documents written before S-008 their
     set, once; it is a conversion, not a recovery.
   - An abort's own commit, just before pi-durable's abort, sets its marks and withdraws the conversation's held
     messages, awaiting links and a park that waits for reports (S-001 REQ-008). A park that waits for an answer stays
     until the job's abort closes the lead.
   - Per job, one in-process serial section orders the job abort's closed-mark commits with every input admission,
     control operation and conversation creation of that job. It holds no input, so it orders and doesn't queue. The
     front desk has no job and takes no section: input from every way in shares its one transcript in the order
     pi-durable admits it, and the daemon adds no lock of its own (S-001 REQ-021).
   - The only recovery is redelivery of input the facts show as undelivered: held messages when the conversation
     continues, and the report or "aborted" report of each awaited conversation, at start and when a run ends or the
     mark's commit is published. Each redelivered input carries a request id fixed by the fact: the held message's own,
     `report:<invokedId>:<entryId>`, or `report:<invokedId>:aborted` when there is no last answer. A creation key turns
     a repeated creation into the conversation already created.
   - A fact is cleared only after its input is admitted, or by an abort's commit. A crash between an abort's commit and
     pi-durable's abort leaves the abort undone and safe to repeat; repair rule 4 finishes a job's abort.
   - A close that fails with the harness still open doesn't stop the job's aborts, and isn't retried: rule 4 sets the
     missing marks at the next start (S-004 REQ-007).
   - The waiting fact records that a conversation with no model has work that waits: its input, already placed in
     the transcript by a run that ended `no_model`, a handoff's continuation, or a compaction. It is written with the
     no-model notice after such a run, and cleared by the release commit, an abort's commit or the closed-mark commit.
     The release is the one path that starts a run with no new input: once the seat has a model, it admits
     pi-durable's `continue` submission, whose run continues from the transcript (ADR-014 decision 4). At startup step 7
     the daemon sets a fact a crash left unwritten, then releases after `host.resume()` (ADR-014 decision 7). The same
     step writes a missing notice for a run that ended on an unknown model. That notice is display-only and sends
     nothing again. The 10-second read of the pi agent folder (ADR-014 decision 6) is no recovery timer: it holds no
     input and retries nothing.
   - Nothing else: no retry, no timer, no list that holds input for a conversation that can take it, and no repair of
     pi-durable's state beyond the closed-mark commit's inbox removal (ADR-003) and the abort of a closed conversation's
     compaction. A new kind of fact or a new redelivery path amends this decision first.

   **Second bounded exception: ordered job writes, and four repair rules.**
   - The job write commits first and its pi-durable change after: a job before its lead starts, a block before the lead
     parks, a complete or cancel before the conversations close. Input to a Blocked lead goes the other way: it reaches
     the lead first, and the job resumes after it (S-004 REQ-006).
   - At startup step 7 the daemon applies exactly the four repair rules of S-004 REQ-018 and no other job recovery:
     1. A job whose start is missing or cut short gets it completed, with `lead:<jobId>` as its first input's request
        id.
     2. A Blocked job whose lead isn't parked gets it parked.
     3. A job that isn't Done whose lead holds input it hasn't taken since the job blocked, or has taken input since
        then, is set In progress and the lead continues. The block records the lead's newest entry id
        (`blockedAfterEntry`), and an input entry after it, as the stop mark defines it, shows input taken.
     4. A Done job with a conversation that isn't closed, or still runs, compacts or holds queued input, gets it closed
        and aborted.
   - The rules make no call that turns scheduling on, so they run before `host.resume()`. The inputs they owe are
     submitted after it, still within step 7. Each repair is written to the job's history and is safe to repeat.
   - After the rules, the daemon checks S-004 REQ-008's turn-end rule for each In progress job with an idle lead, and
     its model error part for each To do job with an idle lead (ADR-019 decision 3). It is the same rule applied to
     saved state, not a fifth rule. A reminder's request id is `reminder:<jobId>:<n>`, so a repeated check submits it
     once.
   - Nothing else: no rule that rebuilds job fields from conversation state, no retry of a failed job write, and no
     timer that checks jobs. The scheduler (S-007) is a job source, not such a timer. A fifth rule, another startup
     check, or a new pairing of a job write with a pi-durable change that the four rules don't repair amends this
     decision first.

   **Third bounded exception: Email's own facts, and taking in and sending from them** (S-009 REQ-021, REQ-022; S-004
   REQ-018).
   - The facts are rows of the job store's `intern_mail_` tables: the intake record (each owned account's starting
     point, the highest UID it has taken in, and each saved email with the job or input it became, ADR-011), the job
     threads (each `Message-ID` with its job) and the outbox (each email The Intern sends, with its state: `owed`,
     `sending`, `sent`, `held_back`, `refused`, `account_removed` or `may_not_have_gone_out`).
   - Intake takes an owned inbox's emails one at a time, in UID order, from the account's starting point. Each is saved,
     then becomes a job created with the idempotency key `mail:<savedId>` in the `mail.intake` key space, or a follow-up
     to its job's lead with the request id `mail:<savedId>` (ADR-004 decision 3). The record of what it became and the
     advance of the highest UID are one transaction after that. A crash in between leaves the email on the server
     above the highest UID, so the next check takes it again, and the saved row, the key and the request id make it land
     once. A repeat follows the route recorded with the saved email; a follow-up whose lead closed in between becomes a
     new job related to the old one (S-009 REQ-009).
   - Owed mail is a new pairing of a job write: the block or complete that owes a blocked question or result reply
     writes its outbox row in the same job store transaction. It pairs with no pi-durable change, so the four repair
     rules don't touch it.
   - Held mail (amended 2026-12-13 for CR-011; until the product owner approves CR-011, removing an account turns its
     `owed` rows `account_removed` as the recovery bullet says, and nothing is held). Two more facts: the outbox state
     `held`, and the removed-account record of each job that came by an account's mail and wasn't Done when the
     account was removed. The removal writes the records, and turns that account's `owed` rows of those jobs `held`,
     in its one transaction after the file write; other jobs' rows of the account turn `account_removed` as before. A
     lead's block or complete, or a team member's `jobs.complete`, that would send through the removed account, or
     of a job that already holds mail, writes its row `held`, with the job's hold (ADR-017 decision 2), in the job
     store transaction of the change. The release turns the job's `held` rows `owed` from the account a team member
     names, in the transaction of the job's change, so the sender takes them as any owed row and a crash between the
     release and the send leaves an owed row. The hold is a job field, written in the job write it belongs to. It
     pairs with the block's park, which repair rule 2 already repairs, and, for a team member's held `jobs.complete`
     of a running lead, with the abort of the lead's run after the commit, as a complete pairs with its aborts. A
     crash before that abort leaves a held job whose lead has an unfinished run; the startup repair aborts the
     unfinished run of a held job's lead before work resumes, as rule 4 does for a Done job (S-004 REQ-018 as CR-011
     amends it), since no input and no run reaches a held lead.
   - Sender lists and monitored triage (amended 2026-12-18 for CR-013; until the product owner approves CR-013,
     intake takes owned inboxes only, as above). Intake also takes the inbox of a monitored account whose triage is
     on, with the same intake record and the same idempotency keys. Turning its triage off removes its intake row, in
     the transaction after the file write; at startup step 7 the intake row of every monitored account whose triage
     is off is removed, as the row of an account the file no longer holds is. Turning triage on again therefore starts
     afresh (S-009 REQ-006). One more fact, the skip record: per account, the number of emails skipped because the
     account's blocked list names their sender, and the time of the last one. Such an email is read but never saved
     or written out. One transaction adds it to the skip record and advances the highest UID past it, so a crash
     before that transaction takes it again and a crash after it never does: each skipped email counts once. Removing
     an account, or the step 7 removal, drops its skip record with its intake row.
   - Sending is an effect sandwich. The row turns `sending` with its `Message-ID` fixed and joins the job thread, the
     server is called, then the row turns `sent` in the transaction that writes the job's `sent` history entry. The
     send tool writes its row as `sending`, keyed by its tool call, before it calls the server. A failure the server
     reports for now, before it takes the message, puts the row back to `owed`, to go out once the account is ready
     again. A permanent refusal turns the row `refused` with its history entry, and owes one refused-mail notice in the
     same transaction unless the row went to the notice address; a `refused` row is never sent again.
   - The only recovery: at startup step 7, before `host.resume()`, each row left `sending` turns
     `may_not_have_gone_out` with its history entry and is never sent again; after it, each `owed` row is sent once its
     account is ready, and each sent row whose Sent folder copy is missing gets it, unless that folder already holds
     its `Message-ID`. At the same step the intake rows of accounts the configuration file no longer holds are
     removed, and their `owed` rows turn `account_removed` with their history entries, so an account added again
     under the name never sends them. Removing an account makes the same change in the transaction after its file
     write; this step finishes one a crash cut short. With CR-011 approved, this step writes the removed-account
     records, `held` rows and holds of Held mail instead, for an account the file no longer holds, before
     `host.resume()` (S-004 REQ-018 as CR-011 amends it).
   - Retries: an account whose server can't be reached or refuses it is tried again after its check interval and then
     at doubling pauses of at most 30 minutes (S-009 REQ-005, ADR-010 decision 4), and its owed mail waits for it.
     These retry a connection to an outside server. They hold no input for a conversation and never retry a failed job
     store write.
   - Nothing else: no timer that checks jobs, and no job field rebuilt from mail facts. A new mail fact, another
     recovery path or another pairing amends this decision first.

   **Fourth bounded exception: Reminders' own facts, and sending from them** (amended 2026-12-18 for S-011; until the
   product owner approves S-011, there are three exceptions and this one doesn't apply; S-011 REQ-007, REQ-009,
   REQ-019).
   - The facts are the rows of Reminders' own table: each reminder with its text, date, recipient, origin, state, the
     due time it owes, and its last outcome. A reminder belongs to no job, so no row pairs with a job write or with a
     pi-durable change, and no repair rule touches one.
   - A due time is owed by the reminder's own row: it waits and its due time has passed. Every minute, and when a mail
     account turns ready, Reminders looks for owed due times and asks Email to send each. The look is a timer over
     stored dates, as the scheduler is; it holds no input and retries no failed job store write.
   - Email sends it by the third exception's effect sandwich, with a row that names no job and is keyed by the reminder
     and its due time. The row is written only when sending begins, already `sending` with its `Message-ID`, and turns
     `sent`, `refused` or `may_not_have_gone_out`. A key that has a row is never sent again: the call returns its
     outcome. A failure the server reports before it takes the message removes the row, so nothing but the next look
     sends it, and a cancel or a change in between holds. A refusal owes its notice in the same transaction, also with
     no job.
   - Email's outcome and the reminder's row are two transactions. A crash between them leaves the due time owed and its
     key settled, so Reminders' first pass at step 8, before any listener opens, records that outcome and sends
     nothing. The same pass marks as late each due time that passed while the daemon was down and has no outcome. A
     row left `sending` turns `may_not_have_gone_out` at step 7, as every row of the third exception does. Reminders
     has no other repair.
   - One more upgrade write, a conversion and no recovery: at startup step 7, each open conversation gets the tools its
     place offers in the running version and its stored seat lacks. It changes nothing else of the seat.
   - Nothing else: a reminder starts no job, submits no input and changes no job. Another fact, another sender or
     another timer amends this decision first.

   **Fifth bounded exception: model errors, and resuming the jobs they blocked** (amended 2026-12-29 for CR-014,
   approved 2026-12-30; ADR-019).
   - The facts are one row per model with an error, and the `model_error` mark of a job blocked for one. The block
     writes both in its one job store transaction. It pairs with the lead's park, which repair rule 2 repairs. The
     transaction that adds a row also writes the outbox row of the email it owes (ADR-019 decision 8). That outbox row
     names no job, so it has no history entry, and the third exception's sending and recovery apply to it.
   - The only recovery resumes each Blocked job that has the mark, isn't held, and whose lead's seat names a model that
     has no row. It runs after a row is removed, after a seat change, after a mail hold is released, after a block for a
     model error and at startup step 7 after `host.resume()`. The note reaches the lead first with the request id
     `rerun:<jobId>:<n>`, and the job resumes after it, so repair rule 3 covers a crash in between. The id differs from
     the one of `jobs.resume`, so a team member's text sent in between is not taken as a repeat of the note.
   - Nothing else: no timer checks a model or a job, and no failed request is sent again.
5. **A storage error ends the process.** When a storage error closes the harness, the daemon logs it, stops taking
   calls and exits non-zero within the 10-second stop bound, and the supervisor restarts it (S-002 REQ-004, REQ-007).
   An error from the daemon's own `commit()` or `mintId()`, and a failed job store write (S-004 REQ-020), are storage
   errors too. The daemon never reopens the database itself. It learns that the harness failed from
   `harness.closed`; `onReport` reports are diagnostics it logs, not the exit trigger.

## Consequences

- One database with one writer is the single source of truth, and one file copy backs up or moves an instance.
- A crash is a resume. The daemon's own recovery is the redelivery, the four repair rules, the turn-end check and
  Email's intake and outbox, and each is code that only a crash exercises, so each needs a kill test (S-001 REQ-017,
  S-004 AC-018.1, AC-008.4, S-009 AC-021.1, AC-022.1, AC-022.2).
- Reminders' sending needs kill tests too (S-011 AC-019.1, AC-019.2).
- An email whose sending a crash cut short is never sent again, so its recipient may not get it; the job's history says
  so.
- A pi upgrade touches only the host module and the-intern's extensions.
- One process runs every job: a runaway run or crashing extension pauses all of them until the restart, and blocking
  code delays every run.
- With the crash-loop guard off, a task that crashes the daemon on every resume keeps it in a restart loop.
- Without a supervisor, a storage error leaves The Intern stopped. Installation registers it (S-000).
- A slow job store transaction delays every commit queued behind it.
- No database is converted between versions; an upgrade takes a copy in the export format first, and goes back by
  setting the newer database aside and importing that copy (S-004 REQ-016, REQ-017; S-010 REQ-006 to REQ-009). Storage only grows.

## Alternatives Considered

- **One database per conversation or job:** rejected because it spreads a job over several stores and leaves no place
  for the daemon's own state.
- **Several processes or threads for agent runs:** rejected because pi-durable allows one owner per storage, and runs
  mostly wait on models and child processes.
- **Reopen the database or retry inside the daemon:** rejected because it duplicates pi-durable and the supervisor
  with recovery code that is hard to test.
- **pi-durable imported wherever it is needed:** rejected because every importing file would change with an upgrade.
- **A configurable worker-thread count:** rejected because a higher count runs untested (S-002 REQ-009).
- **Held messages and reports in pi-durable alone:** rejected because input to a parked conversation starts a run, and
  a live event can be lost to a crash (S-001 REQ-010, REQ-017).
- **The job record in pi-durable documents:** rejected by the product owner on 2026-11-02, because its format has no
  compatibility promise and can't be indexed or read with standard SQLite tools.
- **A second file, or a second connection, for the job store:** rejected because two files can't be copied
  consistently, and two connections contend for SQLite's write lock instead of queueing.

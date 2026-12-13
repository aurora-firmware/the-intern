---
id: ADR-016
title: A job's answer keeps its files in the database and front desk notices are rebuilt from the jobs
status: accepted
created: '2026-12-01'
---

# ADR-016: A job's answer keeps its files in the database and front desk notices are rebuilt from the jobs

## Context

CR-004 gives every job its lead completes an answer (S-004 REQ-025). The lead may attach files, and the daemon keeps a
copy of each in the job record in the same change as the completion. The copy is downloaded through a new route on the
network listener (S-003 REQ-017), attached to an email job's result reply (S-009 REQ-015), and carried by export and
import (S-004 REQ-016, REQ-017). No size limit is set on an attached file (product owner, 2026-12-01). The Front desk
page and `bob chat` show a notice when a job the front desk created is Done or Blocked, rebuild the notices after a
reload or at start, and show the ones they missed after a reconnect (S-006 REQ-008, REQ-014; S-005 REQ-009, REQ-010,
REQ-015). S-002, S-003 and S-004 leave the read operation's name, the route's path and a `jobs.list` filter to Feature
Architecture.

Three constraints shape the design. A job store transaction holds the one connection, so a long one stalls every
commit, pi-durable's included (ADR-001). A SQLite value holds at most 1,000,000,000 bytes, and a failed job store write
ends the daemon (ADR-001 decision 5). Pages run outside a secure context (ADR-007 decision 8).

## Decision

1. **Kept files live in the database, in chunks.** Schema version 8 adds `intern_jobs.answer_text`, an
   `intern_answer_files` row per file (its id, job, position from 1, original path and size) and
   `intern_answer_chunks`, the file's bytes in rows of at most 1 MiB, keyed by file and sequence. A job has an answer
   when `answer_text` is set; its files are its rows with a position, in position order. Export and import carry them
   with the database, as ADR-011 does for saved mail.
2. **The complete tool stages, then the completion links.** Before the completion, the complete tool resolves each
   path (a relative one against the lead's workspace), refuses with the path named unless it is a readable regular
   file, and copies it into a staged row (no position) one chunk per job store transaction, so no transaction holds
   more than one chunk. The size is the bytes it read. The completion's one transaction then sets `answer_text`, gives
   the staged rows their positions, writes Done and owes the result reply, so the answer and its files appear in the
   same change as the resolution (S-004 REQ-007). A refused or failed completion removes its staged rows. A staged row
   left by a crash is removed when the jobs component starts, before the repair rules. Nothing reads or resumes from a
   staged row, and a repeated tool call stages again, so the removal is no recovery under ADR-001 decision 4, like the
   export folder's leftovers (ADR-001 decision 2).
3. **One read operation streams a kept file.** `jobs.answer.read` (read, phase `ready`) takes `job`, a job reference as
   `jobs.get` takes it, and `file`, the file's position from 1. It returns the file's name (the last part of its
   original path), its size and its content as an async iterable that reads one chunk at a time. An unknown job, a job
   without an answer and a position its answer doesn't hold are refused `not_found`. Its result is a stream, so the
   operation route refuses it `invalid_input`, naming the route, as it refuses `feed.subscribe`.
4. **The route is `GET /jobs/<job>/answer/<n>`, on the network listener only.** `<job>` is the URL-encoded job
   reference and `<n>` the position. The route calls `jobs.answer.read` through the catalogue and pipes the chunks to
   the response with back-pressure. It writes no temporary copy, so it takes no slot and checks no free space; any
   number of downloads run at once. The local socket has no such route and answers `404` (S-003 REQ-017). At stop, the
   network listener ends each running answer download, closing its connection short of its `Content-Length`, and then
   stops.
5. **The result reply attaches the kept copies at send time.** The completion writes the reply's row with the answer's
   text as `mail_text`, as today. The outbox composes the message when the row first turns `sending`, reading the kept
   copies of the job's answer as attachments under their names. A message whose bytes would not fit one database value
   is not stored: the outbox writes the row `refused` with the daemon's reason as its answer, its `refused` history
   entry and the refused-mail notice, as for a server's permanent refusal, so the owed row can't end the daemon at every
   start.
6. **The notices come from the jobs, through one shared model.** `jobs.list` gains a `frontDesk` filter: `true` keeps
   the jobs whose origin names the front desk: a request, which only its create job tool writes, and a scheduled run
   its run tool started, whose on-demand origin names it (amended 2026-12-13 for CR-012; until the product owner
   approves CR-012, the filter keeps the requests only and leaves out a scheduled run the front desk started, as
   before). A pure module, `src/client/desk_notices.ts`, builds the notices for the Front desk page and
   `bob chat` from `jobs.list` and `jobs.get`: a Blocked notice per `status` history entry to `blocked`, with the
   `blockedReason` entry of the same write, and a Done notice at the `status` entry to `done`, with the resolution and
   the answer. A notice's time is its history entry's `at`, and its key is the job's number, the kind and that time.
   - **Watching.** The model tracks the front desk's jobs that aren't Done, from `jobs.list` with `frontDesk` and each
     status but Done, and from each `job_created` delta whose job's origin names the front desk. Each job tracked at
     start has its `updatedAt` then as its baseline. A `job_status_changed` or `job_done` delta of a tracked job leads
     to `jobs.get`, and only its notices after the baseline show, so a block from before the shown history never
     shows live (amended 2026-12-01, at Gate 2).
   - **Rebuilding.** A shown history has a lower bound, the `at` of its oldest entry that has one, or no bound once the
     transcript's start is shown. The model reads `jobs.get` for each front desk job whose `updatedAt` isn't before the
     bound, since a block and a completion both set `updatedAt`, and shows the notices at or after the bound.
   - **Catching up.** At start the model also takes the newest front desk job as known. After a new instance snapshot,
     it reads `jobs.list` with `frontDesk` newest first until it meets a job it already knows, and `jobs.get` for every
     job it tracks or newly found. It shows each notice after the job's baseline whose key it hasn't shown, once; a
     newly found job has no baseline.
   - **Without a terminal.** `bob chat` rebuilds nothing, and shows the notices the watching and the catching up give
     on standard error.
7. **A notice goes before the first later timed entry.** Among the entries shown, a notice goes just before the first
   entry whose `at` is later than the notice's time, and after the last entry when none is. An entry without `at`
   (ADR-015) keeps its place in the transcript, and the rule never compares a notice with it. Notices with the same
   place go in time order.
8. **Copy path uses the selection.** Copy path puts the original path in a hidden read-only text area, selects it and
   calls `document.execCommand("copy")` inside the click. When the call returns false or throws, the page shows the
   path selected in a read-only field with the keyboard shortcut to copy it. No secure-context API is used (ADR-007
   decision 8).

## Consequences

- The database grows by the size of every attached file and keeps it with the job, so export, import and the
  pre-upgrade copy (ADR-013) carry the files with no extra step.
- A large file takes many small commits to stage, and other commits interleave with them, so agent runs don't stall
  while it is read.
- ADR-006 decision 4's table gains a fifth address, `/ui/client/desk_notices.ts`, so the page and `bob chat` share one
  notice model. ADR-006 is amended in place.
- A notice needs a `jobs.get` of its job, so the notices cost one read per job event of the front desk's jobs, and a
  rebuild one read per front desk job touched since the history's bound.
- Measured on 2026-12-01 against the browser tests' `intern.test` origin, outside a secure context:
  `document.execCommand("copy")` returned true in Chrome and Firefox, and a keyboard paste into a field gave back the
  path. S-006 AC-003.2's clipboard check pastes that way. Edge shares Chrome's engine. The call is deprecated, which a
  browser upgrade may change; the read-only field is the fallback.

## Alternatives Considered

- **Kept files as files under the state directory, like ADR-011's written-out copies:** export and import would then
  need a second copy step, and a crash between the file and the job write needs a recovery of its own.
- **One BLOB per file, written in the completion's transaction:** a file over the database's value limit can't be kept,
  and a large file holds the one connection for the whole copy.
- **A temporary copy for the route, as `GET /export` makes:** it needs a slot, a free-space check and leftover removal,
  and the kept copy is already a consistent, immutable record that can be streamed.
- **A notice written into the front desk's transcript:** S-005 REQ-009 and S-006 REQ-008 rule it out.
- **Rebuilding from `jobs.changes.list`:** it covers every job and carries neither the origin nor the Blocked reason, so
  each change would still need `jobs.get` to learn whether the job is the front desk's.
- **The Clipboard API:** it needs a secure context, which the pages don't have.

---
id: ADR-019
title: 'A pi agent error is kept per model, and the jobs it blocked rerun once their lead''s model has none'
status: accepted
created: '2026-12-29'
---

# ADR-019: A pi agent error is kept per model, and the jobs it blocked rerun once their lead's model has none

## Context

CR-014 asks that a model request that fails for good is never silent: the team sees a red light, the jobs it blocked
say why, and they run again once the error clears. The product owner approved it, with the email, on 2026-12-30.

pi-durable ends a run in one of two ways when its model can't answer (read in 1.4.0, rechecked in 1.12.0). A request the
provider, the login or the network fails ends `model_error`, after pi-durable's own retries. A seat that names a model
pi's registry doesn't hold ends `no_model` with the text "Model ... is not available", before any request. The Intern
handles neither today: the first gets the reminder rule of S-004 REQ-008, and the second leaves the job In progress with
nothing logged.

## Decision

The daemon keeps one row per model that has an error. A job blocked for a model error runs again once no row names its
lead's current model.

1. **What counts.** Both ends above count, when the text shows that the `no_model` run named a model. One host function
   tells them apart, and it is the only code that reads the text. A compaction whose own request fails counts too, but
   it ends no turn. So does a model in use that the registry doesn't hold. A model is **in use** when it is pi agent's
   default, a role names it, or the front desk or a conversation of an open job is seated on it. No failure is
   classified by its provider's text.
2. **The row.** `intern_model_errors` is a core table: the model, whether it is `failed` or `unknown`, the message with
   control sequences removed and credentials redacted, and since when. The affected jobs and conversations are not
   stored. They are read when the status is read, from the seats, so a job whose lead was moved counts for the model
   its lead has now.
3. **The block.** At a lead's turn end, after a live stop mark and a component's hold and before S-004 REQ-008's rule, a
   run that ended with a model error blocks the job. The block and the job's `model_error` mark, a flag that names no
   model, are one transaction, which also adds the row if it is missing. A To do job, whose lead's run ended before it
   took a worker thread, is started first and then blocked. These are two writes. The startup check judges To do jobs
   for a model error too, so a crash before or between them loses nothing.
4. **Clearing.** Only two things remove a row. A team member's check removes it when one small request on the model
   succeeds, or when the model is no longer in use. A conversation's request on the model that fails while the check
   runs keeps the row, with its message, also when the check's own request succeeds. An `unknown` row also goes at a
   reading of the pi agent folder or a role change that finds the registry holds the model or the model is no longer in
   use. That reading repeats every 10 seconds and sends no request. A successful request in a conversation removes
   nothing, and no timer sends one.
5. **The rerun.** After a row is removed, after a seat change, after a mail hold is released, and at startup once the
   host has resumed, the daemon looks at each Blocked job with the mark and no hold. It resumes those whose lead's seat
   names a model that has no row, as `jobs.resume` does, with a note from the daemon. A lead whose seat has no model
   isn't on a working model, so its job stays Blocked until the seat gets one. The daemon's own seat change that gives
   it one (ADR-014 decision 9) counts as a seat change here. It also looks right after a block for a model error,
   because a team member can move the lead between the run's end and the block.
6. **The check request.** It is one `completeSimple` call on the harness's current `Models`, outside pi-durable: no
   conversation, no entry, no worker thread, no retry, and a bound of 60 seconds. Its few tokens are not in the usage
   ledger.
7. **An unknown configured model gives a seat no model.** The conversation then waits as ADR-014 describes. A role
   whose own model is unknown never falls back to pi agent's default.
8. **The email, a separate part.** The core offers a hook that runs in the transaction that adds a row. Email writes
   its outbox row there, so each error owes one email at most. Nothing in decisions 1 to 7 relies on the hook.

## Consequences

- A job never depends on which error blocked it. Moving its lead to a working model is enough to run it again.
- The red light stays on after a usage limit ends, until a team member presses the button.
- A failure that belongs to one conversation, such as a context overflow or a provider's refusal, also shows as an
  error of its model. The check then clears it, the job reruns once, and it blocks again if the cause is still there.
- A version whose pi lacks the configured model now starts, so `bob upgrade` no longer switches back for that cause.
- ADR-001 decision 4, ADR-004 decision 5, ADR-014 and ADR-017 decision 2 are amended.

**Provisional:** confirm or supersede at the MVP exit.

## Alternatives Considered

- **Clear an error when any request on the model succeeds:** rejected because two conversations on one model can
  disagree. A job whose own context the provider refuses would block, be cleared by the front desk's next answer,
  rerun, fail and block again, with an email each time and no team member involved.
- **Tie each blocked job to the error that blocked it:** rejected because a job whose lead was moved to a working model
  would wait for the old model to answer.
- **Classify provider messages into login, limit and conversation errors:** rejected because the texts are the
  providers' own and change without notice.
- **Send the check through a conversation:** rejected because it would leave entries in a transcript and need a
  worker thread.

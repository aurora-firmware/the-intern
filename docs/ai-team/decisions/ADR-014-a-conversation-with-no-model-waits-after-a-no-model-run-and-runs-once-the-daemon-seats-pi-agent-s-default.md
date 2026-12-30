---
id: ADR-014
title: A conversation with no model waits after a no_model run and runs once the daemon seats pi agent's default
status: accepted
created: '2026-11-24'
---

# ADR-014: A conversation with no model waits after a no_model run and runs once the daemon seats pi agent's default

## Context

CR-002 lets the daemon run with no pi login (S-001 REQ-003, REQ-027; S-002 REQ-002, REQ-003). A seat may then have no
model. Its input must be accepted into the transcript, refused and lost nowhere, and answered without being sent
again once pi agent's settings name a default model. The daemon must notice that within 30 seconds without writing
into the pi agent folder (S-002 REQ-018, ADR-002 decision 5). The conversation must stay idle, hold no worker thread,
and survive a stop, a kill and a restart.

pi-durable (read in 1.4.0, rechecked in 1.12.0) stores an agent with no model (`AgentState.model` is optional;
`configure` takes `model: null`). A generation whose agent has no model ends in its `prepare` phase, before the
admission hook takes a worker thread (`failNoModel` in `harness/generation.js`): the run's inputs settle `unanswered`
with reason `no_model`, and they are already placed in the transcript. pi-durable places an input in the transcript only
when it starts a run with it; an input queued in `pi.inbox` is not in the transcript. A compaction with no model fails
the same way. The Harness takes `models` as a function, called at each use, so the host can swap its model access
without reopening.

## Decision

A conversation with no model takes its input the normal way and lets pi-durable end the run with `no_model`. The
daemon then marks the conversation as waiting, and starts a run with no new input once its seat has a model. The daemon
gives every seat with no model pi agent's default by an ordinary seat write when one appears.

1. **No model in the agent.** A seat with no model is stored with `model: null`, in the seat, the `intern.conversation`
   document and the pi-durable agent. Reads show the seat's model as `null`. Every input goes through
   `Conversation.submit` as today. pi-durable places it in the transcript, starts a run, and ends that run with
   `no_model` before any model request or worker thread. A handoff or a team member's seat change to a seat with no
   model ends the conversation's run the same way, at its next model turn. Queued input that `afterFailedRun:
   "continue"` places after that ends the same way.
2. **The waiting fact.** A run that ends with `no_model` is handled in report delivery's serial run-end queue, before
   its report. S-004's turn-end check hears run ends in its own queue and skips such a run end itself. If the seat has
   a model by then that the model registry resolves, the daemon starts the continuation at once (decision 4). A seat
   that names a model the registry doesn't resolve is not "no model" (S-001 Definitions): its run stays failed as
   before, with no fact. Otherwise one host commit writes `waitingForModel` into the conversation's
   `intern.conversation` document and appends the no-model notice. When the fact is already set, the commit changes
   nothing, so the notice is written once per waiting period. The fact holds `order`, read from the transcript in the
   fact's commit: the id of the period's first waiting entry, the oldest entry the model sees after the conversation's
   newest assistant entry and newest no-model notice, or the notice's own id when there is none. That entry is a
   waiting input, which pi-durable places in the commit that accepts it into an idle conversation, or a handoff's tool
   result. pi-durable mints every id from one sequence, so `order` follows acceptance across conversations. It is not
   read from the input submissions, which a host commit can't find by conversation, nor taken from the notice alone,
   whose id follows when each run end is handled rather than when its input was accepted. It may also hold
   `compaction`, a compaction the conversation needs, with its instructions. A run end with `no_model` is not the end
   of an agent's work: it sends no report (S-001 REQ-019) and is no turn end for S-004 REQ-008, and a conversation
   with the fact set has something to wait for.
3. **Compaction waits.** A team member's compaction, or the Compact context mode of a handoff or an invocation whose
   seat has no model, creates no compaction task. It sets the fact with `compaction` (and the notice, for a new
   period). The handoff tool then reports success, and the run ends as decision 1 says. Automatic compaction only runs
   inside a run, so it never starts with no model.
4. **Release.** A conversation whose fact is set runs again once its seat has a model, through decision 5 or a team
   member's seat change or reset with a new seat. The release first runs a pending compaction with
   `Conversation.compact` and waits for it. Then one host commit reads `pi.live`. When no run is active, it
   admits pi-durable's `continue` submission, which starts a run with no new input (amended 2026-12-30 for pi-durable
   1.12.0; before, the host copied pi-durable's run start). In the same commit it clears the fact. The run continues
   from the transcript, which already holds the inputs and the handoff. When the default appears, the daemon releases
   the waiting conversations in `order`, one at a time. It starts the next once the admission lists the previous one as
   active or waiting, or its run has ended, so the worker threads go in acceptance order.
5. **Taking up pi agent's default.** When pi agent's settings come to name a default model, the daemon gives every open
   conversation whose seat has no model that model. It uses pi agent's default thinking level when the seat names none.
   A level the seat names stays, also when the model doesn't support it (clarified 2026-12-30 for CR-014): pi adjusts
   most such levels at the request, and a request the provider refuses is a pi agent error. The daemon gives the model
   with an ordinary seat write: the role and workspace stay, the seat record names the daemon as actor, and the enabled
   set resets to the role's defaults as on any seat change (S-008 REQ-006). Waiting conversations are reseated first, in
   `order`, and then released. A seat that took up the default keeps it, like any seat value (S-001 AC-003.7). When the
   default disappears, only seats resolved afterwards have no model. A run already started goes on with its seat's
   model.
6. **Noticing the pi agent folder.** Every 10 seconds the model runtime reads `settings.json` and the size and
   modification time of `auth.json` and `models.json`. Nothing is watched. When any of them changed, it opens a new pi
   `ModelRuntime` on the folder, with pi's own credential store once `auth.json` exists. The Harness's `models` function
   returns the new one for later uses, and the old one stays with the requests already streaming. It then re-reads the
   default. The daemon reads the folder only, and its state changes at most 10 seconds after the files do, within S-001
   REQ-027's 30 seconds. `daemon.status` reports `noDefaultModel` from this state.

   **The own folder** (amended 2026-12-13 for CR-010; until the product owner approves CR-010, as above). The reading
   is the same for the instance's own pi agent folder and an external one (ADR-018 decision 1), and it writes nothing
   into either. The daemon reads an external folder only. In its own folder, The Intern's sign-in, sign-out and
   default-model write change files, and each then runs this reading at once, serialized with the timer's, before it
   reports success (ADR-018 decisions 2 and 4). The own folder always has pi's credential store, which creates
   `auth.json` when a sign-in stores the first credential.
7. **Recovery.** A crash between pi-durable's `no_model` commit and the fact's commit leaves an open conversation with
   no model and work the model hasn't answered: an entry the model sees, an input or a handoff's tool result, after
   its newest assistant entry. At startup step 7, before
   `host.resume()`, the daemon sets the missing fact with its notice for each such conversation. It then runs decision
   5 for the default the folder names. After `host.resume()`, it releases every conversation with a fact whose seat
   now has a model. An abort's commit clears the fact, so the abort withdraws the waiting input from any release. The
   closed-mark commit clears it too. The input stays in the transcript, as an aborted run's input does.

   **The notice of an unknown model** (amended 2026-12-30 for CR-014). A crash can also fall between the end of a run on
   a seat that names an unknown model and its notice (decision 9). In the same step 7 repair, an open conversation whose
   seat names a model, whose newest run ended for an unknown model and which has no notice after that run gets the
   notice. It sets no fact and starts no run.

8. **The no-model notice** is the display-only entry `intern.notice` with data `{ notice: "no_default_model", text }`.
   It carries no model message, so it is not part of the model's context. It is appended in the fact's commit and stays
   in the transcript. Its data also carries `at`, the time the host wrote it (ADR-015, amended 2026-11-28).

9. **An unknown model waits too** (amended 2026-12-29 for CR-014, approved 2026-12-30). When a role's own model, or pi
   agent's default for a role with none, isn't in the model registry, a seat resolved for the role has no model, and
   decisions 1 to 4 apply.
   - Taking up (decision 5) gives a seat with no model what its role resolves to at that moment: the role's own model,
     or pi agent's default when the role names none. A role whose own model is unknown gets nothing. A seat that names
     no thinking level gets the role's own, or pi agent's default when the role names none.
   - It runs when a reading of the folder changed the registry or the default, and when a role's model changed, not
     only when a default appears. Startup step 7 runs it as before.
   - The notice names the unknown model, with `notice: "unknown_model"`, when that is why the seat has no model.
   - A seat that already names a model keeps it. If the registry doesn't hold that model, its run still ends
     `no_model`, and ADR-019 treats it as a model error: it sets no waiting fact, and it is a turn end. The run end
     appends the `unknown_model` notice, whose text says the message was not answered.

## Consequences

- Input with no model is placed and kept by pi-durable itself, so it needs no new holding list, and it survives every
  stop. Every path that submits input works unchanged, including steering, reports, the job rules, intake and the
  front desk's tools.
- A waiting input's submission is settled `unanswered` with reason `no_model`, though its answer comes later in the
  transcript. `bob chat` and the web pages read that reason as waiting, not as a failure.
- The conversation is briefly running while its run ends with `no_model`, and it holds no worker thread throughout.
- The release uses pi-durable's own run start without input, the `continue` submission, and reads `pi.live.run` only to
  see whether a run is active. Each pi-durable upgrade rechecks this, as with ADR-003. A `continue` on a context that
  ends in no user message or tool result, as after a wait for a compaction alone, ends `nothing_to_answer` and sends
  no request.
- Taking up the default is an ordinary seat change. It shows in the transcript, and it resets an enabled set that a
  team member changed while the conversation waited.
- The folder is read every 10 seconds, a small fixed cost. A default that disappears stops nothing that already has a
  model.

## Alternatives Considered

- **Hold the input in the-intern's own document until a model exists:** rejected because the input wouldn't be in the
  transcript (CR-002), and its submit would return no submission.
- **Wait inside the admission hook, with a stand-in model:** rejected because the run stays busy. Later input then
  queues in `pi.inbox`, out of the transcript, and the stand-in would be resolved before the wait ends.
- **Place input in the transcript in a host commit, with no run:** rejected because it copies pi-durable's input
  placement as well as its run start. It also leaves a handoff and a reseat mid-run uncovered, which decision 1 covers
  the same way as input.
- **A seat that follows pi agent's default on each request:** rejected because a default that disappears would fail
  runs already under way, and the seat record would never name the model a turn used (S-001 REQ-007).
- **Watch the pi agent folder:** rejected for the reason ADR-009 gives: watches miss changes on some file systems and
  differ between Linux and macOS. A watch would also miss a folder created after the daemon starts.

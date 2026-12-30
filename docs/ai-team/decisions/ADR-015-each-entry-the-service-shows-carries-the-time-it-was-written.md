---
id: ADR-015
title: Each entry the service shows carries the time it was written
status: accepted
created: '2026-11-28'
---

# ADR-015: Each entry the service shows carries the time it was written

## Context

S-006 REQ-005 and AC-005.5 (v0.11, CR-003): on the Job page and the Front desk page every activity entry shows when it
happened. The pages get entries only from `conversations.entries` and the conversation feed, both shaped by
`toHostEntry` (`src/host/harness_host.ts`) as `{ id, kind, data }`. pi-durable's `EntryRecord` has no time. Only pi
messages carry one: pi stamps each message's `timestamp` when it creates it, so `pi.user`, `pi.assistant`,
`pi.tool-result`, `pi.compaction` and a `pi.reset` with a handoff have a time in their `model` messages. The host's
data-only entries (`intern.notice`, `intern.seat`, `intern.skills`, a held `intern.steer`) and a plain `pi.reset` have
none. `toHostEntry` also drops the `model` of an `intern.` entry, so a placed steer or report loses its message's time.
`Conversation.reset()` is a write submission of `{ kind: "pi.reset", head: "self" }`, with a handoff message when given,
and pi-durable accepts write submissions of any kind. The host already writes `pi.reset` drafts itself: a reset with a
seat change (`resetWithSeat`, ADR-003) and the clean context of an agent's handoff (`queueCleanContext`).

## Decision

Every entry the service returns, in `conversations.entries` and in the conversation feed's entry deltas, carries an
optional `at`, the time it was written in milliseconds since the epoch, derived in `toHostEntry` and nowhere else.

1. **Source.** `at` is the `timestamp` of the entry's first model message when it has one; otherwise the `at` number in
   the entry's `data`; otherwise it is absent. No time is derived from neighbouring entries.
2. **The host stamps what it writes.** Every `intern.` entry the host writes, placed as input or appended as data,
   carries `at` in its `data`, from `Date.now()` at the moment the host builds the entry. The host opens its Harness
   with no `HarnessOptions.now`, so this is also the Harness clock; host code has no handle on that clock, and tests
   bound `at` with their own `Date.now()` readings (amended 2026-11-29, as T-556 to T-559 built it).
3. **Plain resets.** Every `pi.reset` the host writes with no handoff message carries `data: { at }`, stamped as in
   decision 2: the drafts the host already writes, and `conversations.reset` with no note, which submits the same write
   `Conversation.reset()` submits, `{ kind: "pi.reset", head: "self" }`, with that data added. A reset with a handoff
   message keeps that message's time.
4. **Pages.** A page shows `at` through `web/ui/model/time_text.ts`, and no time for an entry without `at`.

## Consequences

- One rule gives every kind a time, including kinds later specs add, as long as their writer follows decision 2.
- The field is additive: no spec fixes the entry's shape, and the command line's text output reads only the fields it
  knows, so it is unchanged.
- Entries stored before this decision that have no model message (notices, seat and skill changes, held steers, plain
  resets) have no recorded time and show none.
- Decision 3 copies the body of pi-durable's `reset()` (rechecked in 1.12.0), as `resetWithSeat` already copies its
  admission. A pi-durable upgrade checks that body and that a `pi.reset` with `data` still starts a new context, and a
  host test pins it.

## Alternatives Considered

- **Narrow AC-005.5 to entries that have a message time:** an approved requirement would be weakened when a design
  can meet it.
- **Derive the time from the neighbouring pi messages:** it shows a time the entry did not have.
- **A host table of entry times, written when the host observes an entry:** an extra write per entry behind a running
  turn (ADR-003), and a wrong time for entries observed only after a restart.
- **The page reads `timestamp` from `data` itself:** the page would learn each kind's storage shape, and data-only
  entries would still have no time.

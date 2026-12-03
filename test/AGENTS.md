# test/AGENTS.md

How to write a test that passes or fails for the right reason on any machine. Read it with the "Tests" section of
`docs/development/coding_guidelines.md`, which covers fake models, restart tests and hermetic runs.

## Why these rules exist

The tests run on a fast machine that isn't isolated: another project can double its load within a minute. When the
tests that failed now and then were traced (2026-11-16), only two had simply run out of time. The others had one of
these causes:

- The test assumed an order it never set up, such as runs reaching the worker-thread queue in the order of the test's
  calls (B-039, B-043, B-047).
- The test compared two measured durations (B-042).
- The wait could end without proving the outcome (B-044).
- The product had a real race that load exposed: a page showed the data of the read that finished last, not the one
  that started last (B-035, B-038, B-041, B-045).

## Rules

1. **Set up the order a test needs; don't wait for it to happen.** If A must come before B, make A happen, observe it,
   then start B. For example, wait until a run shows in `status`'s `workerThreads.waiting` before starting the next
   run (B-043, B-047).
2. **Force an interleaving to test a race.** Hold the first answer back and release it after the second, instead of
   hoping load produces that order. `holdNextRead` in `test/support/hold_read.ts` does this for a page's reads
   (B-045, B-046).
3. **Wait for a state or an event, never for a length of time.** Poll a state the product exposes, or read the feed,
   until the expected value appears. Don't sleep and then assert. Write the poll with `until(what, attempt, options)`
   from `test/support/wait.ts`, and for a browser page `pageUntil` from `test/support/page_wait.ts`. A fixed wait
   exists only as `pause(ms, why)` from the same file, where `why` says what the product doesn't expose. Lint rejects
   `setTimeout` in a test file, so a new wait starts there.
4. **Prove that nothing happens with an event, not a sleep.** Wait for something that comes after the thing that must
   not happen, such as the run's end, then assert it didn't happen. A fixed sleep passes even when the product is
   wrong.
5. **Don't compare durations.** Two measurements on a shared machine aren't comparable. Turn a timing claim into an
   outcome: S-003 AC-011.3 proves a stalled reader doesn't delay a run by showing that the run finishes while the
   reader still has read nothing. If a spec criterion can only be checked with a stopwatch, raise it instead of
   measuring it. A speed budget that a spec shows by demonstration, such as S-006 AC-018.2 and AC-019.4, is timed in
   `test/perf`, which `npm run test:perf` runs outside `npm test`. The forms a timed requirement takes, and the test
   for each, are in [timed_requirements.md](../docs/development/timed_requirements.md).
6. **Make the wait's condition prove the outcome.** The condition must fail when the product does the wrong thing.
   Check the result itself, such as the job in `jobs.list`, not a reply the fake model sends whatever the tool result
   was. Pass Playwright a function predicate, never a string: a string is always truthy, so the wait ends at once
   (B-044).
7. **Read status words as the product defines them.** `running` means a conversation is busy, not that it holds a
   worker thread; `workerThreads.inUse` and `workerThreads.waiting` say that.
8. **Keep waits permissive.** Write every wait and timeout as `scaled(ms)` from `test/support/time_scale.ts`, and pass
   it as `timeoutMs` to `until`, which doesn't scale it again; its default is `scaled(10_000)`. A wait is a safety net
   for a hang, not a measure of speed. Never scale a value sent to the product beyond what it accepts:
   `submissions.wait` takes a `timeoutMs` of at most `MAX_SUBMISSION_WAIT_MS` (300 s), so scale only waits of 30 s
   or less there, and use `MAX_SUBMISSION_WAIT_MS` itself for a longer one.
9. **Treat a test that fails now and then as a finding.** File a bug, and reproduce it by forcing the interleaving,
   not by loading the machine. Several were real product races.

## Which folder a test belongs in

Put each test in the cheapest folder where it can fail for the reason it exists:

- **`test/unit`** holds a rule: a decision, a validation, a state change, a text format or an order. Call the module
  that owns the rule with fakes: the fake model, the fake mail server, a job store on a temporary SQLite file, a
  memory `CommandIo`, a fake `bob.sock`, a clock or timer the test moves. A unit test starts no daemon and no `bob`
  child.
- **`test/service`** holds wiring: a daemon child process, a `kill -9` and restart, a socket or listener, a signal or
  a closed pipe at the process boundary, a pty, real worker threads, the feed over HTTP, or an order forced across
  components. A rule on pi-durable state (parks, inboxes, closed marks) runs on `openHarnessHost`, which is cheap.
- **`test/web`** holds what a page does in a real browser.

To decide, ask: if the daemon were swapped for the module and its fakes, would the test still fail for its reason?
If yes, it is a unit test. Then write one service test that shows the daemon wires the rule, and vary the inputs
in the unit test. S-001 AC-027.8 is the model: the unit test moves an injected timer through the reading period, and
the service tests start the daemon with a 200 ms period and wait for the outcome.

When the rule can't be reached without the daemon, name in the task the dependency that would have to be passed in,
such as a clock, a store or a client factory. Don't change behaviour to make a test fit.

Keep one service test for each criterion whose Verification line asks for a service test or names a `test/service`
file. To move that test, the spec's Verification line changes first, as it did for AC-027.8.

Never wait out a delay the fake model or a fake server adds in real time: hold the answer with a gate and release it,
as `holdSlowAnswers` with `releaseRuns()` and the fake mail server's `pause()` and `resume()` do.

## Fixtures clean up after themselves

A test gets its environment, daemon and browser from the fixtures in `test/support`, and never writes their cleanup:
no array of daemons, no `afterEach` that stops them. Each fixture registers its own undo with `deferCleanup` from
`test/support/cleanup.ts`:

- `createHermeticEnv()` removes its root, `startDaemon()` kills the daemon child, `launchBrowser(t, ...)` closes the
  browser.
- `runTestDaemon()` from `test/support/in_process_daemon.ts` is `runDaemon` that stops the daemon. Call it, not
  `runDaemon`.
- The fake model, fake mail server and OAuth provider, web proxy, `spawnBob`, `runInPty`, `watchFeed` and the rigs
  (`startMailRig`, `startScheduleRig`, `startSkillsRig` and the others) do the same.

Where the fixture is called sets how long it lasts:

- In a test or a `beforeEach` hook, it lasts until that test ends, so the service folder's parallel files don't pile
  up daemons.
- At the top of a file, in a `before` hook, or inside `keepForFile(...)`, it lasts until the file ends. Use
  `keepForFile` for a rig a test builds and later tests share.

Cleanups run last registered first, so a browser closes and a daemon stops before the directories it uses are
removed. They run after the file's `afterEach` hooks, so an `afterEach` that releases held answers runs while the
daemon still lives. A cleanup that fails fails the test.

A test may stop or kill a daemon itself, as restart and crash tests do: the cleanup that follows does nothing more. For
something a test opens that no fixture makes, such as a harness host or an HTTP server, register the undo where it is
made: `deferCleanup(() => host.close())`. The tests of a file run one at a time, which `cleanup.ts` relies on.

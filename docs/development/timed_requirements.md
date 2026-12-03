# Timed requirements

A requirement or acceptance criterion that names a duration states it in one of three forms below. Each form has its
own way to verify it. "Within N seconds" of wall-clock time is not a test criterion: a test that measures it, or waits
it out, fails on a loaded machine or passes when the product is wrong.

Write the spec this way, and write its test this way. The rules for the tests themselves are in
[test/AGENTS.md](../../test/AGENTS.md).

## The three forms

| Form | What the spec states | How it is verified |
|---|---|---|
| A period or bound the product keeps | The value, and what happens when it passes: "the daemon reads the pi agent folder every 10 seconds", "the stop bound is 10 seconds". | A test with an injected timer or a test clock: nothing happens before the value, the effect happens at it. |
| An order of events | What comes before what: "announced mail is taken in on the announcement, without waiting for the check interval". | A test that sets up the order and observes it. |
| A speed budget | A time the product aims at on a machine doing no other work: "a page shows within 2 seconds". | A demonstration: `npm run test:perf`, run before a release as [releasing.md](releasing.md) says. Never `npm test`. |

## A period or bound the product keeps

The daemon takes the value as a start value: a field of `Timings`, whose defaults are `DEFAULT_TIMINGS` in
`src/daemon/constants.ts`, or a setting such as a mail account's check interval. `bob serve` always starts with the
defaults. A test checks the value with an injected timer or a test clock, which the test moves; a unit test where the
timer can be reached from one. A service or browser test that needs the period to pass starts the daemon with a shorter
value and waits for the outcome, never for the length of time.

Examples: S-001 AC-027.8, the reading period of the pi agent folder; S-002 AC-005.3, the stop bound; S-009 AC-023.1,
the check interval under the test clock.

## An order of events

State the event that comes first and the one that must follow, or must not happen before it. The test makes the first
event happen, observes it, then checks the second. To show that something doesn't happen, the test waits for a later
event, such as the run's end, not for a length of time.

Example: S-009 AC-023.1, where announced mail is taken in with the test clock not moved.

## A speed budget

A speed budget names a time a team member notices, such as how fast a page opens. A machine shared with other work
can't hold it, so no test in `npm test` measures it. `test/perf` times it, and the release record holds the values,
as [releasing.md](releasing.md) says. The spec also names the bounds on the product's work that keep it within the
budget, such as the number of entries a page reads before it shows them, and tests those.

Examples: S-006 AC-018.2 and AC-019.4, with AC-019.1 and AC-019.2 for the bounds on a page's work.

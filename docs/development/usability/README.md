# Usability records

This folder holds the records of the web interface's usability checks (S-006 REQ-026). Each usability review run and
each team session has one record, kept under version control. The review skill, its checklist and the code that walks
the pages are described in [architecture.md](../architecture.md), "Usability review".

## Where records go

| Record | Path | Name |
|---|---|---|
| A usability review run | `docs/development/usability/reviews/<YYYY-MM-DD>-<n>.md` | The date of the run, then `n`, the run's number that day, starting at 1: `2026-12-01-1.md` |
| A team session | `docs/development/usability/sessions/<YYYY-MM-DD>.md` | The date of the session: `2026-12-03.md` |

Screenshots are not records. They stay in the git-ignored `.tmp/usability/<run>/`, one file per step named
`NN-<step>.png`, and a review's findings cite them by file name.

## What a record holds

A record lists:

- The steps walked: each journey step, in order. A review run also names the checklist it checked them against.
- Every finding.
- At the end, the product owner's closing, with its date.

Each finding has these fields:

| Field | Holds |
|---|---|
| Journey step | The step of the journey where the finding arose. |
| Checklist item | The heuristic or question it breaks, such as "Visibility of system status" or "Can I tell what needs me and what is going on". A finding from a team session names the same items. |
| Screenshot | The screenshot's file name, such as `04-job_blocked.png`. Reviews only; a session record has no such field. |
| State | One of three: `open`; `fixed`, with the ID of the task or bug that fixed it; `accepted`, kept as it is, with the reason. |

One finding, as a review record shows it:

```markdown
### F2 Blocked reason hidden behind the controls

- Journey step: 2, Answer a blocked job
- Checklist item: The job's state can be read without the controls in the way
- Screenshot: `04-job_blocked.png`
- State: fixed by T-560
```

The closing is the last section of the record:

```markdown
## Closing

Closed by the product owner on 2026-12-04.
```

## Who decides

The product owner decides when a finding is addressed and closes each record. A record without a closing is still
open. An agent writes the findings and sets a state only to `open`, or to `fixed` once the named task or bug is done;
`accepted` and the closing are the product owner's.

## What happens to a finding

| The finding | It becomes |
|---|---|
| Changes no requirement | A bug or a follow-up task, with no change-request. The finding's state names its ID. |
| Changes what information a page shows | An amendment of S-006, through the Planner. The finding stays `open` until the amended spec's task fixes it. |

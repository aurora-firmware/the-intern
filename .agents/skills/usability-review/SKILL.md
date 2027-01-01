---
name: usability-review
description: Reviews the web interface's usability in a real browser before a team session. Use before each team session and after a change to a page, to walk S-006's journeys, judge each step's screenshot against the checklist and record the findings.
---

# Usability review

S-006 REQ-026 has team members accept the web interface's usability. This review runs before each team session, so the
session starts from the findings an agent can already see. It is a development tool, not part of the product. The
design is in [architecture.md](../../../docs/development/architecture.md), "Usability review".

## Input

- A built checkout where `npm ci` has run and Chrome is available (`README.md`, Development environment).
- [checklist.md](checklist.md), beside this file.
- [usability/README.md](../../../docs/development/usability/README.md), the format of the record.

## Procedure

### Step 1: Run the runner

Run `npm run usability:review` from the repository root. It starts a daemon on the fake model with scratch data,
walks journeys 1 to 9 of S-006 in Chrome and saves one screenshot per step as `.tmp/usability/<run>/NN-<step>.png`.
It prints the run folder, then each step and its file name. It judges nothing. If it fails, stop and report the
failure; do not review a partial run.

### Step 2: Judge each step against the checklist

Read each screenshot with the Read tool. For each step, check every item of [checklist.md](checklist.md), the ten
heuristics and the two questions, with no item skipped. Judge what a team member sees, not the code. For each item a
step breaks, note the journey step, the item and the screenshot's file name.

Report what the screenshot shows. Do not guess at a state it does not show: if a step's screenshot cannot settle an
item, say so in the finding.

### Step 3: Write the record

Write the run's record as `docs/development/usability/reviews/<YYYY-MM-DD>-<n>.md`: the date of the run, then `n`,
the run's number that day, starting at 1. Follow [usability/README.md](../../../docs/development/usability/README.md) exactly:

- List the steps walked, in order, and name the checklist they were checked against.
- Write one finding for each break, with its journey step, the checklist item, the screenshot's file name and the
  state `open`.
- Leave out the closing section.

Commit the record. Say in the commit message that it is a usability review record.

## Rules

- Every finding names its screenshot's file name, such as `04-job_blocked.png`.
- Never commit screenshots. They stay in the git-ignored `.tmp/usability/`.
- Set a finding's state only to `open`. The product owner decides when a finding is addressed, sets `accepted` and
  writes the closing; an agent never does. A finding becomes `fixed` only when the task or bug that fixes it is done.
- A finding describes what is wrong and where, not the layout that would fix it. The product owner routes it: a bug
  or follow-up task if it changes no requirement, an amendment of S-006 if it changes what a page shows.

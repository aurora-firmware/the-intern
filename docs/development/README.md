# Developer documentation

This folder holds what a developer needs to start on The Intern. It holds no requirements: the specs and the accepted
decision records do. Read [S-000](../ai-team/specs/S-000-system-overview.md) first, because it is the source of truth
for scope.

## Documents in this folder

| Document | What it is for | Read it when |
|---|---|---|
| [architecture.md](architecture.md) | A high-level map of how The Intern fits together at runtime and which spec owns each part. | You are new to the code base, or you need to know which spec owns a part. |
| [tech_stack.md](tech_stack.md) | The recorded answers to the "Decisions needed" of the development infrastructure components in S-000: language, tools, checks, tests, continuous integration, release, manual. | You need to know which tool or setting is in use, or whether a question is still open. |
| [coding_guidelines.md](coding_guidelines.md) | The project-specific rules for writing code. | You write or review code. |
| [writing_style.md](writing_style.md) | How to write documents, tasks, reviews and commit messages: words, sentences, layout and the manual's tone. | You write or review any text. |
| [timed_requirements.md](timed_requirements.md) | The three forms a requirement that names a duration takes: a period or bound the product keeps, an order of events, or a speed budget, and how each is verified. | You write a requirement or a test that names a duration. |
| [release_form.md](release_form.md) | The comparison of the ways to release The Intern and the reasons for the form the product owner chose. | You want to know why a release is a bundle per platform. |
| [releasing.md](releasing.md) | How to cut a release, build a bundle locally and run the installation cycle against local bundles. | You cut a release, or you work on installation, upgrades or the installation cycle. |
| [local_runs.md](local_runs.md) | How to run your own instance, apart from a team's, and how to inspect it. | You want to run the service by hand against a real model. |
| [.agents/skills/usability-review/SKILL.md](../../.agents/skills/usability-review/SKILL.md) | The usability review skill and its checklist: a run over the web interface's journeys in a real browser, before each team session (S-006 REQ-026). | You prepare a team session or review the pages' usability. |
| [.agents/skills/customize-appearance/SKILL.md](../../.agents/skills/customize-appearance/SKILL.md) | The skill that gives the web interface a business's own colours, fonts, logo and name, by changing the theme folder `web/ui/theme/` (S-006 REQ-016). | You change the pages' appearance or adopt The Intern for another business. |
| [usability/](usability/README.md) | The records of usability review runs and team sessions, and where each goes. | You look for the findings of a review or session, or write a record. |
| [brand/](brand/) | The Aurora Firmware brand manual and the logo variants, for the style review of the web interface (S-006 AC-016.1). The web interface serves only the theme folder, `web/ui/theme/`. | You review a page against the brand. |

## Where else to look

- [docs/AGENTS.md](../AGENTS.md): the map of the `docs/` folder and who updates what.
- [S-000](../ai-team/specs/S-000-system-overview.md) and the other specs in `docs/ai-team/specs/`: the requirements.
- `docs/ai-team/decisions/`: the accepted decision records, such as
  [ADR-001](../ai-team/decisions/ADR-001-one-daemon-process-owns-one-pi-durable-database.md) and
  [ADR-002](../ai-team/decisions/ADR-002-equal-team-members-bounded-by-the-service-account.md).
- [system_overview.html](../system_overview.html): the shared vocabulary (section 4) and the spec map (section 5).
- [pi-durable-knowledge.md](../research/pi-durable-knowledge.md): what is known about pi-durable and the pi agent SDK,
  the prototype results and the API footguns.

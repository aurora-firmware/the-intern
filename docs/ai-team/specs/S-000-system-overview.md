---
id: S-000
title: System Overview
version: '0.16'
status: approved  # draft | review | approved | superseded
created: '2026-10-27'
author: planner
---

# System Overview

## Purpose

The Intern is an agent that works for a team. It runs unattended on a machine the team keeps running, takes jobs from
anyone who can reach it, and sees each one through to the end: it first defines the job properly and works out what it
needs, asks when information is missing, then does the work and checks the result before completing the job. It exists
so that a team can hand off work, from one-off objectives to recurring housekeeping, and trust it to get done without
anyone driving it step by step.

## Users

- **Team members.** Anyone who can reach one of The Intern's ways in: the command line, the web interface or any of its
  own email addresses, of which it can have any number. They hand it jobs, answer its questions, follow its work and
  stop or redirect it, and, from the command line or the web interface, configure it: its schedules, roles, skills,
  instructions and knowledge sources, and its sign-ins to model providers.
  Whoever installs it on the machine and gives it its accounts is a team member like any other. They need
  it to finish what it is given, to ask only when it lacks something, and to show what it did. Who reaches the email
  way in, and whose email can ask for work, follows from each mail account's sender lists; apart from that, all team
  members are equal and The Intern makes no difference between them.

## Pain points

1. **Assistants need driving.** Chat assistants need a person to lead every step, forget earlier work, and stop when
   the window is closed or the machine restarts. Nothing works on a job while nobody is watching.
2. **Work stalls on missing information.** Requests arrive vague or incomplete, and the gaps are found late, after
   work has gone in the wrong direction or has quietly stopped.
3. **Recurring chores need someone to start them.** Housekeeping such as checking that backups ran or that services
   are up only happens when someone remembers to do it.
4. **Outdated documentation.** Keeping the team's documents up to date is tedious and often not done.
5. **Housekeeping needs specialised knowledge.** Monitoring and maintenance tasks need knowledge that not everyone on
   the team has at hand.
6. **Handing work off takes effort.** Requests live in mail and conversations, and passing them to an assistant means
   opening a special tool and staying with it.

## Use cases

1. **Hand over an objective.** A team member gives The Intern a job, such as "find out why the nightly build got
   slower and fix it". It writes down the goal, what it needs and when the job counts as done, asks back only if the
   job is unclear, then works on it for as long as it takes, splitting it among specialist agents where that helps.
   It checks the result against its own definition of done and completes the job with the evidence. Work it notices
   along the way becomes new jobs. Removes: 1, 2.
2. **Answer a blocked job.** When a job lacks information or a decision, The Intern marks it blocked, says what it
   needs, and carries on with other jobs. The team member answers from the web interface, the command line or by
   email, and the job resumes. Removes: 2.
3. **Schedule recurring housekeeping.** A team member sets up "every night, check that the backups ran and the
   services on the network answer". It runs without anyone, reports what it found, and can also be run on demand.
   Removes: 3, 5.
4. **React to what happens.** Something happens, such as a check failing or a message arriving. An agent notices it
   during a scheduled run or while triaging mail, and creates a job for it without being asked. Removes: 3, 5.
5. **Keep documentation current.** The Intern updates the team's documents, whether in the team wiki, in repositories
   or in other folders the team points it to, as part of its jobs or on a schedule, and writes down what it learns
   about the team's systems in the wiki, where people can read and correct it. Removes: 4.
6. **Email The Intern.** A team member sends a request or an answer to one of The Intern's own addresses. Every new
   email there becomes a triage job, whose agent decides what the email is, following the account's own instructions
   and categories: a request becomes the job's work, and mail that needs no answer is recorded or set aside. A new
   email from a sender the account blocks starts nothing, and where the account lists trusted senders, only their
   email can be a request. A team member can also have a mailbox of their own triaged: its new mail is sorted and
   drafted for, and nothing is sent from it. Answers reach the jobs waiting for them. When sending is set up, The
   Intern replies in the sender's thread, writes to the people it needs, and tells the team's notice address about
   questions that have nobody to ask by email and about mail it held back. Removes: 6, 2.
7. **Watch and steer.** In the web interface a team member sees every job with its definition, status, open questions
   and evidence, follows an agent working live, and stops or redirects it. Removes: 1.
8. **Fit The Intern to the team.** A team member adds instructions, skills and specialist roles, points The Intern at
   the team's knowledge sources, and manages schedules from the web interface or the command line, without
   changing The Intern itself. Removes: 4, 5.
9. **Be reminded on a date.** A team member asks the front desk, or asks in an email, to be reminded of something on a
   date, once or again and again. An agent working on an email can also set a reminder itself, for example for the due
   date of an invoice. On the date The Intern sends the reminder by email. Removes: 3, 6.

## Solution overview

The Intern is one service that starts with a machine the team keeps running. All of its work is organised as jobs,
kept in its own job record. A job can come from a team member, from a schedule, or from The Intern
itself when it finds follow-up work. Every job goes through the same steps: define it (goal, needs, plan and
definition of done), get what is missing, act, and verify. A job that lacks something is marked blocked with its
question, and The Intern turns to other jobs until the answer arrives. Many jobs run at the same time, up to a limit on
how many agents work at once; a blocked job waits without counting against it. A job that was interrupted by a crash
or restart picks up where it stopped.

The work on a job is done by agents. An agent is made from a role: instructions, tools, skills and the model it uses.
Each job has exactly one lead agent at a time, which carries it from definition to verification. The lead can hand
the job over to an agent of another role when the work changes, and calls on agents of specialist roles, such as
documentation or housekeeping, for parts of it, which can run in parallel and report back. Team members define the
roles the team needs.

People reach The Intern through the command line, a web interface and email. None of these needs a login: whoever can
reach a way in is a team member, apart from the senders a mail account blocks, and who that is follows from where The
Intern can be reached. The web interface shows
every job, its questions and its evidence, follows agents live, and configures The Intern: schedules, roles,
skills, instructions and knowledge sources, and its sign-ins to model providers. When a job is blocked, the question
waits in the web interface and the command line, and is also sent by email when sending is set up.

A reminder is a text with a date, set from an email or in the front desk. On the date The Intern sends it by email,
without an agent. Team members see every reminder and can cancel it.

The Intern keeps the history of every job as part of its job record, in tables of its own that don't depend on the
agent runtime's stored format. The whole saved state can be exported as one copy, kept as a backup or imported on
another computer; a version opens a copy only if it can read it.

What The Intern learns about the team's systems and conventions it writes to the team's wiki, which the team runs
separately and edits in the browser alongside it; the wiki and the team's other documents are both where The Intern
learns how the team works and documentation it keeps current.

The Intern runs as one account of the machine it is installed on and acts with that account's credentials and
access, from that machine. What it can do is bounded by what that account can reach, not by approval rules for each
action. When it runs as the account of the person who installed it, whoever can reach The Intern acts with that
person's access.

## Components

### Solution

#### Intern service

- **Name:** Intern service.
- **Responsibility:** The single long-running process on the team's machine. It owns all saved state, runs many jobs at
  once up to a limit on how many agents work at once and queues the rest, resumes interrupted work after a crash or
  restart, reaches the models, signs the instance in to model providers when a team member asks, keeping those sign-ins
  in its own directories, or uses a model sign-in the team keeps outside The Intern, offers every capability as a named
  operation that the ways in share, and publishes a stream of changes that they can follow. It makes those operations
  reachable: on the machine for the command line, and over the team's network for the web interface, without checking
  who calls. It starts, stops and reads its configuration in a defined order.
- **Boundary:** It does not define what a job is or its steps (Jobs), which roles exist (Agents and roles), what the
  command line and the web interface present to people (Command line, Web interface), the mail accounts (Email), or when
  scheduled work runs (Schedules).
- **Works with:** Jobs, Agents and roles, Skills and instructions, Command line, Web interface, Email, Schedules,
  Reminders, Installation and service setup.

#### Jobs

- **Name:** Jobs.
- **Responsibility:** The job record and the life of a job: where it came from, its definition (goal, needs, plan and
  definition of done), its status, its open questions, the evidence it completed with, the answer its lead writes for
  the person who asked, with the files it attaches, and the follow-up jobs it created. It defines the steps every job
  goes through (define, get what is missing, act, verify), when a job counts as blocked and how an answer resumes it,
  keeps the history of every job (what its agents did) in the job record, and exports and imports the whole saved state,
  job record included, for backups, moving to another computer and upgrades.
- **Boundary:** It does not do the work of a job (Agents and roles) or decide when recurring jobs start (Schedules). It
  does not sync with outside ticket trackers.
- **Works with:** Intern service, Agents and roles, Schedules, Reminders, Command line, Web interface, Email.

#### Agents and roles

- **Name:** Agents and roles.
- **Responsibility:** What a role is and which roles ship; how the agent that leads a job is chosen and how it hands
  the job over to an agent of another role, keeping exactly one lead at a time; how the lead calls on
  agents of specialist roles, steers them and collects their reports; the limits on how deep and wide that goes; and
  what shows which agent is working on what. It also owns the front desk: the one standing conversation that assists
  team members, belongs to no job, turns their requests into jobs, sets up and runs schedules, sets, changes and
  cancels reminders, and sets mail settings when they ask, tells them what is being worked on, and passes their answers
  and steering on, without doing the work itself.
- **Boundary:** It does not keep the job record (Jobs), run the process or queue work (Intern service), or supply the
  content of instructions and skills or keep the skills each agent has enabled (Skills and instructions).
- **Works with:** Intern service, Jobs, Schedules, Reminders, Skills and instructions, Team knowledge, Email, Command
  line, Web interface.

#### Command line

- **Name:** Command line.
- **Responsibility:** Commands for using and running The Intern: starting the service, chatting with the front desk,
  where the answers and questions of the jobs it created and the scheduled runs it started appear, creating jobs,
  listing them and reading their history, answering blocked jobs, following and stopping work, showing and cancelling
  reminders, managing schedules, roles, skills, instructions, knowledge sources and mail accounts, and the instance's
  sign-ins to model providers, exporting and importing the job record, and the installation commands that register,
  upgrade, roll back and remove The Intern.
- **Boundary:** It holds no state and implements no behaviour of its own; each command calls an operation of the
  Intern service, reached on the machine. There are three exceptions: starting the service and S-004's import step,
  which run while no daemon serves the instance, and the installation commands of Installation and service setup,
  which manage the program and the service and call no operation apart from `daemon.status`, which reads the running
  daemon's phase and version.
- **Works with:** Intern service, Jobs, Schedules, Reminders, Agents and roles, Skills and instructions, Team
  knowledge, Email, Installation and service setup.

#### Web interface

- **Name:** Web interface.
- **Responsibility:** The team's browser view of The Intern: a board of all jobs with their definitions, status, open
  questions and evidence; chatting with the front desk, where the answers and questions of the jobs it created and the
  scheduled runs it started appear; creating jobs and answering questions; following an agent live and stopping or
  redirecting it; showing and cancelling reminders; and managing schedules, roles, skills, instructions, knowledge
  sources and mail accounts, and the instance's sign-ins to model providers.
- **Boundary:** It holds no work and no state of its own and adds no capabilities: every action calls an operation of
  the Intern service. It has no login of its own; who can reach it follows from the network setup of the machine.
- **Works with:** Intern service, Jobs, Schedules, Reminders, Agents and roles, Skills and instructions, Team
  knowledge, Email.

#### Email

- **Name:** Email.
- **Responsibility:** Any number of mail accounts, each owned or monitored. An owned account is a mailbox of The
  Intern's own and a way in and out: every new email in its inbox becomes a triage job, whose agent decides what the
  email is; replies reach the jobs waiting for them; and, when sending is set up, The Intern sends questions and
  results to the people a job needs and writes about its own work to the team's notice address. A monitored account
  is someone else's mailbox, a person's own or a shared one, where agents read, sort and draft; when the team switches
  its triage on, each of its new emails becomes a triage job that sorts it, drafts where asked and summarises it. Each
  account has its own triage instructions and categories, and its sender lists: blocked senders, whose new email
  starts nothing, and trusted senders, who, once any are listed, are the only ones besides the notice address whose
  email can ask for work.
- **Boundary:** It may read, sort and draft in monitored mailboxes, but it never sends from them, and no email in them
  becomes a job unless the team switched the account's triage on. It does not decide what a job is or when one is
  blocked (Jobs). Every part is optional and set up separately: The Intern works without a mail account, and an owned
  account can receive without sending being set up.
- **Works with:** Intern service, Jobs, Agents and roles, Reminders, Skills and instructions, Command line, Web
  interface.

#### Schedules

- **Name:** Schedules.
- **Responsibility:** Starts jobs at set times; lets team members add, change, remove, list and run schedules on
  demand; starts each run fresh, tells its agent it is a scheduled run and lets the agent read the schedule's earlier
  runs; and skips a run while the previous one is still working.
- **Boundary:** It does not do the work of a job (Agents and roles) or keep the job record (Jobs). No event starts a
  job: agents create jobs as they work, and Email is an input that an agent triages. A monitored account's triage job
  is the team's standing request, made by switching its triage on, as a schedule's runs are.
- **Works with:** Intern service, Jobs, Agents and roles, Skills and instructions, Command line, Web interface.

#### Reminders

- **Name:** Reminders.
- **Responsibility:** Keeps reminders and sends each one by email on its date, once or recurring. An agent sets one from
  an email it works on, and the front desk sets, lists, changes and cancels them when team members ask. Each reminder
  keeps where it was set from. One whose date passed while the machine was off is sent late, and one that couldn't be
  sent shows why.
- **Boundary:** It starts no job and wakes no agent (Schedules starts jobs at set times). It does not keep mail accounts
  or decide whom The Intern may write to (Email), and it keeps no calendar.
- **Works with:** Intern service, Jobs, Agents and roles, Email, Command line, Web interface.

#### Skills and instructions

- **Name:** Skills and instructions.
- **Responsibility:** The instructions and skills that ship with The Intern, such as explaining The Intern itself, and
  the way team members add their own or adjust the shipped ones without editing the installed copy. It also owns
  where skills are found and which copy wins, the skills each role enables by default and each agent has enabled, how
  a team member or an agent changes them while the agent works, and the one way every agent reads its skills.
- **Boundary:** It does not define roles or seat agents (Agents and roles) and does not hold the team's knowledge
  (Team knowledge). It adds no code to The Intern.
- **Works with:** Intern service, Agents and roles, Schedules, Team knowledge, Email, Command line, Web interface.

#### Team knowledge

- **Name:** Team knowledge.
- **Responsibility:** How The Intern reaches the knowledge sources team members point it to (the team wiki,
  documentation in repositories, other folders of documents), reads them to learn the team's systems and conventions,
  keeps them up to date, and writes what it learns to the wiki where people can read and correct it.
- **Boundary:** It does not host or serve the wiki; the team runs it separately. It does not keep the job history
  (Jobs).
- **Works with:** Agents and roles, Skills and instructions, Command line, Web interface.

### Development infrastructure

#### Development environment

- **Name:** Development environment.
- **Responsibility:** Gives everyone who works on the project the same tools at the same versions, and the same
  dependency versions, from a clean checkout.
- **Boundary:** It does not define how the solution is checked, tested or shipped.
- **Works with:** Quality checks, Test harness, Continuous integration.
- **Decisions needed:**
  - Which language and runtime version is the solution written for?
  - How is the tool set reproduced on a new machine, and is that the only supported way?
  - Which package manager is used, and how are dependency versions locked and upgraded?
  - How are the agent runtime packages kept on one version, and where is that version recorded?

#### Quality checks

- **Name:** Quality checks.
- **Responsibility:** The formatting, linting and type checks every change must pass, run the same way locally and
  in continuous integration.
- **Boundary:** It does not run behaviour tests (Test harness).
- **Works with:** Development environment, Continuous integration.
- **Decisions needed:**
  - Which formatter, linter and type checker are used, and with which settings?
  - Which checks block a merge, and which only warn?
  - Where are the coding conventions written down, and who changes them?

#### Test harness

- **Name:** Test harness.
- **Responsibility:** Runs the behaviour tests of the solution without a real model, a real mailbox or the
  developer's own settings, including tests that kill the service mid-job and check that it resumes, and tests of the
  web interface.
- **Boundary:** It does not cover manual runs against a real model (Local runs and diagnostics).
- **Works with:** Development environment, Continuous integration, Local runs and diagnostics.
- **Decisions needed:**
  - Which test runner is used, and how are unit, whole-service and web-interface tests separated?
  - How does a deterministic fake model stand in for a real one?
  - How is email tested without a real mail server?
  - How are crash-and-resume tests run reliably?
  - How are tests kept away from a service the developer has running and from their personal configuration?
  - Is there a coverage or test-presence rule for changes?

#### Continuous integration

- **Name:** Continuous integration.
- **Responsibility:** Runs the quality checks, tests and documentation builds on every proposed change and on each
  supported platform, and reports the result on the change.
- **Boundary:** It does not publish releases (Installation and service setup owns how a release is produced).
- **Works with:** Quality checks, Test harness, User manual, Installation and service setup.
- **Decisions needed:**
  - Which continuous-integration service runs the jobs?
  - Which jobs run on which events, and on which supported platforms?
  - Which job results are required before a change merges?

#### Installation and service setup

- **Name:** Installation and service setup.
- **Responsibility:** Turns a release into something a team member can install on a machine of a supported platform,
  running as one account of that machine (the installing person's in the first version), and sets the service up so the
  operating system starts it when the machine starts, without anyone logging in, and restarts it after a failure. Covers
  upgrading and removing it.
- **Boundary:** It does not define the service's own start-up and shutdown (Intern service) or the team's network
  setup that decides who can reach it.
- **Works with:** Intern service, Command line, Jobs, Skills and instructions, Continuous integration, User manual.

#### User manual

- **Name:** User manual.
- **Responsibility:** The documentation for team members: installing and upgrading The Intern, giving it access,
  accounts and email, configuring roles, skills, instructions, knowledge sources and schedules, and giving
  and following jobs and answering questions. The shipped skill that explains The Intern draws its content from it.
- **Boundary:** It contains no internal specs, decisions or bug reports.
- **Works with:** Command line, Web interface, Skills and instructions, Continuous integration, Installation and
  service setup.
- **Decisions needed:**
  - Which documentation format and tool are used, and where is the manual published?
  - How is the manual kept in step with the commands, the web interface and the configuration?

#### Developer documentation

- **Name:** Developer documentation.
- **Responsibility:** What a developer needs to start: setting up the environment, the conventions, the knowledge
  about the underlying agent runtime, the record of runtime versions in use, the shared vocabulary, and where
  architecture decisions are recorded.
- **Boundary:** It does not hold requirements; specs and decision records do.
- **Works with:** Development environment, Quality checks, Test harness.
- **Decisions needed:**
  - Which standing architecture decisions are recorded as decision records before development starts?
  - Where does the shared vocabulary live, and how is it kept in step with the specs?

#### Local runs and diagnostics

- **Name:** Local runs and diagnostics.
- **Responsibility:** Lets a developer run their own instance of the service against a real model, separate from any
  instance a team uses, and inspect what it is doing.
- **Boundary:** It is not part of the automated tests and is never required for them.
- **Works with:** Development environment, Test harness, Intern service.
- **Decisions needed:**
  - Where does a development instance keep its state, and how is it kept apart from a real one?
  - What logging and diagnostic output does the service give, and at which levels?
  - How does a developer inspect a running instance's state without opening its saved data directly?

## Project exclusions

- **Logins and per-person permissions.** Whoever can reach a way in is a team member and all are equal; access is
  controlled by where The Intern can be reached. A mail account's sender lists are filters on that account's mail,
  not logins.
- **Approval rules for each action.** What The Intern can do is bounded by what the account it runs as can reach, not
  by per-action rules.
- **Hosting the wiki.** The team runs its wiki separately; The Intern only reads and writes it.
- **Footholds on other machines.** The Intern runs on one machine and reaches others only as that machine can over the
  network; it installs nothing on them.
- **Syncing with outside ticket trackers in the first version.** The Intern's own job record is the single place jobs
  are kept.
- **Chat applications as a way in for the first version.** The first ways in are the command line, the web interface
  and email; others come later.
- **Code extensions and add-ons from other assistants.** The Intern is adapted through instructions, skills and
  knowledge sources only.
- **Catching up on missed scheduled runs.** Runs due while the machine was off are skipped.
- **Windows, Linux on ARM and Intel Macs.** Only Linux on x64 and macOS on Apple silicon are supported, to keep the
  test matrix small.
- **Converting saved state between versions.** The underlying agent runtime is pinned and gives no compatibility
  promise for its saved state. The job record keeps its own format, which each version migrates forward; export and
  import copy the saved state, they don't convert it.

## Amendment Log

| Date | What changed | Why | Affected tasks |
|------|-------------|-----|----------------|
| 2026-10-30 | The machine is one the team keeps running, not an always-on one; The Intern starts at boot without a login and is restarted after a failure; it runs as one OS account, the installing person's in v1, and acts with that account's credentials; schedules choose fresh runs or the history of their last runs; missed runs are skipped (Purpose, Users, Solution overview, Intern service, Schedules and triggers, Installation and service setup, Project exclusions). Consistency review: the Intern service makes its operations reachable for the command line on the machine and for the web interface over the network (it owns the listeners); Installation is account-neutral; version 0.4. | Decided with the product owner while aligning S-001 and S-002 with S-000. | None; S-000's bootstrap plan isn't broken down yet |
| 2026-11-02 | The job record, history included, is kept in tables of its own that don't depend on the agent runtime's stored format; export and import copy the whole saved state, job record included, for backups, moving to another computer and upgrades, and a version opens a copy only if it can read it (Solution overview, Jobs). The last project exclusion became converting saved state between versions: the job record keeps its own format, which each version migrates forward, and export and import copy, they don't convert. Installation and service setup: the upgrade question asks how an upgrade keeps a copy of the saved state from before the new version opens it and how it goes back. Version 0.5. | S-004 architecture consistency review; product owner decisions 2026-11-02. Driving ADR: ADR-001, amended 2026-11-02 for the job store. | None; S-000's bootstrap plan isn't broken down yet, and the S-004 breakdown updates `docs/system_overview.html` |
| 2026-11-03 | Agents and roles also owns the front desk, the one standing conversation that assists team members, belongs to no job, turns their requests into jobs, tells them what is being worked on and passes their answers and steering on without doing the work; team members chat with it from the Command line and the Web interface. Version 0.6. | Product owner decisions of the front desk brainstorm, 2026-11-03, which partly reverse the 2026-10-30 removal of interactive chat; S-001 v0.8, S-002 v0.10 and S-004 v0.6 specify it. | None; S-000's bootstrap plan has no work for it, and `docs/system_overview.html` is updated with this amendment |
| 2026-11-03 | Command line, Boundary: every command calls an operation of the Intern service, except starting the service and S-004's import step, which run while no daemon serves the instance. Still version 0.6. | Architecture consistency review of the S-005 draft, finding F1: `bob serve` and `bob import` call no operation. | None; S-005 isn't broken down yet |
| 2026-11-03 | Wording only, no change of scope: the lead completes a job rather than closes it (Purpose, use case 1, Jobs), because a closed conversation is now the conversation of a Done job (S-001 REQ-026). Version stays 0.6. | Architecture consistency review of the closed-conversation amendment, finding F5. | None |
| 2026-11-07 | v0.7. Triggers leave the product: use case 4 rephrased so that an agent notices what happens and creates the job; the component becomes Schedules; every run starts fresh and its agent can read earlier runs, in place of a choice per schedule; Email reports no events. Users, use case 8, Solution overview, Command line, Web interface and User manual: triggers leave the wording. Agents and roles: the front desk sets up and runs schedules, and Works with names Schedules. Email's Works with no longer names Schedules. | Product owner ruling in the S-007 brainstorm: no job starts on an event; agents create jobs. Decisions confirmed section by section. | S-007's tasks |
| 2026-11-13 | v0.8. Skills and instructions: it also owns where skills are found and which copy wins, the skills each role enables by default and each agent has enabled, how a team member or an agent changes them while the agent works, and the one way every agent reads its skills; its Boundary no longer leaves which role gets which skills to Agents and roles, which still owns roles and seats; Works with adds Intern service and Schedules. Agents and roles, Boundary: it doesn't keep the skills each agent has enabled. Intern service and Schedules, Works with: Skills and instructions, so both sides name each other. | Product owner decisions of the S-008 brainstorm, 2026-11-13; S-008 architecture consistency review, finding B9. | S-008's tasks, one of which updates `docs/system_overview.html` |
| 2026-11-18 | v0.9. Users: team members reach The Intern at any number of its own email addresses, in place of its one email address. Email, Responsibility: any number of mail accounts, owned or monitored, in place of The Intern's own mailbox; an owned account is a way in and out where every new email becomes a triage job and The Intern writes about its own work to the team's notice address, and in a monitored account agents read, sort and draft. Email, Boundary: it may read, sort and draft in monitored mailboxes, never sends from them and makes no job from them, in place of "does not read or triage team members' own mailboxes"; it still doesn't decide what a job is. Email, Works with: adds Skills and instructions, Command line and Web interface. Command line and Web interface: Responsibility adds managing mail accounts, and Works with adds Email. Use case 6: email goes to one of The Intern's own addresses, every new email becomes a triage job, and questions with nobody to ask by email and held-back mail go to the notice address. | S-009 Email brainstorm and its architecture consistency review; approved by the product owner at Gate 1 with S-009, 2026-11-18. | S-009's tasks |
| 2026-11-22 | v0.10. Command line: Responsibility names the installation commands; Boundary adds them as a third exception, commands that manage the program and the service and call no operation apart from reading the running version; Works with names Installation and service setup. Installation and service setup: Works with names Command line, and Jobs and Skills and instructions, whose saved state its pre-upgrade copy holds; its Decisions needed are answered by S-010 (release form, release pipeline, service registration, upgrade with a pre-upgrade copy and rollback) and removed. No platform change: both platforms are released, and macOS verification on a real Mac is pending (S-010). | S-010 architecture consistency review, finding B1, 2026-11-22: the installation commands call no operation and hold state, against Command line's Boundary. | S-010's tasks |
| 2026-11-26 | v0.11. Command line, Boundary: the installation commands call no operation apart from `daemon.status`, which reads the running daemon's phase and version (it said "reading the running version"). No behaviour change; no identifier added or retired. | S-010 v0.4, from the spec-truth reconciliation of 2026-11-26: the ready wait of `bob service install`, `bob upgrade` and `bob rollback` also reads the phase. Approved by the loop acting as product owner while the team member is away (escalation of the S-010 v0.4 consistency review). | none |
| 2026-12-01 | v0.12. A job's answer (CR-004). Jobs, Responsibility: the job record holds the answer the lead writes for the person who asked, with the files it attaches. Command line and Web interface, Responsibility: chatting with the front desk shows the answers and questions of the jobs it created. The front desk's description in Agents and roles stays: its agent doesn't see these notices. Web interface's Boundary holds, because the notices are rebuilt from the jobs. No identifier added, changed or retired. | Cross-spec amendment carried by CR-004, approved by the product owner on 2026-12-01; the Architect's consistency review (correction C10). | CR-004's tasks |
| 2026-12-13 | v0.13. The front desk notices of the scheduled runs it started (CR-012). Command line and Web interface, Responsibility: chatting with the front desk shows the answers and questions of the jobs it created and the scheduled runs it started. No identifier added, changed or retired. | Cross-spec amendment carried by CR-012, approved by the product owner on 2026-12-13: "A scheduled run the front desk starts with its run tool (S-007 REQ-013) gets the front desk notices that a job the front desk created with `create_job` gets today (S-006 REQ-008, S-005 REQ-009) … A run a team member starts with `bob schedules run` or the Schedules page, and a run the schedule fires itself, get no notice." | CR-012's tasks |
| 2026-12-13 | v0.14. Signing in to model providers through The Intern (CR-010). Intern service, Responsibility: it reaches the models, signs the instance in to model providers when a team member asks, keeping those sign-ins in its own directories, or uses a model sign-in the team keeps outside The Intern. Command line and Web interface, Responsibility: managing the instance's sign-ins to model providers. Users (team members) and Solution overview: configuring The Intern includes its sign-ins to model providers. No identifier added, changed or retired. | Cross-spec amendment carried by CR-010, approved by the product owner on 2026-12-13: "we should sign in through the intern. We give the option to use an existing pi installation credentials, but the-intern shall not explain how to login there." and "the-intern does not modify the existing pi folder. It shall keep its own pi folder if it needs to. … The authentication of pi is kept internally but giving the option for the user to use an existing pi folder external to the-intern." S-000 amendment approved with CR-010 (CR-010, Resolved 7). | CR-010's tasks |
| 2026-12-18 | v0.15. Reminders (S-011). New component Reminders: it keeps reminders set from an email or in the front desk and sends each by email on its date, with no agent. New use case 9, and a paragraph in Solution overview. Command line and Web interface, Responsibility: showing and cancelling reminders. Agents and roles, Responsibility: the front desk sets, changes and cancels reminders. Works with of Intern service, Jobs, Agents and roles, Command line, Web interface and Email names Reminders. No identifier added, changed or retired. | Cross-spec amendment carried by S-011 Reminders, approved with it at Gate 1 on 2026-12-18 by the main session as the product owner's delegate. The product owner asked for reminders on 2026-12-18 and agreed the summary the same day. | S-011's tasks |
| 2026-12-18 | v0.16. Per-account email triage instructions and a configurable triage (CR-013). Users: who reaches the email way in, and whose email can ask for work, follows from each mail account's sender lists; apart from that, all team members are equal. Use case 6: the triage follows the account's instructions and categories, a blocked sender's new email starts nothing, only a trusted sender's email can be a request where the account lists any, and a team member can have a mailbox of their own triaged. Solution overview, third paragraph: whoever can reach a way in is a team member, apart from the senders a mail account blocks. Agents and roles, Responsibility: the front desk also sets mail settings when team members ask. Email, Responsibility and Boundary: a monitored account's new mail becomes triage jobs when the team switches its triage on; each account's instructions, categories and sender lists. Schedules, Boundary: "No event starts a job" stays; a monitored account's triage job is the team's standing request. Project exclusions, "Logins and per-person permissions": the sender lists are filters on one account's mail, not logins. Unchanged, checked: Purpose ("takes jobs from anyone who can reach it" holds, as a blocked sender doesn't reach it). No identifier added, changed or retired. | Cross-spec amendment carried by CR-013, approved by the product owner on 2026-12-18: "Triage of a monitored account is opt-in per account." … "The daemon enforces both sender lists: blocked mail starts no job, and only trusted senders get the request mark." | None: the product owner decided on 2026-12-18 that CR-013 is built from the amended specs, with no task files; `docs/system_overview.html` is updated with this amendment |

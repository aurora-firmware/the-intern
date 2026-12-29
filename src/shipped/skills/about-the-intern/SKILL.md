---

name: about-the-intern
description: "Explain how The Intern works and how a team member uses and configures it, from the user manual. Use it to answer questions about jobs, roles, workspaces, schedules, reminders, skills and instructions, the front desk, email accounts, the `bob` commands, the web interface, running the service, and installing and upgrading it."
---

# About The Intern

This skill holds the pages of The Intern's user manual. Answer from them rather than from memory, and say so when a
page doesn't cover the question.

## Load a page

Load a page with the `skill` tool: give it the name `about-the-intern` and the path of the page, for example
`manual/jobs.md`. With no path, `skill` returns this file. When you have the `read` tool, you can read the same pages
by their path in the skill's folder. `skill` returns at most the first 2000 lines or 50 KB of a page and says where it
cut; read the rest with `read` when you have it, and otherwise say that the page was cut.

## The pages

- `manual/jobs.md`: what a job is, how it moves from To do to Done, and how a team member creates, follows, edits,
  answers and ends one.
- `manual/adding_roles_and_skills.md`: step-by-step guides to add a role, add a skill and choose the skills of a role.
  Follow it when you are asked to do one of these.
- `manual/roles_and_agents.md`: the roles The Intern ships, how roles and workspaces are configured, and how agents
  share the work of a job.
- `manual/schedules.md`: recurring work: schedule entries, due times and scheduled runs.
- `manual/reminders.md`: reminders: emails The Intern sends on a date, set in the front desk or by an agent from an
  email, who they go to, dates, late and not sent reminders, and how to see, change and cancel them.
- `manual/front_desk.md`: the front desk, what it does and doesn't do, and talking to it with `bob chat`.
- `manual/email.md`: email accounts: owned and monitored accounts, setting one up, signing in with Google or Microsoft,
  the triage settings of an account (the triage switch of a monitored account, the account's instructions, its
  categories and their folders, its blocked and trusted senders), and what The Intern does with the mail and sends
  back.
- `manual/skills_and_instructions.md`: where the common prompt, role instructions and skills are, how skills are found
  and enabled, how to change them and how upgrades treat the changes.
- `manual/commands.md`: every `bob` command with its arguments, options, JSON output and exit codes.
- `manual/web_interface.md`: the web interface: the board, the job page and the other pages, and the actions they offer.
- `manual/running_the_intern.md`: running the service: starting it, where it keeps its files, backups and restores, the
  configuration file, models and signing in to model providers, reaching it over the network and who can use it.
- `manual/installing.md`: installing, setting up the service, upgrading, rolling back and removing.

Pick the page by the question. A question about doing something at the command line usually needs `manual/commands.md`
as well as the page on the topic.

Before you delete or move a file in one of The Intern's directories, or tell someone to, find out from the pages what
it is. A file the pages don't name belongs to The Intern: leave it.

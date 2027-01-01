# The web interface

The web interface is The Intern's page for your browser. From any computer that reaches the service you see every job,
answer a Blocked job, follow an agent while it works, stop or redirect it, talk to the front desk, shape roles and
workspaces, manage mail accounts, and download a backup. It adds nothing the service doesn't already do. Most actions
have a [`bob` command](commands.md) too, but not all: editing a skill or instruction file, for example, is on these
pages only.

::: warning Anyone who can reach the page can act and download everything
The web interface has no login, and nobody enters a name. Anyone who can reach the page is a team member and can give,
stop, redirect, complete and cancel jobs, change roles and workspaces, and download every conversation and the whole job
record from the Status page. The download can hold whatever an agent's tool output wrote into a conversation, secrets
included, and it leaves the service account's protection once the browser saves it. The connection isn't encrypted
either. Limit who can reach the address and port with your network setup, for example a firewall. See
[Reach The Intern over the network](running_the_intern.md#reach-the-intern-over-the-network) and
[Who can use The Intern](running_the_intern.md#who-can-use-the-intern).
:::

## Open the pages

The pages are served by the network listener, which is off until you add a `[network]` section to `config.toml`. Set
it up as [Running The Intern](running_the_intern.md#reach-the-intern-over-the-network) describes, then open
`http://<address>:<port>/` in a desktop browser. It redirects to `/ui/`, the Board.

Use a current Chrome or Firefox on a desktop computer. Edge may also work, but isn't required.
Safari isn't a target, though nothing blocks it.
The pages are made for desktop screens, so phones and tablets aren't supported.

A bar at the top of every page but the Front desk shows what needs you and whether an agent is running: "An agent is
running" or "No agent is running". With no Blocked job it is a slim white bar that reads "Nothing is blocked". While
jobs are Blocked it turns red and says how many, such as "2 Blocked", with a link to each Blocked job by its short
number. With one Blocked job, **Open** and its number opens it; with several, **Open the Board** goes to the Board. The
Front desk shows the same in its side panel. Both stay current without a reload.

The dark sidebar on every page links to the Front desk, Board, Roles, Workspaces, Schedules, Mail, Models and Status.
While there is a [pi agent error](running_the_intern.md#when-a-model-request-fails), a red light shows on the
**Status** link of every page. It appears and goes within about 10 seconds of the error, without a reload.
Each page has an address of its own, and the browser's back, forward and reload buttons work across them. The Usage
report has no link in the sidebar; you reach it from the [Status](#status) page:

| Address                                | Page          |
| -------------------------------------- | ------------- |
| `/ui/`                                 | Board         |
| `/ui/#/jobs/<short number>`            | Job page      |
| `/ui/#/desk`                           | Front desk    |
| `/ui/#/roles`                          | Roles         |
| `/ui/#/workspaces`                     | Workspaces    |
| `/ui/#/schedules`                      | Schedules     |
| `/ui/#/mail`                           | Mail          |
| `/ui/#/models`                         | Models        |
| `/ui/#/status`                         | Status        |
| `/ui/#/usage`                          | Usage report  |
| `/ui/#/reminders`                      | Reminders     |

![The pages and how you reach them](images/web_pages.svg)

The Reminders page has no link in the sidebar either: you reach it from the reminders card on the Front desk page.

## Share a job's address

Copy the address of a Job page, such as `http://192.168.1.20:8080/ui/#/jobs/W-3`, and send it to a colleague. It opens
the same job in their browser, with nothing stored there. Both of you can act on the job at once: the service decides
between simultaneous actions, and both pages show the result without a reload. If the job doesn't exist, the page says
so and links back to the Board.

## Board

The Board shows every job in four columns, in this order: To do, In progress, Blocked and Done. Under the heading, a
tile for each status gives how many jobs it has, Done included. Select a tile to move to its column.

In To do, In progress and Blocked, each job is a card with its short number and title, a chip with the role of its lead
agent, when it last changed and the first two lines of its description. Select a card to open its Job page. A column
with no job says so, such as "Nothing needs you" for Blocked.

- A Blocked job stands out from the others with a red border and a **Blocked** badge, and shows its Blocked reason or
  the start of it, so you can see what waits for you.
- A job moves between columns on its own when its status changes. You don't reload.
- With no jobs, the four columns are empty and the Board links to the Front desk.

The Done column lists its jobs as rows, newest first, grouped by the day they last changed: Today, Yesterday, Earlier
this week and Older. Each row shows the job's short number and title, "Completed" or "Cancelled" with the time, and the
lead's role. The switch above the rows chooses which jobs show: **Today**, the default, **7 days** or **All**. Under
**All**, select **Load more** to add older ones.

To find a job, type in **Find a job** at the top right. The Board then shows only the jobs whose short number, title,
lead's role or mail category holds what you typed, in every column, the Done jobs it has loaded included, whatever the
Done switch says. Clear the box to see every job again.

Beside the columns, the overview shows what is going on:

- **Recent changes.** The latest five times a job was created, blocked, answered, completed or cancelled, newest first,
  each with a link to its job. Select **More changes** to see older ones.
- **Next schedule fires.** The next three due schedule entries, soonest first, each with a link to the Schedules page.
  Select **More fires** to see more.

The tiles and the overview stay current without a reload. Times in the Board and the overview are in the browser's local
time.

## Job page

The Job page shows one job. Its header gives the short number, the title and the status, with **← Board** above them.
Below, the page has two columns, which stack on a narrow window.

The main column shows, from the top:

- **Resolution**, once the job is Done: **Completed** or **Cancelled**, the job's [answer](jobs.md#the-answer) when it
  has one, and the **Justification**, folded. Open it to read it.
- **Blocked**, while the job is Blocked: its Blocked reason and the box to answer it.
- The **Description** and the **Definition of done**, with **Edit**.
- **Email**, for a job that came by email.
- Three tabs: **Activity**, the agents' live work, **Worklog** and **History**. Use the arrow keys to move between them.
  The worklog and the history show one row for each entry: its time, who wrote it and the text.

The side column shows **Details**: the status, the lead's role, where the job came from, and for a job that came by
email the mail account, the request mark and the mail category. Under it come **Finish the job** while the job isn't
Done, **Related jobs**, the lead conversation's **Skills** and its **Lead conversation settings**, folded.

A Done job's answer comes first, before the justification, the worklog and the history. A job you created on these pages
shows the way in and the network address, and one created from the command line shows the way in. A job the front desk
created for you shows the way in and "through the front desk". A scheduled run shows the schedule entry and its fire
time, as in "Schedule nightly-backups, fire time Nov 7, 2:00 AM". A run started with run now adds "on
demand by" and the way in, with the network address for a run from these pages, or "through the front desk". A follow-up
job shows the short number of the job it came from. The page stays current without a reload.

### The job's answer

A Done job that has an answer shows it at the top of the page, in the **Resolution** box under "Answer for the person
who asked": the answer's text, then each file attached to it. A file shows its original path, the path the lead named
when it attached the file, and its size in bytes, with two actions:

- **Download** makes your browser download the copy The Intern kept when the job was completed, whatever the workspace
  file holds now. Use it from another computer. It works only while the page is connected. If the service refuses, the
  page shows its message, and you can select **Download** again.
- **Copy path** puts the original path on the clipboard, to paste into a file manager on the machine where the file
  is. If your browser won't copy it, the page shows the path selected in a read-only field with the shortcut to copy
  it, Ctrl+C or Cmd+C on a Mac. The field goes away when you select something else.

The page has no "show in folder" action, because a web page can't open a file manager. A job with no answer shows the
**Resolution** box with how it ended and the justification alone: a cancelled job, a job you completed without an
answer and a job completed before answers existed.
See [Download an answer file](jobs.md#download-an-answer-file) for the download in other ways.

### Answer a Blocked job

While a job is Blocked, the page shows a red **Blocked** box with the reason and **Your answer**. Type your answer and
select **Send answer and resume**. The lead agent receives the text, the job moves to In progress and the Blocked reason
clears. If another team member answered or cancelled the job first, the service refuses your answer, the page shows its
message and your text stays in the box. See [Giving, following and answering jobs](jobs.md#a-blocked-job).

### Change a job

Select **Edit** on the description to edit the title, description and definition of done, then **Save**, or **Discard**
to leave them as they were. In **Finish the job**, complete or cancel the job with a justification. In **Related jobs**,
relate it to another job by its short number, or select **Remove** beside a related job. **Complete** and **Cancel job**
each ask for one confirmation before they send anything, as Stop does. If you decline, the page sends nothing and the
job stays as it is. If you confirm, the service decides: it refuses what a job's rules don't allow, such as a cancel
with no justification or completing a job that has no definition of done, and the page shows the message and changes
nothing.

The **Answer for the person who asked (Complete only)** box above the justification is optional. When you select
**Complete** with text in it, the job keeps that text as its answer, with no files, and the Job page shows it in the
**Resolution** box. For a job that came by email and has the request mark, the service also mails the text as the job's
result reply, as [What The Intern sends](email.md#what-the-intern-sends) describes. Without text, the job has no answer
and such a job sends no reply, and the history records that. **Cancel** never sends an answer. The justification stays
for the team and is never mailed. See [Complete or cancel a job](jobs.md#complete-or-cancel-a-job).

### Email of a job

A job that came by email shows an **Email** section on its Job page. Any other job has none. The section shows:

- The **subject** and the **sender** of the email.
- The email's text as The Intern saved it.
- The **attachments**, each by name and size in bytes.
- **Saved message**, folded: the path of the file The Intern saved the email in.
- **Job thread**, the emails received and sent for the job, each with its direction, sender, recipients, subject and
  date.

The **Details** card adds the **Mail account** the email reached, the **Request mark**, `Set` or `Not set`, and the
**Mail category** the lead recorded, or `None`. The lead sets the mark when the email asks The Intern for something.
See [Triage](email.md#triage).

The page offers no download of an attachment, and it sends none to the browser. Only the job's agents read attachments,
as files. The section stays current without a reload.

### Work sent with no default model on the Job page

While pi's settings name no default model, a role without a model of its own doesn't run. Work you send on the Job page
to such an agent, such as an answer or a redirect, is accepted and waits. The conversation shows a **Notice**
entry: "There is no default model: pi agent's settings name none. This conversation waits and runs once a model is
available." The agent answers once a model is available, and you send nothing again. A conversation seated with no
model shows "no model" in the **Seat changed** entry, in place of "on" and the model. See
[Models and signing in](running_the_intern.md#models-and-signing-in).

### Follow an agent on the Job page

The **Activity** tab of the Job page shows the live activity of the job's lead conversation and of every conversation
its agents invoke, as it happens: messages, tool calls and tool results, each labelled with the agent it belongs to. The
entries already stored come first. Each conversation reads as a chat: what the agent is told is on the right, what it
answers is on the left, drawn as Markdown, and seat changes, skill changes, compactions and resets are short lines
between them. Each entry shows its time in the browser's local time. A model request that failed shows "The model
request failed:" and the provider's message; see
[When a model request fails](running_the_intern.md#when-a-model-request-fails).

Each tool call is one line in the answer that made it: the tool's name, a preview of its arguments, such as the command
or the path, whether it succeeded or failed, and the time the result came. Select the line to see its full arguments
and its result. Long output is collapsed; select **Show more** to expand it.

### Stop and Redirect on the Job page

On the Job page, while an agent of the job is running, waiting for a worker thread or waiting for the reports of the
agents it invoked, its conversation offers two actions:

- **Stop** asks for one confirmation, then ends the agent's work and that of the agents it invoked. Stopping the lead
  agent does not remind it to go on. The job becomes Blocked with the reason "stopped by a team member", and an answer
  resumes it. If the agent has already finished, the page says so. The lead of a To do job, which waits for a worker
  thread, has no Stop; Stop appears once the job is In progress. Cancel stays offered. See
  [A Blocked job](jobs.md#a-blocked-job).
- **Redirect** sends your words to the running agent, which takes them into account after its current tool round. The
  activity shows them as coming from a team member by the web interface. If the agent is waiting for reports, the page
  says "held until it continues": the service keeps your words and delivers them when the agent goes on.

### Skills of a conversation on the Job page

The Job page's side column shows the **Skills** of the lead's conversation, open. Each conversation the lead invokes has
a collapsed **Skills** control under its activity. Each shows the skills of that agent and the instruction files that
build its prompt. [The Skills panel](#the-skills-panel) describes what the panel shows and does. It is offered for every
conversation of the job, including those of a To do job. A check box you change for a running agent takes effect from
its next model request.

The activity shows each change of a skill, in order with the other entries, as a **Skill changed** entry such as
"code-review enabled by team member by web interface". It names who made the change: a team member and the way in,
an agent and its role, or a job source, as in "job source schedule".
A change made with `bob skills enable` shows the same way, at once.

### Conversation settings on the Job page

On the Job page, the lead's conversation has a folded **Lead conversation settings** area in the side column. Each
conversation the lead invokes has a collapsed **Settings** area under Stop and Redirect. Both hold three controls:

- **Compact** shortens what the model sees of the conversation.
- **Reset** clears what the model sees. It asks for one confirmation. The conversation and its entries stay.
- **Change seat** seats another role, model or workspace in the conversation.

The Front desk page has none of these settings. See [Front desk](#front-desk).

## Front desk

The Front desk page has a message box at the top and, under it, the recent conversation with the [front
desk](front_desk.md) in a window that scrolls, newest message first. Its answers appear at the top of the window as it
writes them. A message you send while it is busy waits its turn. In the message box, Enter sends the message and
Shift+Enter starts a new line; **Send** does the same as Enter.

**Clear conversation** empties the window and the front desk's context, after one confirmation. The front desk then
answers without remembering earlier messages, and the page stays empty after a reload, for every team member. Jobs don't
change, and the earlier messages stay stored. You can't clear while the front desk answers: wait, or press **Stop**
first. See [Start with an empty context](front_desk.md#start-with-an-empty-context).

The Front desk page has no conversation settings: no **Compact** or **Change seat**. It has no **Redirect**
and no **Skills** panel either. Those are on the [Job page](#conversation-settings-on-the-job-page), for a job's
conversations only. The front desk compacts a long context by itself. To compact it now, run
[`bob conversations compact <id>`](commands.md#bob-conversations-stop-id-reset-id-and-compact-id), with the ID that
[`bob conversations list`](commands.md#bob-conversations-list) prints on the line marked `front desk`.

While pi's settings name no default model, the front desk can't answer, unless you set a `model` for the `desk` role
in `config.toml`. Then it keeps running. With no model, a message you send is accepted and waits, and the chat shows the
same **Notice** entry as a [Job page](#work-sent-with-no-default-model-on-the-job-page). The front desk answers once a
model is available, and you send nothing again. The [no-model banner](#the-no-model-banner) is shown above the chat.

The page also shows a notice for each job the front desk created and each scheduled run it started, when it is Done or
Blocked, so you don't have to ask. [Notices of the jobs it created](front_desk.md#notices-of-the-jobs-it-created) says
which jobs and runs get one and how they come back after a reload or a reconnect. A notice is a card in the chat,
among the front desk's entries by time.

- A **Done** notice names the job by its short number and says whether it was completed or cancelled. When the job has
  an answer, the notice shows it and each attached file with its original path, its size, **Download** and
  **Copy path**, as on the Job page.
- A **Blocked** notice names the job and gives its Blocked reason, which is its question. To answer it, ask the front
  desk to pass your answer on, or answer on the Job page.

**Stop** ends the front desk's current answer, with no confirmation, because it ends only a chat turn. Messages still
queued are dropped, and the page lists the ones you sent from this page.

Beside the chat, a side panel shows, from the top:

- **Needs you**: "Nothing is blocked", or how many jobs are Blocked and a link to each by its short number and title.
- **Agents**: "An agent is running" or "No agent is running".
- **Next schedule fires**: the next five due schedule entries, soonest first, each with its due time and a link to the
  Schedules page. Select **More fires** to see more, or **All schedules** to open the Schedules page.
- **Reminders**: the next three waiting reminders, soonest first, each with the first line of its text, who it goes to
  and its due time, or "Late since" and the time it owes. A line such as "2 late, 1 not sent in the last 7 days" shows
  while any reminder is late or wasn't sent in the last 7 days. **See all** opens the [Reminders page](#reminders).
- **+ Create a job directly**, folded. Open it to give a job directly: type what should be done and, if you want, a
  title, then select **Create job**. The job gets a number starting with `W`, and its Job page opens.

The side panel stays current without a reload. On a narrow window it moves under the chat.

## Roles

The Roles page shows a card for every role: its name, whether it is shipped, changed or the team's, the start of its
instructions, and its tools, default skills, default model, thinking level and workspace. **+ New role** opens the form
that creates a role. The rules for roles are in [Roles, workspaces and agents sharing a job](roles_and_agents.md).

Select a card to open the role's own page, whose address is `#/roles/<name>`. It shows the role's instructions drawn as
Markdown, and its tools, default skills, default model, thinking level and workspace. Nothing on it can be typed into
until you select **Edit**, which turns the role into a form; **Save** saves it and **Cancel** drops what you typed.
**Restore** brings back a shipped role you changed, and **Remove** removes a role you created and goes back to the
Roles page. **← All roles** goes back without changing anything.

A role's instructions are the text of its instruction file, `instructions/roles/<name>.md` in the data directory. The
page reads the file and writes it when you save. What a change reaches depends on what you changed, and the page says
so above the list:

- A change to a role's instructions reaches running agents of that role from their next model request.
- A change to a role's tools, default skills, default model, thinking level or workspace affects only agents seated
  afterwards. Agents already seated keep their settings.

If the file changed on disk since the page read it, for example by a hand edit, the service refuses the save as a
conflict and shows its message, and nothing is overwritten. If the file is gone, the role shows a notice that names the
file and the remedy, and its card says the file is missing. After **Edit**, its Instructions box is disabled, so you
can't save instructions for that role, but **Save** still saves the role's other fields. Saving never writes the missing
file back. For a shipped role, select **Restore** under **Shipped role instructions** in the Skills and instructions
section, or run `bob instructions restore <name>`. For a team role, create the file again by hand, or remove the role
and create it again. A role whose file is missing or empty can't be seated.

Each role's page has a collapsed **Skills** control that opens its [Skills panel](#the-skills-panel). The check boxes
there set the skills the role starts with, so they affect only agents seated afterwards.

### Skills and instructions section

Below the role cards, the **Skills and instructions** section holds what belongs to no single role:

- **Common prompt.** **Open** shows the common prompt, the first part of every agent's prompt, in the
  [file editor](#edit-a-file). An edit reaches every running agent from its next model request. **Restore** copies
  the installed version back.
- **Job lifecycle instructions.** Two files, each with its own **Open**: `lead.md`, the lifecycle of a job as its lead
  lives it, which is in every lead's prompt, and `part.md`, which an agent a lead invokes gets with its job prompt.
  Both open in the [file editor](#edit-a-file). An edit to `lead.md` reaches every lead from its next model request. An
  edit to `part.md` reaches the next agent invoked, not one already invoked. One **Restore** copies back the installed
  version of both files.
- **Skill search paths.** The folders, besides the internal folder, that skills come from. Type an absolute path in
  **Folder** and select **Add**, or select **Remove** beside a path. The service refuses a path that isn't an existing
  folder only you can use, and the page shows its message. A path the service can't use shows an `unusable` badge with
  the reason.
- **Shipped role instructions.** **Restore** for each shipped role copies back the installed version of its instruction
  file.
- **Shipped skills.** **Restore** for each shipped skill copies back the installed version; the `edited` badge marks one
  you changed.

Restore overwrites your edits to that file. The page offers no way to create or delete a skill folder; put a skill
folder where a search path or workspace holds it, as [Roles, workspaces and agents sharing a job](roles_and_agents.md)
describes.

## The Skills panel

The Skills panel is the same on the Job, Roles and Schedules pages. It shows what `bob skills list` and
`bob instructions list` print for one role or one agent, and lets you change the skills and edit the files. Select
**Skills** to open it, except for a job's lead, whose panel is open on the Job page. It stays current without a reload.

- **Skills.** Each skill has a check box, its description, its source (`internal`, `path <folder>` or
  `workspace <folder>`) and the badges `edited` or `deleted` for a shipped skill. Check the box to enable the skill and
  clear it to disable it. A skill of the agent's workspace is always on and its box can't be changed. A skill that a
  copy higher in priority shadows is listed under that copy as "Shadows ...".
- **Notices.** "Not found" lists enabled names that no skill matches. "Left out" lists a skill that failed its check,
  with the reason.
- **Instruction files.** The files that build the prompt, in the order the prompt reads them: the common prompt, the
  role's file, for a job's lead `lead.md`, and the context files of the workspace. Each has the badges `shipped`,
  `edited` or `missing`, and an **Open** button.
- **Open.** Beside each skill and each instruction file, opens its file in the [file editor](#edit-a-file), to read.
  **Edit** inside the editor turns the file into a text box.

The service refuses a change it can't make, for example an unknown skill name. The page shows its message beside the
skill and leaves the box as the service has it.

Where the panel is opened decides whose skills it shows:

| From                                   | Shows                                              | A change affects                  |
| -------------------------------------- | -------------------------------------------------- | --------------------------------- |
| A conversation on the Job page         | The agent in that conversation                     | That agent, from its next model request |
| A role on the Roles page               | The role                                           | Agents seated with it afterwards  |
| A schedule entry on the Schedules page | The entry's role, or `bob` when the entry has none | Agents seated with it afterwards  |

### Edit a file

**Open** shows the file under the panel, with its path above it, drawn as Markdown to read. For a skill it opens the
skill's `SKILL.md`; its front matter shows as it stands, above the text. Select **Edit** to change the text in a box,
then **Save**. The service writes the file, the change reaches running agents as the table above says, and the file is
shown to read again. **Cancel** drops what you typed, and **Close** hides the file.

You can edit only these files:

- a file inside a skill folder, in the internal folder, a search path or a registered workspace's `.pi/skills`
- a file in the internal folder's `instructions` folder
- the context files of a registered workspace and of each of its parent folders: `AGENTS.override.md`, `AGENTS.md`,
  `AGENTS.MD`, `CLAUDE.md` or `CLAUDE.MD`, the names the agent reads, including a file the agent skips because another
  name in the same folder takes its place

A file that isn't UTF-8 text or is larger than 1 MiB is refused.

A file that is a symbolic link is read and saved at the link's target, wherever it is, and the link stays. Whether the
target can be read or written depends on the permissions of the account The Intern runs as, and a refusal shows the
system's reason.

A save through a link replaces the target file with a new one. A target that another account owned becomes owned by the
account The Intern runs as; its mode is kept, and so is its group where that account may set it. A target in a folder
that account can't write is refused, even when the file itself is writable. The editor never creates or deletes a file.

If the file changed on disk after the editor read it, the service refuses **Save** as a conflict. The page shows the
refusal, keeps the text you typed and offers **Use the text from disk**. Select it to replace your text with the file's
current text, then make your edit again and save. Until you select it, nothing you typed is lost and nothing on disk is
overwritten. Any other refusal shows its reason the same way and keeps your text.

## Workspaces

The Workspaces page lists the registered workspaces. To register one, give the absolute path of an existing directory
on the machine where the service runs, and select **Register**. Select **Unregister** to remove one from the list. The
service refuses a path that doesn't exist, and the page shows its message.

## Schedules

The Schedules page lists the schedule entries, each with its next due time, its recent scheduled runs linked to their
Job pages and its skipped fires with the reason. You can add, change, run now and remove an entry there. The page stays
current without a reload. [Schedules](schedules.md) describes the entries, the skip rules and the run history.

Each entry has a collapsed **Skills** control that opens the [Skills panel](#the-skills-panel) of the entry's role, or
of `bob` when the entry names none. It shows the role's skills, so you can check what a scheduled run starts with. A
change there is a change to the role and affects only agents seated afterwards.

## Reminders

The Reminders page lists every reminder, 20 at first and 20 more each time you select **More reminders**. It has
no link in the sidebar: open it with **See all** on the Front desk page's reminders card, or by its address,
`/ui/#/reminders`. The waiting reminders come first, soonest first, then the others, the newest set first. Each shows
its text, **To**, **Kind**, **Next due**, **State**, the **Reason** when it is late or wasn't sent, **Last outcome** and
where it was **Set**, with a link to the job when an agent set it from an email. Times are in the browser's local time.

**To** is the address the reminder would go to now, and reads "No address can be used" while the notice settings or the
sending account are missing. **Last outcome** names the addresses an email really went to and from.

**Cancel** on a waiting reminder opens a question, "Cancel reminder 3? No email is sent for it.", with **Keep it**
and **Cancel it**. The page stays current without a reload, so a reminder you cancel in one browser shows cancelled in
another. It has no way to set or change a reminder: ask the [front desk](front_desk.md). [Reminders](reminders.md)
describes what each state and reason means.

## Mail

The Mail page lists the mail accounts, adds an account in four steps, and gives each account a page of its own with
tabs. [Email](email.md) explains the kinds of account, the statuses, the sign-in and the triage settings in full. The
page stays current without a reload, and it does what the [`bob mail`](commands.md#mail) commands do. When the service
refuses an action, the page shows its message next to the box it concerns and changes nothing.

| Address                        | What it shows |
| ------------------------------ | ------------- |
| `/ui/#/mail`                   | The list of accounts and the notice settings. |
| `/ui/#/mail/new`               | The steps that add an account. |
| `/ui/#/mail/<name>/<tab>`      | An account's page. `<tab>` is `triage`, `senders`, `sending` or `connection`. |

### The list of accounts

Under **Email accounts**, each account is one row: its name, kind, address and status as a coloured badge, then its
triage in one line, such as "Triage on · triage role triage · 4 categories · 1 email skipped", with the time of the
last skip, and its last error when it has one. The status is `connecting`, `ready`, `needs_sign_in` or `failing`, and
it changes in the row as the service checks the account. Select a row to open the account's page.

While no account is owned, a warning stands above the rows: nobody can ask The Intern for work by email, and it can't
send mail or notices until you add one.

**Notice mail**, under the accounts, shows the **Notice address** and the **Sending account**, each "Not set" when
unset. **Change** opens the two fields, with **Save** and **Cancel**. **Clear** shows once a notice address is set and
removes both. See [The notice address](email.md#the-notice-address).

The last line of the page says that the front desk can set all of this up for you, and that passwords, client
secrets, password commands and sign-in stay with you. See [Ask the front desk](email.md#ask-the-front-desk).

### Add an account

**Add an account** opens four steps. The page keeps what you enter until the last step and creates nothing before it.
**Back** returns to the step before, and **Cancel** leaves without adding anything.

1. **Kind.** Select **Owned** or **Monitored**. Each choice says what the kind is for. The new account starts with the
   default triage categories.
2. **Provider and address.** Choose **Google**, **Microsoft** or **Another provider**, then fill in **Name of the
   account** and **Address**. For Google and Microsoft the page fills in the servers, ports and security for you; for
   another provider you fill in **IMAP host**, **IMAP port** and **IMAP security** and, for an owned account, the same
   three for SMTP. **Login** stays empty when the login is the address.
3. **Sign in.** Choose the **Sign-in**: `password`, `password_command`, `google`, `microsoft` or `microsoft_app`. The
   page then shows the fields that sign-in needs: **Password**, **Password command (one part per line)**, **Client
   ID**, **Tenant** or **Client secret**.
4. **Test the connection.** **Add the account** creates the account. If the service refuses a value, the page goes
   back to the step that holds its box and shows the refusal there. For a `google` or `microsoft` account the page
   then starts the sign-in and shows what to do: for Microsoft the address to open and the code to enter there, for
   Google a link, with the port to forward when you open it from another machine. Once the account is `ready`, the page
   tests the connection. For any other sign-in it tests the connection at once. The result reads `IMAP: logged in`
   or `IMAP: failed` with the reason, and the same for SMTP when the account has an SMTP server. **Test the
   connection** tests again, **Open the account** goes to the account's page and **All accounts** to the list.

[Sign in with Google](email.md#sign-in-with-google) and [Sign in with Microsoft](email.md#sign-in-with-microsoft)
describe the sign-in steps.

### An account's page

An account's page shows its name, kind, address and status, a link **← All accounts**, and its tabs: **Triage**,
**Senders**, **Sending** for an owned account only, and **Connection**. Each tab has an address, so you can link to it
and the browser's back button returns to the tab before. After a save the page says in one line what it saved.

**Triage** has three parts, and each saves on its own:

- **Triage.** For a monitored account, the switch **Triage new mail in this mailbox**; an owned account has no switch
  and the page says that every new email starts a triage job. **Triage role** chooses the role among the roles that
  exist. **Save** saves both. When you turn the switch on, the page reminds you that mail already in the inbox starts
  no job.
- **Instructions.** **Instructions for this mailbox** holds the account's triage instructions, and **Save
  instructions** saves them. If the file changed since the page read it, for example by a hand edit, the save is
  refused, your text stays in the box, and **Use the text from disk** replaces it with the file's text.
- **Categories.** The list says whether these are the default categories or the account's own. Each category shows
  its name, its description and what it does, such as "Hand off to accounts, move to Invoices". **Move up** and **Move
  down** reorder it, **Remove** takes it out, and **Edit** opens its fields, which **Done** closes: **Name**, **What
  to do**, **Mail that belongs here**, **Role to hand off to** for a category that hands off, and **Move the email to
  this folder**. **Add a category** adds one at the end. None of this is saved until you select **Save categories**,
  which sends the whole list once. The line that follows names each folder The Intern created, and each one the mail
  server refused.

The folder box suggests the mailbox's folders as you type, once the account is `ready`. Pick one with the arrow keys
and Enter or with the mouse; Escape closes the list. Under the box the page says whether the folder exists in the
mailbox or "is a new folder, created when you save". Leave the box empty to keep the email in the inbox. If the page
can't read the mailbox's folders, it says why above the tabs. See [Category folders](email.md#category-folders).

**Senders** holds **Blocked senders**, with the number of emails the account skipped and the time of the last one,
and **Trusted senders**, which have no effect on a monitored account. Type an address or an `@domain` in the box and
select **Add**, or press Enter; select the ✕ of an entry to remove it. Each change is saved at once. See
[Blocked and trusted senders](email.md#blocked-and-trusted-senders).

**Sending**, for an owned account, says whether the account can send and through which SMTP server, and holds the
allowlist under **Who The Intern may write to**. You add and remove entries as on the Senders tab. See
[The allowlist](email.md#the-allowlist).

**Connection** shows the servers, the login, the sign-in, how often the account checks for new mail, the last check
and the last error. It has these actions:

- **Change** opens the fields of the servers, their ports and security, the login, the **Sign-in** with the fields it
  needs, and **Check interval (seconds)**. **Save** changes the account and **Cancel** drops what you typed. There is
  no field for the name, the kind or the address. Change the address with `bob mail change <name> --address`; to change
  the name or the kind, remove the account and add it again.
- **Test the connection** logs in to the account's IMAP server and, when it has one, its SMTP server, and shows the
  result as the last step of adding an account does. It sends nothing.
- **Sign in** shows only for a `google` or `microsoft` account. It starts the sign-in and shows the address and the
  code, or the link, as the last step of adding an account does. The instructions go away once the account is `ready`.
- **Remove this account** removes the account and its secrets. It asks for no confirmation. Its jobs and their saved
  mail stay. The list then says that the account was removed and links each Done job whose result reply was held; see
  [Remove an owned account](email.md#remove-an-owned-account).

A secret field, the password or the client secret, is never filled in. The service doesn't send a secret to the page.
Leave the field empty and **Save** keeps the stored secret; type a new one to replace it. The page clears the field
after each try.

## Models

The Models page shows the default model, the pi agent folder The Intern uses and the model providers. You sign in to a
provider and choose the default model here, as with the [`bob models` commands](commands.md#models). It stays current
without a reload: a change made elsewhere, such as by `bob models signout`, shows within 10 seconds.

**Default model** gives the model and its thinking level, or "None". **Change** opens a form to choose a **Model** and
a **Thinking level**; **Save** applies them and **Cancel** closes the form. The form offers only the models of the
providers you are signed in to, and **Change** is missing when there are none. Open **pi agent folder** in the same card
to see the path in use. For The Intern's own folder it says "The Intern's own folder."

The providers are in two lists. Each row gives the provider's logo, its name, how many models it has, and a "default"
mark on the provider of the default model. Open a row to see its models and their thinking levels.

- **Signed in** lists the providers you are signed in to. **Sign out** removes the sign-in, and **Replace** signs in
  again, such as with a new key.
- **Other providers** lists the rest. A provider that offers a sign-in has **Sign in**. Type in **Find a provider or
  model** to shorten this list; a provider found by its models shows only the models that match.

### Sign in on the Models page

**Sign in** or **Replace** opens a panel under the provider. Its first line is a warning: "The credentials you enter
here are sent over the network to the daemon." The connection isn't encrypted, so enter a key only on a network you
trust. The panel then follows the steps of the sign-in, as
[Models and signing in](running_the_intern.md#models-and-signing-in) describes:

- When the provider offers more than one method, you choose first: OAuth, with the provider's name, or **API key**.
- An address shows as a link. Open it in a browser.
- A code shows with the address to enter it at.
- A message shows with its links, when it has any.
- A field asks for a value. Type it and select **Send**. A key shows as dots, and the page clears the field once you
  send it and never shows it again.
- A choice shows as buttons. Select one.

The panel says "Signed in to" the provider when the sign-in works, or shows the reason it failed. **Close** closes the
panel, and the provider then moves to **Signed in**. Closing it while a sign-in is running cancels the sign-in.

To sign in with a browser on another machine, open the address there. When the sign-in ends in that browser on an
address that doesn't load, copy the redirect address from its address bar, or the code the page shows, and paste it
into the field of the panel. See [Models and signing in](running_the_intern.md#models-and-signing-in).

### An external pi agent folder

When The Intern uses a pi agent folder that isn't its own, the page shows the folder's path and says "This folder is
managed with pi", with a link to **pi's documentation**. It has no **Sign in**, **Sign out**, **Replace** or
**Change**. Sign in and choose the default model with pi, as its documentation describes.

## Status

The Status page tells you first whether anything needs a team member, then the service's facts, the usage in total, the
export and the available models. It stays current without a reload. Every time on the pages is in the browser's local
time: the Status page's start time, the Mail page's last check, the Schedules page's times and the emails' dates
included.

### Does anything need you

The heading at the top says one of three things:

- **Everything is up**: nothing needs a team member.
- **Up, with a warning**: something is wrong, but The Intern can still do its work.
- **Needs a team member**: something stops work, and you have to act.

Under it, four lines each show a mark and a state. **Service** shows the service's phase; any phase but `ready` needs a
team member. **Default model** shows the model, or "None". **Mail accounts** says "Every account
is ready" or lists each account that needs you. **Agents working** is for information only: how many worker threads are
in use of all of them, and how many conversations wait for one.

A condition is either blocking or a warning, and each says how to act on it:

- **No default model** blocks. The line gives the status's text: where the pi agent folder is, and what to do. For The
  Intern's own folder, that is to sign in to a model provider with `bob models signin <provider>` or on the Models
  page, and choose a default model there. For an external folder, it says the folder is managed with pi and points to
  pi's documentation. A role that has its own model still runs. The line ends with a link to the
  [Models page](#models). It goes away once a model is named, without a reload. See
  [Models and signing in](running_the_intern.md#models-and-signing-in).
- **An owned mail account** that is `failing` or `needs_sign_in` blocks. The line names the account, its kind and its
  status. Select the name to go to the Mail page, where you sign in again or fix the account.
- **A monitored mail account** that is `failing` or `needs_sign_in` is a warning, with the same name to select.
- **A pi agent error** blocks, one condition for each model that has one. It gives the model, the message, since when,
  the affected jobs and conversations, and what to do. It goes away once the error clears, without a reload. See
  [When a model request fails](running_the_intern.md#when-a-model-request-fails).

Below the conditions, **Check the connection** checks the models that have a pi agent error. It sends one short request
to each of them that The Intern knows and that something still uses. An unknown model gets no request. While the check
runs, the page says so and the button is disabled. Afterwards it says which errors cleared and which stay, each with its
latest message, and lists only those that stay. With no error, the check sends nothing and the page says that nothing
needed checking. If the service refuses the check or can't be reached, the page shows why and offers the button again.

### The service's facts

The page shows when the service started and how long ago. **Versions and folders** is folded: select it to see the
versions of The Intern and of pi, and the config, state, data and runtime directories.

### Usage

The usage in total shows the cost, the tokens in and the tokens out of every conversation. Under it, **By model** and
**By tool** list the same figures for each model and each tool. Select **Usage per conversation** to open the
[Usage report](#the-usage-report).

### Available models

The models are grouped by provider, each with its logo and the number of its models. Select a provider to open its
models, each with the thinking levels it offers. The default model is marked "default", and so is its provider.

### Export the-intern data

Select **Download** under the title "Export the-intern data". A dialog states what the file holds: every conversation
and the whole job record. It doesn't hold the configuration file. It also says that anyone who can reach the page can
take it. Select **Download** in the dialog to confirm, or **Cancel**. Your browser saves a file named
`the-intern-<instance>-<date>.sqlite`, and work goes on while it is made. If the copy fails, the page shows an error.
Only a finished download is a good backup; if your browser reports it as failed or incomplete, download again.

The page cannot import a file. To use the download on another computer or to restore it:

[Restore a copy as the database](running_the_intern.md#restore-a-copy-as-the-database) gives the steps: stop the
daemon, then run [`bob import <file>`](commands.md#bob-import-file) with the downloaded file. Back up `config.toml` on
its own.

## The Usage report

The Usage report, at `/ui/#/usage`, lists each conversation that holds usage. Open it with **Usage per conversation** on
the [Status](#status) page; the sidebar has no link to it.

Each row shows the conversation's name, the models it used, its tokens in, its tokens out and its cost. A conversation
is named by what it belongs to: **Front desk** for the front desk; the job's short number and "lead" or "invoked" for a
conversation of a job, such as `W-3 lead`, with the number linking to the Job page; "Conversation" and its identifier
for any other. When the conversation has a role, its name follows after a dot. While the page still reads a name, the
row says so. Select a row to open its figures for each model and each tool.

The costliest conversation comes first. The page shows 20 rows; select **Show more** to add 20 more while there are
more. With no usage yet, the page says "No usage yet". The report stays current without a reload: a finished run
updates it.

## The connection banner

When a page can't reach the service, for example while it restarts, it shows a banner: "The service can't be reached.
Trying to connect again; what you type is kept." The page disables its buttons and keeps any text you were typing. It
reconnects on its own. When it does, it loads fresh data, removes the banner and enables the buttons, and you can send
your kept text. You don't reload.

## The no-model banner

While pi's settings name no default model, every page of the sidebar and the Job page shows a banner: "There is no
default model. Work you send is accepted and waits for one." Its link, **Sign in on the Models page**, opens the
[Models page](#models). The banner disables no button; you can go on giving jobs and sending messages, and they wait.
After you sign in on the Models page and choose a model, the page removes the banner on its own. You don't reload. The
[Status](#status) page gives the full message.

## What the web interface does not have

- **No notifications.** It sends no pop-ups or sounds when a job blocks. Check the Board.
- **No names on actions.** Nobody enters a name. The record shows the way in, `web interface`, and the network address
  and port of the browser's connection.
- **No "show in folder".** A web page can't open a file manager. An answer's file has **Download** for the kept copy
  and **Copy path** for the original path.
- **No file browsing.** You can't open a workspace's files, except its `AGENTS.md` and `CLAUDE.md` and the skill files
  the [Skills panel](#the-skills-panel) lists. An agent's other file changes appear only in its tool calls and results.
- **No creating or deleting skill folders or files.** You edit the text of files that exist.
- **No login and no encryption.** See the warning above.
- **No setting or changing of reminders.** The Reminders page lists and cancels them. Set and change one through the
  front desk.
- **No page for knowledge sources.** It comes with its feature.
- **No import.** It stays on the command line.
- **No export to a path on the service's machine.** The browser downloads the file; use
  [`bob export <file>`](commands.md#bob-export-file) for a file on the machine itself.
- **No settings of its own.** The `[network]` section of `config.toml` sets its address and port.

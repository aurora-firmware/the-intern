# The front desk and `bob chat`

The front desk is the one standing conversation of an instance. You ask it what is being worked on, and you give it
requests for work. It turns each request into a job. This page explains what it does and doesn't do, and how you talk
to it on the Front desk web page and with `bob chat`.

## What the front desk is

Every instance has exactly one front desk. The daemon creates it the first time it starts, and it stays the same
conversation after every restart, with its history. Every team member shares it, by every way in: the command line and
the web interface. Everything anyone writes goes into one history, in the order it arrived, and the history records the
way in of each line. The front desk doesn't tell team members apart.

The front desk belongs to no job, and it never closes. Completing or cancelling a job doesn't touch it.

## What it does

![You ask the front desk, it creates a job and tells you the number, the job's agents do the work, and a notice in the chat shows when the job is Done or Blocked.](images/front_desk.svg)

The front desk is seated as the shipped `desk` role (see
[Roles, workspaces and agents sharing a job](roles_and_agents.md)). It can:

- **Answer questions about the work.** It reads jobs, conversations, the daemon's status and usage. Ask "what's
  blocked?" and it lists the Blocked jobs with their reasons.
- **Turn a request for work into a job.** It creates the job, then tells you the job's short number. A job it creates
  from a request you wrote with `bob chat` is numbered `C-n`. A job from a request through the web interface is numbered
  `W-n`. See [Giving, following and answering jobs](jobs.md#short-numbers). The job's origin records that the front
  desk created it.
- **Pass answers and steering to a job's conversations.** Ask it to tell `C-14` to use the staging database, and it
  sends your words to the job's lead conversation. Input to the lead of a Blocked job resumes the job. It can also
  stop a conversation of a job. The conversation's transcript shows that the input came through the front desk.
- **Set up and run schedules.** When you ask, it lists the schedule entries with the next due time of each, creates,
  changes and removes an entry, runs an entry now, and reads an entry's history: the jobs it started and the due times
  it skipped. It acts as you would with `bob schedules` (see [Schedules](commands.md#schedules)). A job an entry
  already started goes on after the entry is removed.
- **Set up email.** When you ask, it lists the mail accounts with their status, creates an account, and changes any
  setting of one: its instructions, its blocked and trusted senders, its allowlist, its categories, its triage switch
  and its triage role. It also tests and removes an account, and reads and sets the notice address. It acts as you
  would with `bob mail` (see [Mail](commands.md#mail)), with the same refusals: it can't remove the account that
  sends the notice mail, for example. It takes no secret; see [What it doesn't do](#what-it-doesn-t-do) and
  [Ask the front desk](email.md#ask-the-front-desk).
- **Add roles and skills.** It gives you the steps, or creates a job that does it for you. See
  [Adding roles and skills](adding_roles_and_skills.md).
- **Set and manage reminders.** When you ask, it sets a reminder, lists reminders, changes one that is waiting and
  cancels one, and it reads the machine's date to work out a date such as "Friday". A reminder is an email that The
  Intern sends on a date. See [Reminders](reminders.md).
- **Maintain jobs.** It can change a job's title, description and definition of done, add to a worklog and relate jobs.

## What it doesn't do

As shipped, the front desk never does the work itself. The `desk` role has no `read`, `write`, `edit` or `bash` tool, so
it changes no file and runs no command. If you give `desk` more tools, or seat the front desk with another role, it has
those tools; the `mail` tools are never offered to it. It edits no schedule file either: it works on schedule entries
only with its schedule tools. It can't hand off, invoke agents, or block, complete or cancel a job. To cancel a job, use
the Job page or [`bob jobs cancel`](commands.md#jobs). When you ask it for work, it creates a job and the job's agents
do the work.

Its mail settings tools change the settings of mail accounts and nothing else:

- **It takes no password, no client secret and no password command, and it starts no sign-in.** Don't type a secret
  in the chat: what you type there is sent to the model's provider and stays in the front desk's history. Enter the
  password or the client secret, or sign in, on the Mail page or with `bob mail`. If a call carries a secret anyway,
  the tool refuses it and changes nothing.
- **It creates no account whose password comes from a command.** A password command is a command the service runs,
  and the front desk runs no command. Create such an account on the Mail page or with `bob mail create`. A change
  through the front desk leaves the command of an account as it is.
- **It can't read, move, draft or send mail.** Those are the `mail` tools, which the front desk never has.

## How it knows The Intern

The front desk has the `skill` tool, like every agent, and the `desk` role starts with the skill `about-the-intern`.
When you ask how The Intern works or how to set something up, the front desk reads that skill through `skill`, and
answers from it. The tool only reads text: it needs no file tool, and the front desk still can't read any other file.
The skill is drawn from this manual, and you can edit or restore it like any shipped skill. See
[Skills and instructions](skills_and_instructions.md).

## A Done job

When a job is Done, whether completed or cancelled, all of its conversations are closed for good. The front desk can
still read them. It can't pass answers or steering to them: its tools get an error result and change nothing, and the
front desk's run goes on. More work after a Done job is a new job. Ask the front desk to create one, and to relate it
to the first.

A completed job may have an answer, the text its lead wrote for you, with the files it attached (see
[The answer](jobs.md#the-answer)). When you ask the front desk about a Done job, it reads the job, answer included, and
tells you what the answer says.

## Notices of the jobs it created

When a job the front desk created, or a scheduled run you asked it to start, is Done or Blocked, `bob chat` and the
Front desk page show a notice of it in the chat, so you don't have to ask. A notice shows when The Intern reports the
job Done or Blocked, and the page and the command put it among the front desk's lines at that time.

- **A Done notice** names the job by its short number and says how it ended, completed or cancelled. When the job has
  an answer, the notice shows the answer and the original path and size of each file attached to it. On the Front desk
  page, each file has Download and Copy path, as on the Job page. A cancelled job, a job you completed without an
  answer and a job completed before answers existed have none. For these the Front desk page and `bob chat` both
  show the Done notice without an answer.
- **A Blocked notice** names the job and gives its Blocked reason, which is its question. Every block gets one, the
  ones The Intern sets itself too.

A job you created directly, and a run you started yourself (with `bob schedules run` or on the Schedules page) or that
the schedule started, get no notice. Their answers stay with the job: follow such a run on its Job page or with
[`bob jobs follow`](commands.md#jobs).

The front desk doesn't see a notice. It isn't in the front desk's history, and the front desk takes no turn for it. To
answer a Blocked job's question, ask the front desk to pass your answer on to the job's lead, as
[What it does](#what-it-does) says.

A notice isn't kept as a line of its own. The page and the command rebuild each one from the jobs:

- **Reload and start.** After you reload the Front desk page, or when `bob chat` starts on a terminal, each notice from the
  time of the oldest front desk line shown on comes back in its place, by time, so none of the lines you see lacks its
  notice. The page leaves out the notices from before the last reset.
- **Reconnect.** After the daemon restarts, or after a feed lags and the page or `bob chat` subscribes again, the
  notices of the jobs that ended or blocked in between show once. A notice already shown doesn't show again.
- **Without a terminal.** `bob chat` writes the notice of each job that reaches Blocked or Done while it runs to
  standard error, in the lines a terminal shows. It rebuilds none at start, and standard output keeps only the front
  desk's answers. See [Chat without a terminal](#chat-without-a-terminal).

## On the web

The [Front desk](web_interface.md#front-desk) page of the web interface shows the recent conversation with the front
desk, newest first, under a message box: Enter or **Send** sends a message, Shift+Enter starts a new line, and **Stop**
ends the current answer and drops the messages still queued. **Clear conversation** starts the front desk clean, see
[Start with an empty context](#start-with-an-empty-context). The page shows the notices of the jobs the front desk
created and the scheduled runs it started. A side panel shows the Blocked jobs, whether an agent is running, the next
schedule fires and **+ Create a job directly**. The page has no conversation settings, no Redirect and no Skills
panel: to compact the front desk's context now, run `bob conversations compact <id>` with the ID
`bob conversations list` marks `front desk`.
The side panel also has a card with the next reminders: see [Reminders](reminders.md#see-reminders).

## Chat on a terminal

Run:

```
bob chat
```

On a terminal, `bob chat` shows the last lines of the front desk's history and a prompt. Type a line and press Enter to
send it. The answer prints as it streams. A line you type while the front desk is busy queues, and the front desk
answers it after the current line, even after a restart of the daemon. Ctrl-C stops the current turn and drops the
queued lines; the chat stays open. Ctrl-D waits for the answers to the lines the front desk has taken, then leaves. If
the daemon restarts, the chat reconnects on its own. While pi's settings name no default model, and the `desk` role
has no `model` of its own, your lines wait and the front desk answers them once a model is available (see
[Models and signing in](running_the_intern.md#models-and-signing-in)). They wait in the same way when its model is
[one The Intern doesn't know](running_the_intern.md#unknown-models), and the notice names that model.
If the front desk was seated with a model that became unknown, your line isn't answered: the notice says so, and you
send it again after you moved the front desk to another model. [`bob chat`](commands.md#bob-chat) gives the exact
behaviour, the messages and the exit codes.

### Start with an empty context

Run:

```
bob chat --reset
```

`--reset` empties the front desk's context before the chat opens. The front desk then answers without remembering
earlier lines. The history stays stored and you can still read it. The conversation, its seat and its number don't
change. A reset is the only way to start the front desk clean. Between resets, the daemon compacts a long context
itself.

On the Front desk page, **Clear conversation** does the same reset after one confirmation. The page shows only the
messages and notices since the last reset, so a reset made with `bob chat --reset` empties it too. Every team member
shares the front desk, so the page empties for all of them. To read the earlier lines, run
`bob conversations show <id>`.

## Chat without a terminal

When standard input or standard output isn't a terminal, `bob chat` shows no prompt, history or colour. This includes
`bob chat > answers.txt`. It sends each line of standard
input in turn, waits for the answer and prints it on standard output. A script can use it:

```
echo "what's blocked?" | bob chat
```

The output holds the front desk's answers and nothing else. A long answer can take several minutes; `bob chat` waits for
it. It exits 0 at the end of input, 3 when the daemon isn't running at the start, and 1 when the front desk has no
model: the lines then wait in the front desk and nothing is printed on standard output. [`bob
chat`](commands.md#bob-chat) gives the exact behaviour, the options and the JSON.

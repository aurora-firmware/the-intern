# Command reference

`bob` is the command line of The Intern. This page lists every command with its arguments, its options, the JSON it
prints with `--json` and the exit codes. `bob --help`, `bob <group> --help` and `bob <group> <command> --help` print the
same lists at each level.

The install script puts `bob` on your `PATH`; see [Installing and upgrading](installing.md). From a checkout of the
project, write `node src/cli/bob.ts` where this page writes `bob`, as in `node src/cli/bob.ts jobs list`.

The service decides what is valid. `bob` passes your arguments to it, prints what it answers, and keeps no
configuration file, cache or history of its own.

## Command shape

A command is a group and a verb, such as `bob jobs list`, or a top-level command, such as `bob chat`. The top-level
commands are `serve`, `status`, `usage`, `export`, `import`, `follow`, `chat`, `upgrade`, `rollback` and `uninstall`.
The groups are `jobs`, `conversations`, `roles`, `workspaces`, `models`, `schedules`, `skills`, `instructions`, `mail`,
`reminders` and `service`.

In the usage lines below, `<name>` is a required argument. Options come after the arguments and take a value unless
this page calls them a switch. Give an option once, except those marked "repeat".

The group `knowledge` is reserved for a later feature. It has no command yet: `bob knowledge list` prints that the
group isn't available yet and exits with status 2.

## Options every command shares

| Option | Effect |
| --- | --- |
| `--help` | Print the usage of that level on standard output and exit 0. Every command and group takes it. |
| `--json` | Print the service's answer as JSON instead of text. Not `serve`, `import` or the installation commands, except `service status`. |
| `--runtime-dir <value>` | The directory of the daemon's socket. Not `serve`, `import` or the installation commands. |

Every other command takes these three, and the sections below list only the options a command adds. `serve` and
`import` take their own directory flags. The installation commands are in
[Install, upgrade and remove](#install-upgrade-and-remove).

### The runtime directory

A command that calls the service reaches the daemon through the socket `bob.sock` in the runtime directory. `bob`
chooses that directory in this order:

1. The `--runtime-dir` option.
2. The environment variable `BOB_RUNTIME_DIR`. An empty value counts as not set.
3. The default runtime directory: `$XDG_RUNTIME_DIR/the-intern`, else the `run` folder inside the state directory. See
   [Where The Intern keeps its files](running_the_intern.md#where-the-intern-keeps-its-files).

Give an absolute path. When no daemon answers on the socket, the command prints
``The Intern isn't running here (<path>/bob.sock); start it with `bob serve` `` on standard error and exits with
status 3.

### Text, JSON and exit codes

By default a command prints readable text, whose wording can change between versions. With `--json` it prints the
service's answer unchanged on standard output. The names of the commands, the JSON output and the exit codes are
stable, so a script can rely on them.

Data goes to standard output. Errors, notices and hints go to standard error. Text output uses colour only when
standard output is a terminal.

Text output prints what jobs, worklogs, roles and conversations hold, and agents write some of it. `bob` removes
control sequences and control characters from that text before it prints, so text from an agent can't redraw your
screen, change the window title or set the clipboard. Where a field holds several lines, `bob jobs show`, `bob follow`
and `bob jobs follow` indent every line after the first by four spaces, so a line of data never reads as a line of
`bob`'s own. `--json` prints the data as stored; the characters U+0080 to U+009F, which some terminals read as control
sequences, are written as JSON escapes, so the value read back is the same.

A data command stops quietly, with exit 0, when the program that reads its output closes it early, as in
`bob follow | head -n 1`.

| Exit code | Meaning |
| --- | --- |
| 0 | The command succeeded. |
| 1 | The service refused or failed. Standard error holds its error code and message, as `conflict: <message>`. `bob chat` without a terminal also exits 1, with the no-model notice, when the front desk has no model. |
| 2 | A usage error: an unknown command or option, a missing or extra argument, or a reserved group. Standard error holds the usage of the group concerned, except for a reserved group, which prints one line saying the group isn't available yet. |
| 3 | The daemon can't be reached. |

`bob chat`, `bob follow` and `bob jobs follow` exit 3 when no daemon runs at the start. When the daemon is there but
starting or stopping, they print a notice on standard error and wait for it.

### JSON output

Most commands print the answer of one service operation as one JSON value. Three kinds of command print more:

- A `show` command that reads several operations prints one keyed object: each key is the name of an operation and
  each value is that operation's answer unchanged. `bob jobs show` prints the keys `jobs.get`, `jobs.worklog.list` and
  `jobs.history.list`; `bob conversations show` prints `conversations.get`, `conversations.entries` and
  `conversations.invocations`; `bob schedules show` prints `schedules.get` and `schedules.runs`. The worklog, history
  and runs are the first page as the service gives it, with a `cursor` when more follow.
- `bob usage` prints one object with the keys `total` and `conversations`: the answer of `usage.get` for the instance
  and the same answer for each conversation, by its id.
- A following command prints one JSON value per line: `bob follow`, `bob jobs follow` and `bob chat`. Each line is a
  feed snapshot, a feed delta or an answer the command reads. Read the output line by line.

`bob roles remove`, `bob workspaces unregister`, `bob schedules remove`, `bob mail remove` and
`bob conversations stop`, `reset` and `compact` print the empty object `{}`. Each command below says what else its
JSON holds.

## Run and move the instance

### `bob serve`

Run the daemon in the foreground. It takes no `--json` and no arguments. Its log goes to standard error and nothing
goes to standard output. See [Running The Intern](running_the_intern.md) for what the daemon does and its exit statuses.

Options: `--config-dir <value>`, `--state-dir <value>`, `--data-dir <value>` and `--runtime-dir <value>`, the instance
directories (see [Where The Intern keeps its files](running_the_intern.md#where-the-intern-keeps-its-files)), and the
switch `--verbose`, which writes debug lines to standard error.

### `bob status`

Print the daemon's status: its phase, versions, start time, instance directories and worker threads in use and
waiting. With `--json` it prints the answer of `daemon.status`.

For each [pi agent error](running_the_intern.md#when-a-model-request-fails) it also prints the model, the message, since
when, the affected jobs, the affected conversations and what to do. The affected jobs are the ones Blocked for a pi
agent error whose lead is on the model now. The affected conversations are the front desk and the conversations of open
jobs that are on it now, or that wait because it is their role's model and The Intern doesn't know it. The `--json`
answer holds the errors as `modelErrors`, an empty list when there is none. The exit status is 0 with or without an
error.

While pi's settings name no default model, the text ends with the daemon's notice. With The Intern's own pi agent
folder it names [`bob models signin`](#bob-models-signin-provider); with an external folder it says the folder is
managed with pi. The line is gone once a model is named, with no restart. The `--json` answer holds the
notice as `noDefaultModel`, and the default model as `defaultModel`: its `provider/id` and thinking level, or `null`
while pi's settings name none.

### `bob usage`

Print the usage per conversation and in total. Its JSON is in [JSON output](#json-output).

### `bob export <file>`

Write a copy of the database to a new file while the daemon runs. `bob` makes the file absolute against your current
directory and prints the path and size written. With `--json` it prints an object with `path` and `size`. See
[Copy the database as a backup](running_the_intern.md#copy-the-database-as-a-backup).

### `bob import <file>`

Place an exported database file as the database of a stopped instance. It runs without a daemon and takes no `--json`.
If a daemon holds the instance, or the file can't be imported, it prints the reason on standard error and exits 1. It
takes the four directory options of `bob serve`. See
[Restore a copy as the database](running_the_intern.md#restore-a-copy-as-the-database).

## Watch and talk

### `bob follow`

Print the instance feed until you press Ctrl-C, which exits 0. It prints one line for each job created, changing
status, blocked or done, and each time an agent starts or stops a run. If the daemon restarts, it prints a notice on
standard error and goes on. If the feed lags, it goes on without a notice. With `--json` it prints the feed snapshot,
then each delta.

### `bob chat`

Talk to the front desk. [The front desk and `bob chat`](front_desk.md) says what the front desk does; its behaviour
here depends on where your input comes from. Both ways print a notice for each job the front desk created and each
scheduled run it started that is Blocked or Done;
[Notices of the jobs it created](front_desk.md#notices-of-the-jobs-it-created) says which jobs get one. A run's
notice reads as any notice, with its short number `S-n`. A Blocked notice reads `C-3 blocked: <reason>`, one for
every block. A Done notice reads `C-3 completed` or
`C-3 cancelled`, then, when the job has an answer, an `Answer:` line and a `File:` line with the original path and
size of each attached file. Nothing a notice shows reaches the front desk's history.

- **On a terminal**, it shows the last lines of the front desk's history and a prompt, with the notices in their
  place by time. New notices print above the prompt while the chat is open. A line you type while the front desk is
  busy queues and is answered after the current one. The answer streams: a line still being written shows as one row,
  its last part, and when the line ends it is written whole, so a long URL or command copies as one line.
  - Ctrl-C stops the current turn, drops the queued lines and names each on standard error, so you can send it again;
    the chat stays open.
  - Ctrl-D waits for the answers to the lines the front desk has taken, prints them and exits 0. If the daemon is
    away when you press Ctrl-D, or goes away while Ctrl-D waits, the chat exits 0 and says on standard error that the
    daemon went away, naming each line not sent and each line not answered. Ctrl-C while Ctrl-D waits stops the turn
    and names the dropped lines as before, then the chat exits 0. If Ctrl-C's abort could not reach the daemon before
    Ctrl-D, the chat says so on standard error.
  - If the daemon restarts, the chat prints a notice, reconnects and prints what the front desk wrote while it was
    away, and the notices of the front desk's jobs that it missed, once each. A line typed while the daemon is away is
    sent when it returns.
  - While pi's settings name no default model and the `desk` role has no `model` of its own in `config.toml`, the
    chat prints the daemon's no-default-model notice on standard error and stays open. A line you type is accepted and
    waits, and the chat shows the `notice: <text>` entry the front desk's history holds. The front desk answers the
    waiting lines once a model is available, in the same chat; send nothing again. Ctrl-C names each line still
    unanswered as dropped.
  - When the front desk waits because its model is
    [one The Intern doesn't know](running_the_intern.md#unknown-models), the chat does the same, and
    both notices name that model. When the front desk is seated with a model that became unknown, a line isn't
    answered, and the notice says so: move the front desk to another model and send the line again.
- **Without a terminal**, such as `echo "what's blocked?" | bob chat`, or with its output redirected, such as
  `bob chat > answers.txt`, it shows no prompt, history or colour. It sends each line of standard input in turn, waits
  for the answer, prints it and exits 0 at the end of input. For a model request that failed it prints `model request
  failed: <provider's message>` on standard error; on a terminal the same line appears in the chat. If the daemon goes away after the start, it prints a
  notice on standard error, waits for the daemon and goes on. It writes the notices on standard error, in the lines a
  terminal shows, so standard output keeps only the front desk's answers. It prints none for a job that was Done
  before the command started, or for one you created yourself, and it rebuilds none at start. While pi's settings
  name no default model and the `desk` role has no `model` of its own, it submits every line without waiting for
  answers, prints the no-default-model notice once on standard error, prints nothing on standard output and exits 1.
  The lines wait in the front desk and are answered once a model is available; send nothing again. It does the same
  when the front desk waits for a model The Intern doesn't know, and the notice names that model. When the front desk
  is seated with a model that became unknown, no line is answered: it prints the notice for each line on standard
  error and exits 0 at the end of input. If no notice comes within a few seconds, it says instead that the front desk
  had no model it could use for the line. Look in the front desk before you send that line again: it may wait there or
  have an answer.

Option: the switch `--reset` empties the front desk's next context before chatting (see
[Start with an empty context](front_desk.md#start-with-an-empty-context)).

With `--json`, on a terminal the command prints the `desk.get` answer, each page of the front desk's history, the feed
snapshot and each delta; the prompt goes to standard error. Without a terminal, it prints each page of entries it reads
after sending a line.

## Jobs

`<job>` is a job's short number, such as `C-14`, in any letter case, or its ID. A job you create with `bob` has the
origin letter `C`. See [Giving, following and answering jobs](jobs.md).

### `bob jobs create <text>`

Create a job from the text of a request. It prints the new job's short number and status, such as
`C-14 created (To do)`. With `--json` it prints the job.

| Option | Meaning |
| --- | --- |
| `--title <value>` | The job's title. |
| `--role <value>` | The role of the job's lead. |
| `--model <value>` | The model of the job's lead. |
| `--thinking <value>` | The thinking level of the job's lead. |
| `--workspace <value>` | The workspace of the job's lead. |
| `--stated-by <value>` | Who stated the request. |

### `bob jobs list`

List jobs, newest first, one line each with the short number, status and title, and the Blocked reason for a Blocked
job. When more jobs match than the page holds, the last line gives the `--cursor` value that continues the listing.
With `--json` it prints an object with `jobs` and, when more follow, `cursor`.

| Option | Meaning |
| --- | --- |
| `--status <value>` | Only jobs with this status: `to_do`, `in_progress`, `blocked` or `done`. |
| `--letter <value>` | Only jobs with this origin letter. |
| `--related <value>` | Only jobs Related to this job. |
| `--schedule <value>` | Only the scheduled runs of this schedule entry. |
| `--mail <value>` | Only the jobs that came through this mail account. |
| `--category <value>` | Only the jobs with this mail category, written as on the job, letter case included. See [Categories](email.md#categories). |
| `--limit <value>` | The most jobs to list. |
| `--cursor <value>` | Continue after the cursor an earlier listing printed. |

### `bob jobs show <job>`

Show a job: its title, status, Blocked reason or resolution, description, definition of done, Related jobs, latest
worklog entries and history. A job with an answer shows an `Answer:` section before the worklog: the answer's text,
then one line for each attached file with its original path and its size in bytes. A job that came by email also shows
an `Email:` section: the account, the sender, the subject, the request mark, the mail category or `(none)`, the path
of the saved message, each attachment with its size and path, and the job's mail thread, one line per message with its
direction (`received` or `sent`), sender, recipients, subject and date. With `--json` it prints the keyed object (see
[JSON output](#json-output)); `jobs.get` holds the answer under `answer`, the email details under `email` and the mail
category under `mailCategory`.

### `bob jobs update <job>`

Change a job. Give at least one option, or the command prints the options and exits 2. It prints the changed job; with
`--json` it prints the job.

| Option | Meaning |
| --- | --- |
| `--title <value>` | The job's title. |
| `--description <value>` | The job's description. |
| `--definition-of-done <value>` | What has to be true for the job to be complete. |

### `bob jobs relate <job> <other>` and `bob jobs unrelate <job> <other>`

Relate two jobs, or remove the relation. Each prints the two changed jobs, one line each. With `--json` it prints an
object with the jobs as `a` and `b`.

### `bob jobs complete <job> <justification>` and `bob jobs cancel <job> <justification>`

Complete an In-progress job, or cancel a job, with a justification. An empty justification is refused with exit 1. Each
prints the changed job; with `--json` it prints the job.

`bob jobs complete` takes `--answer <text>`: the job's answer, the text for the person who asked, which a job that came
by email sends to the sender as the result reply. Without it, the job completes, no reply goes out and the history says
"result reply not sent: no answer". `--mail-text` is no longer an option: it prints the usage and exits 2.

### `bob jobs answer <job> [<text>] [--mail-account <name>]`

Send text to the job's lead, with way in `command line`; it resumes a Blocked job. It prints
`sent to <number>'s lead`. With `--json` it prints an object with `submissionId`, or `{ "held": true }` when the lead
holds the text until it continues. It sends nothing and exits 1 when the job is Done (the service answers `conflict`),
when the job has no lead conversation, for example because it was cancelled before its lead started, or when no job
has that short number or ID (`not_found`).

Without `--mail-account`, the text is required: leave it out and the command prints the usage and exits 2. A job held
for a removed mail account refuses the text with `conflict` and exit 1.

`--mail-account <name>` answers a job held for a removed mail account (see
[Answer a held job](jobs.md#answer-a-held-job)). Name an owned mail account: the job's held mail goes out from it,
and the job resumes. The text is optional with it: give one only when the job's lead continues after the release,
or the service refuses it with `invalid_input`. It prints `<number> resumed`; with `--json` it prints the job.

### `bob jobs follow <job>`

Print the job's current status, then its status changes, edits and worklog entries, and the activity of each of its
conversations. A line of a conversation starts with the conversation's ID in brackets. It prints each notice entry in
a conversation as `notice: <text>`, such as the no-model notice while the conversation waits for a model, and a model
request that failed as `model request failed: <provider's message>`. It exits 0
when the job is Done, after printing its resolution and its answer, or when you press Ctrl-C. A job that is already
Done prints its resolution and its answer and exits 0. The answer is printed as in `bob jobs show`; a job with no
answer, such as a cancelled job, prints none. If the daemon restarts, it prints a notice on standard error and goes on,
and it prints the entries the job's conversations wrote while the daemon was away. Worklog entries, edits and status
changes made meanwhile are not replayed, so they are not printed afterwards; a job that was completed meanwhile prints
its resolution and its answer and exits. If a feed lags, it goes on without a notice.

With `--json` it prints the job first. A job that is already Done ends there. Otherwise it goes on with the snapshot
and each delta of the instance feed that concern the job, and the snapshot and each delta of the feed of each of its
conversations.

## Conversations

`<id>` is the ID of a conversation, as `bob conversations list` prints it. A conversation of a Done job is closed:
`send`, `stop`, `reset`, `seat` and `compact` on it print `conflict` and the service's message and exit 1. See
[Sharing a job](roles_and_agents.md#sharing-a-job).

### `bob conversations list`

List conversations, one line each with the ID, the job's ID (followed by `lead` for a lead conversation) or
`front desk`, the seat, the status and the last activity. The status is `closed`, `waiting for a worker thread`,
`running`, `parked` or `idle`. With `--json` it prints the array of conversations. Option: `--job <value>`, only the
conversations of this job.

### `bob conversations show <id>`

Show the conversation, its transcript with seat records and who sent each input, and the conversations it invoked,
each under its invoker, to any depth. A model request that failed reads `model request failed: <provider's message>`
in the transcript. With `--json` it prints the keyed object (see [JSON output](#json-output)).

### `bob conversations send <id> <text>`

Send text to a conversation, with way in `command line`. While the conversation runs, the text steers it. It prints
`steered to <id>` or `submitted to <id>`, or that the text is held until the conversation continues. With `--json` it
prints the answer of the submission. Give at most one of these switches; both together exit 2:

- `--follow-up`: deliver the text after the current run instead of steering.
- `--reject`: refuse the text with `busy` while the conversation runs.

### `bob conversations stop <id>`, `reset <id>` and `compact <id>`

`stop` aborts the conversation's current run, `reset` empties its context and `compact` compacts its context. Each
prints one line, such as `stopped <id>`. `compact` takes `--instructions <value>`: what the compaction should keep.

### `bob conversations seat <id>`

Seat the conversation in a role, with optional overrides. It prints the new seat. With `--json` it prints an object
with the new seat's `role`, `model`, `workspace` and, when set, `thinkingLevel`.

| Option | Meaning |
| --- | --- |
| `--role <value>` | The role to seat the conversation in. |
| `--model <value>` | A model, instead of the role's. |
| `--thinking <value>` | A thinking level, instead of the role's. |
| `--workspace <value>` | A registered workspace, instead of the role's. |
| `--reset` | A switch: reset the conversation to the Clean mode with the new seat. |
| `--note <value>` | The note of the reset; needs `--reset`, or the command exits 2. |

## Roles

`<name>` is a role's name. See [Roles, workspaces and agents sharing a job](roles_and_agents.md).

| Command | What it does |
| --- | --- |
| `bob roles list` | List roles: one line each with its name, whether it is shipped, changed or a team role, and its model. JSON: an object with `roles`. |
| `bob roles show <name>` | Show one role with its thinking level, workspace, tools, skills and instructions. JSON: that role. An unknown name exits 1. |
| `bob roles create <name>` | Create a role. |
| `bob roles change <name>` | Change a role. |
| `bob roles remove <name>` | Remove a team role. A shipped or seated role is refused. |
| `bob roles restore <name>` | Restore a shipped role to its shipped definition. |

`create`, `change`, `remove` and `restore` print one line, such as `reviewer created`. With `--json`, `create`,
`change` and `restore` print an object with the role under `role`.

`bob roles create` and `bob roles change` take these options. `change` sends only the options you give.

| Option | Meaning |
| --- | --- |
| `--instructions <value>` | The text of the role's instruction file. |
| `--tool <value>` | A tool the role may use; repeat for several. |
| `--skill <value>` | The name of a skill the role starts with; repeat for several. |
| `--model <value>` | The role's model. |
| `--thinking <value>` | The role's thinking level. |
| `--workspace <value>` | The role's default workspace. |

`--instructions` writes the role's instruction file, `instructions/roles/<name>.md` in the data directory.
`bob roles change` reads that file first, so a file you edited by hand since is refused as a `conflict` instead of
overwritten; run the command again to write over what it now reads. `bob roles show` prints `Instructions: missing`
when the file is gone, and `bob roles change --instructions` is then refused with a message that names the file's full
path and the remedy: `bob instructions restore <name>` for a shipped role; for a team role, create the file again by
hand, or remove the role and create it again. The other options still apply. To list the files that build a prompt,
or to enable a skill for a role, use [`bob instructions`](#instructions) and [`bob skills`](#skills).

## Workspaces

`<path>` is the absolute path of a folder. See [Workspaces](roles_and_agents.md#workspaces).

| Command | What it does |
| --- | --- |
| `bob workspaces list` | List workspaces, one line each with its path and either `registered` or `default of <role>`. JSON: an object with `workspaces`. |
| `bob workspaces register <path>` | Register a folder as a workspace. It prints `<path> registered`. JSON: an object with the `path`. |
| `bob workspaces unregister <path>` | Unregister a workspace. It prints `<path> unregistered`. |

## Models

### `bob models list`

List models and their thinking levels, one line per model. With `--json` it prints the array of models, each with
`model` and `thinkingLevels`.

The other `bob models` commands work on The Intern's own pi agent folder; the service refuses them, with exit 1 and its
reason, when the daemon uses an external folder, which you manage with pi.
[Models and signing in](running_the_intern.md#models-and-signing-in) says how the folders work.

### `bob models providers`

List the providers pi offers, with the folder in use, whether it is The Intern's own or external, and the default model.
Each provider line shows its id, its name, its sign-in methods (`oauth` or `api key`) and whether it is signed in. With
`--json` it prints the service's answer.

### `bob models signin <provider>`

Sign in to a provider in The Intern's own pi agent folder. `<provider>` is an id from `bob models providers`. It takes
no `--json`.

| Option | Meaning |
| --- | --- |
| `--method <oauth\|api_key>` | The sign-in method. Without it, a provider with one method uses it; with several, a terminal asks you to choose. |
| `--secret-stdin` | Read a secret, such as an API key, from standard input instead of the terminal. |
| `--model <provider/id>` | Answer the default-model prompt with this model. |
| `--thinking <level>` | Answer the thinking-level prompt with this level. |

It prints what you do on standard error: an address to open, a code with the address to enter it at, and messages with
their links. It then asks each prompt that no option answers: a line, a numbered choice or an option's id, or a secret
that isn't echoed. A secret is never read from an option or the environment. It prints `Signed in to <provider>.` and
exits 0 when the sign-in ends. Press Ctrl-C to cancel the sign-in; it exits 1.

Without a terminal, a prompt that no option answers cancels the sign-in and exits 1, naming the prompt. Give the secret
with `--secret-stdin`, and the default model with `--model` and `--thinking`. Without `--model`, the credential is
stored and the command exits 1 at the default-model prompt, with the provider signed in; run `bob models default` next.
For a provider with several methods, pass `--method`; without a terminal and without it, the command exits 1 before the
sign-in starts.

It exits 1 too when the service refuses or the sign-in ends `failed` or `cancelled`, with the reason on standard error.

### `bob models signout <provider>`

Remove the credential of a provider from The Intern's own pi agent folder. It prints `Signed out of <provider>.`, and a
second line when the default model was of that provider and is removed. With `--json` it prints `provider` and
`defaultModelRemoved`.

### `bob models default <provider/id> --thinking <level>`

Set the default model and its thinking level in The Intern's own pi agent folder. `--thinking` is required; without it
the command is a usage error and exits 2. It prints `Default model set to <provider/id> with thinking <level>.` With
`--json` it prints `model` and `thinkingLevel`.

## Schedules

`<name>` is a schedule entry's name. See [Schedules](schedules.md).

| Command | What it does |
| --- | --- |
| `bob schedules list` | List the entries, one line each with its name, cron expression, next due time and latest scheduled run. JSON: an object with `schedules`. |
| `bob schedules show <name>` | Show one entry and its recent runs. |
| `bob schedules create <name>` | Create an entry. |
| `bob schedules change <name>` | Change an entry. |
| `bob schedules remove <name>` | Remove an entry. |
| `bob schedules run <name>` | Start a scheduled run of the entry now. |

`show` prints the entry's values and next due time, then its recent runs, newest first: each run with its short
number, fire time, whether it was run on demand, status and resolution, and each skipped fire with its reason. With
`--json` it prints the keyed object (see [JSON output](#json-output)). An unknown name exits 1 with the service's
reason.

`create`, `change` and `remove` print one line, such as `nightly created`. With `--json`, `create` and `change` print an
object with the entry under `schedule`. `run` prints one line, such as `nightly started as S-4`; with `--json` it
prints the new job. It starts the entry's scheduled run at once, takes no key, and records the way in `command line` in
the job's origin. The service refuses it, with exit 1, when the entry has an open scheduled run (`busy`), or its model
or workspace has gone (`invalid_input`).

`bob schedules create` and `bob schedules change` take these options. `create` needs `--cron` and `--request`. `change`
sends only the options you give. The service checks every value, and a refusal exits 1.

| Option | Meaning |
| --- | --- |
| `--cron <value>` | The cron expression that says when the entry fires. |
| `--request <value>` | The request of each scheduled run. |
| `--role <value>` | The role of the run's lead. |
| `--model <value>` | The model of the run's lead. |
| `--thinking <value>` | The thinking level of the run's lead. |
| `--workspace <value>` | The workspace of the run. |

## Reminders

`<number>` is a reminder's number, the whole number the service gave it when it was set. A reminder is an email The
Intern sends at a due time; the front desk and a job's agents set them. All times print in the machine's local time,
as `2026-11-13 09:00`.

| Command | What it does |
| --- | --- |
| `bob reminders list` | List reminders, the waiting ones first, one line each with its number, the first line of its text, its recipient, its next due time and its state. JSON: an object with `reminders`, `late`, `notSent` and, when more follow, `cursor`. |
| `bob reminders show <number>` | Show one reminder: its whole text, schedule, recipient, state, origin and last outcome. JSON: the reminder. |
| `bob reminders cancel <number>` | Cancel a waiting reminder. It prints `<number> cancelled`. JSON: the reminder. |

`list` writes the state as `waiting`, `sent`, `not sent` or `cancelled`. A waiting reminder that is late reads
`waiting, late since <due time>`, and a late or not sent one ends with the reason. A reminder with no recipient address
yet reads `to (no address)`, and one with no next due time `next (none)`. When more reminders follow, the last line is
`More reminders: --cursor <cursor>`.

`show` prints these lines: `Reminder <number>`, `Text:`, `Recipient:` with the address and its kind, `When:` (`once`
with the time, or `recurring` with the cron expression), `Next due:`, `State:`, `Late:` while it is late, `Origin:`,
`Last:` once a due time has ended, and `Set:`. A reminder set from an email shows the job's short number on `Origin:`,
then `Email:` with the subject, sender and date, `Message-ID:` and `Mail account:` of the original email, as far as the
email has them. `Last:` names the due time, when it ended, the addresses, and for a reminder not sent, the reason.

`list` takes these options, and `--json` prints the service's answer unchanged:

| Option | Meaning |
| --- | --- |
| `--state <value>` | Only reminders in this state: `waiting`, `sent`, `not_sent` or `cancelled`. |
| `--limit <value>` | The most reminders to list. |
| `--cursor <value>` | Continue after the cursor an earlier listing printed. |

The service checks every value. An unknown state, a number it doesn't know, and `cancel` of a reminder that isn't
waiting or whose email is being sent each exit 1 with the service's reason on standard error.

## Mail

`<name>` is a mail account's name. [Email](email.md) explains the accounts and how to set one up. No command prints a
secret.

| Command | What it does |
| --- | --- |
| `bob mail list` | List mail accounts, one line each with its name, address, kind, status, time of the last check, or `never`, and triage summary: `triage on` or `off`, the triage role and the number of categories. JSON: an object with `accounts`. |
| `bob mail show <name>` | Show the account's settings, triage switch, triage role, blocked and trusted senders, allowlist, skip count, status and last error, one per line, then its categories and its instructions. JSON: an object with the account under `account`. An unknown name exits 1. |
| `bob mail create <name>` | Create a mail account. |
| `bob mail change <name>` | Change a mail account. |
| `bob mail signin <name>` | Sign in a `google` or `microsoft` account and wait until it is ready. |
| `bob mail test <name>` | Check the login to an account's servers. |
| `bob mail remove <name>` | Remove a mail account. It prints `<name> removed`, then one line for each Done job whose result reply the removal held, with the job's short number: `<number>: its result reply was held and won't be sent`. The service refuses it, with exit 1, while the notice mail comes from the account. |
| `bob mail notices [set\|clear]` | Show the notice mail settings; with `set` or `clear`, change them. |

`test` logs in to the account's IMAP server and, when the account has one, its SMTP server, and prints one line per
server: `IMAP: ok`, or `IMAP: failed` with the server's words. With `--json` it prints an object with `imap` and, when
the account has an SMTP server, `smtp`; each holds `ok` and, for a refusal, `message`. A server that refuses the login
does not make the command exit 1: read the lines or the `ok` values.

### `bob mail show <name>`

After the settings, `show` prints these lines. [Triage](email.md#triage) explains what each setting does.

- `Triage:` is `on` or `off`. It is always `on` for an owned account, which has no switch.
- `Blocked senders:`, `Trusted senders:` and `Allowlist:` each hold the list's entries, or `(none)`.
- `Skipped emails:` holds the number of emails the account skipped because their sender is blocked and, once there
  is one, the time of the last skip.
- `Categories:` is followed by one numbered line for each category, in the account's order: its name, then in
  brackets its action, the role it hands to and its folder, then its description. The heading reads
  `Categories (the default set):` while the account uses the default set of its kind, and `Categories: (none)` for an
  account with no categories.
- `Instructions:` is followed by the account's triage instructions, each line indented, or reads
  `Instructions: (none)`.

With `--json` the account holds the same data: `triage` (a monitored account only), `triageRole`, `blocked`,
`trusted`, `allow`, `skipped` with `count` and `lastAt`, `categories`, `categoriesDefault` and `instructions`. Each
entry of `categories` holds `name`, `description`, `action` and, when set, `role` and `folder`.
[`change --categories`](#the-categories-of-an-account) takes the list in this shape. `bob mail list --json` gives each
account without `categories` and `instructions`, with the number of categories under `categoryCount`.

### How a secret is read

`bob mail create` and `bob mail change --new-secret` read a secret for an account whose `--auth` is `password`,
`google` or `microsoft_app`: the password, or the client secret of the app. No option or environment variable carries
a secret, so it stays out of your shell history and the process list.

- On a terminal, `bob` prints `Password: ` or `Client secret: ` on standard error and reads what you type without
  showing it. Press Enter to finish. Ctrl-C ends the command with exit 2.
- With `--secret-stdin`, `bob` reads all of standard input as the secret and drops one line end at its end:
  `printf '%s\n' "$PASSWORD" | bob mail create intern --secret-stdin ...`.

An account with `--auth password_command` keeps no secret. If the secret can't be read, because standard input ended or
the prompt was interrupted, the command prints why and exits 2. `change --new-secret` exits 2 for an account whose
authentication keeps no secret.

### `bob mail create <name>` and `bob mail change <name>`

`create` makes an account and prints it as `show` does. `change` sends only the options you give and prints the changed
account. With `--json` each prints an object with the account under `account`. The service checks every value, and a
refusal exits 1. A value that must be a whole number but isn't exits 2, and so does a `--triage` that is neither `on`
nor `off`.

When the change names a category folder the mailbox lacks, The Intern tries to create it (see
[Category folders](email.md#category-folders)). The command then prints one more line for each such folder,
`Folder <folder>: created` or `Folder <folder>: refused - <the server's words>`, and still exits 0. With `--json` the
object holds them under `folders`, each with `folder`, `result` and, for a refusal, `message`.

| Option | Meaning |
| --- | --- |
| `--kind <value>` | `owned` or `monitored`. |
| `--address <value>` | The account's email address. |
| `--imap-host <value>`, `--smtp-host <value>` | The IMAP and SMTP servers. |
| `--imap-port <value>`, `--smtp-port <value>` | The IMAP and SMTP ports. |
| `--imap-security <value>`, `--smtp-security <value>` | `tls`, `starttls` or `none`. |
| `--login <value>` | The login name, when it is not the address. |
| `--auth <value>` | `password`, `password_command`, `google`, `microsoft` or `microsoft_app`. |
| `--password-command <value>` | One word of the command that prints the password; repeat for each word. |
| `--client-id <value>` | The OAuth client ID. |
| `--tenant <value>` | The Microsoft tenant. |
| `--check-interval <value>` | Seconds between checks of the inbox. |
| `--triage-role <value>` | The role that triages the account's mail. |
| `--allow <value>` | An address or `@domain` to add to the allowlist; repeat for several. |
| `--triage <value>` | `on` or `off`: whether a monitored account's new mail starts triage jobs. The service refuses it for an owned account. |
| `--block <value>` | An address or `@domain` to add to the blocked senders, whose mail is skipped; repeat for several. |
| `--trust <value>` | An address or `@domain` to add to the trusted senders, who may ask an owned account for work; repeat for several. |
| `--instructions <value>` | The text of the account's triage instructions. It replaces the whole text; an empty text leaves the account without instructions. |
| `--secret-stdin` | A switch: read the secret from standard input, not the terminal. |
| `--disallow <value>` | Only `change`: an allowlist entry to remove; repeat for several. |
| `--unblock <value>` | Only `change`: a blocked sender to remove; repeat for several. |
| `--untrust <value>` | Only `change`: a trusted sender to remove; repeat for several. |
| `--categories <value>` | Only `change`: a file that holds the account's whole list of categories as JSON, or `-` for standard input. |
| `--new-secret` | Only `change`, a switch: read a new password or client secret. |

An entry to remove is written as the list holds it.

### The categories of an account

`bob mail change <name> --categories <file>` replaces the account's whole ordered list of categories in one change.
The file holds one JSON list, in the shape `bob mail show <name> --json` prints under `categories`. There are no
commands for one category: print the list, edit it and give it back.

```sh
bob mail show intern --json | jq '.account.categories' > categories.json
# Edit categories.json: add, change, remove or reorder the entries.
bob mail change intern --categories categories.json
```

With `-` in place of the file, the command reads the list from standard input:

```sh
bob mail show intern --json | jq '.account.categories | map(select(.name != "Missing information"))' \
  | bob mail change intern --categories -
```

The example uses `jq`, which is not part of The Intern. An empty list, `[]`, leaves the account with no categories.
The command checks only that the text is one JSON list, and exits 2 when it isn't or when the file can't be read. The
service checks each category by the rules of [Categories](email.md#categories): a refusal names the category and the
key, exits 1 and changes nothing. `--categories -` can't be combined with `--secret-stdin`, since both read standard
input. No option returns an account to the default set of its kind: remove the `categories` tables from the account's
section of `config.toml` and restart the service.

### `bob mail signin <name>`

Sign in an account whose `--auth` is `google` or `microsoft`, then wait until it is ready. It first prints what you do
next. For a `microsoft` account that is `Open <address> and enter the code <code>.` For a `google` account it is
`Open <address> in a browser. On another machine, forward port <port> to this one first.` It then waits, and prints
`<name> is ready` and exits 0 when the account turns `ready`. When the sign-in fails it prints
`The sign-in of <name> failed: <reason>` on standard error and exits 1. Press Ctrl-C to stop waiting; the sign-in goes
on in the daemon. An account with another `--auth` has no sign-in, and the service refuses it with exit 1.

With `--json` it prints one JSON value per line: first the answer of the start (`kind` `device_code` with `code` and
`address`, or `kind` `browser` with `address` and `port`), then the change of the account's status that ended the
wait: an object with `type` `mail_account_status`, `name`, `status` and, for a failure, `lastError`.

### `bob mail notices [set|clear]`

Show or change the notice mail settings (see [The notice address](email.md#the-notice-address)). With no action it
prints `To:` and `From:` lines, each `(none)` when unset. `set` needs both `--to <value>`, the address notices go to,
and `--from <value>`, the account they come from, or the command prints that and exits 2; it prints the new settings.
`clear` removes both and prints `notices cleared`. Any other action exits 2. With `--json`, `show` and `set` print an
object with the settings under `notice`, and `clear` prints the same object with no `to` or `from`.

## Skills

`<name>` is a skill's name and `<path>` is the absolute path of a folder. See
[Skills and instructions](skills_and_instructions.md).

| Command | What it does |
| --- | --- |
| `bob skills list` | List the skills of a role or a conversation. |
| `bob skills enable <name>` | Enable a skill for a role or a conversation. |
| `bob skills disable <name>` | Disable a skill for a role or a conversation. |
| `bob skills paths` | List the skill search paths. |
| `bob skills add-path <path>` | Add a skill search path. |
| `bob skills remove-path <path>` | Remove a skill search path. |
| `bob skills restore <name>` | Restore a shipped skill to its installed version. |

`list`, `enable` and `disable` take exactly one of `--role <value>`, the role whose skills to use, and
`--conversation <value>`, the conversation whose agent's skills to use. With none, or both, the command prints its
usage on standard error and exits 2.

`list` prints one line per skill with its name, its source (`internal`, `path <folder>` or `workspace <folder>`), the
path of its `SKILL.md` and the marks `enabled`, `edited` and `deleted`. A skill that a copy higher in priority shadows
prints an indented `shadowed:` line under the copy in use. For a conversation, the first line is `seat:` with the
agent's role, model, thinking level and workspace. Then come one `missing:` line per enabled name that no skill
matches, and one `left out:` line per skill that failed its check, with the reason. It never prints a skill's text.
With `--json` it prints an object with `skills`, `missing` and `leftOut`, and for a conversation `seat`.

`enable` and `disable` print one line, such as `code-review enabled`. With `--json` they print an object with
`enabledSkills`, the new set of names. The service refuses an unknown name, with exit 1.

`paths` lists the search paths, lowest priority first, one per line. A path that fails the check, because it is missing
or other accounts can reach it, prints `unusable:` and the reason after it. `add-path` and `remove-path` print the
paths as they stand after the change. With `--json` all three print an array of objects with `path`, `ok` and, when
`ok` is false, `reason`. The service refuses a path that isn't absolute or doesn't exist (`invalid_input`), a path
that isn't listed when you remove it (`not_found`), and a change when `config.toml` changed on disk meanwhile
(`conflict`); each exits 1. Adding a path that is already listed changes nothing and exits 0.

`restore` copies the installed version of a shipped skill back, over your edits or in place of a deleted copy, and
prints the skill as `list` does. With `--json` it prints that skill. A name that isn't a shipped skill exits 1.

## Instructions

`<name>` is `common`, `job-lifecycle` or the name of a shipped role. No instructions command prints the text of a file.

| Command | What it does |
| --- | --- |
| `bob instructions list` | List the instruction files of a role or a conversation. |
| `bob instructions restore <name>` | Restore the common prompt, a shipped role's instructions or the job-lifecycle instructions to the installed version. |

`list` takes exactly one of `--role <value>` and `--conversation <value>`, as `bob skills list` does. It prints one
line per file, in the order the prompt reads them, with its kind (`common`, `role`, `job-lifecycle` or `workspace`),
its path and the marks `shipped`, `edited` and `missing`. For a conversation that leads a job it lists `lead.md`, of
kind `job-lifecycle`, after the role's file. For a role, or a conversation that doesn't lead a job, it lists no
job-lifecycle file. With `--json` it prints an object with `files`, each with `kind`, `path`,
`shipped`, `edited` and `missing`.

`restore` copies the installed version back, as in `bob instructions restore common` or
`bob instructions restore reviewer`, and prints one line per restored file, as `list` does. With
`bob instructions restore job-lifecycle` it restores both job-lifecycle files, `lead.md` and `part.md`, and prints two
lines; the other names print one. With `--json` it prints an object with `files`, the restored files, each as `list`
gives it. A name that is none of `common`, `job-lifecycle` or a shipped role exits 1.

## Install, upgrade and remove

These commands set up and maintain the installation; [Installing and upgrading](installing.md) says what each does step
by step. They call no operation of the service, except that `bob service status` reads the running version from the
daemon, and `bob service install`, `bob upgrade` and `bob rollback` read the daemon's state while they wait for it to
be ready. They act on the instance directories and the pi agent folder that the service registration holds, not on
those of your shell. Notices, questions and errors go to standard error. Each takes `--help`, and a usage error exits
2.

| Command | What it does | Exit codes |
| --- | --- | --- |
| `bob service install` | Register the service, start it at boot and wait until it is ready. | 0 when ready. 1 when it isn't registered or isn't ready; the message names the reason and the command that shows the service's log. |
| `bob service remove` | Stop the service and remove its registration. The program and the data stay. | 0. 1 on failure. |
| `bob service status [--json]` | Show whether the service is registered, starts at boot and runs, the version it runs and the directories it uses. | 0 in every state. |
| `bob upgrade [<version>] [--yes]` | Upgrade to the latest release, or to `<version>`. It never runs by itself. | 0 when it upgraded, when you chose a fresh database, or when you already run that version. 1 when it failed and switched back or started the old version again, refused (too little free space included) or you declined. |
| `bob rollback [--yes]` | Return to the previous version and its pre-upgrade copy. | 0. 1 when it refused (too little free space included), you declined or it failed. |
| `bob uninstall [--yes] [--remove-data]` | Remove the service, the program and the `bob` link. The data stays by default. | 0. 1 on failure. |

`bob service install` and `bob service remove` take only `--help`. For `bob upgrade` and `bob rollback`, the switch
`--yes` skips the question before they stop the service; without a terminal and without `--yes`, `bob rollback`
refuses. `bob uninstall` asks whether to keep the instance's data, and keeps it by default. Its switch `--yes` doesn't
ask and keeps the data unless you give `--remove-data`, which removes the instance's directories without asking.

`bob service status --json` prints one JSON object:

| Field | Value |
| --- | --- |
| `registered` | `true` or `false`. |
| `startsAtBoot` | `true` or `false`; `false` when the service isn't registered. |
| `running` | `true` when the registered service's daemon answers, else `false`. |
| `version` | The version the running daemon reports, or `null` when it isn't running. |
| `configDir`, `stateDir`, `dataDir`, `runtimeDir` | The instance directories the registration holds, or `null` when the service isn't registered. |
| `piAgentDir` | The pi agent folder the registration holds, or `null` when the service isn't registered. |
| `piAgentDirOwn` | `true` when that is The Intern's own pi agent folder, `false` when it is an external one, or `null` when the service isn't registered. |

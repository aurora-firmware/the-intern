# Giving, following and answering jobs

A job is the unit of work you give The Intern: a request, what must be delivered, and the record of how it went. This
page explains what a job is, how it moves from To do to Done, and how you create, follow, edit, answer and end one. You
work with jobs with the [`bob jobs`](commands.md#jobs) commands, on the [Board and Job pages](web_interface.md#board) of
the web interface, or through the front desk. Under them are the job operations, which [Work with jobs over the local
socket](#work-with-jobs-over-the-local-socket) shows.

## What a job is

![A job is defined, gets what is missing, is acted on and verified, and is then Done. When something is missing it is Blocked with a question, and the answer resumes it.](images/job_life.svg)

You hand over a job as text. The Intern keeps that text exactly as you wrote it, together with where it came from, and
starts a lead agent on it. The lead is an agent of the role `bob` unless you name another role. See
[Roles, workspaces and agents sharing a job](roles_and_agents.md).

A job holds these fields:

| Field              | What it holds                                                                                |
| ------------------ | -------------------------------------------------------------------------------------------- |
| `number`           | The short number you name the job by, such as `C-14`.                                        |
| `request`          | The text you gave and where it came from. You can't change it.                               |
| `title`            | A short name. It can be empty until the lead writes one.                                     |
| `description`      | The goal, the needs, the plan and the analysis.                                              |
| `definitionOfDone` | What decides that the job is done. It can be empty until the lead writes one.                |
| `status`           | `to_do`, `in_progress`, `blocked` or `done`.                                                 |
| `blockedReason`    | What the job lacks, while it is Blocked.                                                     |
| `resolution`       | How a Done job ended: `completed` or `cancelled`, with a justification.                      |
| `answer`           | For a job completed with one: the text for the person who asked, and the files attached to it. |
| `related`          | The short numbers of the jobs Related to this one.                                           |
| `statedBy`         | A name the creator gave itself. It is kept apart from the request and is not checked.        |
| `requestMark`      | For a job that came by email only: whether its email asks The Intern for something.           |
| `email`            | For a job that came by email only: the account, the sender, the subject, the saved message and attachments, and the job's thread. |
| `createdAt`, `updatedAt`, `doneAt` | When the job was created, last changed and became Done.                      |

You can edit `title`, `description` and `definitionOfDone`. Every other field changes only through the actions below.
A job read with `bob jobs show --json` or `jobs.get` also shows its `leadConversation`, the conversation the lead works
in.

### Short numbers

A short number is a letter, a hyphen and a counter: `C-14`. The letter tells you where the job came from, and each
letter counts on its own, starting at 1. A number is never reused, even when the job is cancelled.

| Letter | Where the job came from                                   |
| ------ | --------------------------------------------------------- |
| `C`    | A request through the local socket (the command line).    |
| `W`    | A request through the network listener (the web interface). |
| `E`    | A request by email. See [Jobs that come by email](#jobs-that-come-by-email). |
| `S`    | A schedule.                                               |
| `A`    | A follow-up job, created by an agent while it worked on another job. |

Wherever an operation asks for a job, give its short number in any letter case, so `c-14` and `C-14` name the same job.

## Statuses and actions

A job has one of four statuses and moves between them only through five actions.

![Start moves a job from To do to In progress. Block moves it to Blocked and resume moves it back. Complete moves it from In progress to Done. Cancel moves it to Done from any other status.](images/job_statuses.svg)

| Status      | Meaning                                                                                  |
| ----------- | ---------------------------------------------------------------------------------------- |
| To do       | The job exists and its lead waits for a free worker thread, or for a model.              |
| In progress | The lead is working on it.                                                               |
| Blocked     | The lead lacks something and waits for an answer. No agent works on the job.             |
| Done        | The job ended, completed or cancelled. This status is final.                             |

| Action   | Moves the job                          | Who does it                                                                   |
| -------- | -------------------------------------- | ----------------------------------------------------------------------------- |
| start    | To do to In progress                   | The Intern, when the lead's first run gets a worker thread, or to block a To do job for a pi agent error. |
| block    | In progress to Blocked                 | The lead agent, or The Intern in the cases under [A Blocked job](#a-blocked-job). It needs a Blocked reason. |
| resume   | Blocked to In progress                 | The Intern, on any message to the lead, such as `bob jobs answer` or the Job page's answer, or by itself after a pi agent error. |
| complete | In progress to Done, `completed`       | The lead agent, or you with `bob jobs complete` or the Job page. It needs a definition of done and a justification; the lead also gives an answer. |
| cancel   | To do, In progress or Blocked to Done, `cancelled` | You, with `bob jobs cancel` or the Job page. It needs a justification. |

An action from a status that doesn't allow it is refused as `conflict`. An action with a missing reason or
justification, or a complete with no definition of done, is refused as `invalid_input` and names the field.

A job never goes back to To do. Done is final: you can't edit a Done job, add to its worklog, resume, complete or cancel
it. The one change still allowed is relating it to another job. More work on a finished job becomes a new job, which
may be Related to the old one.

Completing or cancelling a job closes every conversation of the job and aborts its work, so nothing stays parked or
waiting for a report. A lead that completes the job itself ends its run at that call. A closed conversation stays closed
for good. It keeps its transcript as the record of the work and lists with status `closed`. You can read it, but input
to it, withdrawing its input, and aborting, resetting, reseating or compacting it are refused as `conflict` and change
nothing. So no answer reaches the lead of a Done job.

The `complete_job` tool of the lead returns a result that isn't an error and names the job as Done. If the lead's
closed mark doesn't land after the job is written Done, the tool's result says the call was aborted, and
`bob jobs follow` can show `tool complete_job failed` for that Done job. The job stays Done and the lead's run ends.
When the commit that sets the mark fails without a storage error, the job's conversations list with a status other
than `closed` until the next start, and refuse input as `conflict`. The daemon then aborts the job's conversations
it can, and the compactions running in those whose mark landed, so no queued input runs a model turn. At the next
start, repair rule 4 closes the rest and ends their compactions. The same line can appear after a storage error or a
daemon crash during the call, once rule 4 has aborted the run. A team member's `jobs.complete` or `jobs.cancel` that
fails the same way, or whose abort of a conversation fails, tries to abort every conversation of the job, logs each
failure and still fails with `internal`. A conversation whose own abort fails keeps running until the next start.

## The definition of done

The definition of done is the one field that controls completion. It is a clear deliverable, action or end state that
tells anyone, the lead included, whether the job is done. Goal, needs, plan and analysis go in the description.

The lead's first duty is to make sure the job has a definition of done. It writes one if there is none. If it can't,
it blocks the job and says why. Before it completes the job, it checks the result against the definition of done and
states the evidence in the justification. You can write or change the definition of done yourself at any time while the
job isn't Done.

## A Blocked job

The lead blocks a job when it lacks information, a decision or access the service account doesn't have. The Blocked
reason says what is missing. A Blocked job holds no worker thread, and its lead is parked. The Intern blocks jobs too,
in the cases below. You can't block a job yourself, so Blocked never means a pause that you asked for. The lead can't
block while an agent it invoked still runs.

To answer, send the lead a message. Any message that reaches the lead of a Blocked job resumes the job: it becomes In
progress, the Blocked reason is cleared, and the lead continues with your message as its input. The old reason stays in
the job's history. Send it with `bob jobs answer <job> <text>`, with **Send answer and resume** on the Job page, through
the front desk, or with the `jobs.resume` operation shown below. A repeat of a message the lead already has, sent with
the same `requestId`, reaches the lead no second time, so it doesn't resume the job. Use a new `requestId` for a new
answer.

The Intern blocks a job on the lead's behalf in these cases, with the daemon as author in the history:

- A lead's turn ends on a [pi agent error](running_the_intern.md#when-a-model-request-fails) with the job In progress
  and nothing left to wait for. The job becomes Blocked at once, with no reminder, whether or not it has a definition of
  done. The reason names the model and the error's message, for example "pi agent error on openai-codex/gpt-5.5: You
  have hit your ChatGPT usage limit (the job reruns by itself once the error clears)". A stop you made, or mail the job
  holds for a removed account, keeps its own reason. A job that is still To do is started first and then blocked, for
  example when its lead is on a model The Intern no longer knows. If you stopped the lead of a To do job, the job stays
  To do.
- A lead's turn ends otherwise with the job In progress and nothing left to wait for, and the job has no definition of
  done. The reason is "no definition of done".
- A lead's turn ends the same way twice: the lead first gets one reminder to continue, block or complete, and when it
  stops again the reason is "the lead stopped without completing or blocking".

### When a job reruns by itself

A job that is Blocked for a pi agent error resumes without an answer once the model its lead is on has no error. The
lead gets a note that the daemon resumed the job, and the history names the daemon as author. This happens when:

- The error is cleared. A failed request's error is cleared only by a check of the connection, the `models.check`
  operation. It sends one short request to each model in use that has an error and that The Intern knows, and clears the
  error of a model that answers. An unknown model gets no request. The check also clears the error of a model that is no
  longer in use: no conversation of an open job, front desk, role or default names it. A later request that succeeds on
  the model clears nothing.
- You move the lead to a model without an error, with `bob conversations seat <id> --role <role> --model <provider/id>`.
  Only the jobs you move resume, and the error stays.
- You release a job that was also [held for a removed mail account](#answer-a-held-job), and its lead's model has no
  error by then.

If the lead's next turn fails too, the job becomes Blocked again with the new error and waits for that one to clear. If
the service stops before every job has resumed, the next start resumes the rest.

These jobs don't rerun by themselves:

- a job that is Blocked for another reason, such as a question of its lead, even when its lead is on the same model;
- a job that is held for a removed mail account, until you release it;
- a job whose lead has no model, until its role has one: the lead then gets that model and the job resumes;
- a job that was Blocked before you upgraded to the version that keeps pi agent errors.

You can still answer a job Blocked for a pi agent error, which resumes it at once. The front desk doesn't run again by
itself either: send it your message again.

### When you stop a lead

A stop you make is the exception to the reminder. When you stop the lead of an In progress job (with
`bob conversations stop <id>`, or through the front desk's stop tool) while it runs, has input queued or waits for
agents it invoked, the lead gets no reminder. Once the stop and the aborts that follow it have ended, The Intern blocks
the job with the reason "stopped by a team member", with the daemon as author in the history. This holds whatever the
job's definition of done holds, and it survives a restart of the service. Answer it as any Blocked job: any message
that reaches the lead resumes the job. Stopping an idle lead changes nothing. Stopping the lead of a Blocked job keeps
the job's reason.

When all worker threads are in use, the lead of a new job waits for one and the job stays To do. If you stop that lead,
the job stays To do with an idle lead and no reminder. The Job page offers no Stop on the lead of a To do job, but it
offers Cancel; a message to the lead starts it once a worker thread is free, and the job goes In progress.

A lead with no model of its own also waits while pi's settings name no default model, and its job stays To do until a
model is available. See [Models and signing in](running_the_intern.md#models-and-signing-in). So does a lead whose
role's model is [one The Intern doesn't know](running_the_intern.md#unknown-models), with a notice that
names the model.

## The resolution

A Done job has a resolution. Its kind is `completed` or `cancelled`, and its justification says why: for a completed job
the evidence that the definition of done is met, and for a cancelled job the reason it ended, for example "duplicate of
C-7". If The Intern can't start the lead of a new job after it wrote the job, it cancels the job with a justification
that names the refusal.

## The answer

A job's answer is the text its lead writes for the person who asked for the job. The justification is written for the
team and shows that the definition of done is met. The answer is for the asker, so it says what the asker needs to know
and leaves out short numbers, roles and file paths unless the asker asked for them.

The lead's complete tool requires an answer for every job, whatever letter its number has. The lead can also attach
files to the answer. It names paths of files its agents wrote, and a relative path counts from the lead's workspace.
When the lead completes the job, The Intern reads each file and keeps a copy with the answer. The answer holds what the
lead attached even after the workspace file changes or goes. If The Intern can't read a path as a file, the tool returns
an error that names the path, and the job stays In progress with no answer. Only the lead attaches files.

These jobs have no answer:

- A cancelled job.
- A job you completed without an answer.
- A job completed before the release that added answers.

You read the answer on the Job page, with `bob jobs show` and in `jobs.get`, and `bob jobs follow` shows it too. The
front desk's chat shows it only for the [jobs the front desk created](front_desk.md#notices-of-the-jobs-it-created)
and the scheduled runs it started. You download a kept file as [Download an answer file](#download-an-answer-file)
says. A job that came by email sends its
answer as the [result reply](#the-result-reply).

## Jobs that come by email

Every new email in the inbox of an owned mail account becomes a job. Its short number has the letter `E`. The
[Email](email.md) page explains the accounts. This section explains what such a job is and how it moves.

### A triage job

The Intern saves the email and each attachment as files, then creates the job. Its request holds the sender, the
subject, the date, the text and where the saved message and attachments are, and its lead has the account's triage
role, the shipped `triage` role unless you chose another. A job that comes by email starts as a triage job: the lead
writes the definition of done "a decision is taken about this email" first, reads the email and takes one decision.
It discards the email, records what matters and completes the job, hands a request to the role that should do the
work, or blocks the job to ask for what is missing. A request stays one job with one thread. See
[Triage](email.md#triage) and [the `triage` role](roles_and_agents.md#the-triage-role).

Nobody creates a job with the way in `email` by hand. A job that a team member or an agent creates never has the
letter `E`, whatever its text says.

### The request mark

The request mark says that the email asks The Intern for something. Only the lead of a job that came by email sets or
clears it, with its `mark_request` job tool, and only until the job is Done. Any other agent, and any job that didn't
come by email, is refused. A discarded email and an email that only informs get no mark. `jobs.get` and the Job page
show the mark, and `bob jobs show` prints it under `Email:`. The mark decides whether the sender gets a result reply.

### Questions and replies by email

When the lead of a job blocks it, it writes the Blocked reason for the team and, when the question can be mailed, a
mail text for the person who answers, as the `mailText` of its block tool. The block is refused without the mail text
in that case. The Intern mails the mail text and never the Blocked reason, to the job's sender or to the notice
address; [What The Intern sends](email.md#what-the-intern-sends) gives who gets it and when. The Blocked reason waits on
the Job page and in `bob` either way. A block The Intern makes itself, such as "no definition of done", is never
mailed.

A reply to the question resumes the job. An email in an owned inbox that answers an email of the job, by its
`In-Reply-To` or `References` header, reaches the lead as input from its sender, like any answer to a
[Blocked job](#a-blocked-job). A later reply while the job is In progress reaches the lead the same way. A reply to a
Done job becomes a new triage job related to it. An email that names no mail of a job becomes a new triage job that
relates to nothing.

### The result reply

When the lead completes a job that has the request mark, The Intern mails the job's [answer](#the-answer) to the
job's sender, with the kept copy of each file attached to it. [The result reply](email.md#the-result-reply) on the Email
page gives the rules. The completion justification is never mailed.

A job without the mark sends nothing when it completes, and a cancelled job sends nothing. When you complete a job with
the mark yourself, give an answer with `bob jobs complete <job> <justification> --answer <text>`, with the `answer` of
`jobs.complete`, or in the answer box of the Job page. Your answer has text only, with no files. Without it no reply
goes out, and the history says "result reply not sent: no answer". See
[Complete or cancel a job](#complete-or-cancel-a-job) and [What The Intern sends](email.md#what-the-intern-sends).

## The worklog and the history

Each job has two records. You read both with `jobs.get`, or page them with `jobs.worklog.list` and
`jobs.history.list`.

- **The worklog** holds the notes that agents and team members write: what was tried, what was done, what is left. It
  lets another agent take over without reading the conversation. It only grows: a correction is a new entry. An entry
  has a time, an author and its text.
- **The history** is written by The Intern. It records every change to the title, the description, the definition of
  done, the status, the Blocked reason, the resolution and the Related links, with the old value, the new value, the
  author and the time. An author is an agent (with its conversation and role), a team member (with the way in), or the
  daemon.

  A job that came by email also has one history entry with the field `mail` for each email it receives, sends, holds
  back or fails to send. Its old value is null, and its new value holds the kind, the sender, the recipients and the
  subject of the email. The daemon is the author, except for an email an agent sent through the mail tools, whose
  author is that agent. The kinds are:

  - `received`: an email that reached the job.
  - `sent`: an email sent from the job, by The Intern or by an agent.
  - `held_back`: an email the allowlist held back. The entry names the recipients that weren't allowed.
  - `may_not_have_gone_out`: an email that was being sent when the service crashed, or stopped before the send had
    finished, or whose connection to the mail server broke or timed out without an answer after the email had begun to
    go to the server, even if the server got only part of it. It is not sent again.
  - `refused`: an email the mail server permanently refused, with the server's message. A result reply too large for
    The Intern to store is refused by The Intern instead, never sent, and its entry says "refused by The Intern: too
    large to store".
  - `account_removed`: an email owed but not sent because its account was removed. For a job that came by the
    account's email, it is held until you name an account (see [Answer a held job](#answer-a-held-job)). For a job
    that didn't, and for a result reply of a Done job, it is never sent.
  - `not_sent`: a result reply not sent because the job was completed with the request mark and no answer. The entry
    says "result reply not sent: no answer".

  When The Intern starts, it checks each job against its conversations and repairs what a crash left out of step. Each
  repair is one history entry with the field `repair`, the daemon as author, an old value of null, and a new value
  `{ "rule": <1 to 4>, "did": <text> }`. The four rules are: 1, a job that isn't Done and has no lead conversation gets
  it started, and a To do job whose lead conversation never received its first input, because the daemon stopped
  between creating the conversation and submitting the input, gets that input submitted (either is cancelled if the
  start is refused); 2, a Blocked job whose lead isn't parked gets it parked;
  3, a Blocked job whose lead holds or took input since the block is set In progress and the lead continues with that
  input; 4, a Done job with a conversation that isn't closed, or that is closed but still runs, has a running
  compaction or has queued input, gets it closed and aborted.

## Related jobs and follow-up jobs

Related is a link between two different jobs of any status, in both directions. It is the only link between jobs;
there are no sub-jobs or dependencies. Relate and unrelate with `bob jobs relate` and `bob jobs unrelate`, in **Related
jobs** on the Job page, or through `jobs.relate` and `jobs.unrelate`. Relating two jobs
that are already related changes nothing.

An agent that finds more work while it works on a job creates a follow-up job with its job tools. The new job has the
letter `A` and records the job and conversation it came from. It is Related to the job it came from only when the agent
sets the create job tool's optional `related` flag.

## Work with jobs over the local socket

The [`bob jobs`](commands.md#jobs) commands and the web pages call these operations for you. Call them yourself from a
script that doesn't use `bob`. Every call is a `POST` of a JSON body to `/operations/<name>`, made with the
`application/json` content type. The local socket is `bob.sock` in the runtime directory (see [Running The
Intern](running_the_intern.md)). The examples use `curl` and set the socket once:

```
SOCKET="$XDG_RUNTIME_DIR/the-intern/bob.sock"
```

Use the path of your runtime directory if it isn't the default. A call that works answers `{"result": …}`. A call that
is refused answers `{"error": {"code": …, "message": …}}`, where the code is one of these:

| Code            | Meaning                                                                          |
| --------------- | -------------------------------------------------------------------------------- |
| `invalid_input` | A required input is missing or wrong, a guard failed or a field can't be edited. |
| `not_found`     | No job has that number.                                                          |
| `conflict`      | The action isn't allowed from the job's status, the job is Done, or the conversation is closed. |
| `busy`          | What the call needs is in use: the database during an export, an open run of a schedule entry, or a running conversation. Try again later. |
| `unavailable`   | The service is stopping.                                                         |
| `internal`      | The service failed. After a failed database write the service stops (see [Running The Intern](running_the_intern.md#start-the-service)). |

### Create a job

`jobs.create` takes `text`, the request, and these optional inputs: `title`, `statedBy`, `idempotencyKey`, `role`,
`model`, `thinkingLevel` and `workspace`. A role, model, thinking level or workspace that can't be used refuses the call
with `invalid_input` and leaves no job and no number.

```
curl --unix-socket "$SOCKET" -X POST -H 'Content-Type: application/json' \
  -d '{"text": "Rotate the staging TLS certificate", "title": "Rotate staging certificate"}' \
  http://localhost/operations/jobs.create
```

The answer is `{"result":{"number":"C-1",…}}`: the new job, with its lead conversation started. The job is To do until
the lead gets a worker thread, then In progress. Give an `idempotencyKey` of your choice when you may repeat the call,
for example after a timeout: the repeat returns the same job and uses no number. You can't give an `origin`: The
Intern records it from the way in you used.

### Follow jobs

List jobs, newest first. `jobs.list` takes the optional `status` (`to_do`, `in_progress`, `blocked` or `done`),
`letter` (`C`, `W`, `E`, `S` or `A`), `relatedTo` (a job), `schedule` (a schedule entry's name, for the jobs it ran),
`mailAccount` (a mail account's name, for the jobs that came through it; `bob jobs list --mail <name>` does the same),
`mailCategory` (a [mail category](email.md#categories)'s name, for the jobs that carry it;
`bob jobs list --category <name>` does the same),
`frontDesk` (`true` only: the jobs the front desk created with its create job tool and the scheduled runs it
started with its run tool), `limit` (1 to 500, 50 when you
give none) and `cursor`.
It answers a page of jobs without worklog and history, and a `cursor` for the next page when there is one:

```
curl --unix-socket "$SOCKET" -X POST -H 'Content-Type: application/json' \
  -d '{"status": "blocked", "letter": "E"}' http://localhost/operations/jobs.list
```

To list only the jobs the front desk created and the scheduled runs it started:

```
curl --unix-socket "$SOCKET" -X POST -H 'Content-Type: application/json' \
  -d '{"frontDesk": true}' http://localhost/operations/jobs.list
```

Read one job with its worklog and history, oldest entry first. A job with an [answer](#the-answer) also shows it as
`answer`: its `text` and its `files`, each with the original `path` and the `size` in bytes. A job with no answer has
no `answer`:

```
curl --unix-socket "$SOCKET" -X POST -H 'Content-Type: application/json' \
  -d '{"job": "C-1"}' http://localhost/operations/jobs.get
```

Count the jobs in each status with `jobs.counts`. It takes no input and answers `to_do`, `in_progress`, `blocked` and
`done`, each the number of jobs in that status. Done jobs are counted too:

```
curl --unix-socket "$SOCKET" -X POST -H 'Content-Type: application/json' \
  -d '{}' http://localhost/operations/jobs.counts
```

See what changed across all jobs with `jobs.changes.list`, newest first. It takes the optional `limit` (1 to 500, 50 when
you give none) and `cursor`. It answers a page of changes and a `cursor` for the next, older page when there is one. Each
change has `at`, the time of the change, `kind`, the job's `number` and its current `title`. The `kind` is one of
`created` (the job was created), `blocked`, `answered` (the job went from Blocked back to In progress), `completed` and
`cancelled`. A start and an edit aren't listed, nor is a worklog note or a related link. The list reaches back over every
job, also those changed before this operation existed:

```
curl --unix-socket "$SOCKET" -X POST -H 'Content-Type: application/json' \
  -d '{"limit": 20}' http://localhost/operations/jobs.changes.list
```

To follow changes as they happen, open the feed. It starts with a `snapshot` event that lists the jobs that aren't Done
with their number, title and status, then sends a `delta` event for each change: `job_created`, `job_changed`,
`job_worklog_added`, `job_status_changed` (with the Blocked reason when the job blocks) and `job_done` (with the
resolution and, when the job has an answer, the answer with the original path and size of each attached file):

```
curl -N --unix-socket "$SOCKET" 'http://localhost/feed?scope=instance'
```

### Edit a job

`jobs.update` takes `job` and any of `title`, `description` and `definitionOfDone`. Naming any other field is refused
as `invalid_input` and changes nothing. Anyone, a team member or an agent of the job, can edit; when two edits change
the same field, the later one stands and both are in the history.

```
curl --unix-socket "$SOCKET" -X POST -H 'Content-Type: application/json' \
  -d '{"job": "C-1", "definitionOfDone": "The staging site serves the new certificate and the old one is revoked."}' \
  http://localhost/operations/jobs.update
```

Add a note to the worklog with `jobs.worklog.add`, which takes `job` and `text`. Relate two jobs with `jobs.relate`,
which takes `job` and `other`; `jobs.unrelate` takes the same input.

### Answer a Blocked job

Read the job and its `blockedReason`, then call `jobs.resume` with `job` and the answer as `text`:

```
curl --unix-socket "$SOCKET" -X POST -H 'Content-Type: application/json' \
  -d '{"job": "C-1", "text": "The nightly build on ci-2, failing since Monday."}' \
  http://localhost/operations/jobs.resume
```

The job becomes In progress and the lead continues with your text. Without `text`, the lead gets a note that a team
member resumed the job. `jobs.resume` on a job that isn't Blocked is refused as `conflict`.

### Answer a held job

Removing an owned mail account holds the mail its jobs owe (see [Remove an owned
account](email.md#remove-an-owned-account)). A job that is held is Blocked, and its Blocked reason names the removed
account and the mail it owes. A held job takes no input until you release it. A message of yours to its lead, with
`bob jobs answer` without `--mail-account` or with `conversations.submit`, is refused as `conflict`, and so is
`jobs.resume` without `mailAccount`. An agent's `steer` tool and the front desk's steering tool get an error result,
and the run that called them goes on. Release the job by naming an owned account that has an SMTP host:

- On the Job page, choose the account in **Mail account** and press **Send**. When the job goes on after the release,
  the form also has your answer and the button reads **Send answer and resume**.
- On the command line, run `bob jobs answer <job> --mail-account <name>`, with the text of your answer after the job
  when the job goes on. It prints `<number> resumed`.
- With `jobs.resume`, give `job` and `mailAccount`, and `text` when the job goes on.

The held mail goes out from the account you named, and the job goes on as it was held to do: a job whose lead
completed it becomes Done, a job whose lead blocked it stays Blocked with the lead's reason, a job that was Blocked for
a pi agent error stays so until its lead's model has no error, and a job that was in progress continues with your text.
A text sent to a job whose release doesn't continue the lead is refused as `invalid_input`. Adding the removed account
again doesn't release a job. You can also cancel a held job.

A reply by email to a held job's thread reaches no lead. It becomes a new triage job related to the held job, as a
reply to a Done job does.

### Complete or cancel a job

Both take `job` and a `justification`. The lead completes a job through its own tool, so you complete one only when you
have checked the result yourself; the job must have a definition of done. `jobs.complete` takes one more optional
input, `answer`: the job's [answer](#the-answer) as text, with no files. A job that came by email and has the request
mark sends it as the result reply (see [The result reply](#the-result-reply)). Without it that job sends no reply, and
the job has no answer.

```
curl --unix-socket "$SOCKET" -X POST -H 'Content-Type: application/json' \
  -d '{"job": "C-1", "justification": "Checked: the staging site serves the new certificate.", "answer": "The staging site now serves the new certificate."}' \
  http://localhost/operations/jobs.complete

curl --unix-socket "$SOCKET" -X POST -H 'Content-Type: application/json' \
  -d '{"job": "C-2", "justification": "Duplicate of C-1."}' \
  http://localhost/operations/jobs.cancel
```

You can cancel a job in any status except Done. You can complete only a job that is In progress. A team member has no
operation to block a job.

### Download an answer file

The network listener serves each file kept with an answer as a download. Request
`GET /jobs/<job>/answer/<n>`, where `<job>` is the job's short number and `<n>` is the file's position in the answer,
counted from 1, in the order `jobs.get` lists the files. The response is the kept copy as a file attachment under the
file's name. It is the copy made when the job was completed, not the file in the workspace. Take the address from
[Running The Intern](running_the_intern.md#reach-the-intern-over-the-network):

```
curl -OJ http://<address>:<port>/jobs/C-1/answer/1
```

The route refuses these requests:

| Answer | When                                                                                              |
| ------ | ------------------------------------------------------------------------------------------------- |
| `404`  | No job has that number, the job has no answer, or `<n>` isn't a whole number from 1 that the answer holds. |
| `503`  | The service is starting or stopping.                                                              |

A download that fails after it began ends with the connection closed before the whole file arrived, so check the size.
The local socket has no such route and answers `404`. The operation behind it, `jobs.answer.read`, is served only at
this route; a `POST` to `/operations/jobs.answer.read` is refused as `invalid_input`.

### Export and import

`jobs.export` copies the whole database to a new file while The Intern keeps working, as [`bob
export`](commands.md#bob-export-file) does. [Copy the database as a
backup](running_the_intern.md#copy-the-database-as-a-backup) says what the copy holds and what you back up on your own:

```
curl --unix-socket "$SOCKET" -X POST -H 'Content-Type: application/json' \
  -d '{"path": "/home/you/backups/the-intern.sqlite"}' http://localhost/operations/jobs.export
```

The answer is the path and the size written. The path must be absolute and name a file that doesn't exist yet in a
folder that does.

The import step places an exported file as the database of an instance that has none. It runs while the service is
stopped, as [`bob import <file>`](commands.md#bob-import-file). See
[Restore a copy as the database](running_the_intern.md#restore-a-copy-as-the-database) for the steps and what it
checks.

## What jobs don't do

- **No priorities, due dates, estimates or time tracking.** Jobs start in the order they arrive.
- **No assignees, watchers, votes or labels.** Every team member is equal, and the lead conversation is
  the only owner a job has.
- **No reopening.** A Done job stays Done, and its conversations stay closed. More work is a new job.
- **No sub-jobs and no dependencies between jobs.** Related is the only link. To split work, the lead invokes
  other agents.
- **No blocking by a team member.** Only the lead and The Intern block a job.
- **No permissions per field or per person.** Anyone who reaches The Intern can change any editable field.
- **No syncing with outside ticket trackers.**
- **No deleting of jobs and no clean-up of old ones.** Every job is kept.
- **No conversion between incompatible versions.** An import restores a copy into a version that can read it.

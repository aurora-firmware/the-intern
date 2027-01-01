# Running The Intern

The Intern is a service that runs in the background on a machine, as one service account. It keeps your team's jobs,
conversations and queued work in a database. When the service stops or the machine restarts, the work that was running
resumes where it left off, and nothing that was queued is lost.

## Start the service

The usual way to run The Intern is as a registered service, which the machine starts at boot and restarts after a
failure. Install the program and run `bob service install`, as [Installing and upgrading](installing.md) describes.

`bob serve` runs the daemon by hand, for development or under a supervisor of your own. A daemon you start by hand
owns the instance while it runs: `bob upgrade` refuses, and a second daemon on the same instance refuses to start.
Run:

```
bob serve
```

The daemon runs in the foreground, writes its log lines to standard error and keeps running until you stop it with
`SIGTERM` or `SIGINT` (Ctrl+C). It exits with status 0 only after a requested stop. Any other exit has a non-zero
status, so a supervisor such as systemd or launchd can restart it.

When the database refuses a write to a job, the service fails that call with `internal`, leaves the job and its
history as they were, logs "job store write failed; the daemon exits", and stops within 10 seconds with a non-zero
status. It doesn't reopen the database; your supervisor restarts it.

From a checkout of the project, run `node src/cli/bob.ts serve` instead. The other commands, such as `bob status`, `bob
jobs create` and `bob chat`, are listed in the [Command reference](commands.md). `bob serve` takes these flags, all
optional:

| Flag                  | Effect                                                                  |
| --------------------- | ----------------------------------------------------------------------- |
| `--config-dir <dir>`  | Use this config directory.                                              |
| `--state-dir <dir>`   | Use this state directory.                                               |
| `--data-dir <dir>`    | Use this data directory.                                                |
| `--runtime-dir <dir>` | Use this runtime directory.                                             |
| `--verbose`           | Write more detailed log lines.                                          |

Give each directory flag an absolute path. Any other flag or argument prints the usage line and exits with status 2.

## Where The Intern keeps its files

The Intern uses four directories, each in a folder named `the-intern`:

![The program folder holds the installed versions. Apart from it, the config, state, data and runtime directories hold your instance.](images/directories.svg)

| Directory | Holds                                    | Default                                                 |
| --------- | ---------------------------------------- | ------------------------------------------------------- |
| config    | `config.toml`, with no secret in it      | `$XDG_CONFIG_HOME/the-intern`, else `~/.config/the-intern` |
| state     | the database, `the-intern.sqlite`, the secrets store in `secrets`, the saved mail in `mail` and the pi agent folder in `pi-agent` | `$XDG_STATE_HOME/the-intern`, else `~/.local/state/the-intern` |
| data      | the default workspaces of your roles, the internal folder and `shipped-files.json` | `$XDG_DATA_HOME/the-intern`, else `~/.local/share/the-intern` |
| runtime   | the socket's directory and the `bob` launcher in `bin` | `$XDG_RUNTIME_DIR/the-intern`, else the `run` folder inside the state directory |

The runtime fallback matters on macOS and under launchd, which don't set `XDG_RUNTIME_DIR`. A registered service uses
the directories its registration fixed, whatever its environment holds later; see
[Which directories the service uses](installing.md#which-directories-the-service-uses).

The data directory holds more than workspaces:

- **The internal folder.** The text The Intern ships, in `instructions/` and `skills/`: the common prompt, each role's
  instructions and the shipped skills. You read and edit these files in place. See
  [Skills and instructions](skills_and_instructions.md#the-internal-folder).
- **`shipped-files.json`.** The service's record of the shipped files it last copied. It decides which files you edited.
  Don't edit, move or delete it. See [The record of shipped files](skills_and_instructions.md#the-record-of-shipped-files).

The state directory holds the database and other files The Intern keeps for itself, which change between versions.
Three of them are yours to know about:

- **The secrets store.** The `secrets` folder holds the passwords, client secrets and sign-in tokens that team members
  give the instance for its [mail accounts](email.md). Only the service account can read it, like the database. No
  command, page or file shows a secret back, and the [export](#copy-the-database-as-a-backup) doesn't hold it. When
  you remove an account, its secrets go with it. At every start the service also removes the secrets of any account
  that `config.toml` no longer holds.
- **The copy of saved mail.** The `mail` folder holds one folder for each email The Intern saved, with the message and
  its attachments as files that agents read. The database is the only source of saved mail, and the folder is a copy.
  If an email's folder is missing, the service writes it again from the database at the next start. It never reads the
  copy back, so an edit to a file in a folder that is there stays as you left it and never reaches the database.

- **The pi agent folder.** The `pi-agent` folder holds The Intern's own sign-ins to model providers and the default
  model, in the files pi uses. Only the service account can read it, like the secrets store. You change it with
  [`bob models signin`](#models-and-signing-in) and the other `bob models` commands, or on the Models page. The
  [export](#copy-the-database-as-a-backup) doesn't hold it.

The runtime directory holds `bin/bob`, a launcher that the service writes at every start. An agent's `bash` tool finds
it first on `PATH`, so the `bob` an agent runs is the version of the running service and reaches this instance. Only
the service account can use it.

Don't move or delete anything else in the state, data or runtime directory while the service runs. Before you delete a
file there, find out what it is: this page and [Installing](installing.md) say what the service keeps where.

The service creates a missing directory that only its account can use. If a directory exists but isn't a directory,
belongs to another account, or is open to the group or others, the service refuses to start and names the path and the
reason. Run `chmod 700` on the directory, or choose another one with the flag.

## Copy the database as a backup

The `jobs.export` operation writes a copy of the whole database to a new file while The Intern keeps working. Give it
`path`, an absolute path to a file that doesn't exist yet in a folder that does. It returns the path and the size
written.
From the command line, run [`bob export <file>`](commands.md#bob-export-file). That is the way in for a file on the
machine itself.

The network listener also serves the same copy as a download: `GET /export` answers with the copy as a file. The
[web interface](web_interface.md#export-the-intern-data) uses it on the Status page.

- One download runs at a time. A second request while one runs is refused as `409 busy`.
- If the disk has too little free space for the copy, the request is refused as `409 conflict`.
- The service account's owner-only protection covers the copy while it is on the service's machine. The file a client
  saves is on the client's machine, and it isn't owner-only there.

- The copy holds, as committed when the copy started: the jobs with their worklogs, histories and related links; the
  answers with their kept files; the saved mail with its attachments and the mail still owed; the scheduled runs and
  skipped fires; the [reminders](reminders.md#export-import-and-rollback); and the conversations and queued work.
- It doesn't hold `config.toml`, so back that up on its own. That file holds the roles, the registered workspaces, the
  skill search paths, the schedule entries, the mail accounts, the notice address and `[network]`. It doesn't hold the
  [secrets store](#where-the-intern-keeps-its-files) either.
- It doesn't hold the internal folder: the common prompt, the role instruction files, the shipped skills and
  `shipped-files.json` stay in the data directory. Back up the data directory's `instructions` and `skills` folders and
  `shipped-files.json` together, if you want to keep your edits.
- The copy is readable only by the service account, and it never exists under its final name with wider access, not
  even while it is written.
- Running agents carry on. A write that arrives during the copy waits for it to finish.
- The copy starts when the database has no write in progress. If one is in progress, the service waits for it, up to
  about 5 seconds, so the copy can hold what was committed up to that long after the call. If the database is still in
  use then, or a write begins just as the copy starts, the call fails as `busy` saying the database is in use and
  writes nothing. Export again.
- A relative path, a path that already exists and a path in a folder that doesn't exist are refused as `invalid_input`
  naming `path`, and nothing is written.

## Restore a copy as the database

The import step places an exported file as the database of an instance that has none. Use it to move your jobs to
another computer running the same version, or to restore a backup. Run it with
[`bob import <file>`](commands.md#bob-import-file).

- Stop the instance's daemon first. The step takes the instance's single-owner lock while it runs, so it can't replace
  the database of a running daemon, and a daemon you start meanwhile refuses to start. For a registered service, note
  the directories `bob service status` shows, run `bob service remove` to stop it, move the old database away (next
  point), run `bob import` with those directories as its flags, then run `bob service install` from a shell whose
  environment chooses the same directories
  ([Which directories the service uses](installing.md#which-directories-the-service-uses)).
- The state directory must hold no database file and no `-wal` or `-shm` file. Move the old database and those files
  away yourself if you mean to replace it.
- The file's job schema and its pi-durable schema must not be newer than the version you run. The refusal names the
  schema and both versions. Use a newer release.
- A file that doesn't exist or isn't a SQLite database is refused too.
- Each refusal names its reason and changes nothing.
- The imported database is readable only by the service account, whatever the access of the file you named. The file
  you named is left as it was.
- An older job schema is migrated at the next start. The first start on the copy repairs a write that a crash cut
  short and resumes unfinished work, so importing a copy of an instance that is still running does that work twice.
  Stop that instance first, or export again after you stop it.

## The configuration file

The file is `config.toml` in the config directory. It is optional: without it, The Intern uses its built-in defaults.

- Its sections and the pages that describe them:
  - `[roles.<name>]`: [The `[roles.<name>]` tables](roles_and_agents.md#the-roles-name-tables).
  - `[workspaces]`: [The `[workspaces]` table](roles_and_agents.md#the-workspaces-table).
  - `[skills]`: [Where skills come from](skills_and_instructions.md#where-skills-come-from).
  - `[[schedule]]`: [The `[[schedule]]` section](schedules.md#the-schedule-section).
  - `[network]`: [Reach The Intern over the network](#reach-the-intern-over-the-network).
  - `[mail]` and `[[mail_account]]`: [Email](email.md).
- The file holds no secret: a password or a client secret goes into the
  [secrets store](#where-the-intern-keeps-its-files), never into the file.
- The service reads the file at start. When you edit it by hand, the edit applies at the next restart.
- If the file can't be parsed, has a key The Intern doesn't know or holds an invalid value, the service refuses to start
  and names the file, the key and the reason.
- A change you make through The Intern is checked first, then written to the file, and it applies at once. It survives
  a restart. The Intern writes the whole file again, so comments and the order of a hand edit are lost.
- After you edit the file by hand, The Intern refuses a change made through it until you restart the service, because
  it hasn't read your edit and would overwrite it. Restart, then make the change again.

## Models and signing in

The Intern signs in to a model provider itself and keeps the sign-in in its own pi agent folder, `pi-agent` in the
[state directory](#where-the-intern-keeps-its-files). You sign in through The Intern, not through pi's own command
line. Only the service account can read the folder, like the database.

Every other credential The Intern acts with, such as for a wiki, a repository or another host, is the service
account's, in that account's usual places. The exceptions are the mail account secrets in the
[secrets store](#where-the-intern-keeps-its-files) and the sign-ins to model providers in `pi-agent`. The Intern copies
no other credential into its directories.

The service starts and is reachable without a sign-in. Until a default model exists, no agent of a role without its own
model runs. That includes the [front desk](front_desk.md), which runs as the `desk` role with that role's defaults,
unless you set a `model` for `desk` in `config.toml`. A message you send and a job you start are accepted and wait with
a notice that there is no default model, and a schedule fire with no model is skipped. A role with a `model` of its own
keeps running. `bob status`, the Status page and a banner on every web page say there is no default model.

### Unknown models

The default model or a role's own model can be one The Intern doesn't know. For example, its name is mistyped in
`config.toml` or in pi's settings, or an upgrade brings a version of pi without it. The service starts all the same.

A role whose own model is unknown has no model, and it doesn't use the default model instead. A role with no model of
its own has none while the default is unknown. The work of such a role waits:

- A message you send to the front desk and a job you start are accepted. The conversation waits with one notice that
  names the model, and the job stays To do.
- An agent that another agent hands off to or invokes waits in the same way.
- A schedule entry that names no model has its fires skipped, with the reason "no model".

`bob status` and the Status page show a [pi agent error](#when-a-model-request-fails) for each unknown model, with the
conversations that wait for it. To fix it, do one of these:

- Give the role a model The Intern knows, with `bob roles change <name> --model <provider/id>` or on the Roles page.
  This applies at once.
- Choose another default model, as [Sign out and set the default model](#sign-out-and-set-the-default-model) says. For
  a folder you manage with pi, change it with pi.
- Make the model known, such as by adding it to `models.json` in the pi agent folder. The service notices it within 10
  seconds.

You don't restart the service. The waiting work then runs in the order the service accepted it, and you send nothing
again. The error goes away by itself, and the jobs it blocked run again.

A conversation that already has a model keeps it when that model becomes unknown. A message to it isn't answered, and a
notice in the conversation says so and names the model. Move the conversation to another model, then send the message
again. If it is a job's, the job becomes Blocked and [reruns by itself](jobs.md#when-a-job-reruns-by-itself) after the
move.

The service refuses a change that sets a role or a conversation to a model it doesn't know.

### When a model request fails

A pi agent error is a reason The Intern can't run model requests on a model. Either a request on the model failed, for
example because the sign-in ended, the account reached its usage limit or the provider stopped offering the model, or
a conversation is on a model The Intern doesn't know. There is one error for each model. It keeps the time of the first
failure and the message of the latest one, and it stays after a restart. The error of an unknown model also shows
when no request was made: the default model, a role or the conversation of an open job names the model. It goes away by
itself once The Intern knows the model or nothing names it any more.

When the turn of a job's lead ends on a pi agent error and the lead has nothing left to wait for, the job becomes
Blocked at once, with the model and the message as its reason. The lead gets no reminder. See
[A Blocked job](jobs.md#a-blocked-job) for the cases that keep another reason.

Run [`bob status`](commands.md#bob-status) to see each error: the model, the message, since when, the jobs it blocked,
the conversations on the model, and what to do. To find the message of one failed request, look in any of these places:

- the **Activity** tab of the Job page, or the Front desk page;
- `bob conversations show <id>`, `bob jobs follow <job>` or `bob chat`;
- the service's log, which has one `ERROR model request failed` line for each failed run, with the conversation, the
  job, the model and the message. Anything that reads like a key is replaced by `[redacted]`.

After you have fixed the cause, check the connection: open the [Status page](web_interface.md#does-anything-need-you)
of the web interface and select **Check the connection**. The service sends one short request to each model that has an
error, that The Intern knows and that something still uses, and removes the error of each model that answers. An unknown
model gets no request: its error stays while something names the model and The Intern doesn't know it. The check also
removes, with no request, the error of a model that nothing uses any more. The jobs an error blocked then
[rerun by themselves](jobs.md#when-a-job-reruns-by-itself). No timer checks the connection: the error of a failed
request stays until a team member checks, even when the provider works again. The command line has no command for the
check.

A conversation keeps its model when pi agent's default model changes. To move it to another model, seat it again with
`bob conversations seat <id> --role <role>`, adding `--model <provider/id>` for a model other than the role's.

### Sign in

Run `bob models providers` to see the providers, the folder in use and the default model. Then sign in to one:

```
bob models signin <provider>
```

You can also sign in on the Models page of the [web interface](web_interface.md#models). Either way, the sign-in goes
through these steps:

1. Choose the sign-in method, if the provider offers more than one: OAuth or an API key. The command takes it as
   `--method oauth` or `--method api_key`.
2. Follow what the sign-in shows. When it gives an address, open it in a browser. When it gives a code, enter it at the
   address shown next to it. When it asks for a key or another value, type it. A key you type isn't shown back.
   With `--secret-stdin`, the command reads the key from standard input.
3. Choose the default model, from the models the provider offers, and then its thinking level. If a default model is
   already set, the first choice is to keep it, which keeps its thinking level too. The command takes the choices as
   `--model <provider/id>` and `--thinking <level>`.

When the sign-in ends, the credential is saved and the default model applies at once, with no restart. The waiting work
runs in the order the service accepted it. If you cancel at the choice of the default model or its thinking level, the
provider stays signed in and the default stays as it was. Run `bob models default` to set it. Only one sign-in runs at
a time: a new one replaces the one that is running.

If the browser you use is on another machine, open the address there. When the sign-in finishes in that browser on an
address that doesn't load, copy the redirect address from the browser's address bar, or the code the page shows, and
paste it at the prompt of the command or the page.

The Models page shows a warning before the first prompt of every sign-in: what you type there, including a key, crosses
the network to the service as plain text. See [No login and no encryption](#reach-the-intern-over-the-network). For a
key, the command line on the machine itself doesn't cross the network.

### Sign out and set the default model

- Run `bob models signout <provider>`, or choose Sign out on the Models page, to remove a provider's credential. If the
  provider is the default model's, the default model is removed too, and new work waits with the notice that there is
  no default model. An agent that already started with the default keeps using it.
- Run `bob models default <provider/id> --thinking <level>`, or change the default on the Models page, to set the
  default model and its thinking level. The provider of the model must be signed in, and the model must support the
  thinking level.

The commands are in the [Command reference](commands.md#models).

### Use a pi agent folder of your own

To use a folder you manage with pi, set `PI_CODING_AGENT_DIR` to it. The Intern then only reads it: it takes the
default model and the sign-ins from the folder and writes nothing there. It refuses to sign in, sign out or set the
default model there, saying the folder is external and is managed with pi. The Models page shows the folder and says
the same, with no sign-in, sign-out or default-model action. Manage the folder with pi, as pi's own documentation
describes: <https://docs.pi.dev>. This manual doesn't explain it.

For `bob serve`, set the variable in the daemon's environment. A registered service takes the folder from its
registration: to change it, set the variable, then run `bob service remove` and `bob service install`. See
[Which directories the service uses](installing.md#which-directories-the-service-uses). A folder that the variable
names as the `pi-agent` folder of the state directory is the own folder.

The service reads the folder again every 10 seconds, so a sign-in, a new model or a default model you set there with pi
shows with no restart.

## Pi agent settings that take effect

The Intern reads `settings.json` in the pi agent folder. `defaultProvider` and `defaultModel` choose the default model,
and `defaultThinkingLevel` its thinking level. In the own folder, `bob models default` and the Models page write them;
in an external folder, pi does. The service reads these three again
every 10 seconds.

Of the other settings, only those in the table below take effect, and the service reads them only at start: a change
applies at the next restart. Every other pi agent setting has no effect. A value of the wrong type is left out, and the
default applies. A `settings.json` that isn't valid JSON stops the service from starting.

| Setting                        | Value                                              |
| ------------------------------ | -------------------------------------------------- |
| `transport`                    | `auto`, `sse`, `websocket` or `websocket-cached`   |
| `retry.provider.timeoutMs`     | a whole number, 0 or more                          |
| `retry.provider.maxRetries`    | a whole number, 0 or more                          |
| `retry.provider.maxRetryDelayMs` | a whole number, 0 or more                        |
| `retry.enabled`                | `true` or `false`                                  |
| `retry.maxRetries`             | a whole number, 0 or more                          |
| `retry.baseDelayMs`            | a whole number, 0 or more                          |
| `retry.maxAgentDelayMs`        | a whole number, 0 or more                          |
| `steeringMode`                 | `all` or `one-at-a-time`                           |
| `followUpMode`                 | `all` or `one-at-a-time`                           |
| `compaction.enabled`           | `true` or `false`                                  |
| `compaction.reserveTokens`     | a whole number, 0 or more                          |
| `compaction.keepRecentTokens`  | a whole number, 0 or more                          |

Compaction is automatic and on by default. When a conversation's context nears the model's context window, The Intern
summarises the older messages and keeps the most recent ones, about 20,000 tokens (`keepRecentTokens`), as they are. It
starts the summary while the agent works once fewer than about 49,000 tokens of the window are left (`reserveTokens`,
16,384 by default, plus 32,768), and makes the agent wait for it once fewer than 16,384 are left. Retry is on by
default too, with 3 retries.

## Limits you can't change

- The service runs at most 32 agent runs at once. Further work waits its turn, in order, and starts when a run finishes
  or parks. After a restart, the runs that were going resume first.
- One agent can invoke another to a depth of at most 10.
- A stop takes at most 10 seconds. If the service hasn't finished by then, it exits with a non-zero status. Queued
  and waiting work is kept either way.

## Reach The Intern over the network

On the machine, the command line reaches the service through the local socket `bob.sock` in the runtime directory. It
needs no setting.

Other computers reach The Intern through the network listener, which serves the web interface. The network listener is
off until you add a `[network]` section to `config.toml`. To open it to the computers on your local network (LAN), add:

```toml
[network]
address = "0.0.0.0"
port = 8080
```

| Key       | Value                                                                                          |
| --------- | ---------------------------------------------------------------------------------------------- |
| `address` | an IP address or a host name of the machine. `0.0.0.0` listens on every network interface.     |
| `port`    | a whole number from 1 to 65535                                                                 |

Both keys are required, and the section takes no other key. Choose a fixed port that nothing else on the machine uses.

- Without the section, The Intern listens on no network port.
- The service reads the section at start. A change applies at the next restart.
- If a key is missing, has an invalid value, or isn't one of these two, the service refuses to start and names the file,
  the key and the reason.
- If the port is in use, or the address isn't one of the machine's, the service stops during startup with an error that
  names the address, the port and the reason. Free the port or fix the address, then start the service again.

After a restart, open `http://<address>:<port>/` in a browser, with the machine's address or host name on your network,
for example `http://192.168.1.20:8080/`. It redirects to the Board, the first page of the web interface. See
[The web interface](web_interface.md) for the pages.

::: warning No login and no encryption
The network listener has no login and no encryption. Anyone who can reach its address and port can use The Intern,
with the service account's access, and what they send and receive crosses the network as plain text. Anyone who can
reach the listener can also take a copy of the whole database, with whatever agents' tool output wrote into it. Limit
who can reach that address with your network setup, for example with a firewall.
:::

## Who can use The Intern

No listener asks who you are. Everyone who can reach the service is an equal team member, and what they can do is
bounded by what the service account can do. Control who can reach the service through the machine and the network, and
give the service account only the access you want The Intern to have.

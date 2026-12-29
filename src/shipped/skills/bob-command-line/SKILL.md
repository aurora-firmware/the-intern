---

name: bob-command-line
description: "Use the `bob` commands from bash to read and manage The Intern, which covers jobs, conversations, roles, workspaces, schedules, skills and instructions. Use it when you need to look at or change something in The Intern itself."
---

# The `bob` command line

`bob` is the command line of The Intern. Run it from your `bash` tool: it reaches your own instance, as the same version
of The Intern that runs you. You need no setup, and `$BOB_RUNTIME_DIR` already points at the instance.

This skill lists the verbs and how to name things. It lists no options: they change, and the commands know them.
Run `bob <group> <command> --help` for the options of a command, and `bob <group> --help` for the commands of a group.
When you have the `about-the-intern` skill, its manual page `commands.md` describes each command: load it with the
`skill` tool, giving the name `about-the-intern` and the file `manual/commands.md`.

## How the commands behave

- Add `--json` to get a command's answer as JSON. Prefer it when you read the output with a script.
- Data goes to standard output. Errors go to standard error. The exit code is 0 for success, 1 when The Intern refused
  or failed (standard error holds the reason), 2 for a usage error and 3 when no daemon answers.
- Commands act at once and in the name of the service account, so check the id or name before you change anything.
- A command acts as a team member on the command line, not as you. For your own job, use your job tools
  (`update_job`, `block_job`, `complete_job` with its files) and `handoff`, not `bob jobs` or `bob conversations seat`:
  those skip the checks the job tools make, record a team member as the actor, and an answer they give carries no
  files.

## How to name things

- A job is its short number, such as `C-14`, or its id.
- A mail account is its name. A role, a schedule entry and a skill are their names too.
- Your own conversation is in the environment variable `$BOB_CONVERSATION_ID`. Use it wherever a command takes a
  conversation and the conversation is yours. Don't guess an id and don't read one from another source.

A conversation of a Done job is closed, and the conversation commands refuse it. Don't stop or reset your own
conversation unless the job calls for it. Changing your seat resets your enabled skills to the new role's defaults.

## Verbs

- `bob skills`: `list`, `enable`, `disable`, `paths`, `add-path`, `remove-path` and `restore`. They change what skills
  you have, from your next model request on, and the defaults of a role. `list` prints names and paths, never a skill's
  text: load a skill's text with the `skill` tool.
- `bob instructions`: `list` and `restore`. `list` prints the files that build a prompt, never their text.
- `bob jobs`: `list`, `show`, `create`, `update`, `relate`, `unrelate`, `answer`, `complete`, `cancel` and `follow`.
  `answer` sends text to a job's lead, which resumes a Blocked job. `complete` and `cancel` each need a justification,
  which is for the team and is never mailed; `complete` can also give the answer for the person who asked for the job.
- `bob conversations`: `list`, `show`, `send`, `stop`, `reset`, `seat` and `compact`.
- `bob roles`: `list`, `show`, `create`, `change`, `remove` and `restore`.
- `bob workspaces`: `list`, `register` and `unregister`.
- `bob models`: `list`, `providers`, `signin`, `signout` and `default`. `providers` lists the providers pi offers and
  the default model. `signin` signs a provider in in The Intern's own pi agent folder and answers its prompts, and
  `signout` removes the provider's credential. `default` sets the default model and its thinking level. A secret is
  read from the terminal or from standard input, never from a flag.
- `bob schedules`: `list`, `show`, `create`, `change`, `remove` and `run`.
- `bob reminders`: `list`, `show` and `cancel`.
- `bob mail`: `list`, `show`, `create`, `change`, `signin`, `test`, `remove` and `notices`. A password or client secret
  is read from the terminal or from standard input, never from a flag or the environment, and `show` never shows one.
- `bob status` shows the daemon's state, and `bob usage` shows usage per conversation and in total.

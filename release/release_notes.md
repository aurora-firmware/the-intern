# The Intern

## Install

On Linux x64 or macOS on Apple silicon, run:

```
curl -fsSL https://github.com/aurora-firmware/the-intern/releases/latest/download/install.sh | sh
```

To install this exact version, add `-s -- --version X.Y.Z` after `sh`, with this release's version. Then run
`bob service install`, and sign in with `bob models signin <provider>` or on the Models page of the web interface.

To check a bundle by hand, download it with its `.sha256` file and run `sha256sum -c` (`shasum -a 256 -c` on macOS).

## macOS on Apple silicon

macOS on Apple silicon is released like Linux, but it isn't yet verified on a real Mac. Its behaviour is covered by
unit tests only.

## In 0.29.0

A manual with figures, and one place for the web interface's appearance.

- **Figures in the manual.** The pages on jobs, roles, email, schedules, reminders, the front desk, skills, files,
  upgrades and the web interface each show their topic in a figure, some of them animated.
- **Corrected manual pages.** They now say that the triage role also serves monitored accounts, where an account's
  instructions come in the system prompt, and that the copy an upgrade takes leaves out The Intern's model sign-ins.
- **One theme folder.** The web interface takes its colours, fonts, logo, favicon and business name from
  `web/ui/theme/` alone, so another business can adopt The Intern by changing that folder in its copy of the source.
  The shipped appearance is the same as before.

The database doesn't change: 0.28.0 can still open it.

## In 0.28.0

A model that can't be used no longer stops work without telling anyone.

- **Errors you can see.** When a request to a model fails, for example because the sign-in ended or the usage limit was
  reached, every web page shows a red light on **Status**. The Status page and `bob status` give the model, the
  provider's message, since when, the affected jobs and conversations, and what to do.
- **One email when it starts.** The notice address, if you set one, gets an email each time an error starts.
- **Check the connection.** After you fix the cause, press this button on the Status page. No timer does it for you.
- **Blocked jobs rerun.** A job blocked by such an error says so, and reruns by itself once the error clears. A message
  to the front desk that failed isn't answered later: send it again.
- **An unknown model no longer stops the service.** It starts, shows the error, and holds that model's work until you
  choose a model it knows.
- **Fixed: long attachment names.** An email with an attachment whose name is longer than 255 bytes stopped the mail
  intake, and as a reply to a job it could stop the service from starting. The saved copy now gets a shorter name.
- **Fixed: the Usage report.** Its link back to Status no longer covers the heading.
- **The database can't go back.** The first start converts it, and 0.27.0 can't open it afterwards. `bob upgrade` keeps
  a copy from before. If you run The Intern another way, such as in a container, run `bob export <file>` first.

If you edited `instructions/job-lifecycle/lead.md`, the upgrade keeps your text. Copy what you want to keep, then run
`bob instructions restore job-lifecycle` to get the paragraph about jobs that rerun.

## In 0.27.0

The Intern now runs on pi 1.12.0 and Node 26.

- **pi 1.12.0**, from 1.4.0, with its newer models, such as GPT-6.2 Sol and GPT-6.2 Astra. The bundle ships Node
  26.15.1.
- **The database can't go back.** The first start converts it, and 0.26.0 can't open it afterwards.
  `bob upgrade` keeps a copy from before, and `bob rollback` returns to it without the work done since. If you run The
  Intern another way, such as in a container, run `bob export <file>` first.
- **Linux needs the library `libatomic`.** Many systems have it already. Before you install or upgrade, install the
  package `libatomic1` on Debian and Ubuntu, or `libatomic` on Fedora and RHEL. The install script refuses without it.
- **Repeated crashes.** When the service crashes four times in a row during the same model request, the run ends as
  interrupted instead of starting again. An ordinary stop or restart still resumes every run.
- **Exports wait.** An export that starts just as something is written waits for it, where it could fail before.

## In 0.26.0

Reminders, triage settings for each mail account, and triage of a monitored account's mail.

- **Reminders.** Ask the front desk to send someone an email on a date, once or on a repeating schedule, or let an agent
  set one from an email it works on. On the date The Intern sends the email itself, with no job and no model. The Front
  desk page shows a card with the next three waiting reminders and how many are late or weren't sent, and **See all**
  opens the Reminders page. `bob reminders` lists, shows and cancels them. A reminder a sender asked for goes back to
  the sender, unless the account's trusted list is set and doesn't name them: then it goes to the notice address.
- **Triage settings for each mail account.** Each account has its own instructions, its own list of categories, each
  with what to do and an optional folder, and its own blocked and trusted senders. Set them on the Mail page, with
  `bob mail change`, or by asking the front desk, which now has mail settings tools. It never takes a password. A job
  that came by email shows its category on the Job page and in `bob jobs show`, and the Board's search and
  `bob jobs list --category` find it.
- **Triage of a monitored account.** Switch it on with `--triage on`, on the Mail page or through the front desk. Each
  new email then starts a triage job that records the category, moves the email to the category's folder and
  completes with a summary. Nothing is ever sent to the email's sender or from the account.
- **A new Mail page.** It lists the accounts, adds one in four steps, and opens each account on tabs: Triage, Senders,
  Sending and Connection.
- **Fixed: an unusable credential.** When an account's password is missing or refused at the moment an email is
  sent, the email now stays owed and goes out once the account works again, and the account shows `needs_sign_in`.
  Before, the email stayed `sending` and was never sent.

Open conversations get the new tools at the next start, with no reset. If you edited the shipped `desk` or `triage`
instructions, the upgrade keeps your text: to get the new behaviour, run `bob instructions restore desk` and
`bob instructions restore triage` after you copy what you want to keep.

## In 0.25.0

The front desk helps you add roles and skills.

- **Ask the front desk.** It explains how to add a role or a skill and how to choose the skills of a role, then offers
  to have it done. When you accept, it creates a job that makes the change and checks it.
- **A manual page with the steps.** Adding roles and skills gives them for the web interface and the command line.
- **If you edited the `desk` role's instructions,** the upgrade keeps your text. To get the new behaviour, copy the
  paragraph "Help add roles and skills" from the shipped `desk.md`, or restore the file, which replaces your edits.

## In 0.24.0

The Front desk page can clear its conversation, and shows the newest message first.

- **Clear conversation.** The button empties the page and starts the front desk clean, after one confirmation, for
  every team member. The page now shows only the messages and notices since the last reset, so one made earlier with
  `bob chat --reset` counts too. Earlier messages stay stored: `bob conversations show <id>` prints them.
- **A window that scrolls.** The message box is at the top of the page, and the messages scroll under it with the newest
  first. The chat no longer folds.

## In 0.23.3

The Models page shows what a team member needs first. It takes the place of 0.23.2, which was tagged without a bundle
and can't be installed.

- **The default model first.** The page starts with the default model and **Change**, with the pi agent folder folded
  in the same card.
- **Two lists of providers.** The providers you are signed in to are apart from the others. Each row gives the
  provider's logo, its name and how many models it has, and opens to its models, as on the Status page. **Replace**
  signs in again to a provider, such as with a new key.
- **A search.** **Find a provider or model** shortens the list of the other providers.

## In 0.23.1

Fixes. A job created from an email gets one reply, a page whose first view never arrives shows the connection banner
and reconnects, a mail account's kind can't be changed by editing `config.toml`, and the Schedules page names each
entry first.

- **One reply to an email.** The triage lead no longer mails the sender what was asked for before it hands the job
  on. The result reply is the one mail the sender gets for a request, with the kept files attached.
- **A page whose feed brings nothing.** A page waited without limit for its first view of the instance and stayed
  blank when that view never came. If no view arrives within 10 seconds, the page now shows the connection banner and
  connects again.
- **A mail account's kind.** Editing an account's `kind` in `config.toml` by hand is refused at the next start, with an
  error naming the file, the account and the key, as `bob mail change` refuses it. Remove the account and add it
  again to change its kind. The Intern records each account's kind at its first start of 0.23.1.
- **The Schedules page.** Each entry's card shows the entry's name as its main text, with the sentence of when it
  runs and its cron under it.

## In 0.23.0

The Intern signs in to model providers itself, the lifecycle of a job is one editable file, a removed mail account
holds the mail its jobs still owe, and the front desk tells you when a scheduled run it started ends. Read the two
"Upgrading from 0.22.0 or earlier" sections below before you upgrade: a registered service keeps pi's folder and
refuses The Intern's sign-in until you register it again, and `carry-out-a-part` is retired.

### One spelling of the thinking option

`bob schedules create` and `bob schedules change` take `--thinking` in place of `--thinking-level`, which is gone.

### The job lifecycle in one file

The lifecycle of a job as its lead lives it is now one editable file, `instructions/job-lifecycle/lead.md` in the
data directory, and every lead's system prompt includes it. `instructions/job-lifecycle/part.md` replaces the retired
`carry-out-a-part` skill: an agent that a lead invokes gets it with its job prompt. `bob`'s default skills are now
`about-the-intern` and `bob-command-line`. `bob instructions restore job-lifecycle` restores both files.

### Signing in to model providers through The Intern

The Intern now signs in to model providers itself, from `bob models` and the new Models page of the web interface. It
keeps the sign-in in a pi agent folder of its own, `pi-agent` in the state directory, and you don't need pi's command
line. Run `bob models providers` to see the providers, then `bob models signin <provider>`. `bob models signout` removes
a sign-in, and `bob models default` sets the default model.

To keep managing the folder with pi, set `PI_CODING_AGENT_DIR` to it. The Intern then only reads that external folder:
it refuses to sign in, sign out or set the default model there.

### A removed mail account holds the mail its jobs owe

Removing a mail account no longer drops the mail its jobs still owe. A job that came by the account's email and needs
to send through it blocks when it does, and its mail is held as written. Name an owned account that can send, on the
Job page or with `bob jobs answer <job> --mail-account <name>`, and the held mail goes out from it. `bob mail remove`
and the Mail page name each Done job whose result reply was held and is never sent. A reply to a held job becomes a new
triage job.

### Notices of the scheduled runs the front desk started

When you ask the front desk to start a schedule entry's run, `bob chat` and the Front desk page show a notice when that
run is Done or Blocked, as they do for the jobs the front desk creates.

## In 0.22.0

The `gp` role is retired: `bob` now also carries out the parts of a job that another agent invokes it for, with the
`carry-out-a-part` skill among its defaults. The shipped roles are `bob`, `desk` and `triage`. Read
"Upgrading from 0.21.0 or earlier" below before you upgrade: a `[roles.gp]` table left in `config.toml` stops the
service from starting.

The front desk knows what you see: "this conversation" is the front desk, and it checks the manual before it describes
a page. The Front desk's send hint reads "Shift+Enter for new line".

The shipped instructions and skills agree with the tools agents have, and the user manual is corrected where it
disagreed with the product. The command reference is shorter, so an agent reads it whole.

`bob jobs follow` no longer prints status changes it missed while the service restarted; it prints the job's end once.

## In 0.21.0

The Front desk, the Board and the Job page have a new layout. Every other page opens with a banner that says whether
any job is Blocked, with a link to each, and whether an agent is running. **Front desk** is first in the sidebar.

The Front desk shows its conversation in a card, with a side panel beside it: the Blocked jobs, whether an agent is
running, the next schedule fires, and the form that creates a job directly.

The Board can find a job: type part of its short number, title or lead's role in **Find a job**. The counts are tiles
at the top, the cards are smaller, and an empty column says so. The Done column groups its jobs by day, and shows
today's first, with **7 days** and **All** for older ones. Recent changes and the next schedule fires sit beside the
columns.

The Job page has two columns. On the left: the **Resolution** of a Done job, with the answer for the person who asked
and its files first; the question of a Blocked job, with the box to answer it; the description, with **Edit**; the
email; and the activity, worklog and history as tabs. On the right: the details, the actions that finish the job, the
related jobs, the lead's skills and its conversation settings.

## In 0.20.1

The Status page, the Usage report and the Schedules page have a new layout. The Status page puts its health in a card:
a large light with the outcome and how long the service has run, and the four checks as tiles. Export sits in its own
card, and the usage shows large figures above its tables. The Usage report has a way back to Status.

On the Schedules page each entry is a card that reads as a sentence, such as "Every day at 02:00", with its cron, its
next due time and its recent runs as coloured dots linked to their jobs. **New schedule** and **Edit** open the form,
which has presets for common times, and **Remove** asks once. The information and the actions are the same as in
0.20.0.

## In 0.20.0

The Status page says first whether anything needs you: a red light for something that stops the work, orange for a
warning, green when nothing does, with each check beside it. It also shows the default model, the models grouped by
provider and the usage in total, by model and by tool. A new Usage report, linked from the Status page, lists the
conversations by cost, 20 at a time. Both stay current without a reload. On the control endpoint, `daemon.status` gives
the default model, and the new `usage.list` operation lists the conversations by cost.

Costs and token counts are written for people, and the Mail and Schedules pages, each email's date and a job's history
show local times. A job's history no longer shows internal field names or status codes.

Fixed: a schedule entry's form kept what you typed only until its job changed state, and Save then wrote the old
values back. A number field of a mail account that held text, such as `60s`, removed the setting and said "saved"; the
page now shows the refusal and keeps what you typed. On a Blocked job the answer box comes before the edit form, and a
redirect is confirmed. Links, labels and headings follow the brand's colours, fonts and spacing.

## Since 0.18.0: the web pages

Role instructions, skill files and agent answers are drawn as Markdown, and nothing can be typed into them until you
select **Edit**. Roles show as cards, each with its own page. A conversation reads as a chat, each tool call one line
that opens to its arguments and result. On the Front desk page, Enter sends and Shift+Enter starts a new line. The Mail
page lists the accounts, warns while no account is owned, and opens the form that adds one on request.

## Upgrading from 0.22.0 or earlier: signing in moves to The Intern

This release moves no sign-in and no default model from pi's default folder to The Intern's own folder. Nothing
migrates. Expect this:

- **A service registered by 0.22.0 or earlier.** Its registration keeps pi's default folder as an external folder. The
  service keeps working on its pi login, and The Intern's sign-in is refused for it. To move it to its own folder, run
  `bob service remove`, then `bob service install` in a shell that doesn't set `PI_CODING_AGENT_DIR`. The service then
  has its own, empty folder and no model until you sign in with `bob models signin <provider>` or on the Models page.
- **An instance started by hand without the variable**, such as the development instance. It uses its own, empty folder:
  it has no model, and its work waits, until you sign in through The Intern or set `PI_CODING_AGENT_DIR` to use an
  external folder.

## Upgrading from 0.22.0 or earlier: the job lifecycle moves to `lead.md` and `part.md`

The upgrade adds `lead.md` and `part.md` and removes the `carry-out-a-part` skill if you haven't edited it. An edited
`carry-out-a-part` stays as a skill like any other. A role whose `skills` still names it starts, `bob skills list`
shows the name as `missing:` once the skill is gone, and its invoked agents get `part.md`.

An edited `common.md`, `bob.md` or `triage.md` keeps its old lifecycle text, which repeats `lead.md`. Run
`bob instructions restore common`, `bob instructions restore bob` and `bob instructions restore triage` to get the new
text, after you copy what you want to keep.

## Upgrading from 0.21.0 or earlier: the `gp` role is retired

The shipped roles are now `bob`, `desk` and `triage`. `bob` leads jobs and also carries out the parts of a job that
another agent invokes it for, with the `carry-out-a-part` skill, which is now one of its default skills.

An upgrade maps nothing from `gp` to `bob`, so change what still names `gp` before you upgrade:

- **Schedule entries.** `bob schedules list` shows each entry's role. Run `bob schedules change <name> --role bob` for
  each entry with `gp`.
- **Open conversations.** `bob conversations list` shows each conversation's role. Run
  `bob conversations seat <id> --role bob` for each open one seated as `gp`.
- **Scripts.** Change `bob jobs create --role gp` to `--role bob`, or leave `--role` out.
- **`config.toml`.** Remove a `[roles.gp]` table. Left in, it reads as a team role, and without `tools` the service
  doesn't start.
- **Your own skill list for `bob`.** If `[roles.bob]` in `config.toml` lists `skills`, the list is yours and the upgrade
  doesn't add `carry-out-a-part` to it. Run `bob skills enable carry-out-a-part --role bob`.

The upgrade removes `instructions/roles/gp.md` if you haven't edited it, and keeps it if you have. To keep `gp` as a
role of your own, keep the edited file and give `[roles.gp]` a `tools` list.

## Upgrading from 0.17.0 or earlier: completing a job with an answer

`bob jobs complete --answer` replaces `--mail-text`. `--mail-text` has no alias: the product makes no compatibility
promise before 1.0, so change any script that passes `--mail-text` to pass `--answer`.

The complete job tool now takes an answer for every job, not only for a job that came by email. An upgrade doesn't
overwrite an instruction file you edited, so an edited `common.md` or role instruction that describes completing a job,
or names `mailText` for it, keeps its old text. Add the answer to it by hand. `bob instructions list` marks the files
you edited. `bob instructions restore` brings back the shipped text, which already has the answer, and drops your edits.

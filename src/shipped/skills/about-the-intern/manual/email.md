# Email

You can give The Intern mail accounts. An email that reaches an account The Intern owns becomes a job. Agents can
also read, sort and draft in a mailbox that belongs to a person, and The Intern can triage that mailbox's new mail when
you switch its triage on. This page explains the two kinds of account, how to set one up, how to sign in with Google
or Microsoft, how to tell triage what each mailbox is for, and what The Intern does with the mail and sends back.

## The two kinds of account

Each account has a kind. You choose it when you create the account, and you can't change it. To change the kind,
remove the account and add it again; mail the account still owes is then never sent (see
[Change, test and remove an account](#change-test-and-remove-an-account)). Adding an owned account again as
`monitored` doesn't unblock the jobs that its removal held, because a monitored account can't send.

| Kind        | Whose mailbox | What The Intern does with it |
| ----------- | ------------- | ---------------------------- |
| `owned`     | The Intern's own, such as `intern@example.com`. | Every new email in its inbox becomes a job, and The Intern may send from it. |
| `monitored` | A person's mailbox or a shared one. | Agents read, sort and draft. The Intern never sends from it. No email in it becomes a job until you switch its triage on; then each new email gets a triage job that sorts it, drafts where you say so and summarises it. See [Triage of a monitored account](#triage-of-a-monitored-account). |

Create as many accounts as you need. A role's agents use the accounts' mail only when the role's `tools` list names
`mail`, as in `tools = ["read", "mail"]`. The shipped `triage` role has it. The front desk never has it. See
[Roles, workspaces and agents sharing a job](roles_and_agents.md).

## Add an account

You can add an account in any of three ways:

- Run [`bob mail create <name>`](commands.md#bob-mail-create-name-and-bob-mail-change-name).
- Select **Add an account** on the Mail page, at `/ui/#/mail`, and follow its four steps.
  [Use the Mail page](#use-the-mail-page) describes it.
- Edit `config.toml` by hand.
- Ask the front desk. It creates the account without its secret. [Ask the front desk](#ask-the-front-desk) says what
  you then do yourself.

Anyone who can reach The Intern can add an account. See [Who can use The Intern](running_the_intern.md#who-can-use-the-intern).

A password or a client secret never goes into `config.toml`. `bob mail create` asks for it and The Intern keeps it
apart from the file, where only the service account can read it. No command, page or file shows it back.

### The `[[mail_account]]` section

Each account is one `[[mail_account]]` section in `config.toml`, in any order:

```toml
[[mail_account]]
name = "intern"
kind = "owned"
address = "intern@example.com"
imap_host = "imap.example.com"
smtp_host = "smtp.example.com"
auth = "password"
allow = ["ana@example.com", "@example.com"]
```

| Key                      | Needed | Meaning |
| ------------------------ | ------ | ------- |
| `name`                   | Yes    | The account's name: 1 to 64 letters, digits and hyphens, starting with a letter or a digit. Names are case-sensitive and unique. You can't change a name. |
| `kind`                   | Yes    | `owned` or `monitored`. |
| `address`                | Yes    | The account's email address. |
| `imap_host`              | Yes    | The IMAP server. |
| `imap_port`              | No     | 1 to 65535. Without it: 993, or 143 when `imap_security` is `starttls` or `none`. |
| `imap_security`          | No     | `tls`, `starttls` or `none`. Without it: `tls`. See [Connection security](#connection-security). |
| `smtp_host`              | No     | The SMTP server. For an owned account only. An owned account without one sends nothing. A monitored account can't have one. |
| `smtp_port`              | No     | 1 to 65535. Without it: 465, or 587 when `smtp_security` is `starttls` or `none`. |
| `smtp_security`          | No     | `tls`, `starttls` or `none`. Without it: `tls`. |
| `login`                  | No     | The login name, when it isn't the address. |
| `auth`                   | Yes    | How The Intern logs in: `password`, `password_command`, `google`, `microsoft` or `microsoft_app`. |
| `password_command`       | With `password_command` | The command that prints the password, as a list of words. Refused with any other `auth`. |
| `client_id`              | With `google`, `microsoft` and `microsoft_app` | The OAuth client ID of your app. |
| `tenant`                 | With `microsoft` and `microsoft_app` | For `microsoft`, a tenant ID, `organizations`, `consumers` or `common`. For `microsoft_app`, a tenant ID. |
| `check_interval_seconds` | No     | How often The Intern looks for new mail when the server can't tell it at once: 10 to 3600. Without it: 60. |
| `triage_role`            | No     | The role that triages its mail. Without it: `triage`. See [Triage](#triage). |
| `allow`                  | No     | For an owned account only. The addresses and domains The Intern may send to. See [The allowlist](#the-allowlist). |
| `triage`                 | No     | For a monitored account only: `true` switches its triage on. Without it: `false`. An owned account can't have it, because its mail is always triaged. |
| `blocked`                | No     | The senders whose mail The Intern skips: addresses and `@domain` entries. See [Blocked and trusted senders](#blocked-and-trusted-senders). |
| `trusted`                | No     | The senders who may ask The Intern for work through an owned account. An empty or missing list lets anyone ask. |
| `categories`             | No     | The account's triage categories, as `[[mail_account.categories]]` tables in their order. Without the key the account uses the default set of its kind. See [Categories](#categories). |

The file uses `check_interval_seconds` and `triage_role`. The command takes `--check-interval` and `--triage-role`, and
the Mail page labels them **Check interval (seconds)**, on the Connection tab, and **Triage role**, on the Triage tab.
Any other key is refused. A refusal names the account, the key and the reason. The service reads hand edits of
`config.toml` only at startup. If an account breaks a rule, the service doesn't start. See
[The configuration file](running_the_intern.md#the-configuration-file).

### Change, test and remove an account

| Command                    | What it does |
| -------------------------- | ------------ |
| `bob mail list`            | List the accounts with their status and triage summary. |
| `bob mail show <name>`     | Show one account's settings, triage switch and role, sender lists, allowlist, skip count, status and last error, then its categories and instructions. |
| `bob mail change <name>`   | Change an account. `--allow` adds an entry, `--disallow` removes one, and `--new-secret` reads a new password or client secret. [Triage](#triage) names the options for the triage settings. |
| `bob mail test <name>`     | Log in to the account's IMAP server and, when it has one, its SMTP server. It sends nothing. |
| `bob mail remove <name>`   | Remove the account, its secrets and its intake. Its jobs and their saved mail stay. Mail it still owes is held, as [Remove an owned account](#remove-an-owned-account) says. |

The [Command reference](commands.md#mail) lists every option and what each command prints. A change applies at once and
is written to `config.toml` first. A change of `address`, `imap_host` or `login` starts the account afresh: mail
already in its inbox at the next connection is left alone.

### Remove an owned account

Removing an owned account blocks no job at once. A job that came by the account's email and still owes mail through it,
such as a reply with its answer or a question to its sender, is handled as follows:

- A job that needs to send through the account blocks when it does, for example when its lead blocks it with a question
  for the sender or completes it. Its mail is held as written. The Blocked reason says which account was removed and
  what mail the job owes, and asks you to name an owned account that can send, or to cancel the job.
- The job waits until you name an owned account that has an SMTP host. Adding the removed account again doesn't resume
  it. Name the account on the Job page or with `bob jobs answer <job> --mail-account <name>`; see
  [Answer a held job](jobs.md#answer-a-held-job). The held mail then goes out from that account, after its allowlist
  has checked each recipient.
- A job that didn't come by the account's email, such as a job you created with `bob jobs create`, never has its mail
  sent through the removed account. Its owed mail is dropped, and its history gets an `account_removed` entry.
- A reminder set from the job's email is not held and not dropped. Removing the account doesn't remove any
  [reminder](reminders.md); a reminder that was to go from the removed account goes from the notice account.
- A Done job's held result reply is never sent. `bob mail remove` and the Mail page name each such job by its short
  number.

An account that you remove by editing `config.toml` gets the same handling at
the next start. The log names each Done job whose result reply it held. The handling runs once for each job, so a
later start does it no second time.

### The status of an account

Each account has a status, which `bob mail list`, `bob mail show` and the Mail page show:

| Status          | Meaning |
| --------------- | ------- |
| `connecting`    | The account hasn't been checked since you added or changed it or the service started. Wait. |
| `ready`         | Its last connection and login worked. |
| `needs_sign_in` | It has no usable secret or sign-in, or the provider refused the sign-in. Run `bob mail signin`, or give a new secret. |
| `failing`       | Something else stops it, such as an unreachable server or a refused password. `show` prints the last error. |

The Intern tries a `failing` account again after its check interval and then at longer pauses, up to 30 minutes, until
it connects. One account's trouble doesn't stop another.

## Sign in with a password

Three kinds of `auth` need no provider app.

**Password.** Use your mail provider's password for the mailbox, or an app password, which is a password the provider
makes for one program. Create the account and type the password when `bob` asks for it:

```
bob mail create intern --kind owned --address intern@example.com \
  --imap-host imap.example.com --smtp-host smtp.example.com --auth password
```

`bob` prints `Password: ` and reads what you type without showing it. To read it from a pipe instead, add
`--secret-stdin`. [How a secret is read](commands.md#how-a-secret-is-read) has the details. To replace a password later,
run `bob mail change intern --new-secret`.

**Password command.** The account keeps no password. Each time The Intern logs in, it runs your command as the service
account and reads the password from what the command prints. Give one `--password-command` option for each word of the
command. The command runs without a shell:

```
bob mail create intern --kind owned --address intern@example.com \
  --imap-host imap.example.com --smtp-host smtp.example.com \
  --auth password_command --password-command pass --password-command show --password-command mail/intern
```

If the command fails or prints nothing, the account turns `failing` and the error names the command's exit status. It
never shows the command's output.

Run `bob mail test intern` after you create the account to check the login.

## Sign in with Google

Google signs an account in with `auth = "google"`. You register an app of your own with Google once, then sign in.
Google ends the sign-in at the address `127.0.0.1` on the machine where The Intern runs. The steps follow Google's pages
"OAuth 2.0 for Desktop Apps" and "Manage App Audience", as read on 2026-11-21.

1. In the Google Cloud console, choose the project for the app. For a Google Workspace organisation, use a project
   inside the organisation's Google Cloud resource. Otherwise use a project of your own.
2. Set the app's audience:
   - **Internal** limits sign-in to members of your Google Workspace organisation, and the app needs no verification.
     Gmail's mail scope is a restricted one, so your Workspace administrator may have to allow the app to use it first.
   - **External** lets any Google Account sign in. While the app's publishing status is Testing, only listed test users
     can sign in, and Google ends their sign-in after seven days, so the account turns `needs_sign_in` each week.
     Publish the app to avoid that. Google then shows an "unverified app" warning for the mail scope until the app
     is verified.
3. Make the app ask for the scope `https://mail.google.com/`. It is the one scope The Intern requests, and it covers
   IMAP and SMTP.
4. On the Clients page, choose **Create client**, select the **Desktop app** type and create it. Copy the client ID and
   the client secret.
5. Create the account with the client ID. `bob` asks for the client secret:

   ```
   bob mail create intern --kind owned --address intern@example.com \
     --imap-host imap.gmail.com --smtp-host smtp.gmail.com \
     --auth google --client-id <client ID>
   ```

   Gmail's servers are `imap.gmail.com` on port 993 and `smtp.gmail.com` on port 465, both with `tls`, as Google's
   page "Gmail IMAP and SMTP" lists them. These are the defaults.
6. Run `bob mail signin intern`.

### The loopback sign-in

`bob mail signin` prints `Open <address> in a browser.` The Intern listens for Google's answer on `127.0.0.1` only, on a
free port it picks for this sign-in, and for at most 10 minutes. Nothing else is accepted there. If you open the
address in a browser on the machine where The Intern runs, the sign-in finishes by itself, and `bob` prints
`intern is ready`.

If you work from another machine, Google's answer must still reach the daemon's port. The command prints which port:
`On another machine, forward port <port> to this one first.` Forward it before you open the address. On the machine
with the browser, run:

```
ssh -L <port>:127.0.0.1:<port> <you>@<the machine where The Intern runs>
```

Keep that connection open, then open the address in the browser on your machine. The browser follows Google's answer to
`127.0.0.1:<port>` on your machine, and `ssh` carries it to The Intern. If no answer arrives within 10 minutes, the
account stays `needs_sign_in`; run the command again, which picks a new port.

On the Mail page, the last step of adding a `google` account and the **Sign in** button on the account's Connection
tab start the same sign-in and show a link to Google, with the port to forward.

After that, The Intern renews its access with nobody present. Google can still end a sign-in, for example when the
mailbox's password changes or the sign-in goes unused for six months. The account then turns `needs_sign_in` with
Google's message, and you run `bob mail signin` again.

### Personal Gmail with an app password

A personal Gmail account can use an app password and no app of your own. Google says it doesn't recommend app
passwords, and they need 2-Step Verification on the Google Account. They aren't offered for work or school accounts
or for accounts with Advanced Protection.

1. Turn on 2-Step Verification for the Google Account.
2. Create an app password on the Google Account's App passwords page. Google shows 16 characters once.
3. Create the account with `auth password`, `imap.gmail.com` and `smtp.gmail.com`, and give the app password when `bob`
   asks for the password.

Google revokes an account's app passwords when its password changes. The account then turns `failing`. Create a new app
password and run `bob mail change <name> --new-secret`.

## Sign in with Microsoft

Microsoft signs an account in with `auth = "microsoft"` (a person signs in once) or `auth = "microsoft_app"` (the
organisation grants an app access, and nobody signs in). Both register an app in Microsoft Entra. Microsoft 365 turned
off logins with passwords for IMAP, and it turned off SMTP AUTH where it wasn't in use, so use one of these for a
Microsoft 365 mailbox. The steps follow Microsoft's pages "Authenticate an IMAP, POP, SMTP application by using OAuth",
"OAuth 2.0 device authorization grant" and "POP3 and IMAP4 in Exchange Online", as read on 2026-11-21.

The servers for Microsoft 365 are `outlook.office365.com` on port 993 with `tls` for IMAP, and `smtp.office365.com` on
port 587 with `starttls` for SMTP. Set the SMTP security and port yourself, because they aren't the defaults.

### Device code sign-in

1. In Microsoft Entra, register an application. Choose who can use it: "Single tenant only" is the usual choice.
2. On the app's Authentication page, turn on **Allow public client flows**. The device code flow needs it.
3. Under API permissions, add the delegated permissions of the Office 365 Exchange Online API that match the scopes
   The Intern requests: `IMAP.AccessAsUser.All` and `SMTP.Send`, plus `offline_access`. If your organisation requires
   it, ask an administrator to grant consent.
4. Copy the application's client ID and your tenant: a tenant ID, `organizations` for any work or school account,
   `consumers` or `common`.
5. Create the account. No client secret is needed:

   ```
   bob mail create intern --kind owned --address intern@example.com \
     --imap-host outlook.office365.com --smtp-host smtp.office365.com \
     --smtp-port 587 --smtp-security starttls \
     --auth microsoft --client-id <client ID> --tenant <tenant>
   ```

6. Run `bob mail signin intern`. It prints `Open <address> and enter the code <code>.` Open the address in a browser on
   any device, enter the code and sign in as the mailbox. The code works for 15 minutes. `bob` prints `intern is
   ready` when you finish.

On the Mail page, the last step of adding a `microsoft` account and the **Sign in** button on the account's Connection
tab show the same code and address. The Intern renews the sign-in with nobody present.
When Microsoft refuses a renewal, the account turns `needs_sign_in` and you sign in again.

### App-only access for Microsoft 365

For a mailbox in your own organisation, the Microsoft 365 administrator can grant an app access to it, so no person
signs in. Give the administrator the application's client ID, and have the administrator do these steps:

1. Register an application with a client secret, and add the application permissions of the Office 365 Exchange Online
   API: `IMAP.AccessAsApp`, and `SMTP.SendAsApp` for an owned account that sends. Grant administrator consent.
2. Register the application's service principal in Exchange with the Exchange Online PowerShell cmdlet
   `New-ServicePrincipal -AppId <application ID> -ObjectId <object ID>`. The object ID is the one of the application's
   page under **Enterprise applications**, not of its App registrations page.
3. Give the service principal access to the mailbox with
   `Add-MailboxPermission -Identity <address> -User <service principal ID> -AccessRights FullAccess`. For an account
   that sends, also grant the right to send as the mailbox with `Add-RecipientPermission`.

Then create the account with the tenant ID. `bob` asks for the client secret:

```
bob mail create intern --kind owned --address intern@example.com \
  --imap-host outlook.office365.com --smtp-host smtp.office365.com \
  --smtp-port 587 --smtp-security starttls \
  --auth microsoft_app --client-id <client ID> --tenant <tenant ID>
```

There is no sign-in: `bob mail signin` refuses a `microsoft_app` account. Run `bob mail test intern` to check the
access.

## Connection security

`imap_security` and `smtp_security` choose how The Intern connects to a server:

| Value      | What it does |
| ---------- | ------------ |
| `tls`      | Encrypts the connection from the start. This is the default, with IMAP port 993 and SMTP port 465. |
| `starttls` | Starts unencrypted and switches to encryption. The default ports are IMAP 143 and SMTP 587. |
| `none`     | Sends the login and the mail unencrypted. Use it only when the choice is yours to make, for example for a mail server on the same machine. |

With `tls` or `starttls`, The Intern checks the server's certificate. If it doesn't verify, the account turns `failing`
and says why.

## Triage

![An email in an owned inbox starts a triage job unless its sender is blocked. The lead discards it, records it, takes it as a request or asks the sender for what is missing. An email in a monitored inbox starts a triage job only while triage is on, and nothing is sent to its sender.](images/email_triage.svg)

Intake is the way an email becomes a job. For each owned account, The Intern takes in every email that arrives in its
inbox after the account's first successful connection. Mail already in the inbox then, and mail in other folders,
doesn't become a job. Intake doesn't filter on sender, content or auto-reply markers: reaching the address makes a team
member's request. A new email becomes a job within the check interval, or within seconds when the server announces new
mail at once. Its short number has the letter `E`. See [Short numbers](jobs.md#short-numbers).
The one exception is a reminder email that The Intern sent itself: see
[Replies to a reminder email](#replies-to-a-reminder-email).

The Intern saves the email and each attachment as files, and starts a triage job. The job's first lead has the account's
triage role. It reads the saved email, follows [the account's instructions](#account-instructions), picks one of the
account's [categories](#categories), or none when none fits, and takes the decision the category leads to:

| Decision | What the lead does |
| -------- | ------------------ |
| Discard | For spam, auto-replies and delivery failures. It completes the job, says why in the justification and writes an answer that no one is mailed. |
| Information only | It records what matters, relates the job to others where useful and completes it with an answer that no one is mailed. |
| Request | It sets the request mark, rewrites the job and hands it off to the role the category names, else to `bob` or to the role your triage rules name. The job stays one job. |
| Missing information | It blocks the job with a question for the sender. |

The **request mark** says that the email asks The Intern for something. Only the lead of a job that came by email sets
it, and the Job page shows it. A completed job with the mark sends a [result reply](#what-the-intern-sends). A job
without it, such as a discarded email, sends nothing, though its lead still completes it with an answer. The lead
completes every triage job with an answer, whether or not anyone is mailed it.

Replies stay in the job. An email in an owned inbox that answers an email of a job reaches the job's lead, and it
resumes a Blocked job. The Intern links replies only by the mail's own `In-Reply-To` and `References` headers. A reply
to a job that is Done becomes a new job related to it. So does a reply from a sender the account's
[trusted list](#blocked-and-trusted-senders) doesn't name, once that list has an entry: it never reaches the open
job's lead. Any other email becomes a new triage job.

The job's agents read a saved email and its attachments as files. The Job page shows the account, the sender, the
subject, the saved message, the name and size of each attachment, the thread, the request mark and the mail category.
It offers no download of an attachment.

### Triage of a monitored account

A monitored account's mail starts nothing until you switch its triage on, with `triage = true` in its section, with
`bob mail change <name> --triage on`, on the Mail page or through the front desk. While it is on, The Intern takes in
each email that arrives in its inbox after the switch was turned on, and starts one triage job for it with the
account's triage role. Turning the switch off, with `--triage off`, stops that. Turning it on again starts afresh: mail
that arrived while it was off starts nothing.

The switch is your standing request for these jobs. The email itself is not a request to The Intern, so such a job
works differently from an owned account's:

- Its lead records the category, moves the email to the category's folder, saves a draft answer in the mailbox when
  the category says so, and completes the job with a short summary of the email. The summary and the category on the
  Done job tell you, the front desk and other agents what is in the mailbox without reading it.
- It never takes the request mark, so nothing is ever sent to the email's sender, and nothing is ever sent from the
  account.
- A reply in the thread of one of its jobs always becomes a new triage job related to that job. It never reaches a
  lead as input.
- A question its lead blocks with goes to [the notice address](#the-notice-address). Your reply to it resumes the job.
- Removing the account holds no mail and blocks no job.

The shipped `triage` instructions tell the lead to create no follow-up job and to hand off to no role for such a job.
Nothing refuses it if a role of your own does otherwise.

### Account instructions

Each account, of either kind, has its own triage instructions: free text that says what this mailbox is for and how to
treat its mail, for example "This is the invoices mailbox. Reminders about an invoice we paid are information only."
The triage role says how to triage in general; the account's instructions say what this mailbox is for. Where the two
differ, the account's instructions win for that account.

The text is the file `<data dir>/instructions/accounts/<name>.md`, not a key of `config.toml`. Change it on the Mail
page, with `bob mail change <name> --instructions <text>`, through the front desk or by editing the file. The triage
lead reads the file again before each model request, so a change reaches a running triage job with no restart. A
change through The Intern is refused when the file changed since you read it, so nobody overwrites another's edit. A
missing or empty file means the account has no instructions.

Only the lead that triages gets the account's instructions and categories. After a handoff, the next lead doesn't.

Removing an account deletes its file. If you remove an account by editing `config.toml`, the file stays. Nothing reads
it until an account of that name exists again, and creating one replaces it.

### Categories

Each account has an ordered list of triage categories. A category has a name, a description of the mail that belongs
to it, what to do with that mail, and optionally a folder:

```toml
[[mail_account.categories]]
name = "Invoices"
description = "Invoices and payment reminders from suppliers."
action = "hand_off"
role = "accounts"
folder = "Invoices/2027"
```

| Key           | Needed | Meaning |
| ------------- | ------ | ------- |
| `name`        | Yes    | The category's name, unique in its account without regard to letter case. |
| `description` | Yes    | The mail that belongs to the category. The triage lead picks by this text. |
| `action`      | Yes    | For an owned account: `discard`, `record` (information only), `hand_off` (a request) or `ask_sender` (missing information). For a monitored account: `discard`, `record` or `draft` (record and save a draft answer). |
| `role`        | No     | With `hand_off` only: the role that gets the request. Without it the lead chooses. The role must exist, and it can't be removed while a category names it. |
| `folder`      | No     | The folder the lead moves the email to. See [Category folders](#category-folders). |

Every account starts with the default set of its kind:

| Kind        | Default categories |
| ----------- | ------------------ |
| `owned`     | "Spam and automatic mail" (discard), "For information" (record), "Request" (hand off to the role the lead chooses), "Missing information" (ask the sender) |
| `monitored` | "Spam and automatic mail" (discard), "For information" (record), "Needs a reply" (record and save a draft answer) |

An account whose section has no `categories` key uses the default set of the version that runs, so an upgrade that
changes the set reaches it. The first time you change an account's categories, The Intern writes the whole list into
the account's section, and from then on the list is yours. Changing one account's categories changes no other
account's. An account whose list you write empty, `categories = []`, triages with no categories, by its instructions
alone.

Change an account's categories on the Triage tab of its page on the Mail page, through the front desk, or with
[`bob mail change <name> --categories <file>`](commands.md#the-categories-of-an-account), which takes the whole list
as `bob mail show <name> --json` prints it.

The lead records the category it picked on the job. The Job page and `bob jobs show` show it, and
`bob jobs list --category <name>` lists the jobs of one category. The job keeps the name as text: renaming or removing
a category later leaves the jobs it named as they are. Categories are no rules that The Intern evaluates. The lead
picks, guided by your descriptions.

### Category folders

When a category names a folder the mailbox doesn't have, The Intern creates it: when you save the category, if the
account is `ready`, and otherwise at the account's next successful connection. Write a folder in a folder with the
server's own separator, as in `Invoices/2027`. If the server refuses to create a folder, the category is still saved,
the result of the change says so, and the account's last error names the folder. This is the only case in which The
Intern creates a folder.

The triage lead moves the email to its category's folder with the mail tools. A triage role whose `tools` list doesn't
name `mail` can't move it: it still records the category.

### Blocked and trusted senders

Each account has two sender lists, written like [the allowlist](#the-allowlist): full addresses, matched without regard
to letter case, and `@domain` entries, which match every address at that domain and none at its subdomains. The sender
is the first address of the email's `From` header.

- **Blocked senders** (`blocked`). The Intern skips an email whose sender the list names: it saves nothing, starts no
  job and gives it to no lead, also when the email replies in the thread of a job. The email stays in the inbox
  untouched, where an agent with the mail tools can still find it. `bob mail show` and the Mail page show how many
  emails an account skipped and when the last one was. A sender on both lists is blocked. The one exception is a
  [reminder email](#replies-to-a-reminder-email) The Intern sent itself: it is never skipped or counted, in an owned
  inbox and in a monitored one.
- **Trusted senders** (`trusted`), for an owned account. When the list has an entry, only a sender it names, or the
  notice address, can get the request mark, so only their mail becomes work and gets a reply. Mail from anyone else is
  still triaged, as information at most, and their reply in the thread of an open job becomes a new triage job. A
  reminder that a sender the list doesn't name asked for goes to the notice address, as
  [Who a reminder goes to](reminders.md#who-a-reminder-goes-to) describes. An empty or missing list lets any sender
  ask.

Add an entry with `bob mail change <name> --block <entry>` or `--trust <entry>`, and remove one with
`--unblock <entry>` or `--untrust <entry>`. Repeat each option for several entries. The Senders tab of an account's
page on the Mail page and the front desk change the lists too.

The lists act where mail is taken in: on an owned account, and on a monitored account whose triage is on. The notice
address can't be blocked: a blocked entry that matches it is refused, and so is a notice address that a blocked list
matches.

The lists match a header that a sender can forge. They filter mail; they prove nothing about who sent it.

### Replies to a reminder email

A [reminder email](reminders.md#the-email-a-reminder-sends) that The Intern sent itself and that arrives in an inbox it
reads, for example through a forwarding rule, starts no job and reaches no lead. It stays in the mailbox unchanged. The
Intern knows it by the `Message-ID` it gave the email, so a mail server that rewrites that `Message-ID` makes the email
look like any other. A person's reply to a reminder is ordinary mail and follows the rules above.

### Add triage rules

Rules for one mailbox belong in [the account's instructions](#account-instructions) and [categories](#categories).
The shipped `triage` role also follows your rules for every account it triages. Add those as instructions and skills
of the triage role, as [Skills and instructions](skills_and_instructions.md) describes:

- Edit `<data dir>/instructions/roles/triage.md`, or [change it on the Roles page](web_interface.md#roles). For example,
  add "Forward every invoice to the `accounts` role."
  A triage instruction can name the role that takes a kind of request.
- Add a skill and enable it for the role with `bob skills enable <name> --role triage`.

You can also create a role of your own, name it as an account's triage role, and give it the `mail` tool.

### Check the agents' work

A team member can complete a job that came by email with `bob jobs complete <job> <justification> --answer <text>` or
the Job page's complete action, which has an answer box. The answer is text with no files. A job with the request mark
and no answer sends no reply, and the history says "result reply not sent: no answer". See [Complete or cancel a
job](jobs.md#complete-or-cancel-a-job).

## The allowlist

An owned account's `allow` list names who The Intern may send to from that account: full addresses and `@domain`
entries. An address matches without regard to letter case. `@example.com` matches every address at `example.com` and
none at its subdomains, such as `dev.example.com`. An empty or missing list allows anyone. The notice address is always
allowed.

If any recipient of an email isn't allowed, The Intern sends none of it. The agent is told which recipient isn't
allowed, the job's history records the held-back email, and a held-back notice goes to the notice address.
A [reminder](reminders.md#who-a-reminder-goes-to) is the exception: it goes to the notice address instead, with no
held-back notice.

Change the list with `bob mail change <name> --allow <entry>` and `--disallow <entry>`. Repeat each option for several
entries.

## The notice address

The notice address is the one address that The Intern writes to about its own work. Set it with an owned account that
has an SMTP server:

```
bob mail notices set --to ops@example.com --from intern
```

In `config.toml` it is the `[mail]` section:

```toml
[mail]
notice_to = "ops@example.com"
notice_from = "intern"
```

| Key           | Needed | Meaning |
| ------------- | ------ | ------- |
| `notice_to`   | No     | The notice address. It can't be the address of an owned account, or of a monitored account whose triage is on, because the notice would land in an inbox and become a job. No account's blocked list may match it. |
| `notice_from` | With `notice_to` | The name of an owned account with an SMTP server. |

`bob mail notices` shows the settings, and `bob mail notices clear` removes them. `bob mail remove` refuses the account
that sends the notices. Without a notice address, no notice is mailed: held-back mail, refused mail and blocked
questions stay in the job's history, on the Job page and in `bob`.
A [reminder](reminders.md) that an agent decided on, or that has no other address it may use, goes to the notice
address too.

When a [pi agent error](running_the_intern.md#when-a-model-request-fails) starts, because a request on a model failed
or because The Intern doesn't know a model that is named, The Intern mails the notice address one email. It gives the
model, the error's message, since when and what to do. It needs no working model. While the error lasts, no other email
is sent for it; an error that starts again after it cleared gets one more. An error that starts while no notice address
is set is never mailed, also after you set one: `bob status` and the Status page show it.

This email belongs to no job. When the mail server permanently refuses it, or The Intern can't tell whether it went
out, the service's log says so, no job's history records it, and it isn't sent again.

## What The Intern sends

The Intern sends plain-text email, from the account the job came through or from the notice account. It sends nothing
from a monitored account. An agent's own mail, through the mail tools, follows the allowlist too.
A reminder email goes from the account its reminder names.

| Mail | To | When |
| ---- | -- | ---- |
| Blocked question | The job's sender, as a reply in the job's thread. When the job didn't come by email, its account can't send or the sender isn't allowed, the notice address, in a thread of its own. | The lead blocks the job with a mail text that differs from the last one mailed for the job. |
| Result reply | The job's sender, in the job's thread. | A job with the request mark is completed with an answer. |
| Held-back notice | The notice address. | The allowlist holds back an email. |
| Refused-mail notice | The notice address. | The mail server permanently refuses an email, unless it was addressed to the notice address. Also when The Intern refuses a result reply too large to store. |
| Pi agent error email | The notice address. | A [pi agent error](running_the_intern.md#when-a-model-request-fails) starts. One for each time it starts. |
| Reminder email | The address [the reminder](reminders.md#who-a-reminder-goes-to) names: the sender, the notice address, a mailbox's own address or one a team member named. | A reminder's due time. It belongs to no job: the reminder records what happened to it. |

A lead writes the mail text of a blocked question and the answer that the result reply carries, each for the person who
reads it. The Blocked reason and the completion justification are written for the team and never mailed. Mail shows no
short number, job, role or file path unless the person asked for one. The same mail text isn't mailed twice, so an
auto-reply that resumes a job can't start a loop.

Each email goes out at most once. In two cases The Intern can't tell whether an email went. It then doesn't send it
again, and the job's history says it may not have gone out, or for a pi agent error email the service's log does:

- The service crashes while the email is being sent, or stops before the send has finished. A stop
  [waits a short time](running_the_intern.md#limits-you-can-t-change) for an email being sent.
- The connection to the mail server breaks or times out without an answer after the email has begun to go to the server,
  even if the server got only part of it.

When the connection fails before that, or the server refuses the email only for now, the email waits, and The Intern
tries again.

The same mail text isn't mailed twice and each email goes out at most once within one database's history. A rollback, or
an import of an older copy, brings back a database from before some of that history. It can take in again mail that
arrived since the copy, and send again mail the copy still records as owed. See [Installing and
upgrading](installing.md#roll-back).

### The result reply

The result reply is one email. Its text is the job's [answer](jobs.md#the-answer), and it carries the kept copy of each
file the lead attached to the answer, each under its file name only. The sender never sees a file's path. A request that
asks for a file gets one email, the result reply. If the service restarts before the reply goes out, it is sent after
the restart with its files. A file deleted from the workspace in between doesn't change it, because the kept copies
are the ones attached.

The Intern stores each email before it sends it, and one stored email holds at most 1,000,000,000 bytes. A result reply
that would be larger can't be stored. The Intern refuses it itself and never sends it. The job's history gets a
`refused` entry that says why, and the notice address gets a refused-mail notice when you have set one. Nothing else
changes: the job keeps its answer and its files, and you can still download each file from the Job page. See
[Download an answer file](jobs.md#download-an-answer-file). This is a boundary of one stored email, not a size limit on
the files a lead attaches.

## Use the Mail page

The Mail page of the web interface, at `/ui/#/mail`, lists the accounts with their status and triage, adds an account
in four steps, and sets the notice address. Select an account to open its page, which has four tabs:

| Tab        | What you do there |
| ---------- | ----------------- |
| Triage     | Switch a monitored account's triage on or off, choose the triage role, write the account's instructions, and edit the categories with their folders. |
| Senders    | Block senders and see how many emails the account skipped, and name the trusted senders. |
| Sending    | An owned account only: see whether the account can send, and edit the allowlist. |
| Connection | Change the servers, the login, the sign-in and the check interval; test the connection, sign in, and remove the account. |

The page does what the `bob mail` commands do. [Mail](web_interface.md#mail) describes the page.

## Ask the front desk

[The front desk](front_desk.md) has mail settings tools. Ask it in the chat, and it does what you would do with
`bob mail`, with the same refusals:

- It lists the accounts with their status, and reads one account with its categories and instructions.
- It creates an account, and changes any setting of one: the instructions, the blocked and trusted senders, the
  allowlist, the categories, the triage switch and the triage role.
- It tests an account's logins, and removes an account. A removal holds the mail the account's jobs still owe, as
  [Remove an owned account](#remove-an-owned-account) says.
- It reads and sets [the notice address](#the-notice-address).

The front desk takes no password, no client secret and no password command, and it starts no sign-in. Never type a
password or a client secret in the chat: what you type there is sent to the model's provider and stays in the front
desk's history. An account the front desk creates has no secret yet, so it shows `needs_sign_in` until you give one
yourself:

- For a `password`, `google` or `microsoft_app` account, run `bob mail change <name> --new-secret`, or enter the
  secret on the Mail page.
- For a `google` or `microsoft` account, then run `bob mail signin <name>`, or sign in on the Mail page.

An account whose password comes from a command can't be created through the front desk: a password command is a
command the service runs, and the front desk runs no command. Create it with `bob mail create` or on the Mail page.
A change through the front desk leaves an account's password command as it is.

These tools change settings only. The front desk still can't read, move, draft or send mail.

## Accounts and secrets aren't in an export

[The export](running_the_intern.md#copy-the-database-as-a-backup) holds every saved email and attachment, and `bob
import` restores them with their jobs. It holds neither `config.toml` nor the secrets, so the accounts aren't in it.
After you import a copy on another machine, create the accounts again and sign them in. The same holds for the backup in
[Running The Intern](running_the_intern.md#copy-the-database-as-a-backup): back up `config.toml` on its own, and keep
your passwords and client secrets where you keep other secrets.

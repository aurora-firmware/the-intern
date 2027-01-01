# Reminders

A reminder is an email that The Intern sends to someone on a date. It holds a text you or an agent wrote. On the date
The Intern sends it, with no job and no agent: nobody does work when a reminder comes due, and no model is asked.

You set a reminder by asking the [front desk](front_desk.md), or an agent sets one from an email it works on. You list
and cancel reminders on the [Reminders page](#see-reminders), with [`bob reminders`](commands.md#reminders) and by
asking the front desk. You change a reminder only through the front desk.

Every reminder has a number, the next whole number of the instance, from 1. The number is never used again.

## Set a reminder in the front desk

Ask the front desk in `bob chat` or on the Front desk page. Name what the email should say and when it is due:

For example, run `bob chat` and write "remind me on 2027-03-15 to renew the domain", or "every Monday at 08:30, remind
ops@example.com to send the weekly report".

Name the address when the reminder is for someone else. When you name none, the reminder goes to the notice address.
The front desk tells you the number it gave the reminder, the address and the next due time with its weekday, such as
"Monday". Check the weekday: it is the best proof that the front desk understood the date you meant.

The front desk reads the machine's current date before it works out a date such as "next Friday".

## Set a reminder from an email

An agent of a job can set a reminder from an email of the job. Two kinds of agent are offered the tool:

- the lead of a job that came by email, whatever its role's tools
- an agent of any job whose role names `mail` in its tools (see
  [The `mail` tool set entry](roles_and_agents.md#the-mail-tool-set-entry))

The agent names no address. It says which email the reminder is for, which is the email that started the job unless it
names another, and whether the sender asked for the reminder or the agent decided on it. The agent decides: it says that
the sender asked only when the email's text asks for a reminder, such as "remind me on Friday". A due date that someone
must act on, such as an invoice, is the agent's own decision.

A job that came by email with no mail tools still sets a reminder: setting one creates no job. The agent's instructions
tell it to set no reminder from an automatic reply, and to write the text for the person who will read it.

### After an upgrade

A conversation that was open before the upgrade to the version that adds reminders is offered the tools it would be
offered now, at the next start of the daemon: the front desk gets the reminder tools and the current date tool, and an
agent that qualifies above gets the tool for an email. Nobody resets or seats it again, and its history stays as it was.
A closed conversation is offered nothing.

## Who a reminder goes to

The reminder's kind is fixed when it is set. The address and the account it is sent from are worked out again at each
due time, from the settings as they are then.

| Set | Goes to | Sent from |
| --- | --- | --- |
| From an email in an owned account, and the sender asked | The email's sender, as a reply in the email's thread | The account the email came through, when it can send, else the notice account |
| From an email in an owned account, and the agent decided | The notice address | The same account |
| From an email in a monitored account | That mailbox's own address, never the email's sender, whoever asked | The notice account |
| In the front desk | The address you named, else the notice address | The notice account |

An account can send when it is an owned account with an `smtp_host`, whatever its status.

The allowlist of the sending account applies, as [The allowlist](email.md#the-allowlist) describes. A reminder set from
an email that the allowlist doesn't allow, or from an email that names no sender, goes to the notice address instead,
from the account the table names, and no held-back notice is sent. The same happens at the due time to a reminder you
named an address for, when the allowlist no longer allows it, and to any reminder whose address has since become that of
an owned account.

When the owned account the email came through has entries in its [trusted list](email.md#blocked-and-trusted-senders)
and the list doesn't name the email's sender, a reminder the agent says that sender asked for goes to the notice
address instead, from the account the table names. As for the allowlist, the list is read when the reminder is set and
again at each due time. An account you removed has no list.

Because the address is worked out at each due time, changing the notice address changes where the reminders go that
were set before. A reminder whose owned account you removed is sent from the notice account.

An email that came through a monitored account stays a monitored account's email after you remove that account. A
reminder set from it then, whoever asked, goes to the notice address from the notice account, never to the email's
sender.

## When a reminder is due

A reminder is due at one of these:

- **One-time:** a date, with an optional time of day to the minute. With no time it is due at 09:00.
- **Recurring:** a cron expression of five fields, such as `0 9 * * 1` for every Monday at 09:00. The minute and the
  hour are each one number, so a reminder is due at most once a day. A recurring reminder has no end: cancel it to end
  it.

Dates and times are in the machine's local time zone, the one of the machine The Intern runs on. `bob reminders` prints
times in that zone. The web pages show them in your browser's time zone, which can differ.

When the clocks change and a local time happens twice, a reminder is due once, at the first. A one-time reminder for a
local time that doesn't exist that day is refused. A recurring reminder is not due on a day its local time doesn't
exist.

The daemon looks for due reminders at least once a minute and never sends one before its time.

## What a reminder needs

A reminder needs a way to send mail. Setting one is refused, with the reason, when no email can be sent for it: no owned
account has an `smtp_host`, or the reminder goes to the notice address and none is set. See
[Email](email.md#the-notice-address) for the notice address, which needs `notice_to` and `notice_from`.

The other refusals each name their reason:

- the text is empty
- the date has already passed, isn't a date or a time, doesn't exist because the clocks change, or the cron expression
  breaks the rule above or is never due
- the address isn't one email address, or the allowlist of the notice account doesn't allow it
- the address is that of an owned account, in any letter case, because the reminder would land in an inbox
- a job's agent names no email and the job didn't come by email, or the email isn't found
- the agent names a message in a mail account that it has no mail tools for, or whose account isn't `ready`
- a reminder was already set from the same email for the same date and time, or the same cron expression, in any state.
  The reason names that reminder. So a schedule whose agent reads the same email every day sets one reminder.
- the email is itself a reminder email, or an automatic reply to one, or any other automatic email when the agent says
  the sender asked. See [Replies and automatic mail](#replies-and-automatic-mail).

A sending account that is failing or needs signing in refuses nothing: the reminder waits.

## The email a reminder sends

The email is plain text. It holds the saved text, then `Due:` and the due time with its weekday. A reminder set from an
email also holds the original email's subject, sender and date, as far as the email has them. A reminder that goes to
the sender is a reply in the thread of the original email, with its subject. Every other reminder starts a thread of
its own, with the subject "Reminder: " and the first line of the text.

The email shows no `Message-ID`, reminder number, job number, role name or tool name. It carries the header
`Auto-Submitted: auto-generated`, so mail programs that follow the standard send no automatic reply to it.

## Late and not sent reminders

![A reminder is waiting until its email goes out. It is then sent, or not sent when the server refuses it or nobody knows whether it went. You can cancel a waiting one. A recurring one goes on waiting for its next due time.](images/reminder_states.svg)

A reminder is `waiting`, `sent`, `not sent` or `cancelled`. A recurring reminder stays `waiting` until you cancel it,
and a one-time one is `sent` or `not sent` once its due time has ended.

A reminder is late when its email is owed and hasn't gone out. It shows the due time it owes and, once a look found why,
the reason. The email goes out as soon as it can:

- **The machine was off or the daemon stopped.** The email goes out when the daemon runs again, however long ago the due
  time was. A recurring reminder that missed several due times sends one email, for the latest, and goes on.
- **The mail server can't be reached or fails for now.** The Intern tries again, as
  [Email](email.md#the-status-of-an-account) describes for an account that is failing.
- **The sending account needs signing in.** Sign it in again, as [Email](email.md#the-status-of-an-account) says; the
  email then goes out.
- **No account can send, or the notice address is missing,** because a setting was removed. Set it again. While no
  address can be used, the page says "No address can be used" and `bob reminders` prints `(no address)`.

A reminder ends as not sent, and is never tried again, in two cases. The mail server refuses the email for good: the
reason is the server's message, and the notice address gets one refused-mail notice, unless the reminder was for the
notice address. Or the email was going out when the daemon stopped, or when the connection to the mail server broke
after the email had begun to go out, even if the server got only part of it. Nobody knows whether it went, so the reason
says that it may or may not have gone out. When the connection fails before the email starts to go out, the email waits,
and The Intern tries again, as the list above says. A recurring reminder goes on with its next due time after either.

A reminder sends at most one email for each due time.

## Change and cancel a reminder

Ask the front desk to change a reminder. It can change the text, the date or time and, for a reminder set in the front
desk, the address. A reminder set from an email keeps its recipient. A change to the due time of a late reminder drops
the email it owed.

Cancel a waiting reminder, late or not, with the front desk, with `bob reminders cancel <number>` or on the Reminders
page. No email of a cancelled reminder is begun. A reminder that isn't waiting can't be changed or cancelled, and the
refusal names its state. A one-time reminder whose email is being sent can't be changed or cancelled either. A recurring
reminder cancelled while its email is being sent sends no more after that one.

## See reminders

### The card

The Front desk page has a Reminders card in its side panel, between the next schedule fires and **+ Create a job
directly**. It shows the next three waiting reminders, soonest first. Each has the first line of its text, who it goes
to and its due time, or "Late since" and the time it owes. A line such as "2 late, 1 not sent in the last 7 days" shows
while any reminder is late or wasn't sent in the last 7 days. **See all** opens the Reminders page. The card stays
current without a reload.

### The page

The Reminders page is at `/ui/#/reminders`. The sidebar has no link to it: open it with **See all** on the Front desk
page. It shows every reminder, 20 at first and 20 more each time you select **More reminders**, in the order of
`bob reminders list`: the waiting ones first, soonest first, then the others, the newest set first. Each reminder shows:

| Line | What it says |
| --- | --- |
| To | The address the reminder would go to now. It reads "No address can be used" while the notice settings or the sending account are missing. |
| Kind | One-time, or Recurring with its cron expression. |
| Next due | The next due time, or None. |
| State | Waiting, "Waiting, late", Sent, Not sent or Cancelled. |
| Reason | Why it is late or why it wasn't sent. |
| Last outcome | The last due time that ended and the addresses really used, `to` and `from`, or None yet. |
| Set | Where it was set: the front desk and its way in, or the sender asked or the agent decided, with a link to the job and the original email's subject, sender and date. |

**To** is where a reminder would go if it were sent now. **Last outcome** names the address and account that an email
really went to and from, which can differ when you changed a setting after that email was sent.

**Cancel** on a waiting reminder asks for one confirmation, such as "Cancel reminder 3? No email is sent for it.". The
page stays current without a reload.

### The commands

`bob reminders list`, `show <number>` and `cancel <number>` do what the page does.
[Command reference](commands.md#reminders) gives their options, output and exit codes.

## Replies and automatic mail

The Intern leaves its own reminder email alone when it arrives in an inbox it reads, for example through a forwarding
rule. It starts no job and reaches no lead, and the email stays in the mailbox as it was. This holds in a monitored
inbox whose triage is on too, and when the account's blocked list names the address the reminder came from: the email
is never skipped and doesn't count among the account's skipped emails.

A person's reply to a reminder is ordinary mail: it follows the rules of [Triage](email.md#triage). A reply in the
thread of a Done job becomes a new job related to it.

An agent sets no reminder from a reminder email, nor from an automatic reply to one. From any other automatic email,
such as a message from an invoicing system, it can set a reminder it decided on, which goes to the notice address, and
none it says the sender asked for.

## Export, import and rollback

Reminders, with their state, origin and number, are in the database and travel with
[`bob export`](commands.md#bob-export-file) and `bob import`. Mail accounts and the notice settings don't. After an
import into an instance with no account or no notice address, a reminder that comes due waits, late, until you set
them up.

Each due time sends at most one email within one database's history. A [rollback](installing.md#roll-back), or an import
of an older copy, can send again a reminder that the copy still holds as waiting.

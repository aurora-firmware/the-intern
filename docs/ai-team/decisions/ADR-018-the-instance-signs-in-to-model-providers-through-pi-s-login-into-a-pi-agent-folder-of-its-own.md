---
id: ADR-018
title: The instance signs in to model providers through pi's login into a pi agent folder of its own
status: accepted
created: '2026-12-13'
---

# ADR-018: The instance signs in to model providers through pi's login into a pi agent folder of its own

## Context

CR-010 lets a team member sign The Intern in to a model provider from the command line and the web interface, with no
pi command line installed. The sign-in writes only into a pi agent folder the instance keeps in its state directory,
in pi's own format (`auth.json`, `settings.json`); a folder outside The Intern that a team member chooses is only read,
as today (S-002 REQ-018). The pinned `@earendil-works/pi-coding-agent` (1.12.0) runs every provider's sign-in through
`ModelRuntime.login(provider, type, interaction)`, whose `interaction` reports events and asks prompts over time, and
writes the credential through pi's credential store under its own file lock. There is no migration for an existing
instance (product owner, 2026-12-13). This ADR binds once the product owner approves CR-010, and changes nothing before
then.

## Decision

1. **Which folder.** The folder in use is the one `PI_CODING_AGENT_DIR` names, or `<state dir>/pi-agent/` when the
   variable is unset or empty. It is the instance's own folder when its resolved path is `<state dir>/pi-agent/`,
   however it was named, and external otherwise. The own folder is created and checked owner-only with the other
   instance directories (S-002 REQ-006). The daemon never sets the variable in its own environment: every pi call
   already takes the folder's paths explicitly.
2. **Who writes the own folder.** The credential goes through pi: the current `ModelRuntime`'s `login` and `logout`,
   opened on the own folder with pi's file credential store, which creates `auth.json` owner-only and takes pi's lock.
   The default model and thinking level are written by one function of the model runtime, which reads
   `settings.json`, sets or removes `defaultProvider`, `defaultModel` and `defaultThinkingLevel`, and replaces the file
   owner-only through a temporary file and a rename. An external folder gets neither write: the operations refuse
   before pi is called, and the runtime keeps the store that never creates `auth.json`.
3. **A sign-in is a session in the daemon.** One module, `src/models/signin.ts`, is the only caller of `login` and
   `logout`. It holds at most one sign-in session per instance, in memory, under an unguessable id. pi's events and
   prompts become the session's steps, in The Intern's own shape; a prompt's answer resolves pi's waiting promise and
   is not kept. After the credential is stored, the session asks the default model and thinking level as its own
   prompts. Clients drive it with operations: start, a wait for the next step (up to 5 minutes, as
   `submissions.wait`), answer, cancel, and a sign-out. The steps are returned only to the callers of the session's
   operations, never put on the feed, in the database or in a log. A daemon stop ends the session.
4. **The reading runs at once after a write.** The model runtime's reading of the folder (ADR-014 decision 6) gains a
   way to run now, serialized with the timer's. A sign-in, a sign-out and a default-model write run it before they
   report success, so `daemon.status`, the provider list and the take-up of a new default (ADR-014 decision 5) follow
   at once. The 10-second reading stays for every change made outside The Intern.
5. **The registration names the folder.** `bob service install` records `PI_CODING_AGENT_DIR` when its environment
   sets it, and `<state dir>/pi-agent/` otherwise, and the unit or plist sets the variable to it, as ADR-012 decision 1
   does today. A registration written by an earlier version keeps the folder it names.

## Consequences

- One code path reads both kinds of folder; only the writes differ, and only for the own folder.
- The own folder holds model credentials in pi's `auth.json` beside the secrets store, so the instance has two
  credential stores (ADR-010 decision 2, amended). Both are owner-only under the state directory, `bob rollback` and the
  pre-upgrade copy leave both as they are, and `bob uninstall --remove-data` removes both with the state directory.
- A service registered by 0.22.0 or earlier names pi's default folder, so after the upgrade it reads that folder as an
  external one and The Intern's sign-in is refused for it until `bob service remove` and `bob service install` are
  run without the variable. An instance started by hand without the variable moves to its own, empty folder and has
  no model until a team member signs in. The release notes say both.
- A version rolled back to keeps reading the folder the registration names, the own folder included, with pi's store.
- pi's interaction API came with 1.4.0, and 1.12.0 only adds to it. Only `src/models/signin.ts` knows it, so a pi
  upgrade that changes it changes one module.
- Anyone who reaches a way in can replace or remove the instance's model credentials, as with mail accounts
  (ADR-002); the product owner accepted this on 2026-12-13.

**Provisional:** confirm or supersede at the MVP exit.

## Alternatives Considered

- **Keep pi's credentials in the secrets store through a `CredentialStore` of our own:** rejected because pi's store
  already does the locking and the refresh writes, an external folder needs pi's `auth.json` anyway, and CR-010 asks
  for pi's own format.
- **Name the external folder in `config.toml`:** rejected because S-002 REQ-021 makes the environment the one source
  of the folder, and the registration already carries the variable.
- **Write `settings.json` through pi's `SettingsManager`:** rejected because it cannot remove a key, skips a save
  silently when the file doesn't parse, and creates the file with the umask's mode.
- **Put the sign-in steps on the instance feed:** rejected because every viewer would get the sign-in address, and
  whoever completes it chooses the account the instance uses.
- **Write into an external folder:** rejected by the product owner on 2026-12-13.

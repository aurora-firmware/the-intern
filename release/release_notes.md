# The Intern

## Install

On Linux x64 or macOS on Apple silicon, run:

```
curl -fsSL https://github.com/aurora-firmware/the-intern/releases/latest/download/install.sh | sh
```

To install this exact version, add `-s -- --version X.Y.Z` after `sh`, with this release's version. Then sign in to pi
if you haven't, and run `bob service install`.

To check a bundle by hand, download it with its `.sha256` file and run `sha256sum -c` (`shasum -a 256 -c` on macOS).

## macOS on Apple silicon

macOS on Apple silicon is released like Linux, but it isn't yet verified on a real Mac. Its behaviour is covered by
unit tests only.

## In 0.19.1

The manual and the shipped copy the agents read now say that the daemon notices a pi sign-in within 10 seconds, as it
does, not 30. The service tests wait on what the daemon does instead of fixed pauses; the program behaves as in
0.19.0.

## Since 0.18.0: the web pages

Role instructions, skill files and agent answers are drawn as Markdown, and nothing can be typed into them until you
select **Edit**. Roles show as cards, each with its own page. A conversation reads as a chat, each tool call one line
that opens to its arguments and result. On the Front desk page, Enter sends and Shift+Enter starts a new line. The Mail
page lists the accounts, warns while no account is owned, and opens the form that adds one on request.

## Upgrading from 0.17.0 or earlier: completing a job with an answer

`bob jobs complete --answer` replaces `--mail-text`. `--mail-text` has no alias: the product makes no compatibility
promise before 1.0, so change any script that passes `--mail-text` to pass `--answer`.

The complete job tool now takes an answer for every job, not only for a job that came by email. An upgrade doesn't
overwrite an instruction file you edited, so an edited `common.md` or role instruction that describes completing a job,
or names `mailText` for it, keeps its old text. Add the answer to it by hand. `bob instructions list` marks the files
you edited. `bob instructions restore` brings back the shipped text, which already has the answer, and drops your edits.

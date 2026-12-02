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

## Completing a job with an answer

`bob jobs complete --answer` replaces `--mail-text`. `--mail-text` has no alias: the product makes no compatibility
promise before 1.0, so change any script that passes `--mail-text` to pass `--answer`.

The complete job tool now takes an answer for every job, not only for a job that came by email. An upgrade doesn't
overwrite an instruction file you edited, so an edited `common.md` or role instruction that describes completing a job,
or names `mailText` for it, keeps its old text. Add the answer to it by hand. `bob instructions list` marks the files
you edited. `bob instructions restore` brings back the shipped text, which already has the answer, and drops your edits.

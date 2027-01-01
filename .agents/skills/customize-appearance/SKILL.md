---
name: customize-appearance
description: Gives The Intern's web interface a business's own appearance - colours, fonts, logo, favicon and business name - by changing the theme folder web/ui/theme/. Use when asked to rebrand, restyle, re-theme or white-label the web interface, to change its colours, fonts or logo, or to adopt The Intern for another business.
---

# Customize the appearance

The web interface takes its appearance from one folder, `web/ui/theme/` (S-006 REQ-016). The shipped theme is Aurora
Firmware's. A business gives the pages its own appearance by changing that folder in its copy of the source, and
nothing outside it. This is a development skill: it changes the source, not an installed instance.

## Input

- The business's name, its logo and its favicon as SVG files, its colours and its fonts. Ask for what is missing; do
  not invent a brand.
- A checkout where `npm ci` has run and Chrome is available (`README.md`, Development environment).

## The theme folder

| File | Holds | Read by |
|---|---|---|
| `theme.css` | The fonts' `@font-face` rules and the custom properties: colours, font families, radii, shadows, focus ring | `index.html`, before every style sheet |
| `theme.ts` | `businessName`, the logo's text alternative, and `logo`, the logo's address under `/ui/` | `web/ui/components/shell.ts` |
| `logo.svg` | The logo in the sidebar | `theme.ts` |
| `favicon.svg` | The browser tab's icon | `index.html` |
| `fonts/` | The font files and their licence | `theme.css` |

[sample_theme/](sample_theme/), beside this file, is a placeholder theme to start from or to show: neutral colours,
a placeholder logo and favicon, and the shipped fonts. To use it, copy its four files over those of `web/ui/theme/`
and leave `web/ui/theme/fonts/` in place. It is a copy made by hand: if it lacks a property the shipped `theme.css`
has, step 5's first check says which.

The comments in `theme.css` say what each custom property is used for. Keep every property name: the style sheets in
`web/ui/style/` read them, and a unit test fails when one they read is missing. `docs/development/architecture.md`,
"The theme folder", has the design.

## Procedure

### Step 1: Set the brand colours

In `theme.css`, give each of the 15 brand colours its new value. They are named by their use:

- `--color-dark` and its two variants: the sidebar, primary text, and text on the accent and status colours.
- `--color-accent` and its two variants: primary buttons, active items, highlights, warnings and the focus ring.
- `--color-danger` and `--color-danger-light`: alerts, destructive actions and errors.
- `--color-light`, `--color-background`, `--color-border`, `--color-text-muted`: cards, the content area, borders and
  secondary text.
- `--color-success`, `--color-info`, `--color-neutral`: the status colours for Done, In progress and To do. A brand
  rarely changes these; keep them unless the business asks.

The theme is a light one: `--color-dark` is both the sidebar and the text on light surfaces, and `--color-light` is
both the cards and the text on the sidebar. Swapping them does not give a dark mode. Button text is `--color-dark`
on `--color-accent`, so the accent must be light enough to stand out from the dark colour. A business whose main
colour is dark, such as a navy, uses it as `--color-dark` and picks a lighter accent.

The shipped `--color-danger` reaches only 4.65:1 under the shipped `--color-dark`. A new dark colour that is any
lighter needs a lighter `--color-danger` and `--color-danger-light`; step 5's contrast check tells.

### Step 2: Pick the derived colours again

The properties under "Derived colours" in `theme.css` are tints and shades of the brand colours: the tints of danger
and success, the status pills, the dialog's veil and the two shadows. The three radii and the focus ring are there to
change too, when the business's style asks for it. For each brand colour you changed, pick the
derived ones again from the new value, keeping about the same lightness as the shipped value. `--color-overlay`,
`--shadow-card` and `--shadow-card-small` write `--color-dark` as `rgb(r g b / alpha)`: put the new dark colour's
numbers there.

### Step 3: Replace the fonts

Skip this step to keep the shipped fonts.

1. Copy the new fonts' `woff2` files and their licence into `fonts/`, and delete the files no longer used. The pages
   load nothing from the internet (S-006 REQ-017): never link a font service.
2. Rewrite the `@font-face` rules in `theme.css` for the new files, with addresses relative to the theme folder
   (`fonts/<file>`).
3. Set `--font-display` (the app title, page headings and agent names) and `--font-body` (everything else).

The body font must offer the weights 300, 400, 600 and 700, as a variable font or as one file per weight. The display
font is used at 400 only. Keep at least one font file in the theme: a theme on the system's fonts alone fails
`test/web/self_contained.test.ts`, which expects a font to come from the service. `--font-mono` draws verbatim text
with the system's monospace font; leave it.

### Step 4: Replace the logo, the favicon and the name

1. Replace `logo.svg`. The sidebar draws it on `--color-dark`, inside a box of 96 by 96 CSS pixels, with its
   proportions kept, so use a variant that reads on the dark colour. The SVG needs a `viewBox`, or a width and a
   height: without them it has no proportions to keep.
2. Replace `favicon.svg`. Use a variant that reads at 16 pixels on a light and on a dark browser tab.
3. In `theme.ts`, set `businessName`.

Keep the two file names. The pages' title stays "The Intern": it is the product's name, not part of the theme.

### Step 5: Check the result

Run these from the repository root and fix the theme until each passes:

1. `node --test test/unit/theme_boundary.test.ts`: every property the pages read is defined, and no colour or font
   sits outside the theme.
2. `node --test test/web/accessibility.test.ts`: no text falls under the 4.5:1 contrast of S-006 REQ-020 on any page.
   A failure names the page and the element. Fix it by changing a colour of the theme, not a style sheet.
3. `node --test test/web/self_contained.test.ts test/web/shell.test.ts`: the pages load the theme and a font from
   the service, the logo draws, and no request leaves the service.
4. `npm run usability:review`: it walks the pages in Chrome and saves one screenshot per step under
   `.tmp/usability/<run>/`. Read the screenshots with the Read tool and check that the sidebar, the logo, the
   headings, the buttons, a Blocked job, a Done job and the Status page look right in the new theme. To look at a
   page yourself instead, start a development instance (root `AGENTS.md`, Run).
5. `npm run check`, once, at the end.

## Rules a theme keeps

- Change `web/ui/theme/` only. If the appearance the business wants needs a change in `web/ui/style/` or in a page,
  stop and report it: that is a change to the product, not to the theme.
- Text on `--color-accent`, on `--color-danger` and on the three status colours is drawn in `--color-dark`, and text
  on `--color-dark` in `--color-light` or `--color-accent`. Choose colours that keep those pairs at 4.5:1 or more.
  `--color-text-muted` must reach 4.5:1 on `--color-light` and on `--color-background`, and `--color-text-secondary`
  on every tint. `docs/development/architecture.md`, Style, lists the pairs and the shipped theme's measures.
- Everything the theme uses is a file in the theme folder, with a licence that allows shipping it.
- `docs/development/brand/` holds Aurora Firmware's brand manual, for the review of the shipped theme
  (S-006 AC-016.1). A business's copy of the source replaces it with its own manual or deletes it, and says so in
  `docs/development/README.md` and `docs/AGENTS.md`.

## After the theme

The business ships its theme in releases it builds itself (`docs/development/releasing.md`). `bob upgrade` and
`install.sh` download Aurora Firmware's releases unless `BOB_RELEASE_URL` names another place, so an instance that
upgrades from them gets Aurora Firmware's theme back. Tell the business; changing where releases come from is not
part of this skill.

## Report

Say which properties and files changed, give the output of the checks of step 5, and name the screenshots you
judged. Say what you could not check.

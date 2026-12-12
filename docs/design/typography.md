# Typography

Kinema has eight type roles. Each role has one job. Emphasis inside a role
comes from weight, not from a nearby size. The scale is defined in
`apps/web/src/styles/tokens.css` and exposed as `text-<role>` utilities in
`apps/web/src/styles/utilities.css`. `pnpm lint:font-sizes` enforces it.

## Roles

Sizes are px at the default text size, on a 2x display, at desktop width.

| Role | Size / line | Tracking | Job |
| --- | --- | --- | --- |
| `text-micro` | 11 / 16 | +0.005em | Timestamps, counts, keycaps, badges, mono tags |
| `text-mini` | 12 / 16 | 0 | The second line of a row, captions, helper text under a field, tooltips, compact (`xs`) keys |
| `text-small` | 13 / 18 | −0.003em | Setting descriptions, property labels, banners and inline notices |
| `text-regular` | 14 / 20 | −0.006em | Everything else: row titles, buttons, inputs, menu items, tab labels, body text, the page header title |
| `text-large` | 16 / 22 | −0.01em | Section headings inside a page, empty-state titles |
| `text-title3` | 18 / 24 | −0.015em | Dialog, sheet and panel titles |
| `text-title2` | 22 / 28 | −0.018em | Inline figures and stats, such as a monthly storage cost |
| `text-title1` | 26 / 32 | −0.02em | A page-level section title or a headline figure, one per view |

Each utility sets `font-size`, `line-height` and `letter-spacing`
together. Plain CSS uses `var(--type-<role>)`,
`var(--type-<role>-leading)` and `var(--type-<role>-tracking)`. `body`
uses the regular role, so unclassed text matches `text-regular`.

The roles are registered with tailwind-merge (`apps/web/src/lib/utils.ts`), so
`cn("text-regular", "text-micro")` keeps only the last one.

## How the sizes are derived

Three inputs drive the whole scale: `--type-size-meta` (11px),
`--type-size-body` (14px) and `--type-size-title` (18px). Every role is
computed from them, and `--type-scale` (1) multiplies every size and line
height. The inputs change in four cases:

| Case | Where | Effect |
| --- | --- | --- |
| Phone width | `@media (max-width: 767px)` | meta 12, body 15, title 19.3px: one notch up |
| 1x display | `@media (max-resolution: 1.5dppx)` | meta 11.25, body 16.1, title 20.7px |
| Text size preference | `:root[data-text-size]` (`small`, `large`, `extra-large`) | Overrides both rules above |
| Phone form controls | `apps/web/src/styles/global.css` | `input`, `textarea` and `select` never render below 16px, so iOS does not zoom |

At phone width the roles land near micro 12, mini 13, small 14, regular 15,
large 17, title3 19, title2 24 and title1 28.

The rem anchor (`html { font-size: 13px }`) is separate from the text
default. Spacing is px-based, so it does not grow with the text.

## Tracking

Each role carries its own letter-spacing in em, so it scales with the size.
Small text opens slightly to stay legible. Text from 16px up tightens.
Titles sit at −0.015 to −0.02em. Headings take tracking from their role,
not from the tag.

Don't restate a role's tracking. The one extra tracking is `tracking-caps`
(0.04em, `apps/web/src/styles/theme.css`) for uppercase labels such as mono tags.
Never write a `tracking-[…]` literal.

## Weights

The only weights are 400, 500 and 600 (`font-normal`, `font-medium`,
`font-semibold`). Headings `h1`–`h6` default to 600 (`apps/web/src/styles/base.css`).
Geist and Geist Mono are variable fonts, but no other weight is allowed.

## Rules

1. **Pick a role by its job.** Never pick one because it looks a bit
   smaller. If no job fits, raise it in review rather than inventing a size.
2. **Emphasis comes from weight.** Names and labels in a row use
   `font-medium`. Headings and titles use `font-semibold`.
3. **At most two roles per row or component.** Use a primary role plus one
   secondary role, such as a `regular` title over a `mini` sub-line. A third
   size in one row means one of them has the wrong job.
4. **Line height and tracking come with the role.** Override line height
   with `leading-*` only for a single-line control that needs an exact
   height, such as a badge or a keycap. Override tracking only for
   uppercase labels.
5. **Size titles by level.** `title3` is a dialog title and `large` is a
   section heading. A subordinate heading never outsizes its parent.
6. **Phones step up on their own.** Below 768px the whole scale rises one
   notch (`regular` becomes 15px). Never give an element a bigger role on
   phones. A breakpoint override such as `max-md:text-mini` may only step a
   role down, for density.

## Punctuation

UI copy uses typographic punctuation, never typewriter marks:

| Write | Not | For |
| --- | --- | --- |
| `’` | `'` | Apostrophes (`can’t`, `Kinema’s`) and closing single quotes |
| `‘ ’` | `' '` | Single quotation marks |
| `“ ”` | `" "` | Double quotation marks (`Delete “{name}”?`) |
| `…` | `...` | An ellipsis (`Search…`, `Loading…`) |

Only the characters inside the copy change. JavaScript string delimiters
stay straight (`"Don’t"`). JSX text uses the character itself, not
`&apos;` or `&quot;`; the lint counts those entities as straight marks.

The voice is contracted: write “Couldn’t load the comments.”, not “Could
not load the comments.”

Leave straight marks where the text is code or data, not prose: class
names, `data-*` values, URLs, ids, keys, JSON and shell commands; text
inside `<code>`, `<pre>`, `<kbd>` or `<samp>`; strings compared or matched
against other data (`===`, `case`, conditions, types); payloads sent to the
API or to storage; and model-facing text such as prompts. A rendered empty
string (`""`) is data too.

## Enforcement

`pnpm lint:font-sizes` runs `scripts/lint-font-sizes.sh`, which calls
`scripts/lint-font-sizes.mjs`. `pnpm check` runs it. It first runs a
self-test of its detector, then scans every `.ts`, `.tsx` and `.css` file
under `apps/web/src/`. It skips tests and the files that define the scale
(`apps/web/src/styles/tokens.css`, `apps/web/src/styles/fonts.css`). Comments are ignored.

It reports:

| Kind | Flagged |
| --- | --- |
| `tailwind-class` | `text-xs`, `text-sm`, `text-base`, `text-lg`, `text-xl` … `text-9xl`, `text-[13px]`, `text-[length:…]`, `text-(length:…)`, with any variant prefix |
| `legacy-scale` | Old scale names: `text-meta`, `text-body`, `text-title`, `text-kit-*`, `text-viz-*`, `text-mobile-*`, `text-automation-*` |
| `font-weight` | `font-thin`, `font-extralight`, `font-light`, `font-bold`, `font-extrabold`, `font-black`, `font-[N]` |
| `fontSize-property` | A `fontSize` style key set to a number or a px/rem/em string |
| `css-declaration` | A CSS `font-size` other than `var(--type-<role>)` or `inherit` |
| `css-weight` | A CSS `font-weight` other than 400, 500, 600, `normal` or `inherit` |

To fix a failure, replace the size with the `text-<role>` whose job fits
(or `var(--type-<role>)` in CSS), and the weight with 400, 500 or 600. The
error lists each finding as `file:line:column`.

`scripts/font-size-exceptions.json` can hold reviewed exception groups for
art-directed surfaces. It is empty today. A group needs a rationale, an
owner, a design source, a review date that has not passed, its files, and
the exact count and digest of its findings (`--print-inventory` prints
them). Adding a file to a group is a design decision, not a way to make the
lint pass.

`pnpm lint:design-tokens` checks the rest of the type system: its `leading`
and `tracking` kinds count line-height and letter-spacing literals, and its
`punctuation` and `voice` kinds count straight marks and “could not” in
copy. Those counts may only go down. See [tokens.md](tokens.md).

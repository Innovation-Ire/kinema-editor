# Design tokens

Radii, spacing, motion, shadows and colours come from tokens, not
hand-written values. Tokens are CSS variables in `apps/web/src/styles/tokens.css` and
`apps/web/src/styles/ui-corners.css`; the ones that need utilities are mapped in
`apps/web/src/styles/theme.css`. Type has its own rules in
[typography.md](typography.md). `pnpm lint:design-tokens` stops new drift.

## Radius

| Utility | Value | Use |
| --- | --- | --- |
| `rounded-xs` | 4px | Checkbox faces, keycaps, small badges |
| `rounded-sm` | 6px | Small segmented tracks, the `icon-2xs` key |
| `rounded-md` | 8px | Rows, 28px keys |
| `rounded-control-sm` | 10px | 32px keys, fields and triggers |
| `rounded-lg` | 12px (`--radius`) | 36px keys and fields, menus, popovers |
| `rounded-control-lg` | 14px | 40px keys and fields |
| `rounded-track-touch` | 16px | 44px touch tracks |
| `rounded-xl` | 18px | Cards |
| `rounded-2xl` … `rounded-4xl` | 24, 32, 40px | Large surfaces |

Controls sit on one height ladder with r = (h − 12) / 2: 28 → 8, 32 → 10,
36 → 12, 40 → 14. `--corner-radius-micro` (2px) has no utility. Where the
browser supports `corner-shape`, corners are superellipses; `rounded-full`
and `.corner-round` stay round.

## Spacing

The scale is px-anchored: `--spacing` is 4px, so `gap-2` is 8px. It is
separate from the 13px rem anchor, so it does not grow with the text.
Spacing roles name an inset that recurs across primitives:

| Utility | Value | Used by |
| --- | --- | --- |
| `px-field-inline` | 13px | Text inset in Input, Textarea, SelectTrigger |
| `py-field-block` | 9px | Textarea |
| `gap-toolbar` | 8px | Keys in an action row, dialog footers, page header and toolbar |
| `p-toolbar-inset` | 4px | Container edge to its keys: InputGroup, lg and touch segmented tracks |
| `px-page-gutter` | 24px | A page's side gutter on desktop |
| `max-md:px-page-gutter-phone` | 16px | The same gutter below 768px |

A role names today's value, so adopting one never moves a pixel. Retune the
role, not its call sites. The roles are registered with tailwind-merge
(`apps/web/src/lib/utils.ts`), so a caller's `px-3` still replaces `px-field-inline`.

## Page gutters

PageHeader, PageToolbar and PageBody use `px-page-gutter`, and
`max-md:px-page-gutter-phone` on phones, so every region starts on the same
line. A reading page caps at `--content-reading` plus two gutters. Fixed
heights and widths are in `theme.css`; see [principles.md](principles.md),
"Layout tokens this spec adds".

## Motion

Durations are named by job and used as `duration-(--duration-fast)`:
`--duration-instant` 0ms (row hover-in), `--duration-menu-exit` 100ms,
`--duration-fast` 150ms (colour hover, tooltip and menu enter, icon swap),
`--duration-base` and `--duration-press` 200ms (popover enter, thumb slide,
switch, touch press), `--duration-modal` 250ms (dialog enter),
`--duration-slow` 300ms (side sheet, sidebar pane) and `--duration-drawer`
450ms (bottom sheet).

Easings are in `theme.css`: `ease-out` (enter, hover, exit), `ease-in-out`
(on-screen move), `ease-settle` (sheets, thumbs, switches), `ease-swap`
(icon cross-fades) and `ease-entrance` (staged entrances).
`--ease-spring-snappy` and `--ease-spring-soft` are CSS springs. In Motion
(JS), use `EASE_*` and `DURATION_*` from `apps/web/src/lib/motion-tokens.ts`.

## Shadow and elevation

Elevation rises with the layer: `--elevation-1` raised card, chip or thumb;
`--elevation-2` menu, select, popover, hover card; `--elevation-3` toast and
float bar; `--elevation-4` dialog. Modals wear `--shadow-dialog-flush`
(elevation 4 without its top lip). Named shadows (`--shadow-inset`,
`--shadow-chip`, `--shadow-key-hover` …) cover the rest. Use
`shadow-(--token)`.

## Colour and surfaces

- **Primitives.** Light neutrals are `--gray-0…12` (hex), with inserted
  steps named by where they fall (`--gray-9-3` is 30% of the way from 9 to
  10). Dark neutrals are `--gray-d0…d12` (OKLCH, in `.dark`). Hues are one
  palette for both themes: `--hue-<family>-<L>` for teal, green, amber, red,
  blue and violet, named by OKLCH lightness.
- **Roles.** `--background`, `--card`, `--popover`, `--muted-foreground`,
  `--destructive`, `--status-*` and the rest point at a primitive in each
  theme. Components use roles, never primitives.

A new value within ΔE 1 (OKLab) of a step snaps to it; otherwise add a step.
Text inks run `--foreground` → `--muted-foreground` → `--faint-foreground`;
use them instead of opacity. Hover, press and selection are overlays
(`--state-*`), so they work on any surface. `--brand` is for brand marks;
the switch's on track is the one control that wears it. Red on a product
surface means failure or destruction (`--destructive`).

Light builds depth downward (a recess is darker). Dark builds depth by lift
(a recess is less lifted). `--control` goes the right way in each theme.
Surface recipes (`surface-well`, `surface-button` …) are in
`apps/web/src/styles/components.css`.

## Control boundaries

- **Text fields** (Input, Textarea, InputGroup) sit on the recessed track,
  `bg-inset` with `--shadow-inset`. No edge at rest, on hover or in focus;
  the caret shows focus. Invalid draws a destructive inset ring. Read-only
  keeps the track and drops its shadow.
- **Choice triggers** (SelectTrigger, FieldTrigger) are raised keys
  (`surface-button`) with the outline focus ring. Read-only, they lose the
  face and keep a `--border` hairline.
- **Checkbox and radio faces and the switch's off track** are a solid
  `--switch-track` fill with no ring at rest. The ring slot stays
  transparent, so invalid and forced-colours states can still draw an edge.
- **Keys** are identified by their face. `--key-edge` is transparent; don't
  add an edge to a key to pass a contrast check.

`--control-edge` is the boundary ink that clears 3:1 on every surface; use
it when an operable control needs a visible edge. `--border` is the softer
separator ink for things you can't operate. Focus is one recipe: a 2px
`--focus-ring` outline at a 2px offset, inset inside a clipped track.

## Nested radii

A control nested at the edge of a rounded container takes the container's
radius minus the inset, so the corners stay concentric. The container sets
`--corner-child-radius` once:

| Container | Sets | Read by |
| --- | --- | --- |
| Segmented track (`ui/segmented-track.ts`) | `calc(var(--radius-lg)-4px)` at lg, a token per size | Segments and thumb (`rounded-concentric`) |
| `ui/input-group` well | well radius minus `--spacing-toolbar-inset`: 8 / 6 / 10 | Addons, keys, the stepper |
| `ui/command` | `calc(var(--radius-lg)-var(--spacing))`: 8 | Rows |
| `ui/card` footer | `calc(var(--radius-xl)-var(--spacing)*3)`: 6 | Footer keys |
| Any surface holding keys | e.g. `calc(var(--radius-xl)-6px)` on the review composer | Every ladder `Button` |

`Button` falls back to its ladder radius when nothing sets the variable. A
caller's `rounded-*` still wins; `icon-2xs`, `inline` and row
(`size={null}`) keys never read it. Set the variable on the container, not
a literal on each key. Where the inset is as large as the corner, reset it
with `[--corner-child-radius:initial]`.

## Loading indicators

A loading indicator never flashes for a fast load. The `loading-reveal`
class (`components.css`) keeps it invisible for `--loading-reveal-delay`
(200ms) after it mounts, with a delayed `visibility` transition from an
`@starting-style` of `hidden`. While hidden it keeps its space.

- `Skeleton` and `LoadingState` carry it. Add it to any other indicator,
  on the wrapper, not just the glyph.
- The delay runs only on mount. Give a pending branch its own `key`.
- The pending glyph is `<PixelStatusGlyph status="working" />`, never a
  circular spinner. When it replaces an icon, use `PendingIcon`: the icon
  stays for the delay (`loading-conceal`), so a control is never empty.
- No minimum on-screen time, and no step labels such as “Sending…”
  ([principles.md](principles.md), section 15).

## What the lint checks

`scripts/lint-design-tokens.mjs` scans `.ts`, `.tsx` and `.css` under
`apps/web/src/`, minus tests, and counts ten kinds of drift per file:

| Kind | Flagged | Use instead |
| --- | --- | --- |
| `radius` | `rounded-[…]`, CSS `border-radius` literals | A radius utility |
| `spacing` | px/rem arbitrary padding, margin, gap, inset and position values | The 4px scale or a role |
| `duration` | Durations outside 0, 100, 150, 200, 300, 450ms that aren't `--duration-*` | `duration-150`, `duration-(--duration-*)` |
| `easing` | `ease-[…]`, `cubic-bezier(…)`, Motion `ease: [a, b, c, d]` | `ease-settle`, `EASE_*` |
| `shadow` | `shadow-[…]` that isn't a bare `var(--…)`, raw `boxShadow`, CSS `box-shadow` | `shadow-(--token)` |
| `color` | `#hex`, `rgb()`, `hsl()`, `oklch()`, `oklab()`, `lab()`, `lch()`, `hwb()` | A colour role or a new token |
| `leading` | `leading-[…]`, `line-height` literals | The `text-<role>` line height |
| `tracking` | `tracking-[…]`, `letter-spacing` literals | The role's tracking, `tracking-caps` |
| `punctuation` | Straight `'`, `"` and `...` in copy | `’ ‘ “ ” …` ([typography.md](typography.md), "Punctuation") |
| `voice` | “could not” in copy | “couldn’t” |

Width, height and size are geometry, not rhythm, so they are not checked.
em values and comments are ignored. Custom property declarations in
`apps/web/src/styles.css` and `apps/web/src/styles/` are the token definitions, so they are
skipped.

## The ratchet

`scripts/design-token-baseline.json` records the allowed count per file and
kind. The lint fails when a count is above its baseline, when a file not in
the baseline has drift, or when a count has dropped and isn't locked in.

After removing drift, run `pnpm lint:design-tokens --update` and commit the
lowered baseline. `--update` only lowers counts; if any is above baseline
it refuses and lists the findings. `--list [path-prefix]` prints every
finding and `--print-counts` prints the counts as JSON.

**Never raise the baseline**, by hand or by adding a file entry. Use the
token. If no token fits, add one to `apps/web/src/styles/tokens.css`, or agree in
review that the scale needs a new step. When you move a file with drift,
move its entry to the new path with the counts unchanged.

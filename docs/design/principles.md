# Kinema layout principles

The primitives in `apps/web/src/components/ui` and `apps/web/src/components/kit` are good. These
rules govern how they compose into molecules and pages. They distil how Linear
and Vercel lay out a page: one calm header, a thin toolbar, content that owns
the space, and every control in exactly one place. They copy the philosophy,
not the look. Kinema keeps its design system's keys, surfaces, type roles and
motion tokens (apps/web/src/styles/tokens.css and the lint scripts enforce them).

Every rule is testable. The **Check** line says how a reviewer or a script
verifies it. Token values are given for the default text size; type roles
step up one notch below 768px on their own (typography rule 6).

---

## Layout tokens this spec adds

Add these to `apps/web/src/styles/theme.css` (workstream A). Everything else already
exists.

| Token | Value | Job |
| --- | --- | --- |
| `--header-height` | 48px (`h-12`) | The page header bar, on every page and both breakpoints |
| `--toolbar-height` | 40px (`h-10`) | The optional view toolbar under the header |
| `--control-bar-height` | 44px (`h-11`) | The player's single control bar |
| `--timeline-height` | 32px (`h-8`) | The player's single timeline, markers included |
| `--panel-side-width` | 360px; 400px at ≥1440px | The video page's right panel (comments, info) |
| `--content-reading` | 768px | The one reading width: settings, developer pages, forms |
| `--settings-rail-width` | 200px | The settings section rail |
| `--sidebar-width` | 248px (unchanged) | The app sidebar; 47px as a rail |

Media pages (home, folder, search, collections, inbox lists) are **fluid**:
no max width, page gutter on both sides. Reading pages use
`--content-reading`. There is no third width.

---

## 1. One primary action per view

At most one `variant="primary"` key is visible on a page at a time. Dialogs
and sheets have their own one. Everything else is `secondary`, `ghost` or a
menu item.

| View | The primary action |
| --- | --- |
| Folder | Upload (header) |
| Video | Send in the composer (the page exists to review) |
| Home | None. The page routes you somewhere else |
| Settings page | That page's create key (Create key, Add webhook), or none |
| Compare | None |
| Dialog | Its commit key, bottom-right |

**Check:** `document.querySelectorAll('.surface-button-primary:not([disabled])')`
returns at most 1 outside an open dialog. An empty state never repeats the
header's primary action (it offers the alternative, such as drag and drop or
the CLI).

## 2. Name once

An object's name (folder, video, collection, settings page) appears exactly
once on screen: as the last crumb of the header bar. No `title1` hero repeats
it, and no sidebar row, panel heading or composer placeholder restates it.
Rename happens in place on that crumb (double-click, `F2`, or the ⋯ menu's
Rename), never through a permanently visible pencil.

**Check:** the object's title text matches one visible element (the
sidebar's highlighted row is navigation, not a title, and is exempt).

## 3. One control per job

Never two of anything. One scrubber, one clock, one play key, one
Download, one Upload, one Comment entry, one place to switch versions.
If a control is needed in two contexts (player in page, player in full
screen), it is the same component that moves, not a second copy.

**Check:** on the video page exactly one element has `role="slider"` for
seeking, one element shows the playhead timecode, and Mux renders no chrome
(`--controls: none`). On any page, no two visible keys share an accessible
name, except per-row actions in a list.

## 4. One page anatomy

Every page is the same stack inside the shell's panel:

```
┌ panel (bg-card, rounded-2xl on desktop) ─────────────────────────────┐
│ Header bar   48px  crumbs ················ status · actions · ⋯     │  required
├──────────────────────────────────────────────────────────────────────┤
│ Toolbar      40px  view controls (segments, filters) ··· sort · view │  optional
├──────────────────────────────────────────────────────────────────────┤
│ Content            scrolls; the header and toolbar stay put          │
└──────────────────────────────────────────────────────────────────────┘
```

- **Header bar** (`PageHeader`): `h-12`, `px-page-gutter` (24px), phone
  `px-page-gutter-phone` (16px). Left: crumbs, the last one is the page's
  name in `text-regular font-semibold`, ancestors in `text-regular
  text-muted-foreground`. Right: at most **two** visible keys (`size="sm"`,
  32px) plus ⋯ (`icon-sm`). Status chips (review status, presence) sit left
  of the keys, separated by `gap-toolbar` (8px). A hairline
  `border-b border-border` only once the content has scrolled.
- **Toolbar** (`PageToolbar`): `h-10`, same gutter, `gap-toolbar`. Left:
  what you're looking at (segments, filter chips). Right: how you're looking
  (sort, view switch). Keys are `size="xs"` (28px). No headings in it.
- **Content** (`PageBody`): `pt-4` under a toolbar, `pt-6` under the header
  alone, `pb-12`. Sections are separated by `gap-8` (32px).
- Header and toolbar stay pinned while content scrolls; nothing else is
  sticky except the floating action bar.

**Check:** on every route, the header's top edge is the panel's top, its
height is 48px, and the first content column's left edge equals the
header crumb's left edge (±0px).

## 5. Align to one grid

- One left edge: the page gutter. Header crumbs, toolbar segments, section
  headings, grid cards and table cells all start on it.
- Numeric columns (length, size, counts, dates) are right-aligned with
  `tabular-nums`. Timecodes are mono (`font-mono text-micro` or `text-mini`).
- Icons are 16px in a 20px slot beside `text-regular`; 12px beside
  `text-mini`. Stroke follows the text weight (better-ui).
- Repeated rows give leading and trailing slots fixed widths so columns line
  up across rows.

**Check:** in a screenshot, a vertical line at the gutter touches the start
of every region; no region starts 8px in or out.

## 6. Spacing rhythm from tokens

All gaps come from the 4px scale (`--spacing: 4px`). The rhythm:

| Gap | Value | Where |
| --- | --- | --- |
| Inside a control | 4px (`gap-1`) | Icon to label inside a key, keycaps |
| Toolbar gap | 8px (`gap-toolbar`) | Between keys, chips, segments |
| Row inset | 12px (`px-3`) | List row padding; heading to its content (`gap-3`) |
| Card grid | 16px across, 24px down (`gap-x-4 gap-y-6`) | Media grids |
| Gutter | 24px / 16px phone | Page edges |
| Section | 32px (`gap-8`) | Between sections on a page |
| Bottom room | 48px (`pb-12`) | End of a scroll, 112px (`pb-28`) while a floating bar shows |

No other vertical gaps. No arbitrary `p-[…]` or `gap-[…]` values (the
design-tokens lint rejects them).

**Check:** `pnpm lint:design-tokens` passes with zero new `spacing` drift.

## 7. Density for a pro tool

| Thing | Height | Type |
| --- | --- | --- |
| Sidebar row | 32px | `text-regular` |
| List row (one line) | 40px | `text-regular` |
| List row (two lines) | 52px | `text-regular` + `text-mini` |
| Table row | 44px | `text-regular`, numbers `tabular-nums` |
| Header keys | 32px (`sm`) | `text-regular` |
| Toolbar keys, row actions | 28px (`xs`, `icon-xs`) | `text-mini` |
| Player control bar keys | 32px (`icon-sm`), 16px glyphs | timecode `font-mono text-mini` |
| Phone touch targets | ≥40px (keys `default`/`icon`, 36px visual + hit slop) | |

At most two type roles per row (typography rule 3). A row never uses
`text-large`. Section headings are `text-large font-semibold`; dialog titles
`text-title3`; `text-title1` is only for a headline figure (storage total).

**Check:** row heights measured in the DOM match the table; no element in a
row has a third font size.

## 8. Content first, chrome recedes

- The thing the page is about gets the space. The video page collapses the
  sidebar to its rail and puts nothing under the player.
- Borders are structure, not decoration: region dividers (header, panel
  edge), table cells and selected states. No bordered card around a single
  empty state, no card inside a card, no border around a grid of cards.
- Media cards have no chrome at rest: thumbnail plus text. Hover paints
  `bg-state-hover` on a surface that extends 8px past the content
  (`-m-2 p-2`, `rounded-xl` = thumbnail `rounded-lg` 12 + 8 inset, rounded
  down to the 18px token).
- Elevation only on things that float: menus (`--elevation-2`), toasts and
  the floating bar (`--elevation-3`), dialogs (`--elevation-4`).

**Check:** no element with a border contains another bordered element of
the same radius; empty states have no border.

## 9. Progressive disclosure

- Row actions (⋯, checkbox, quick resolve) appear on row hover or focus,
  and stay visible on touch devices (`@media (hover: none)`) and on selected
  rows. Their slot is reserved, so nothing shifts.
- A page header shows at most two keys. Everything else is in ⋯.
- Rare settings live in menus or the Info tab, not on the page.
- A section with no content is hidden, not shown empty, unless it is the
  page's main content.

**Check:** at rest (no hover), a folder grid shows no ⋯ or checkboxes; the
header has ≤2 keys plus ⋯.

## 10. Keyboard first, hints visible

- Every action in a header, toolbar or control bar has a shortcut, shown in
  its tooltip (`KeyTooltip`) and in ⌘K.
- `?` opens the shortcut sheet on every page; ⌘K opens the palette.
- Lists: `↑↓` or `j k` move, `Enter` opens, `x` selects, `⇧`-click selects a
  run, `⌘A` selects all, `Esc` clears.
- Menus show their shortcut right-aligned in `Kbd`.
- Single-key shortcuts never fire while typing in a field.

**Check:** every key in the header, toolbar and control bar has a
`KeyTooltip` with `shortcut`; the shortcut sheet lists them; tab order runs
header → toolbar → content → panel.

## 11. Motion explains state changes

Per emil-design-eng and better-ui, with the existing tokens:

| What | Duration | Easing | Notes |
| --- | --- | --- | --- |
| Hover, colour, row highlight | `--duration-fast` 150ms | `--ease-out` | `background-color`, `opacity` only |
| Press | 150ms | `--ease-out` | `scale: 0.96`, never on disabled |
| Menu, popover, tooltip enter | 150ms | `--ease-out` | from `scale: 0.97; opacity: 0`, origin = trigger |
| Menu exit | `--duration-menu-exit` 100ms | `--ease-out` | opacity |
| Dialog | `--duration-modal` 250ms | `--ease-out` | centred origin; exit 150ms |
| Sheet, drawer, side panel | `--duration-drawer` 450ms | `--ease-settle` | slides from its edge |
| Icon swap (play/pause) | 300ms spring, bounce 0 | — | scale 0.25→1, blur 4px→0 |
| Control bar auto-hide (full screen) | 200ms | `--ease-out` | opacity only |

Never animate: keyboard-initiated actions (⌘K opening, `j/k`, frame step,
`Space`), the playhead, list re-sorts, the timecode. Transitions name their
properties (never `all`). Under `prefers-reduced-motion: reduce`, movement
and scale become a 150ms opacity fade. Every animated change also leaves a
static cue (colour, icon or label).

**Check:** grep finds no `transition-all`; the palette opens in the same
frame as the key press; reduced motion leaves only opacity.

## 12. Empty, loading and error are designs

Every region has all three, drawn in its own geometry:

- **Loading:** a skeleton in the exact shape of the content (cards, rows,
  the player box), with the 200ms `loading-reveal` delay. Never a blank
  panel, never a centred spinner for a list. Header and toolbar render
  immediately from the route's known data.
- **Empty:** centred in the content area, 96px from the top: 32px icon in
  `text-faint-foreground`, a `text-large font-semibold` line, one
  `text-small text-muted-foreground` sentence, and at most one action that
  is not the header's primary. No border, no card.
- **Error:** inline in the region that failed (`PageError`), with Retry.
  The rest of the page stays usable.
- **In progress:** an item that is uploading or encoding renders in place
  with its status glyph and percent, not as a separate state page.

**Check:** throttle the network; every route shows header + skeleton within
one frame of navigation, never an empty panel.

## 13. Floating layers have fixed homes

| Layer | Home | Notes |
| --- | --- | --- |
| Floating action bar (bulk actions) | bottom centre of the panel | only while something is selected |
| Toasts | bottom right, 16px inset | the design system's default |
| Uploads | the sidebar footer (a row), its panel opens as a popover | never a floating dock |
| Menus, popovers | anchored to the trigger | origin-aware |

Nothing floats over the video picture except the annotation layer and, in
full screen, the control bar.

**Check:** no two floating layers can overlap at 1440×900 or 390×844.

## 14. Responsive down to 390px

| Width | Layout |
| --- | --- |
| ≥1280 | Sidebar 248; video panel 360 (400 at ≥1440) |
| 1024–1279 | Sidebar 248 or rail; video panel 360 |
| 768–1023 | Sidebar rail; video panel becomes a right sheet (`]`) |
| <768 | Sidebar is a left sheet; header bar becomes the phone bar; panels become bottom sheets or tabs |

Phone rules:

- The header bar is 48px: back chevron (or menu on top-level pages), the
  name truncated with an ellipsis (never collapsed to zero width), one key,
  ⋯.
- Toolbars scroll horizontally inside themselves; they never wrap and never
  push the page wider than the viewport.
- Dialogs become bottom sheets (`SheetDialog`); menus stay menus.
- Hover-only affordances are always visible (`@media (hover: none)`).
- Safe areas: bottom-anchored bars add `pb-[env(safe-area-inset-bottom)]`
  (geometry, not spacing drift).

**Check:** at 390×844, `document.scrollingElement.scrollWidth === 390` on
every route, every `h1` or last crumb has width > 0, and every tap target
measures ≥40px.

## 15. Copy and states read as one product

Sentence case everywhere, typographic punctuation ([typography doc](typography.md)), no step
labels such as “Starting…” or “Sending…”: show progress or nothing. Counts
are consistent: a tab’s count equals the rows it shows.

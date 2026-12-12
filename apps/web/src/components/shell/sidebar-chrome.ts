/* The sidebar's shared row and action specs. Every item is the same row: 32px
   tall, a 16px leading slot, the label, then trailing detail. The slot sits
   at the row's 9px inset, so every glyph shares one centre line and every
   label starts at the same x. */

export const SIDEBAR_ROW =
	"relative flex h-8 min-w-0 items-center gap-2.5 rounded-md px-2.25 text-small text-secondary-foreground transition-colors duration-(--duration-fast) hover:bg-state-hover max-md:h-11 max-md:text-regular";

/* The selected row: the selected wash in full ink. */
export const SIDEBAR_ROW_ACTIVE =
	"bg-state-selected font-medium text-foreground hover:bg-state-selected [&_svg]:text-foreground";

/* The leading slot: every sidebar glyph (icon, folder, team mark, avatar)
   is this 16px box, filled. */
export const SIDEBAR_GLYPH = "size-4 shrink-0 text-muted-foreground";

/* A 24px ghost key, muted until hovered. Its glyph is the slot's 16px, so
   every icon in the sidebar is one size. */
export const SIDEBAR_ACTION =
	"size-6 shrink-0 rounded-sm text-muted-foreground hover:text-foreground [&_svg:not([class*='size-'])]:size-4";

/* A section's heading: sentence-case mini label in muted ink. */
export const SIDEBAR_HEADING =
	"flex h-8 max-md:h-11 items-center gap-1 pr-0.5 pl-2.25 text-mini font-medium text-muted-foreground";

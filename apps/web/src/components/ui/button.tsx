/* eslint-disable react-doctor/only-export-components -- the CVA variant factory is part of this UI primitive's public styling contract */
import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";

import { INSTANT_TOGGLE_CLASS, markInstantToggle } from "#/lib/instant-toggle.ts";
import { cn } from "#/lib/utils.ts";

/* Raised neutral key (`secondary`). Hover lifts it: a solid face step and
   a deeper drop (--secondary-key-hover, --shadow-key-hover), so it
   transitions with the rest of the key. The drop is set as box-shadow
   directly: Tailwind's shadow-* pads four empty layers, and a 7-layer list
   can't interpolate from elevation-1's 3, so the lift jumped. */
const RAISED_KEY =
	"surface-button text-secondary-foreground hover:bg-(--secondary-key-hover) hover:[box-shadow:var(--shadow-key-hover)] focus-visible:bg-(--secondary-key-hover) focus-visible:[box-shadow:var(--shadow-key-hover)]";

/* Six variants, one job each:
   - primary: the raised key, black in light and off-white in dark, the
     one call to action in a view (dialog commit, Save, Create, Invite, New
     thread, send). One per view. Hover moves the face a notch
     (--primary-key-hover); the surface is .surface-button-primary.
   - secondary: the raised neutral key, for every other action.
   - ghost: chrome — toolbar and row controls, Cancel.
   - link: inline text action.
   - text: ink only, no wash at rest or on hover and no underline, and it
     inherits the surrounding weight. For a "Show more" or a disclosure
     that reads as text; the caller sets the ink (and its hover ink).
   - destructive: red ink on a red wash, for actions that can't be undone
     (and their confirm). No key is ever filled red.
   Sizes sit on one height ladder (28 / 32 / 36 / 40) with the radius
   r = (h - 12) / 2 (8 / 10 / 12 / 14); xs keys take text-mini. Icons are
   14px (12px in xs keys, 16px in lg keys, 10px in icon-2xs); a sized class on the icon wins.
   Nested keys are concentric: a rounded container that holds keys at its
   edge sets --corner-child-radius to its own radius minus the inset (as
   ui/toggle-group's track does for its segments), and every ladder key
   inside takes that radius instead of its own. The container owns the
   arithmetic, e.g. [--corner-child-radius:calc(var(--radius-xl)-9px)] on
   an 18px composer with a 9px inset; a key that sits deeper than its
   siblings can set the variable on itself. A caller's rounded-* class
   still wins, and icon-2xs, inline and row keys never read it.
   Three sizes leave the ladder:
   - icon-2xs: a 20px glyph key with a 6px radius, the remove × on a chip.
     A transparent ::after bleeds its hit area to the 24px minimum target
     on every pointer; flush neighbours need a 4px gap to keep theirs.
   - inline: no height or padding, and it inherits the font size and line
     height of the text around it. Pair it with `link` or `text`.
   - null (`size={null}`) is the row size: no height, padding, radius or
     svg-padding rules, so a clickable row (menu row, list row, card row)
     owns its own box without fighting `has-[>svg]` insets. */
const buttonVariants = cva(
	"inline-flex shrink-0 items-center justify-center gap-1.5 rounded-(--key-radius) [--key-radius:var(--corner-child-radius,var(--radius-lg))] whitespace-nowrap transition-[color,background-color,box-shadow,filter,scale] duration-(--duration-fast) ease-out focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:pointer-events-none disabled:opacity-50 disabled:[box-shadow:none] aria-invalid:border-destructive [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
	{
		variants: {
			variant: {
				primary:
					"font-medium surface-button-primary hover:[--key-face:var(--primary-key-hover)] focus-visible:[--key-face:var(--primary-key-hover)]",
				secondary: cn("font-medium", RAISED_KEY),
				/* A ghost toggle (aria-pressed) keeps the raised key's 1px
				   transparent border, so switching to secondary when pressed
				   doesn't widen it and shove its neighbours. */
				ghost:
					"font-medium hover:bg-state-hover focus-visible:bg-state-hover [&[aria-pressed]]:border [&[aria-pressed]]:border-transparent",
				link: "font-medium text-primary underline decoration-foreground/30 underline-offset-[3px] hover:decoration-foreground focus-visible:decoration-foreground",
				text: "",
				destructive:
					"font-medium bg-destructive/12 text-destructive-ink hover:bg-destructive/18 hover:text-(--destructive-ink-active) focus-visible:bg-destructive/18 focus-visible:text-(--destructive-ink-active)",
			},
			/* An icon tightens only its own side; the label side gets the full
			   text inset back, so an icon+label key stays optically centred.
			   CSS can't see a bare text label, so a lone svg in a key without an
			   aria-label (icon-only keys carry one) is read as a leading icon;
			   wrap the label in a <span> for a trailing icon. */
			size: {
				default:
					"h-9 px-4 text-regular has-[>svg]:px-3 not-[[aria-label]]:has-[>svg:first-child]:pr-4 has-[>svg:last-child:not(:first-child)]:pl-4",
				xs: "h-7 gap-1 [--key-radius:var(--corner-child-radius,var(--radius-md))] px-2.5 text-mini has-[>svg]:px-2 not-[[aria-label]]:has-[>svg:first-child]:pr-2.5 has-[>svg:last-child:not(:first-child)]:pl-2.5 [&_svg:not([class*='size-'])]:size-3",
				sm: "h-8 [--key-radius:var(--corner-child-radius,var(--radius-control-sm))] px-3 text-regular has-[>svg]:px-2.5 not-[[aria-label]]:has-[>svg:first-child]:pr-3 has-[>svg:last-child:not(:first-child)]:pl-3",
				lg: "h-10 [--key-radius:var(--corner-child-radius,var(--radius-control-lg))] px-5 text-regular has-[>svg]:px-4 not-[[aria-label]]:has-[>svg:first-child]:pr-5 has-[>svg:last-child:not(:first-child)]:pl-5 [&_svg:not([class*='size-'])]:size-4",
				icon: "size-9 text-regular",
				"icon-2xs":
					"relative size-5 rounded-sm text-regular after:absolute after:top-1/2 after:left-1/2 after:size-6 after:-translate-x-1/2 after:-translate-y-1/2 [&_svg:not([class*='size-'])]:size-2.5",
				"icon-xs":
					"size-7 [--key-radius:var(--corner-child-radius,var(--radius-md))] text-regular [&_svg:not([class*='size-'])]:size-3",
				"icon-sm": "size-8 [--key-radius:var(--corner-child-radius,var(--radius-control-sm))] text-regular",
				"icon-lg":
					"size-10 [--key-radius:var(--corner-child-radius,var(--radius-control-lg))] text-regular [&_svg:not([class*='size-'])]:size-4",
				/* Font size and line height come from the surrounding text. */
				inline: "h-auto rounded-sm p-0",
			},
		},
		compoundVariants: [
			/* Rows and an unstyled variant keep the base type the ladder
			   sizes and the variants carry. A row keeps its own 12px corner,
			   never a container's concentric key radius. */
			{ size: null as never, className: "rounded-lg text-regular" },
			{ variant: null as never, className: "font-medium" },
		],
		defaultVariants: {
			/* Secondary by default: the one primary in a view is always an
			   explicit choice. */
			variant: "secondary",
			size: "default",
		},
	},
);

/* Polymorphic via `render` (Base UI's asChild): the default element is a
   native <button>, but `render={<a .../>}` renders a real link — Base UI's
   Button PRIMITIVE would force role="button" onto that anchor, so we compose
   with useRender instead to keep link semantics for the many link-styled
   buttons in the app. */
function Button({
	className,
	variant = "secondary",
	size = "default",
	render,
	children,
	...props
}: useRender.ComponentProps<"button"> & VariantProps<typeof buttonVariants>) {
	return useRender({
		defaultTagName: "button",
		render,
		props: mergeProps<"button">(
			{
				"data-slot": "button",
				/* The press rules key on this: wrappers (AlertDialogAction,
				   ToggleChip) replace data-slot with their own. */
				"data-key": "",
				"data-variant": variant,
				"data-size": size,
				className: cn(buttonVariants({ variant, size, className }), INSTANT_TOGGLE_CLASS),
				/* A toggle (aria-pressed) switches state at once; only its
				   hover animates (lib/instant-toggle.ts). */
				onClick: props["aria-pressed"] === undefined ? undefined : markInstantToggle,
				children,
			} as React.ComponentProps<"button">,
			props,
		),
	});
}

export { Button, buttonVariants };

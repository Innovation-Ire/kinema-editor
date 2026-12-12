/* eslint-disable react-doctor/only-export-components -- the CVA variant factory is part of this UI primitive's public styling contract */
import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";

import { cn } from "#/lib/utils.ts";

/* A label, not a key: flat, an ink tint with no edge and no highlight
   (the KitTag's language). The chip recipe's hairline plus its inset
   highlight drew a double ring around a 20px pill. The tint is drawn from
   the ink, so it holds its shape on any surface in both themes; a linked
   badge steps one notch on hover. */
const BADGE_CHIP =
	"bg-foreground/7 text-secondary-foreground dark:bg-foreground/10 [a&]:hover:bg-foreground/10 dark:[a&]:hover:bg-foreground/14";

const badgeVariants = cva(
	/* Sheet chips/pills (see /demos/components → StatusTag/TagChip). One
	   silhouette for every variant (a 20px pill, like StatusPill), varied only
	   by fill; borders live on the variants that need one. */
	"inline-flex w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-full py-0 text-micro font-medium whitespace-nowrap transition-[color,box-shadow] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring aria-invalid:border-destructive [&>svg]:pointer-events-none [&>svg]:size-3",
	{
		variants: {
			variant: {
				default: BADGE_CHIP,
				/* Alias of default, kept for existing call sites. */
				secondary: BADGE_CHIP,
				destructive:
					"border border-transparent hairline ring-tag-accent bg-card bg-origin-border bg-[image:radial-gradient(130%_170%_at_50%_0%,color-mix(in_srgb,var(--tag-accent)_20%,transparent),transparent_70%)] text-foreground dark:bg-destructive/20 dark:bg-none",
				outline: "border border-transparent hairline text-foreground [a&]:hover:bg-state-hover",
				ghost: "border border-transparent [a&]:hover:bg-state-hover",
				link: "text-primary underline-offset-4 [a&]:hover:underline",
			},
			/* default is the 20px tag rung, a pill like StatusPill; sm is the
			   16px tag-sm rung (inline counts and plan labels in rows), with a
			   10px glyph and 4px corners: a pill that small, set in a row of
			   text, reads as a blob. */
			size: {
				default: "h-5 px-2",
				sm: "h-4 rounded-xs px-1.5 leading-none [&>svg]:size-2.5",
			},
		},
		defaultVariants: {
			variant: "default",
			size: "default",
		},
	},
);

/* Polymorphic through `render`, like Button: `render={<a href />}` makes a
   link tag, and `render={<TooltipTrigger />}` (or any Base UI trigger)
   makes the tag the trigger itself, so a status tag that explains itself on
   hover stays one element, keyboard-reachable with a focus ring, and never
   takes a key's face, hover or press. */
function Badge({
	className,
	variant = "default",
	size = "default",
	render,
	...props
}: useRender.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
	return useRender({
		defaultTagName: "span",
		render,
		props: mergeProps<"span">(
			{
				"data-slot": "badge",
				"data-variant": variant,
				"data-size": size,
				className: cn(badgeVariants({ variant, size }), className),
			} as React.ComponentProps<"span">,
			props,
		),
	});
}

export { Badge, badgeVariants };

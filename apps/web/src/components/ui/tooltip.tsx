"use client";

import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import type * as React from "react";

import { Kbd } from "#/components/ui/kbd.tsx";
import { cn } from "#/lib/utils.ts";

function Tooltip({ ...props }: React.ComponentProps<typeof TooltipPrimitive.Root>) {
	return <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
}

function TooltipTrigger({ ...props }: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
	return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
}

function TooltipContent({
	className,
	/* No arrow on the sheet chip, so a small gap stands in for it. */
	sideOffset = 4,
	side,
	align,
	alignOffset,
	/* Tooltips anchored inside another portal (e.g. Select's z-60 popup)
	   must stack above it. */
	positionerClassName,
	children,
	...props
}: React.ComponentProps<typeof TooltipPrimitive.Popup> &
	Pick<
		React.ComponentProps<typeof TooltipPrimitive.Positioner>,
		"side" | "sideOffset" | "align" | "alignOffset"
	> & { positionerClassName?: string }) {
	return (
		<TooltipPrimitive.Portal>
			<TooltipPrimitive.Positioner
				className={cn("isolate z-50", positionerClassName)}
				sideOffset={sideOffset}
				side={side}
				align={align}
				alignOffset={alignOffset}
			>
				<TooltipPrimitive.Popup
					data-reduced-fade=""
					data-slot="tooltip-content"
					className={cn(
						/* Sheet tooltip: tiny raised chip (see /demos/components →
	             ChartTooltip), no arrow. The first tooltip fades in from 0.98
	             over 150ms; hopping to a neighbour inside the provider's
	             group window (data-instant) shows it at once, and every
	             tooltip leaves instantly. Its edge is the menus' faint
	             --popover-ring hairline, never a grey --border outline. */
						"z-50 w-fit origin-(--transform-origin) rounded-sm border border-transparent hairline bg-popover px-2 py-0.75 text-mini text-balance text-foreground shadow-(--shadow-tip) ring-(--popover-ring) transition-[opacity,scale] duration-(--duration-fast) ease-out data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-0 data-instant:transition-none motion-safe:data-starting-style:scale-(--scale-tooltip) dark:shadow-(--elevation-2)",
						className,
					)}
					{...props}
				>
					{children}
				</TooltipPrimitive.Popup>
			</TooltipPrimitive.Positioner>
		</TooltipPrimitive.Portal>
	);
}

/* An icon-only key's hover and focus tooltip: the key's accessible name,
   plus its shortcut when one is bound. The key keeps its own aria-label,
   so the tooltip only shows sighted pointer and keyboard users what the
   glyph does. `children` is the key itself, or a menu or popover trigger
   that renders it; the tooltip trigger merges onto that element. */
function KeyTooltip({
	children,
	label,
	shortcut,
	side = "top",
	disabled,
}: {
	children: React.ReactElement;
	label: React.ReactNode;
	shortcut?: string;
	side?: "top" | "bottom" | "left" | "right";
	/* Holds the tooltip shut, e.g. while keys slide under a resting pointer. */
	disabled?: boolean;
}) {
	return (
		<Tooltip disabled={disabled}>
			<TooltipTrigger render={children} />
			<TooltipContent side={side} className="flex items-center gap-1.5">
				{label}
				{shortcut ? <Kbd size="sm">{shortcut}</Kbd> : null}
			</TooltipContent>
		</Tooltip>
	);
}

export { Tooltip, TooltipTrigger, TooltipContent, KeyTooltip };

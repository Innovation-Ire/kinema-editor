import type * as React from "react";

import { Button } from "#/components/ui/button.tsx";
import { cn } from "#/lib/utils.ts";

/* ToggleChip: one aria-pressed chip in a row of filters or options ("All",
   "Running 4", "Push", "+100"). Named for what it does, not where it sits:
   a filter row, a multi-select of triggers and a preset row are all chips
   that toggle. A ToggleGroup is the segmented track; a ToggleChip row is
   loose chips that wrap or scroll.

   It is a Button, so focus and disabled follow the key spec; like every
   aria-pressed key it doesn't shrink on press (a toggle changes state, it
   doesn't fire), and it
   sits on the ladder: xs is 28px with an 8px radius and text-mini (the
   default), sm is 32px for a phone filter row or a page-level filter bar.

   Pressed is the raised neutral key (`secondary`) in foreground ink; at
   rest it is flat with a hairline edge and muted ink. Never the `primary`
   key: a pressed filter beside a view's call to action would read as a
   second primary.

   `count` trails the label in mono (muted, or the waiting tone for a count
   that needs attention). data-touch-target grows the hit area to 44px on
   touch without changing the paint. */
type ToggleChipProps = Omit<React.ComponentProps<typeof Button>, "variant" | "size" | "aria-pressed"> & {
	pressed: boolean;
	size?: "xs" | "sm";
	count?: React.ReactNode;
	countTone?: "muted" | "warn";
};

function ToggleChip({
	pressed,
	size = "xs",
	count,
	countTone = "muted",
	className,
	children,
	...props
}: ToggleChipProps) {
	return (
		<Button
			type="button"
			data-slot="toggle-chip"
			data-touch-target
			aria-pressed={pressed}
			variant={pressed ? "secondary" : "ghost"}
			size={size}
			className={cn(
				"shrink-0",
				pressed
					? "text-foreground"
					: "text-muted-foreground hairline-inset hover:text-foreground focus-visible:text-foreground",
				className,
			)}
			{...props}
		>
			{children}
			{count === undefined || count === null ? null : (
				<span
					data-slot="toggle-chip-count"
					className={cn(
						"font-mono tabular-nums",
						countTone === "warn" ? "text-status-waiting-ink" : "text-muted-foreground",
					)}
				>
					{count}
				</span>
			)}
		</Button>
	);
}

export { ToggleChip };
export type { ToggleChipProps };

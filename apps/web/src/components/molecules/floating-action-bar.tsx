import type { ReactNode } from "react";
import { XIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { useShortcuts } from "#/lib/shortcuts.ts";

/* The bar that rises while things are selected (principle 11: one fixed
   home per floating layer): bottom centre of the shell's panel, 16px up,
   44px tall on --shadow-float-bar. "4 selected", then the actions, each a
   ghost size="sm" key with an icon (destructive ones use
   variant="destructive" at the same size), then × to clear. Esc clears.

   It positions against the panel ([data-page-frame]), so render it
   anywhere inside the page. It enters with 8px of rise and a fade
   (transition from @starting-style, opacity only under reduced motion) and
   leaves at once. PageBody pads its end while it shows. */
export function FloatingActionBar({
	count,
	label = "selected",
	actions,
	onClear,
}: {
	count: number;
	/* Follows the count: "4 selected", "2 clips selected". */
	label?: string;
	actions: ReactNode;
	onClear: () => void;
}) {
	useShortcuts([
		{
			id: "selection.clear",
			label: "Clear selection",
			keys: "Escape",
			group: "Lists",
			enabled: count > 0,
			run: onClear,
		},
	]);
	if (count === 0) return null;
	return (
		<section
			data-floating-bar
			aria-label="Selection"
			className="absolute bottom-4 left-1/2 z-30 flex h-11 w-max max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-1 rounded-xl bg-popover pr-1.5 pl-4 shadow-(--shadow-float-bar) transition-[translate,opacity] duration-(--duration-base) ease-out starting:opacity-0 motion-safe:starting:translate-y-2"
		>
			<span aria-live="polite" className="mr-2 text-regular whitespace-nowrap text-foreground tabular-nums">
				{count} {label}
			</span>
			<div data-scroll-x className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
				{actions}
			</div>
			<KeyTooltip label="Clear selection" shortcut="Esc">
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label="Clear selection"
					className="shrink-0"
					onClick={onClear}
				>
					<XIcon />
				</Button>
			</KeyTooltip>
		</section>
	);
}

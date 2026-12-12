import { createContext, useState, useSyncExternalStore } from "react";

/* The one menu. Every dropdown in the app (DropdownMenu, ContextMenu,
   Select, the Popover pickers on PickerCommand, the model picker, the slash
   command menu) draws its panel, rows, labels, separators and search row
   from here and marks the chosen row with SelectionCheck, so they cannot
   drift apart. The Base UI and cmdk parts underneath differ only in
   behaviour: an action menu, a value picker, a right-click menu and a
   filtered list need different roles and keys, not different looks.
   lint:dark-tokens fails a row highlight styled anywhere else. */

/* The panel: the floor fill (#0F0F0F in dark), a 12px corner and
   --elevation-2, whose hairline is --popover-ring. */
export const MENU_SURFACE =
	"rounded-lg bg-popover text-popover-foreground shadow-(--elevation-2) outline-hidden";

/* Grows out of its trigger: a fade and a small scale, in and out. Pair
   with motion-reduce:transition-none, or md: for a phone sheet that keeps
   its own reduced-motion fade. */
export const MENU_MOTION =
	"origin-(--transform-origin) transition-[opacity,scale] duration-(--duration-fast) ease-out data-starting-style:scale-(--scale-popover) data-starting-style:opacity-0 data-ending-style:scale-(--scale-popover) data-ending-style:opacity-0";

/* A right-click menu appears at the pointer at once, as native ones do,
   and fades out on the popup exit clock. */
export const MENU_MOTION_AT_POINTER =
	"transition-opacity duration-(--duration-menu-exit) ease-out data-ending-style:opacity-0";

/* The rows' inset: 4px in from the panel, so the 8px row corners stay
   concentric with its 12px. */
export const MENU_LIST = "flex flex-col p-1";

/* A 32px row (44px on a coarse pointer), 13px text. Icons rest in the
   muted ink and step to full ink on the highlighted row; destructive rows
   and icons that set their own ink keep it. Only the highlighted row
   paints, so two rounded fills never touch. */
export const MENU_ROW =
	"relative flex min-h-8 w-full cursor-default scroll-my-1 items-center gap-2 rounded-md px-2 py-1 text-small text-popover-foreground outline-hidden select-none pointer-coarse:min-h-11 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 not-data-[variant=destructive]:[&_svg:not([class*='text-'])]:text-muted-foreground";

/* The highlight, by who marks the row: Base UI sets data-highlighted and a
   bare data-disabled; cmdk sets data-selected and data-disabled to "true"
   or "false"; the model picker passes its own active state. */
export const MENU_ROW_BASE_UI =
	"data-highlighted:bg-state-highlight not-data-[variant=destructive]:data-highlighted:[&_svg:not([class*='text-'])]:text-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50";
export const MENU_ROW_CMDK =
	"data-[selected=true]:bg-state-highlight data-[selected=true]:[&_svg:not([class*='text-'])]:text-foreground data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50";
export const MENU_ROW_ACTIVE = "bg-state-highlight [&_svg:not([class*='text-'])]:text-foreground";

/* A submenu trigger keeps the highlight while its submenu is open. */
export const MENU_ROW_SUBMENU_OPEN = "data-popup-open:bg-state-highlight";

/* A group heading: a 28px row of 12px medium faint ink, starting where
   row text does, so it never competes with the rows it heads. */
export const MENU_LABEL =
	"flex h-7 shrink-0 cursor-default items-center px-2 text-mini font-medium text-faint-foreground select-none";

/* Full-bleed across the list's 4px inset. */
export const MENU_SEPARATOR = "pointer-events-none -mx-1 my-1 h-px shrink-0 bg-popover-edge";

/* The search row of a filtered menu: 40px, no rule under it. The field is
   13px like the rows, 16px on phones, where smaller text makes iOS zoom. */
export const MENU_SEARCH_ROW = "flex h-10 shrink-0 items-center gap-2 px-3";
export const MENU_SEARCH_ICON = "size-4 shrink-0 text-faint-foreground";
export const MENU_SEARCH_INPUT =
	"min-w-0 flex-1 bg-transparent text-small outline-hidden placeholder:text-placeholder max-md:text-regular";

/* An empty state or note inside the list. */
export const MENU_NOTE = "px-2 py-2.5 text-small text-faint-foreground";

/* Moving the pointer from one submenu's row straight onto the next one's
   swaps the panels in place instead of replaying their motion. The open
   panel closes as the pointer leaves its row ("trigger-hover"), and the next
   one opens after the hover delay. So a panel closed that way holds still
   for --duration-submenu-hold before fading, and an open that soon after
   such a close is a swap: the new panel appears at once and the held one
   goes with it. Leaving a submenu for a plain row still fades it. */
const SUBMENU_SWAP_WINDOW_MS = 300;
let lastSubmenuHoverClose = Number.NEGATIVE_INFINITY;
let lastSubmenuSwap = Number.NEGATIVE_INFINITY;
const submenuSwapListeners = new Set<() => void>();

function subscribeSubmenuSwap(listener: () => void) {
	submenuSwapListeners.add(listener);
	return () => {
		submenuSwapListeners.delete(listener);
	};
}

function readSubmenuSwap() {
	return lastSubmenuSwap;
}

/** "instant" mid-swap (the popup drops motion); "hold" while a panel the
 * pointer left waits for a neighbour before fading. */
export const SubmenuSwapContext = createContext<"instant" | "hold" | null>(null);

export function useSubmenuSwap<Details extends { reason: string }>(
	onOpenChange?: (open: boolean, details: Details) => void,
) {
	const [phase, setPhase] = useState({
		swappedIn: false,
		closedAt: -1,
		hoverClosed: false,
	});
	const swappedAt = useSyncExternalStore(subscribeSubmenuSwap, readSubmenuSwap, readSubmenuSwap);
	const handleOpenChange = (open: boolean, details: Details) => {
		const now = performance.now();
		if (open) {
			const swap = now - lastSubmenuHoverClose < SUBMENU_SWAP_WINDOW_MS;
			lastSubmenuHoverClose = Number.NEGATIVE_INFINITY;
			if (swap) {
				lastSubmenuSwap = now;
				for (const listener of submenuSwapListeners) listener();
			}
			setPhase({ swappedIn: swap, closedAt: -1, hoverClosed: false });
		} else {
			const hoverClosed = details.reason === "trigger-hover";
			if (hoverClosed) lastSubmenuHoverClose = now;
			setPhase({ swappedIn: false, closedAt: now, hoverClosed });
		}
		onOpenChange?.(open, details);
	};
	/* Swapped out: closed, and a neighbour has opened in its place since. */
	const swappedOut = phase.closedAt >= 0 && swappedAt >= phase.closedAt;
	return {
		motion:
			phase.swappedIn || swappedOut ? ("instant" as const) : phase.hoverClosed ? ("hold" as const) : null,
		onOpenChange: handleOpenChange,
	};
}

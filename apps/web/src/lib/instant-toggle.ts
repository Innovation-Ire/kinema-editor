import type * as React from "react";

/* A toggle switches state at once; only hover animates. Toggling changes
   the same properties hover does (face, shadow, the marker's tick), so CSS
   alone can't tell the two apart. The click marks the control
   `data-instant` for the frame the new state paints in, and these rules
   drop every transition on it and its descendants for that frame; hover
   transitions run as normal before and after. Used by Button (any
   aria-pressed key, so ToggleChip too) and SelectableCard. */
export const INSTANT_TOGGLE_CLASS = "data-instant:transition-none data-instant:**:transition-none";

export function markInstantToggle(event: React.MouseEvent<HTMLElement>) {
	const control = event.currentTarget;
	control.dataset.instant = "";
	/* Two frames: the first paints the new state without transitions, the
	   second hands transitions back for the next hover. */
	requestAnimationFrame(() =>
		requestAnimationFrame(() => {
			delete control.dataset.instant;
		}),
	);
}

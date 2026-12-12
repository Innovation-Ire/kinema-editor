import { type RefObject, useLayoutEffect } from "react";

/* Keyboard for a MediaGrid or MediaTable (principle 10): the list is one
   tab stop, and the keys move inside it.

   - ←/→ and J/K step through items in reading order; ↑/↓ move to the
     nearest item in the row above or below (by geometry, so a row of
     folder tiles over a row of cards works, and a table is just a column).
   - Home/End jump to the ends. ⇧ with a move extends the selection.
   - X or Space toggles the focused item's selection. Enter opens (the
     item's link does that natively).

   Items are elements marked data-media-item with data-media-id; each one's
   link is data-media-focus and its ⋯ is data-media-secondary. A roving
   tabindex keeps only the current item's link and ⋯ in the tab order. */

export type MediaKeyHandlers = {
	onToggle?: (id: string) => void;
	/* ⇧ + a move: extend from the selection's anchor (or `from`) to `to`. */
	onExtend?: (to: string, from: string) => void;
};

const ITEM = "[data-media-item]";

/* Items on screen: a one-row grid hides its extras with display: none. */
function items(root: HTMLElement) {
	return [...root.querySelectorAll<HTMLElement>(ITEM)].filter((item) => item.getClientRects().length > 0);
}

function focusTarget(item: HTMLElement) {
	return item.querySelector<HTMLElement>("[data-media-focus]");
}

/* Only the item holding focus (or the first) is tabbable. */
function syncTabStops(root: HTMLElement, current: HTMLElement | null) {
	const all = items(root);
	const active = current ?? all[0] ?? null;
	for (const item of all) {
		const on = item === active;
		for (const element of item.querySelectorAll<HTMLElement>("[data-media-focus],[data-media-secondary]")) {
			element.tabIndex = on ? 0 : -1;
		}
	}
}

function nearestInRow(all: HTMLElement[], from: HTMLElement, direction: 1 | -1) {
	const box = from.getBoundingClientRect();
	const centre = box.left + box.width / 2;
	let best: HTMLElement | null = null;
	let bestRow = Number.POSITIVE_INFINITY;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const candidate of all) {
		if (candidate === from) continue;
		const rect = candidate.getBoundingClientRect();
		const rowGap = direction === 1 ? rect.top - box.bottom : box.top - rect.bottom;
		if (rowGap < -box.height / 2) continue;
		/* Nearest row first, then the nearest centre within it. */
		const row = Math.round(rowGap);
		const distance = Math.abs(rect.left + rect.width / 2 - centre);
		if (row < bestRow - 4 || (Math.abs(row - bestRow) <= 4 && distance < bestDistance)) {
			best = candidate;
			bestRow = row;
			bestDistance = distance;
		}
	}
	return best;
}

/* `roving: false` is for a page that holds several lists (home): its
   handler only catches the keys a list lets through at its ends, so J/K
   and the arrows carry on into the next list, and each list keeps its
   own tab stop. */
export function useMediaKeys(
	rootRef: RefObject<HTMLElement | null>,
	handlers: MediaKeyHandlers,
	{ roving = true }: { roving?: boolean } = {},
) {
	/* Re-run on every render of the list: items come and go. */
	useLayoutEffect(() => {
		const root = rootRef.current;
		if (!root || !roving) return;
		const focused = document.activeElement?.closest<HTMLElement>(ITEM) ?? null;
		syncTabStops(root, focused && root.contains(focused) ? focused : null);
	});

	const onFocus = (event: React.FocusEvent<HTMLElement>) => {
		const root = rootRef.current;
		const item = (event.target as HTMLElement).closest<HTMLElement>(ITEM);
		if (root && item && roving) syncTabStops(root, item);
	};

	const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
		const root = rootRef.current;
		if (!root || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
		const target = event.target as HTMLElement;
		/* A menu or field inside an item keeps its own keys. */
		if (target.closest("input,textarea,[role=menu]")) return;
		const item = target.closest<HTMLElement>(ITEM);
		if (!item || !root.contains(item)) return;
		const all = items(root);
		const index = all.indexOf(item);
		let next: HTMLElement | null | undefined = null;
		switch (event.key) {
			case "ArrowRight":
			case "j":
			case "J":
				next = all[index + 1];
				break;
			case "ArrowLeft":
			case "k":
			case "K":
				next = all[index - 1];
				break;
			case "ArrowDown":
				next = nearestInRow(all, item, 1);
				break;
			case "ArrowUp":
				next = nearestInRow(all, item, -1);
				break;
			case "Home":
				next = all[0];
				break;
			case "End":
				next = all.at(-1);
				break;
			case "x":
			case "X":
			case " ": {
				const id = item.dataset.mediaId;
				if (!id || !handlers.onToggle || target.closest("[data-media-secondary]")) return;
				event.preventDefault();
				handlers.onToggle(id);
				return;
			}
			default:
				return;
		}
		/* At an end, let the key through: a page around several lists
		   carries it on into the next one. */
		if (!next) return;
		event.preventDefault();
		const link = focusTarget(next);
		if (roving) syncTabStops(root, next);
		else {
			const list = next.closest<HTMLElement>("[data-media-list]");
			if (list) syncTabStops(list, next);
		}
		link?.focus();
		link?.scrollIntoView({ block: "nearest" });
		const id = next.dataset.mediaId;
		const from = item.dataset.mediaId;
		if (event.shiftKey && id && from && handlers.onExtend) handlers.onExtend(id, from);
	};

	return { onKeyDown, onFocus };
}

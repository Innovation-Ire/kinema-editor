import { useEffect, useRef } from "react";

/* Touch selection for media items: a long press (500ms without moving)
   selects, and while anything is selected a tap toggles instead of
   opening. Mouse and pen are left alone (they have the check, ⌘-click and
   ⇧-click). Spread `handlers` on the item's link and call consumeClick()
   first thing in its onClick: true means the click was the press, so
   prevent the navigation. */
const LONG_PRESS_MS = 500;
const SLOP_PX = 8;

export function useLongPress(onSelect: (() => void) | undefined, tapToggles: boolean) {
	const timer = useRef<number | undefined>(undefined);
	const origin = useRef<{ x: number; y: number } | null>(null);
	const lastTouch = useRef(false);
	const fired = useRef(false);
	useEffect(() => () => window.clearTimeout(timer.current), []);

	const cancel = () => {
		window.clearTimeout(timer.current);
		origin.current = null;
	};

	return {
		handlers: {
			onPointerDown: (event: React.PointerEvent) => {
				lastTouch.current = event.pointerType === "touch";
				fired.current = false;
				if (!onSelect || event.pointerType !== "touch") return;
				origin.current = { x: event.clientX, y: event.clientY };
				window.clearTimeout(timer.current);
				timer.current = window.setTimeout(() => {
					fired.current = true;
					origin.current = null;
					onSelect();
				}, LONG_PRESS_MS);
			},
			onPointerMove: (event: React.PointerEvent) => {
				const start = origin.current;
				if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > SLOP_PX) cancel();
			},
			onPointerUp: cancel,
			onPointerCancel: cancel,
			/* The browser's own long-press menu for links would cover ours. */
			onContextMenu: (event: React.MouseEvent) => {
				if (onSelect && lastTouch.current) event.preventDefault();
			},
		},
		consumeClick() {
			if (fired.current) {
				fired.current = false;
				return true;
			}
			if (onSelect && tapToggles && lastTouch.current) {
				onSelect();
				return true;
			}
			return false;
		},
	};
}

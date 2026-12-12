import type * as React from "react";

/* A nested dialog's backdrop covers its parent dialog, so wheel and swipe
   gestures over it are forwarded to the scrollers in the parent's popup
   beneath, as they would reach them without the backdrop. The page under a
   root dialog stays locked: only scrollers inside another dialog's popup
   move. */

const LINE_HEIGHT_PX = 16;

type Axis = "x" | "y";

const dominantAxis = (dx: number, dy: number): Axis => (Math.abs(dx) > Math.abs(dy) ? "x" : "y");

function scrolls(element: HTMLElement, axis: Axis) {
	const style = getComputedStyle(element);
	return axis === "y"
		? element.scrollHeight > element.clientHeight && /auto|scroll/.test(style.overflowY)
		: element.scrollWidth > element.clientWidth && /auto|scroll/.test(style.overflowX);
}

/* How far the element can still scroll along the axis in the delta's
   direction (0 for an element that doesn't scroll there). Right-to-left
   scrollers run from -max (end) to 0 (start). */
function room(element: HTMLElement, axis: Axis, delta: number) {
	if (!scrolls(element, axis)) return 0;
	const vertical = axis === "y";
	const max = vertical
		? element.scrollHeight - element.clientHeight
		: element.scrollWidth - element.clientWidth;
	const position = vertical ? element.scrollTop : element.scrollLeft;
	const [low, high] = !vertical && getComputedStyle(element).direction === "rtl" ? [-max, 0] : [0, max];
	return Math.max(0, delta > 0 ? high - position : position - low);
}

/* overscroll-behavior contain or none: the gesture stops here. */
function containsOverscroll(element: HTMLElement, axis: Axis) {
	const style = getComputedStyle(element);
	const behavior = axis === "y" ? style.overscrollBehaviorY : style.overscrollBehaviorX;
	return behavior === "contain" || behavior === "none";
}

/* The scrollers along the axis under the point, inside a parent dialog,
   innermost first. */
function parentDialogScrollers(backdrop: HTMLElement, x: number, y: number, axis: Axis): HTMLElement[] {
	const beneath = document
		.elementsFromPoint(x, y)
		.find((element) => element !== backdrop && !backdrop.contains(element));
	const parent = beneath?.closest(
		"[data-slot=dialog-content], [data-slot=alert-dialog-content], [data-slot=sheet-dialog]",
	);
	const scrollers: HTMLElement[] = [];
	if (!parent) return scrollers;
	for (
		let element: Element | null = beneath ?? null;
		element && parent.contains(element);
		element = element.parentElement
	) {
		if (element instanceof HTMLElement && scrolls(element, axis)) {
			scrollers.push(element);
		}
	}
	return scrollers;
}

/* Scrolls the dominant axis through the scrollers innermost first, each
   passing on what it can't take until one contains its overscroll, as
   native scroll chaining does. The other axis goes to the innermost one. */
function scrollChain(scrollers: HTMLElement[], axis: Axis, dx: number, dy: number) {
	const innermost = scrollers[0];
	if (!innermost) return;
	const cross = axis === "x" ? dy : dx;
	if (cross) {
		innermost.scrollBy(axis === "x" ? { top: cross } : { left: cross });
	}
	let remaining = axis === "x" ? dx : dy;
	for (const scroller of scrollers) {
		if (Math.abs(remaining) < 0.5) break;
		const step = Math.sign(remaining) * Math.min(Math.abs(remaining), room(scroller, axis, remaining));
		if (step) scroller.scrollBy(axis === "x" ? { left: step } : { top: step });
		remaining -= step;
		if (containsOverscroll(scroller, axis)) break;
	}
}

function onWheel(event: React.WheelEvent<HTMLElement>) {
	// Ctrl+wheel is a pinch (or zoom) gesture, not a scroll.
	if (event.ctrlKey) return;
	const axis = dominantAxis(event.deltaX, event.deltaY);
	const scrollers = parentDialogScrollers(event.currentTarget, event.clientX, event.clientY, axis);
	const innermost = scrollers[0];
	if (!innermost) return;
	// Page-mode deltas are pages of the scroller they reach first.
	const [unitX, unitY] =
		event.deltaMode === 2
			? [innermost.clientWidth, innermost.clientHeight]
			: event.deltaMode === 1
				? [LINE_HEIGHT_PX, LINE_HEIGHT_PX]
				: [1, 1];
	scrollChain(scrollers, axis, event.deltaX * unitX, event.deltaY * unitY);
}

/* A swipe keeps the scrollers under where it started, found per axis on its
   first move along that axis, so content moving beneath it can't switch
   them mid-gesture. */
const touches = new WeakMap<
	HTMLElement,
	{
		chains: Partial<Record<Axis, HTMLElement[]>>;
		startX: number;
		startY: number;
		x: number;
		y: number;
	}
>();

function onTouchStart(event: React.TouchEvent<HTMLElement>) {
	const backdrop = event.currentTarget;
	const touch = event.touches[0];
	if (event.touches.length === 1 && touch) {
		touches.set(backdrop, {
			chains: {},
			startX: touch.clientX,
			startY: touch.clientY,
			x: touch.clientX,
			y: touch.clientY,
		});
	} else {
		touches.delete(backdrop);
	}
}

function onTouchMove(event: React.TouchEvent<HTMLElement>) {
	const backdrop = event.currentTarget;
	const state = touches.get(backdrop);
	const touch = event.touches[0];
	if (!state || !touch || event.touches.length !== 1) return;
	const dx = state.x - touch.clientX;
	const dy = state.y - touch.clientY;
	if (dx === 0 && dy === 0) return;
	const axis = dominantAxis(dx, dy);
	const chain = state.chains[axis] ?? parentDialogScrollers(backdrop, state.startX, state.startY, axis);
	state.chains[axis] = chain;
	scrollChain(chain, axis, dx, dy);
	state.x = touch.clientX;
	state.y = touch.clientY;
}

function onTouchEnd(event: React.TouchEvent<HTMLElement>) {
	touches.delete(event.currentTarget);
}

export const NESTED_DIALOG_SCROLL_PROPS = {
	onWheel,
	onTouchStart,
	onTouchMove,
	onTouchEnd,
	onTouchCancel: onTouchEnd,
};

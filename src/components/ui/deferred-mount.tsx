import {
	cloneElement,
	type FocusEvent,
	type ReactElement,
	type ReactNode,
	useLayoutEffect,
	useRef,
} from "react";

/* Defers a control's Base UI wiring (a menu root, a tooltip root) until it
   is wanted. Until `armed`, it renders `plain`: the same element the wired
   version renders, without the wiring. Once armed (the caller arms it when
   the pointer enters, or focus enters, the card or row the control sits
   in), it renders `children`, the wired version, and stays that way. A
   folder of 240 cards then mounts 240 buttons instead of 240 closed menus.

   The wired version must render exactly one element where the plain one
   was (a menu or tooltip root renders none, its trigger one, its popup
   only when open, in a portal), so it is found by the plain element's
   place in its parent: no wrapper element is added. The swap replaces the
   element. A tab stop set on the plain one (a roving tabindex) carries
   over, and if focus landed on the plain element itself (⇧Tab straight
   onto it) and was lost with it, focus moves to the wired element.

   Touch has no hover to arm with: there `armedAtRest()` is true, so cards
   and rows mount wired, as before. */

export function armedAtRest(): boolean {
	return typeof window !== "undefined" && window.matchMedia?.("(any-pointer: coarse)").matches === true;
}

type Spot = { element: HTMLElement; parent: Element; index: number };

export function DeferredMount({
	armed,
	onArm,
	plain,
	children,
}: {
	armed: boolean;
	onArm: () => void;
	plain: ReactElement<{ onFocus?: (event: FocusEvent<HTMLElement>) => void }>;
	/* The wired control: one element in the plain element's place. */
	children: ReactNode;
}) {
	/* The plain element and its place, kept after React detaches it. */
	const spot = useRef<Spot | null>(null);
	const focused = useRef(false);

	useLayoutEffect(() => {
		const at = spot.current;
		if (!armed || !at) return;
		spot.current = null;
		const wired = at.parent.children[at.index];
		if (!(wired instanceof HTMLElement) || wired === at.element) return;
		if (at.element.hasAttribute("tabindex")) wired.tabIndex = at.element.tabIndex;
		const lost = document.activeElement === null || document.activeElement === document.body;
		if (focused.current && lost) wired.focus({ preventScroll: true });
		focused.current = false;
	}, [armed]);

	if (armed) return children;
	return cloneElement(plain, {
		ref: (element: HTMLElement | null) => {
			const parent = element?.parentElement;
			if (element && parent)
				spot.current = { element, parent, index: Array.prototype.indexOf.call(parent.children, element) };
		},
		onFocus: (event: FocusEvent<HTMLElement>) => {
			plain.props.onFocus?.(event);
			focused.current = true;
			onArm();
		},
	} as Partial<typeof plain.props>);
}

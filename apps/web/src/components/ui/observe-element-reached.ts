/* Browser observer ownership is deliberately isolated from React components
   (like observe-element-resize.ts). Calls `onReach` once, the first time
   `element` scrolls into view, and returns the cleanup a callback ref needs
   when it detaches. The implicit root is the viewport, clipped by every
   scrolling ancestor, so the element's own scroll box decides visibility.
   Without IntersectionObserver (tests, very old browsers) it never fires. */
export function observeElementReached(element: Element, onReach: () => void) {
	if (typeof IntersectionObserver === "undefined") return;
	const observer = new IntersectionObserver((entries) => {
		if (!entries.some((entry) => entry.isIntersecting)) return;
		observer.disconnect();
		onReach();
	});
	observer.observe(element);
	return () => observer.disconnect();
}

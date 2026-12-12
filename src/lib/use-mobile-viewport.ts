import { useSyncExternalStore } from "react";

/* The phone layout: below Tailwind's md breakpoint (768px) the shell trades
   the sidebar for the tab bar and pushed screens. Read through the same
   `(min-width: 768px)` query as isThreadViewsDesktopViewport, so the two can
   never disagree about which side of the breakpoint a viewport is on.

   Mobile requires positive evidence: during SSR, hydration, in environments
   without matchMedia it reports false, so desktop
   behaviour is the default and phone-only JS layers on top of the max-md:
   CSS. */
const DESKTOP_VIEWPORT_QUERY = "(min-width: 768px)";

function desktopQuery(): MediaQueryList | null {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
	return window.matchMedia(DESKTOP_VIEWPORT_QUERY);
}

function subscribe(onStoreChange: () => void) {
	const query = desktopQuery();
	if (!query?.addEventListener) return () => undefined;
	query.addEventListener("change", onStoreChange);
	return () => query.removeEventListener("change", onStoreChange);
}

/** The phone-viewport flag, read once. */
export function readMobileViewport() {
	const query = desktopQuery();
	return query ? !query.matches : false;
}

/** Live phone-viewport flag. Mobile-only surfaces (tab chrome, sheets, pushed
 *  screens) mount only while it is true, so desktop never pays for them and a
 *  rotate/resize across the breakpoint swaps presenters cleanly. */
export function useMobileViewport(): boolean {
	return useSyncExternalStore(subscribe, readMobileViewport, () => false);
}

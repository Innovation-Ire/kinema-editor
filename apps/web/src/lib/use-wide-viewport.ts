import { useSyncExternalStore } from "react";

/* The review page's wide layout: at 1024px and up its side panel sits
   beside the player; below that it's a sheet. */
export const WIDE_QUERY = "(min-width: 1024px)";

function subscribeWide(listener: () => void) {
	const query = window.matchMedia(WIDE_QUERY);
	query.addEventListener("change", listener);
	return () => query.removeEventListener("change", listener);
}

/** At least 1024px: the side panel sits beside the player instead of in a sheet. */
export function useWideViewport() {
	return useSyncExternalStore(
		subscribeWide,
		() => window.matchMedia(WIDE_QUERY).matches,
		() => true,
	);
}

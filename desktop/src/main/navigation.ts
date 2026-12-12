// Where the window may go, what opens in the browser, and deep links. Pure,
// so test/navigation.test.ts covers it without Electron.
import { ACCESS_ORIGIN, DEEP_LINK_PROTOCOL, KINEMA_ORIGINS, MAX_DEEP_LINK_LENGTH } from "./config.ts";

function parse(raw: string): URL | null {
	try {
		return new URL(raw);
	} catch {
		return null;
	}
}

/** A Kinema origin (https, default port), no credentials. The bridge exists only here. */
export function isKinemaUrl(raw: string): boolean {
	const url = parse(raw);
	return !!url && !url.username && !url.password && KINEMA_ORIGINS.includes(url.origin);
}

/** Cloudflare Access's sign-in pages (email code) for Kinema. */
export function isAccessUrl(raw: string): boolean {
	const url = parse(raw);
	return !!url && url.origin === ACCESS_ORIGIN && !url.username && !url.password;
}

/** The window navigates only to Kinema and the Access sign-in pages; everything else is refused. */
export function canNavigateInWindow(raw: string): boolean {
	return isKinemaUrl(raw) || isAccessUrl(raw);
}

/** What may be handed to the system browser: https and mailto, nothing with credentials. */
export function isSafeExternalUrl(raw: string): boolean {
	const url = parse(raw);
	if (!url || url.username || url.password) return false;
	return url.protocol === "https:" || url.protocol === "mailto:";
}

export type DeepLink = { kind: "open"; path: string } | { kind: "video"; videoId: string };

/**
 * `kinema://open?path=/abs/file-or-folder` and `kinema://video/<id>`.
 * Anything else, or anything malformed, is null.
 */
export function parseDeepLink(raw: string): DeepLink | null {
	if (raw.length > MAX_DEEP_LINK_LENGTH) return null;
	const url = parse(raw);
	if (!url || url.protocol !== `${DEEP_LINK_PROTOCOL}:` || url.username || url.password || url.port)
		return null;
	if (url.hostname === "open") {
		const path = url.searchParams.get("path");
		if (!path || !path.startsWith("/") || path.includes("\0") || path.length > 2048) return null;
		return { kind: "open", path };
	}
	if (url.hostname === "video") {
		const id = decodeURIComponent(url.pathname.replace(/^\/+/, "").replace(/\/+$/, ""));
		if (!/^[\w.-]{1,128}$/.test(id)) return null;
		return { kind: "video", videoId: id };
	}
	return null;
}

export function findDeepLink(argv: readonly string[]): string | null {
	return (
		argv.find((a) => a.length <= MAX_DEEP_LINK_LENGTH && a.startsWith(`${DEEP_LINK_PROTOCOL}://`)) ?? null
	);
}

/** Only the standalone build enables host transport; cloud never probes host sessions. */
export const isStandalone = () => import.meta.env.KINEMA_EDITOR_STANDALONE === "true";

export function safeHostDestination(value: string | null | undefined): string {
	if (!value || !value.startsWith("/") || value.startsWith("//") || /[\\\r\n]/.test(value)) return "/editor";
	const path = value.split(/[?#]/)[0];
	if (path === "/sign-in" || path === "/setup" || path?.startsWith("/invite/")) return "/editor";
	return value;
}

export function hostLoginDestination(destination: string): string {
	const next = safeHostDestination(destination);
	return next.split(/[?#]/)[0] === "/editor" ? next : `/editor?next=${encodeURIComponent(next)}`;
}

export function goToHostLogin() {
	if (window.location.pathname === "/editor") return;
	window.location.assign(
		hostLoginDestination(window.location.pathname + window.location.search + window.location.hash),
	);
}

export class HostSessionRequired extends Error {
	readonly status = 401;
	constructor() {
		super("Sign in to Kinema Editor");
	}
}

export async function hostSession(signal?: AbortSignal) {
	const response = await fetch("/api/editor/session", {
		credentials: "same-origin",
		cache: "no-store",
		signal,
		redirect: "error",
	});
	if (!response.ok) throw new Error(`Host session request failed (${response.status})`);
	return (await response.json()) as { user: { id: string } | null; csrfToken: string };
}

export async function hostMutationHeaders(
	path: string,
	method: string,
	signal?: AbortSignal,
): Promise<Record<string, string>> {
	if (!isStandalone() || ["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())) return {};
	const url = new URL(path, window.location.origin);
	if (url.origin !== window.location.origin || !url.pathname.startsWith("/api/"))
		throw new Error("Host mutations require a same-origin API URL");
	// Do not persist or reuse a token across sign-in, revocation or host changes.
	const session = await hostSession(signal);
	if (!session.user || !session.csrfToken) {
		goToHostLogin();
		throw new HostSessionRequired();
	}
	return { "x-csrf-token": session.csrfToken };
}

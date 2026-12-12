// Error text for toasts and inline errors: the server's message plus its
// hint (the next step), in plain words where the code needs no detail. A
// 412 (stale If-Match) is left to the global handler in main.tsx, which
// says "this changed elsewhere" and refetches, so call sites don't toast it
// twice.
import { toast } from "sonner";
import { ApiRequestError, isStaleWrite } from "#/lib/api.ts";

/* Plain words for codes whose server message adds nothing for people. The
   server's own message wins where it names the detail (a scope, a field). */
const ERROR_TEXT: Record<string, string> = {
	invalid_api_key: "That API key isn’t valid.",
	api_key_expired: "That API key has expired.",
	api_key_revoked: "That API key was revoked.",
	ip_not_allowed: "The key doesn’t allow requests from this IP address.",
	rate_limited: "Too many requests. Wait a minute and try again.",
	forbidden: "You don’t have permission to do that.",
	unauthenticated: "Your session ended. Reload the page to sign in again.",
	cross_site_request: "The request was blocked. Reload the page and try again.",
};

/** One or two sentences: what went wrong, then the server's hint. */
export function apiErrorText(error: unknown) {
	if (error instanceof ApiRequestError) {
		const plain = ERROR_TEXT[error.code];
		if (plain) return plain;
		if (error.status >= 500 && !error.hint) return "The server had a problem. Try again in a moment.";
		const message = error.message.trim();
		const hint = error.hint?.trim();
		if (message && hint) return `${message.replace(/[.!]?$/, ".")} ${hint}`;
		return message || hint || "Something went wrong. Try again in a moment.";
	}
	/* fetch rejects with a TypeError when the request never got an answer. */
	if (error instanceof TypeError) return "Couldn’t reach Kinema. Check your connection and try again.";
	if (error instanceof Error && error.message) return error.message;
	return "Something went wrong. Try again in a moment.";
}

/** A failed request's toast. Skips a stale write: main.tsx shows that one. */
export function toastApiError(title: string, error: unknown) {
	if (isStaleWrite(error)) return;
	toast.error(title, { description: apiErrorText(error) });
}

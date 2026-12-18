import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { createAuthClient } from "better-auth/client";
import { ApiRequestError, api } from "#/lib/api.ts";
import { goToHostLogin, HostSessionRequired, isStandalone } from "#/lib/standalone.ts";
import type {
	AcceptInviteInput,
	AuthConfig,
	CreatedInvite,
	CreateInviteInput,
	Invite,
	InvitePreview,
	SetupInput,
	SignedInResponse,
} from "#shared/auth.ts";
import { type ListResponse, QUERY_KEYS } from "#shared/contract.ts";

/* Built-in sign-in (AUTH_MODE=builtin). Signing in and out, passwords and
   sessions go through Better Auth's client to its endpoints under /auth
   (apps/worker/signin/better-auth.ts); setup and invite accepts are Kinema's own
   /auth routes; admins manage invites at /api/team/invites. Under
   Cloudflare Access none of this runs: GET /auth/config says "access" and
   the pages that need it redirect. */

let client: Promise<ReturnType<typeof createAuthClient>> | undefined;
/* Same origin as the page (the worker serves /auth next to the app).
   Loaded on first use, so it stays out of the app's first chunk. */
function authClient() {
	client ??= import("better-auth/client").then(({ createAuthClient }) =>
		createAuthClient({ baseURL: window.location.origin, basePath: "/auth" }),
	);
	return client;
}

/* Kinema's wording for Better Auth's error codes; its own message otherwise. */
const AUTH_ERROR_TEXT: Record<string, string> = {
	INVALID_EMAIL_OR_PASSWORD: "Wrong email or password.",
	INVALID_PASSWORD: "Your current password is wrong.",
	PASSWORD_TOO_SHORT: "Use at least 8 characters.",
	PASSWORD_TOO_LONG: "Use at most 128 characters.",
};

type AuthResult<T> = {
	data: T | null;
	error: { status: number; code?: string | undefined; message?: string | undefined } | null;
};

/* Better Auth's client answers { data, error }; mutations want a throw. */
async function unwrap<T>(result: Promise<AuthResult<T>>): Promise<T> {
	const { data, error } = await result;
	if (error) {
		const code = error.code ?? "auth_error";
		const text =
			error.status === 429
				? "Too many attempts. Wait a minute and try again."
				: (AUTH_ERROR_TEXT[code] ?? error.message ?? "Something went wrong. Try again.");
		throw new ApiRequestError(error.status, code, text);
	}
	return data as T;
}

export function authConfigQueryOptions() {
	return queryOptions({
		queryKey: ["auth", "config"] as const,
		queryFn: ({ signal }) => api<AuthConfig>("/auth/config", { signal }),
		staleTime: 60_000,
	});
}

export function useAuthConfig() {
	return useQuery(authConfigQueryOptions());
}

/** The server wants a built-in sign-in: no session, or it ended. */
export function isSignInRequired(error: unknown): boolean {
	if (isStandalone())
		return error instanceof HostSessionRequired || (error instanceof ApiRequestError && error.status === 401);
	return (
		error instanceof ApiRequestError &&
		error.status === 401 &&
		error.code === "unauthenticated" &&
		error.details?.authMode === "builtin"
	);
}

/** The session ended or never was: off to the sign-in page, and back here after. */
export function goToSignIn() {
	if (isStandalone()) {
		goToHostLogin();
		return;
	}
	if (/^\/(sign-in|setup|invite\/)/.test(window.location.pathname)) return;
	const here = window.location.pathname + window.location.search;
	window.location.assign(`/sign-in?next=${encodeURIComponent(here)}`);
}

/** Where to go after signing in: a path on this site, never another origin. */
export function safeNext(next: string | undefined): string {
	if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return "/";
	if (next.startsWith("/sign-in") || next.startsWith("/setup") || next.startsWith("/invite/")) return "/";
	return next;
}

/* Signing in or out swaps who every cached query was for: drop them all,
   then load the destination fresh (a full load also resets sockets). */
export function enterApp(next: string | undefined) {
	window.location.assign(safeNext(next));
}

export function useSignIn() {
	return useMutation({
		mutationFn: async (input: { email: string; password: string }) =>
			unwrap((await authClient()).signIn.email({ email: input.email.trim(), password: input.password })),
	});
}

export function useSetup() {
	return useMutation({
		mutationFn: (input: SetupInput) => api<SignedInResponse>("/auth/setup", { body: input }),
	});
}

export function invitePreviewQueryOptions(token: string) {
	return queryOptions({
		queryKey: ["auth", "invite", token] as const,
		queryFn: ({ signal }) => api<InvitePreview>(`/auth/invites/${encodeURIComponent(token)}`, { signal }),
		retry: false,
		staleTime: Number.POSITIVE_INFINITY,
	});
}

export function useAcceptInvite(token: string) {
	return useMutation({
		mutationFn: (input: AcceptInviteInput) =>
			api<SignedInResponse>(`/auth/invites/${encodeURIComponent(token)}/accept`, { body: input }),
	});
}

export function useSignOut() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async () =>
			isStandalone() ? api("/api/editor/sign-out", { body: {} }) : unwrap((await authClient()).signOut()),
		onSettled: () => {
			queryClient.clear();
			window.location.assign(isStandalone() ? "/editor" : "/sign-in");
		},
	});
}

/* Ends every session of this user, this one included. */
export function useSignOutEverywhere() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async () => unwrap((await authClient()).revokeSessions()),
		onSuccess: () => {
			queryClient.clear();
			window.location.assign("/sign-in");
		},
	});
}

/* The server always ends the user's other sessions on a new password
   (apps/worker/signin/better-auth.ts); this one carries on with a fresh cookie. */
export function useChangePassword() {
	return useMutation({
		mutationFn: async (input: { currentPassword: string; newPassword: string }) =>
			unwrap((await authClient()).changePassword({ ...input, revokeOtherSessions: true })),
	});
}

// ---------------------------------------------------------------------------
// Invites and removing members (admins)

const INVITES_KEY = ["invites"] as const;

export function useInvites(options: { enabled: boolean }) {
	return useQuery({
		queryKey: INVITES_KEY,
		queryFn: ({ signal }) => api<ListResponse<Invite>>("/api/team/invites?limit=200", { signal }),
		enabled: options.enabled,
	});
}

export function useCreateInvite() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (input: CreateInviteInput) => api<CreatedInvite>("/api/team/invites", { body: input }),
		onSettled: () => void queryClient.invalidateQueries({ queryKey: INVITES_KEY }),
	});
}

export function useRevokeInvite() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (inviteId: string) =>
			api<{ invite: Invite }>(`/api/team/invites/${encodeURIComponent(inviteId)}`, { method: "DELETE" }),
		onSettled: () => void queryClient.invalidateQueries({ queryKey: INVITES_KEY }),
	});
}

export function useRemoveMember() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (userId: string) =>
			api<unknown>(`/api/team/members/${encodeURIComponent(userId)}`, { method: "DELETE" }),
		onSettled: () => {
			void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.members() });
			void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.team() });
		},
	});
}

// Built-in sign-in (AUTH_MODE=builtin) is Better Auth: email + password,
// cookie sessions, sign out, change password, revoke sessions and the
// sign-in rate limit are its core features, configured here. Kinema adds
// only glue Better Auth has no feature for (apps/worker/signin/routes.ts): the
// one-time SETUP_TOKEN claim and invite links that need no email.
//
// API keys are Better Auth's api-key plugin, in both modes: it issues,
// updates, disables and expires them (apps/worker/api/key-store.ts); requests are
// verified against its table in apps/worker/auth.ts, without an instance. In
// Access mode the same instance runs for managing API keys only: email +
// password is off and apps/worker/signin/routes.ts passes it no requests, so no
// session endpoint is exposed.
//
// One instance per request (it reads env and the request's origin), mounted
// at /auth (basePath) by apps/worker/signin/routes.ts. Its user model is Kinema's
// `users` table, so every foreign key to users keeps working.
import { apiKey } from "@better-auth/api-key";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Context } from "hono";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "#shared/auth.ts";
import { buildPrincipal } from "../api/key-scope.ts";
import { KEY_PREFIX } from "../api/key-store.ts";
import { authMode, LIMITER_CAPACITY } from "../auth.ts";
import { type Db, getDb, type UserRow } from "../db/client.ts";
import { accounts, apiKeys, sessions, verifications } from "../db/schema/auth.ts";
import { users } from "../db/schema.ts";
import { type AppEnv, apiError, newId } from "../http.ts";
import { siteFor } from "../mcp/site.ts";

/**
 * Better Auth's view of `users`: its field names as keys (image is
 * avatar_url), dates as Date, which it requires, and the two columns only it
 * uses (email_verified, updated_at; migration 0013). Kept out of
 * apps/worker/db/schema so drizzle-kit sees the table once (as `users`).
 */
export const authUsers = sqliteTable("users", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	email: text("email").notNull(),
	emailVerified: integer("email_verified", { mode: "boolean" }).notNull(),
	image: text("avatar_url"),
	createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
	updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
	role: text("role", { enum: ["admin", "member", "viewer"] }).notNull(),
	removedAt: integer("removed_at"),
});

const DAY_SECONDS = 24 * 60 * 60;
/** Sessions last 30 days from last use, extended at most once a day. */
export const SESSION_EXPIRES_IN = 30 * DAY_SECONDS;
export const SESSION_UPDATE_AGE = DAY_SECONDS;

/** Sign-in attempts a minute per email (Better Auth itself limits per IP). */
const SIGN_IN_PER_EMAIL = 10;
const GENERIC_SIGN_IN_ERROR = "Invalid email or password";

/**
 * Access mode signs nothing (no session endpoint is exposed, and API keys are
 * hashed, not signed), but Better Auth needs a secret: a random one per isolate.
 */
let accessModeSecret: string | undefined;

/**
 * Signs the session cookie. BETTER_AUTH_SECRET if set, else SETUP_TOKEN, so
 * a self-hoster sets one secret. Changing it signs everyone out.
 */
function authSecret(env: Env): string {
	const secret = (env.BETTER_AUTH_SECRET ?? "").trim() || (env.SETUP_TOKEN ?? "").trim();
	if (!secret && authMode(env) === "access") {
		accessModeSecret ??= `${crypto.randomUUID()}${crypto.randomUUID()}`;
		return accessModeSecret;
	}
	if (!secret) {
		apiError(503, "setup_token_missing", "Built-in sign-in needs a secret: SETUP_TOKEN isn't set.", {
			hint: "Run `pnpm exec wrangler secret put SETUP_TOKEN` (32+ random characters), then reload.",
		});
	}
	return secret;
}

/** Spends a share of API_KEY_LIMITER's 600 a minute; true when allowed. */
export async function spendLimit(env: Env, key: string, perMinute: number): Promise<boolean> {
	const { success } = await env.API_KEY_LIMITER.limit({
		key,
		delta: Math.ceil(LIMITER_CAPACITY / Math.max(perMinute, 1)),
	});
	return success;
}

/** API keys: what the plugin's defaults change for Kinema (apps/worker/api/key-store.ts). */
const API_KEYS = apiKey({
	defaultPrefix: KEY_PREFIX,
	// The hint shown in lists: `knm_` and 8 characters of the secret.
	startingCharactersConfig: { shouldStore: true, charactersLength: 12 },
	requireName: true,
	maximumNameLength: 100,
	// Folder, kind and IP limits, the rate limit and the creating key.
	enableMetadata: true,
	// Keys live 1 to 3650 days (createApiKeyBody); a key made by a key, or a
	// rotated one, keeps its parent's expiry, which may be less than a day off.
	keyExpiration: { defaultExpiresIn: null, minExpiresIn: 0, maxExpiresIn: 3650 },
	// The plugin's limiter counts until a key has been idle for a whole
	// window, so steady traffic under the limit is refused after `max`
	// requests. Per-key limits per minute stay on API_KEY_LIMITER (apps/worker/auth.ts).
	rateLimit: { enabled: false },
});

export function createAuth(env: Env, request: Request, db: Db = getDb(env)) {
	const origin = new URL(request.url).origin;
	const site = siteFor(env, request);
	return betterAuth({
		appName: "Kinema",
		baseURL: origin,
		basePath: "/auth",
		secret: authSecret(env),
		trustedOrigins: [...new Set([origin, site.appOrigin, site.apiOrigin])],
		telemetry: { enabled: false },
		database: drizzleAdapter(db, {
			provider: "sqlite",
			schema: {
				user: authUsers,
				session: sessions,
				account: accounts,
				verification: verifications,
				apikey: apiKeys,
			},
		}),
		plugins: [API_KEYS],
		user: {
			additionalFields: {
				role: { type: ["admin", "member", "viewer"], required: false, input: false, defaultValue: "member" },
				removedAt: { type: "number", required: false, input: false },
			},
		},
		session: { expiresIn: SESSION_EXPIRES_IN, updateAge: SESSION_UPDATE_AGE },
		emailAndPassword: {
			enabled: authMode(env) === "builtin",
			// Accounts come only from setup and invites (apps/worker/signin/routes.ts).
			disableSignUp: true,
			minPasswordLength: PASSWORD_MIN_LENGTH,
			maxPasswordLength: PASSWORD_MAX_LENGTH,
			// Password hashing: Better Auth's default scrypt. On Workers it resolves
			// to workerd's native node:crypto scrypt (nodejs_compat), ~30 ms a hash.
		},
		// Better Auth's limiter (per IP and path), counted in the API_KEY_LIMITER
		// binding so it holds across isolates. 60 s windows to match the binding.
		rateLimit: {
			enabled: true,
			window: 60,
			max: 100,
			customRules: {
				"/sign-in/email": { window: 60, max: 30 },
				"/change-password": { window: 60, max: 10 },
			},
			customStorage: {
				consume: async (key, rule) => {
					const perMinute = Math.floor((rule.max * 60) / Math.max(rule.window, 1));
					const allowed = await spendLimit(env, `auth:${key}`, perMinute);
					return { allowed, retryAfter: allowed ? null : 60 };
				},
			},
		},
		advanced: {
			cookiePrefix: "kinema",
			ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
			database: { generateId: () => newId() },
		},
		hooks: {
			before: createAuthMiddleware(async (ctx) => {
				if (ctx.path === "/sign-in/email" && ctx.request) {
					// Per-account throttle on HTTP sign-ins: Better Auth's limiter keys by
					// IP only. (Setup and invite accepts sign in server-side, unthrottled here.)
					const email = String(ctx.body?.email ?? "")
						.trim()
						.toLowerCase();
					if (email && !(await spendLimit(env, `auth:signin:email:${email}`, SIGN_IN_PER_EMAIL))) {
						throw new APIError(
							"TOO_MANY_REQUESTS",
							{ message: "Too many requests. Please try again later.", code: "RATE_LIMITED" },
							{ "X-Retry-After": "60" },
						);
					}
				}
				if (ctx.path === "/change-password") {
					// A new password always signs out every other session.
					return { context: { body: { ...ctx.body, revokeOtherSessions: true } } };
				}
			}),
		},
		databaseHooks: {
			session: {
				create: {
					// Removed members can't start a session, with the same answer as a wrong password.
					before: async (session) => {
						const user = await db
							.select({ removedAt: users.removedAt })
							.from(users)
							.where(eq(users.id, session.userId))
							.get();
						if (!user || user.removedAt !== null) {
							throw new APIError("UNAUTHORIZED", {
								message: GENERIC_SIGN_IN_ERROR,
								code: "INVALID_EMAIL_OR_PASSWORD",
							});
						}
					},
				},
			},
		},
	});
}

export type KinemaAuth = ReturnType<typeof createAuth>;

export function signInRequired(): never {
	apiError(401, "unauthenticated", "Sign in to Kinema.", {
		hint: "Sign in at /sign-in, or send an API key from Settings → API keys as Authorization: Bearer knm_…",
		details: { authMode: "builtin", signIn: "/sign-in" },
	});
}

/** Copies Set-Cookie headers from a Better Auth call onto the Hono response. */
export function forwardCookies(c: Context<AppEnv>, headers: Headers | null | undefined): void {
	for (const cookie of headers?.getSetCookie() ?? []) c.header("Set-Cookie", cookie, { append: true });
}

/**
 * Authenticates the Better Auth session cookie and sets user and principal.
 * Throws 401 (no, unknown or expired session) or 403 (the user was removed).
 * Better Auth extends the session (and re-sets the cookie) at most once a day.
 */
export async function authenticateSession(c: Context<AppEnv>, db: Db): Promise<void> {
	const auth = createAuth(c.env, c.req.raw, db);
	const { headers, response } = await auth.api.getSession({
		headers: c.req.raw.headers,
		returnHeaders: true,
	});
	forwardCookies(c, headers);
	if (!response) signInRequired();
	const found = response.user;
	if (found.removedAt !== null && found.removedAt !== undefined) {
		apiError(403, "user_removed", "You were removed from the team.");
	}
	const user: UserRow = {
		id: found.id,
		email: found.email,
		name: found.name,
		avatarUrl: found.image ?? null,
		role: found.role as UserRow["role"],
		createdAt: found.createdAt.getTime(),
		removedAt: null,
	};
	c.set("user", user);
	c.set("principal", { ...buildPrincipal(user, null), viaSession: true });
	c.set("sessionId", response.session.id);
}

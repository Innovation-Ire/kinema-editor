// Who is calling /api: an API key, or a signed-in person -> users row. Owned
// by the API workstream.
//
// Sign-in mode (authMode): AUTH_MODE=access or builtin; unset, access when
// ACCESS_AUD is set, otherwise builtin. API keys work the same in both.
//
// API keys: `Authorization: Bearer knm_…`, Better Auth's api-key plugin's
// keys in both modes (apps/worker/api/key-store.ts), verified here in one read. A bearer token wins over any Access
// JWT or cookie on the same request. The key acts as its owner user, limited
// to its scopes ∩ that user's current role, its folder and kind constraints,
// its IP allowlist and its rate limit.
//
// Builtin mode: a session cookie from Kinema's own sign-in
// (Better Auth, apps/worker/signin/better-auth.ts); Access JWTs and DEV_ACCESS_EMAIL are ignored.
//
// Access mode: otherwise every /api request must carry a valid Access JWT
// (Cf-Access-Jwt-Assertion, or the CF_Authorization cookie). It is checked
// here even though Access sits in front, so a misconfigured route still fails
// closed. The only exception is local development: with no JWT, a dev build
// (import.meta.env.DEV, which `vite build` replaces with false), a local host
// and DEV_ACCESS_EMAIL set, that email is the identity.
import { and, eq, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { createRemoteJWKSet, type JWTPayload, jwtVerify } from "jose";
import { afterResponse } from "./api/access.ts";
import { ipAllowed } from "./api/cidr.ts";
import { buildPrincipal, keyUnusableReason } from "./api/key-scope.ts";
import { keyLookup, toKeyRow } from "./api/key-store.ts";
import {
	accessGate,
	apiKeyGate,
	firstWave,
	type HotMatch,
	hotRouteFor,
	keepPrefetch,
	type Prefetched,
} from "./api/prefetch.ts";
import { currentTeam, OLDEST_TEAM_ID, primeTeam } from "./bootstrap.ts";
import { type Db, getDb, type TeamRow, type UserRow } from "./db/client.ts";
import { apiKeys } from "./db/schema/auth.ts";
import { teams, users } from "./db/schema.ts";
import { aliased, Wave } from "./db/wave.ts";
import { type AppEnv, apiError, errorBody, newId, type Principal } from "./http.ts";
import { authenticateSession } from "./signin/better-auth.ts";
import { currentTiming } from "./timing.ts";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "kinema.test"]);

export type AuthMode = "access" | "builtin";

/**
 * How people sign in: AUTH_MODE when set; otherwise "access" when ACCESS_AUD
 * is set (an existing Access deployment), else "builtin". Any other AUTH_MODE
 * value fails closed with a 500.
 */
export function authMode(env: Pick<Env, "AUTH_MODE" | "ACCESS_AUD">): AuthMode {
	const configured = (env.AUTH_MODE ?? "").trim().toLowerCase();
	if (configured === "access" || configured === "builtin") return configured;
	if (configured) apiError(500, "access_not_configured", "AUTH_MODE must be access or builtin.");
	return (env.ACCESS_AUD ?? "").trim() ? "access" : "builtin";
}

/** One JWKS per team domain, kept across requests in this isolate (jose caches and refreshes keys). */
const jwksByDomain = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/** "https://team.cloudflareaccess.com/" -> "team.cloudflareaccess.com". */
export function normalizeTeamDomain(value: string): string {
	return value
		.trim()
		.replace(/^https?:\/\//i, "")
		.replace(/\/+$/, "");
}

function jwksFor(domain: string) {
	let jwks = jwksByDomain.get(domain);
	if (!jwks) {
		jwks = createRemoteJWKSet(new URL(`https://${domain}/cdn-cgi/access/certs`));
		jwksByDomain.set(domain, jwks);
	}
	return jwks;
}

/** Verifies an Access JWT and returns its (lowercased) email. Throws an API error (401/403/500) otherwise. */
export async function verifyAccessJwt(env: Env, token: string): Promise<string> {
	const domain = normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN ?? "");
	const audience = (env.ACCESS_AUD ?? "").trim();
	if (!domain || !audience) {
		apiError(500, "access_not_configured", "Sign-in is not configured.");
	}
	let payload: JWTPayload;
	try {
		({ payload } = await jwtVerify(token, jwksFor(domain), {
			issuer: `https://${domain}`,
			audience,
			algorithms: ["RS256"],
		}));
	} catch {
		apiError(401, "unauthenticated", "Your sign-in is invalid or has expired.");
	}
	const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
	if (!email) {
		if (typeof payload.common_name === "string") {
			apiError(403, "service_token_unsupported", "Service tokens can't use Kinema yet.");
		}
		apiError(401, "unauthenticated", "Your sign-in has no email address.");
	}
	return email;
}

function adminEmails(env: Env): Set<string> {
	return new Set(
		(env.ADMIN_EMAILS ?? "")
			.split(",")
			.map((e) => e.trim().toLowerCase())
			.filter(Boolean),
	);
}

export function isAdminEmail(env: Env, email: string): boolean {
	return adminEmails(env).has(email.toLowerCase());
}

/** "jane.doe-smith@x.com" -> "Jane Doe Smith". */
export function nameFromEmail(email: string): string {
	const local = email.split("@")[0] ?? email;
	const words = local.split(/[._+-]+/).filter(Boolean);
	if (words.length === 0) return email;
	return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

/**
 * Loads the users row for an email, creating it on first sign-in. Anyone in
 * ADMIN_EMAILS is an admin and is promoted back to admin on every request.
 * When ADMIN_EMAILS is empty the first user becomes admin instead; when it is
 * set, everyone else starts as a member.
 */
export async function upsertUser(db: Db, env: Env, email: string): Promise<UserRow> {
	const wave = new Wave(db);
	const finish = identityReads(db, env, email, wave);
	await wave.run();
	return (await finish()).user;
}

/**
 * upsertUser's reads, added to a wave: the user and the team in one round
 * trip (the team is free for the rest of the request). The returned step
 * finishes the upsert once the wave ran; `existed` is whether the users row
 * was there before this request.
 */
function identityReads(
	db: Db,
	env: Env,
	email: string,
	wave: Wave,
): () => Promise<{ user: UserRow; existed: boolean }> {
	const found = wave.add(db.select().from(users).where(eq(users.email, email)).limit(1));
	const team = wave.add(db.select().from(teams).where(eq(teams.id, OLDEST_TEAM_ID)).limit(1));
	return async () => {
		primeTeam(db, team()[0]);
		const existing = found()[0];
		return { user: await finishUpsert(db, env, email, existing), existed: existing !== undefined };
	};
}

async function finishUpsert(db: Db, env: Env, email: string, found: UserRow | undefined): Promise<UserRow> {
	const listedAdmin = isAdminEmail(env, email);
	const firstUserIsAdmin = adminEmails(env).size === 0;
	let user = found;
	if (!user) {
		// One statement, so "first user becomes admin" can't race with another insert.
		await db.run(sql`
			INSERT INTO users (id, email, name, avatar_url, role, created_at)
			SELECT ${newId()}, ${email}, ${nameFromEmail(email)}, NULL,
				CASE
					WHEN ${listedAdmin ? 1 : 0} = 1 THEN 'admin'
					WHEN ${firstUserIsAdmin ? 1 : 0} = 1 AND NOT EXISTS (SELECT 1 FROM users) THEN 'admin'
					ELSE 'member'
				END,
				${Date.now()}
			WHERE true
			ON CONFLICT (email) DO NOTHING`);
		user = await db.select().from(users).where(eq(users.email, email)).get();
		if (!user) throw new Error("user upsert returned no row");
	} else if (listedAdmin && user.role !== "admin") {
		await db.update(users).set({ role: "admin" }).where(eq(users.id, user.id));
		user = { ...user, role: "admin" };
	}
	return user;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The token from `Authorization: Bearer <token>`, or null when there is no bearer header. */
export function bearerToken(c: Context<AppEnv>): string | null {
	const match = /^Bearer\s+(\S.*)$/i.exec((c.req.header("authorization") ?? "").trim());
	return match?.[1] ? match[1].trim() : null;
}

/**
 * Per-key rate limits are the API_KEY_LIMITER binding, not the api-key
 * plugin's limiter (apps/worker/signin/better-auth.ts says why). The binding
 * allows 600 requests per 60 s; a lower per-key limit spends more of it per
 * request.
 */
export const LIMITER_CAPACITY = 600;
export const DEFAULT_KEY_RATE_LIMIT = 300;

export function rateLimitDelta(limitPerMinute: number | null): number {
	const limit = Math.min(Math.max(limitPerMinute ?? DEFAULT_KEY_RATE_LIMIT, 1), LIMITER_CAPACITY);
	return Math.ceil(LIMITER_CAPACITY / limit);
}

/** lastRequest is written at most this often per key. */
const LAST_USED_INTERVAL_MS = 60_000;

/**
 * The key, its owner and the team in one statement (aliased: it goes in a
 * batch), and whether a prefetch gate held (0 without one).
 */
function keyRead(db: Db, hash: string, gate: SQL | null) {
	return db
		.select({
			key: aliased(apiKeys, "k_"),
			user: aliased(users, "u_"),
			team: aliased(teams, "t_"),
			gateHeld: sql<number>`${gate ?? sql`0`}`.as("gate_held"),
		})
		.from(apiKeys)
		.leftJoin(users, eq(users.id, apiKeys.referenceId))
		.leftJoin(teams, eq(teams.id, OLDEST_TEAM_ID))
		.where(eq(apiKeys.key, hash))
		.limit(1);
}

/** The response for a key over its rate limit: authenticateApiKey's only rejection that isn't thrown. */
export function rateLimited(c: Context<AppEnv>): Response {
	return c.json(
		errorBody(c, "rate_limited", "Too many requests for this API key. Try again in a minute."),
		429,
		{ "Retry-After": "60" },
	);
}

/**
 * Authenticates an API key and sets user + principal. Returns a response to
 * send instead (429) or null to continue; throws API errors for the rest.
 * The key is the api-key plugin's row, found by the plugin's hash of the
 * token (keyLookup says why the plugin's verify isn't used): one D1 read for
 * the key, its owner and the team, and no awaited writes. For a hot route
 * (`hot`), the route's first wave rides in the same batch, gated on this key
 * (apps/worker/api/prefetch.ts); the checks below still decide.
 */
export async function authenticateApiKey(
	c: Context<AppEnv>,
	db: Db,
	token: string,
	hot: HotMatch | null = null,
): Promise<Response | null> {
	const lookup = await keyLookup(token);
	if (!lookup) apiError(401, "invalid_api_key", "The API key is malformed.");
	// One clock for the gate's expiry test and the check below.
	const now = Date.now();
	const gate = hot ? apiKeyGate(lookup.hash, lookup.legacyId, now, hot.scopes) : null;
	// The key, its owner and the team in one round trip (with a hot route's first wave).
	const { auth, prefetched } = await firstWave(c, db, hot, gate, (wave) =>
		wave.add(keyRead(db, lookup.hash, gate)),
	);
	const row = auth()[0];
	// Left joins through aliased columns: a missing user or team comes back as nulls.
	const team = row && row.team.id !== null ? row.team : null;
	primeTeam(db, team);
	// An old-format token is whole only with its own key id.
	if (!row || (lookup.legacyId !== null && lookup.legacyId !== row.key.id)) {
		apiError(401, "invalid_api_key", "The API key is not valid.");
	}
	const key = toKeyRow(row.key);
	const unusable = keyUnusableReason(key, now);
	if (unusable === "revoked") apiError(401, "api_key_revoked", "This API key has been revoked.");
	if (unusable === "expired") apiError(401, "api_key_expired", "This API key has expired.");

	const user = row.user.id === null ? null : row.user;
	if (!user) apiError(401, "invalid_api_key", "This API key's user no longer exists.");
	if (user.removedAt !== null)
		apiError(403, "user_removed", "This API key's user was removed from the team.");

	const ip = c.req.header("cf-connecting-ip")?.trim() || null;
	if (key.allowedIps && (!ip || !ipAllowed(ip, key.allowedIps))) {
		apiError(403, "ip_not_allowed", "This API key can't be used from this IP address.");
	}

	const outcome = await c.env.API_KEY_LIMITER.limit({
		key: key.id,
		delta: rateLimitDelta(key.rateLimitPerMinute),
	});
	if (!outcome.success) return rateLimited(c);

	if (key.lastUsedAt === null || now - key.lastUsedAt >= LAST_USED_INTERVAL_MS) {
		// In the background, and conditional, so concurrent requests write it once.
		afterResponse(
			c,
			db
				.update(apiKeys)
				.set({ lastRequest: new Date(now) })
				.where(
					and(
						eq(apiKeys.id, key.id),
						or(
							isNull(apiKeys.lastRequest),
							lt(apiKeys.lastRequest, new Date(now - LAST_USED_INTERVAL_MS + 1)),
						),
					),
				)
				.run(),
		);
	}

	c.set("user", user);
	c.set("principal", buildPrincipal(user, key));
	keepPrefetch(c, prefetched, Number(row.gateHeld) === 1);
	return null;
}

/**
 * CSRF guard for /api and /auth. Browsers attach the CF_Authorization (or
 * built-in session) cookie to cross-site requests (a `no-cors` form or fetch
 * POST included), so any unsafe method must come from our own origin. Sec-Fetch-Site is preferred;
 * Origin is the fallback for browsers that don't send it. Non-browser clients
 * (the CLI, curl) send neither and are let through: they can't carry a
 * victim's cookie.
 */
export const rejectCrossSiteWrites = createMiddleware<AppEnv>(async (c, next) => {
	// A bearer-key request carries no ambient credential: a cross-site page
	// can't attach the Authorization header without knowing the secret.
	if (!SAFE_METHODS.has(c.req.method) && bearerToken(c) === null) {
		const fetchSite = c.req.header("sec-fetch-site");
		const origin = c.req.header("origin");
		const crossSite =
			fetchSite !== undefined
				? fetchSite !== "same-origin"
				: origin !== undefined && origin !== new URL(c.req.url).origin;
		if (crossSite) apiError(403, "cross_site_request", "Cross-site requests are not allowed.");
	}
	await next();
});

/** Dev bypass needs a dev build; `vite build` turns this into `false` for production. */
function isDevBuild(): boolean {
	return import.meta.env.DEV === true;
}

/** Who an in-process request (an MCP tool's /api call) is already authenticated as. */
type Preauthenticated = { user: UserRow; principal: Principal; team: TeamRow | null };

/**
 * Requests built in-process by /mcp for a caller it already authenticated.
 * Keyed by the Request object itself, so nothing from the network can claim
 * it; such requests skip the key lookup and the rate limiter (the /mcp
 * request that made them already paid both).
 */
const preauthenticated = new WeakMap<Request, Preauthenticated>();

export function preauthenticate(request: Request, who: Preauthenticated): void {
	preauthenticated.set(request, who);
}

/** How the key on a request marked by authenticateFor did: who it is, or why it was refused. */
export type KeyOutcome = {
	who?: Preauthenticated;
	/** What authenticateApiKey threw (an API error, or anything else). */
	error?: unknown;
	/** authenticateApiKey answered 429 instead. */
	rateLimited?: boolean;
};

/**
 * In-process requests whose key authentication is also /mcp's: a tools/call
 * whose first /api call is a hot route sends it with the caller's key, so the
 * key read rides in that route's first D1 batch (apps/worker/api/prefetch.ts), and
 * /mcp takes the outcome from here instead of reading the key itself.
 */
const keyOutcomes = new WeakMap<Request, KeyOutcome>();

/** Marks an in-process request; its key's outcome is filled in when it is authenticated. */
export function authenticateFor(request: Request): KeyOutcome {
	const outcome: KeyOutcome = {};
	keyOutcomes.set(request, outcome);
	return outcome;
}

export const requireUser = createMiddleware<AppEnv>(async (c, next) => {
	const known = preauthenticated.get(c.req.raw);
	if (known) {
		const db = getDb(c.env);
		primeTeam(db, known.team);
		c.set("db", db);
		c.set("user", known.user);
		c.set("principal", known.principal);
		await next();
		return;
	}
	const started = performance.now();
	const timing = currentTiming();
	const authDone = () => {
		if (timing) timing.authMs += performance.now() - started;
	};
	const bearer = bearerToken(c);
	if (bearer !== null) {
		const db = getDb(c.env);
		c.set("db", db);
		const outcome = keyOutcomes.get(c.req.raw);
		let rejection: Response | null;
		try {
			rejection = await authenticateApiKey(c, db, bearer, hotRouteFor(c)).finally(authDone);
		} catch (error) {
			if (outcome) outcome.error = error;
			throw error;
		}
		if (rejection) {
			if (outcome) outcome.rateLimited = true;
			return rejection;
		}
		if (outcome) outcome.who = { user: c.var.user, principal: c.var.principal, team: await currentTeam(db) };
		await next();
		return;
	}
	if (authMode(c.env) === "builtin") {
		const db = getDb(c.env);
		c.set("db", db);
		await authenticateSession(c, db).finally(authDone);
		await next();
		return;
	}
	const token = c.req.header("cf-access-jwt-assertion") || getCookie(c, "CF_Authorization");
	let email: string;
	if (token) {
		email = await verifyAccessJwt(c.env, token);
	} else {
		const devEmail = (c.env.DEV_ACCESS_EMAIL ?? "").trim().toLowerCase();
		const host = new URL(c.req.url).hostname;
		if (!isDevBuild() || !devEmail || !LOCAL_HOSTS.has(host)) {
			apiError(401, "unauthenticated", "Sign in with Cloudflare Access.");
		}
		email = devEmail;
	}
	const db = getDb(c.env);
	c.set("db", db);
	// The JWT needed no D1, so a hot route's first wave rides in the upsert's
	// batch, gated on this identity (apps/worker/api/prefetch.ts).
	const hot = hotRouteFor(c);
	let identity: { user: UserRow; existed: boolean };
	let prefetched: Prefetched | null;
	try {
		const first = await firstWave(c, db, hot, hot ? accessGate(email) : null, (wave) =>
			identityReads(db, c.env, email, wave),
		);
		prefetched = first.prefetched;
		identity = await first.auth();
	} finally {
		authDone();
	}
	const { user, existed } = identity;
	if (user.removedAt !== null) apiError(403, "user_removed", "You were removed from the team.");
	c.set("user", user);
	c.set("principal", buildPrincipal(user, null));
	// A user created by this request didn't pass the gate: plan again.
	keepPrefetch(c, prefetched, existed);
	await next();
});

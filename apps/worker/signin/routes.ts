// /auth/*: built-in sign-in for browsers (AUTH_MODE=builtin). Outside /api on
// purpose: these set and clear the session cookie, most run before anyone is
// signed in, and none of them is something an API key or an agent should do.
// Invites are managed through the API (apps/worker/api/invites.ts); accepting one
// happens here.
//
// Better Auth (apps/worker/signin/better-auth.ts) serves, and only these are passed to it:
//   POST /auth/sign-in/email           email + password -> session cookie
//   POST /auth/sign-out                end this session
//   GET  /auth/get-session             the current session and user
//   POST /auth/change-password         change password; always ends the other sessions
//   POST /auth/revoke-sessions         end every session of the signed-in user
//
// Kinema glue, for what Better Auth has no feature for:
//   GET  /auth/config                  mode, and whether the instance still needs setting up
//   POST /auth/setup                   claim an empty instance with SETUP_TOKEN (first admin)
//   GET  /auth/invites/:token          what an invite link is for
//   POST /auth/invites/:token/accept   name + password -> account + session cookie
// Setup and invites create the account with Better Auth's internal adapter
// and sign in with its signInEmail, so passwords and sessions stay its own.
//
// Writes are covered by rejectCrossSiteWrites (apps/worker/app.ts) as well as
// Better Auth's origin check. Never logs passwords, tokens or bodies.
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import {
	type AuthConfig,
	acceptInviteBody,
	type InvitePreview,
	type SignedInResponse,
	setupBody,
} from "#shared/auth.ts";
import type { Role } from "#shared/contract.ts";
import { parseBody } from "../api/access.ts";
import { hashSecret, secretMatches } from "../api/key-secret.ts";
import { toUser } from "../api/mappers.ts";
import { authMode } from "../auth.ts";
import { currentTeam, ensureDefaultTeam } from "../bootstrap.ts";
import { type Db, getDb } from "../db/client.ts";
import { invites, setupClaims } from "../db/schema/auth.ts";
import { users } from "../db/schema.ts";
import { emitEvent } from "../events/emit.ts";
import { type AppEnv, apiError, newId } from "../http.ts";
import { authUsers, createAuth, forwardCookies, type KinemaAuth, spendLimit } from "./better-auth.ts";

export const signinRoutes = new Hono<AppEnv>();

/** Attempts per minute per IP before 429 (sign-in itself is Better Auth's limiter). */
const SETUP_PER_IP = 10;
const INVITE_ACCEPT_PER_IP = 20;

/** Nothing here may be cached by a browser or a proxy. */
signinRoutes.use("*", async (c, next) => {
	await next();
	c.header("Cache-Control", "no-store");
});

/** Everything but /config needs builtin mode. */
const builtinOnly = createMiddleware<AppEnv>(async (c, next) => {
	if (authMode(c.env) !== "builtin") {
		apiError(409, "builtin_auth_off", "Built-in sign-in is off: this deployment uses Cloudflare Access.");
	}
	c.set("db", getDb(c.env));
	await next();
});

function clientIp(c: Context<AppEnv>): string {
	return c.req.header("cf-connecting-ip")?.trim() || "unknown";
}

async function throttle(c: Context<AppEnv>, key: string, perMinute: number) {
	if (!(await spendLimit(c.env, key, perMinute))) {
		apiError(429, "rate_limited", "Too many attempts. Wait a minute and try again.", {
			hint: "Wait a minute, then try again.",
			headers: { "Retry-After": "60" },
		});
	}
}

function setupToken(env: Env): string {
	return (env.SETUP_TOKEN ?? "").trim();
}

/** Setup is open until someone claims it, and never once anyone has a password. */
async function setupOpen(db: Db): Promise<boolean> {
	const row = await db.get<{ claimed: number; passwords: number }>(sql`
		select exists (select 1 from setup_claims) as claimed,
			exists (select 1 from accounts where provider_id = 'credential') as passwords`);
	return !row?.claimed && !row?.passwords;
}

type PasswordUser = { email: string; name: string; password: string; role: Role };

/**
 * Creates the user (or takes over the existing one with this email: an
 * Access-era user at setup or at an invite pinned to them, a removed member
 * at an invite) and sets their
 * password, through Better Auth's internal adapter and password hasher.
 * Better Auth has no "create user with a password" endpoint that works while
 * public sign-up is off, which is the only reason this exists.
 */
async function savePasswordUser(db: Db, auth: KinemaAuth, input: PasswordUser): Promise<string> {
	const ctx = await auth.$context;
	const hash = await ctx.password.hash(input.password);
	const existing = await db.select().from(users).where(eq(users.email, input.email)).get();
	let userId: string;
	if (existing) {
		userId = existing.id;
		await db
			.update(authUsers)
			.set({ name: input.name, role: input.role, removedAt: null, updatedAt: new Date() })
			.where(eq(authUsers.id, userId));
	} else {
		const created = await ctx.internalAdapter.createUser(
			{ email: input.email, name: input.name, emailVerified: false, role: input.role },
			{ method: "email-password" },
		);
		userId = created.id;
	}
	if (await ctx.internalAdapter.findCredentialAccount(userId)) {
		await ctx.internalAdapter.updatePassword(userId, hash);
	} else {
		await ctx.internalAdapter.linkAccount({
			userId,
			providerId: "credential",
			accountId: userId,
			password: hash,
		});
	}
	return userId;
}

/** Signs the new user in with Better Auth (session row + cookie). */
async function signInNewUser(c: Context<AppEnv>, auth: KinemaAuth, userId: string, input: PasswordUser) {
	const { headers } = await auth.api.signInEmail({
		body: { email: input.email, password: input.password },
		headers: c.req.raw.headers,
		returnHeaders: true,
	});
	forwardCookies(c, headers);
	const user = await c.var.db.select().from(users).where(eq(users.id, userId)).get();
	if (!user) throw new Error("signed in but the user is missing");
	c.set("user", user);
	return user;
}

// ---------------------------------------------------------------------------
// Config (any mode, unauthenticated)

signinRoutes.get("/config", async (c) => {
	const mode = authMode(c.env);
	if (mode === "access") {
		return c.json<AuthConfig>({ mode, setupRequired: false, setupTokenConfigured: false });
	}
	const open = await setupOpen(getDb(c.env));
	return c.json<AuthConfig>({
		mode,
		setupRequired: open,
		setupTokenConfigured: open && setupToken(c.env) !== "",
	});
});

// ---------------------------------------------------------------------------
// Setup: the first owner

signinRoutes.post("/setup", builtinOnly, async (c) => {
	const body = await parseBody(c, setupBody);
	await throttle(c, `setup:ip:${clientIp(c)}`, SETUP_PER_IP);
	const db = c.var.db;
	if (!(await setupOpen(db))) apiError(409, "setup_unavailable", "Kinema is already set up.");
	const expected = setupToken(c.env);
	if (!expected) apiError(503, "setup_token_missing", "SETUP_TOKEN isn't set on this deployment.");
	if (!(await secretMatches(body.token.trim(), await hashSecret(expected)))) {
		apiError(403, "invalid_setup_token", "That setup token isn't right.");
	}
	await ensureDefaultTeam(db);

	// The claim row (id = 1) can exist once, and only while nobody has a
	// password: of two concurrent claims exactly one inserts it.
	const claimId = newId();
	await db.run(sql`
		insert into setup_claims (id, claim_id, email, claimed_at)
		select 1, ${claimId}, ${body.email}, ${Date.now()}
		where not exists (select 1 from accounts where provider_id = 'credential')
		on conflict (id) do nothing`);
	const claim = await db.select().from(setupClaims).where(eq(setupClaims.id, 1)).get();
	if (claim?.claimId !== claimId) apiError(409, "setup_unavailable", "Kinema was set up a moment ago.");

	const auth = createAuth(c.env, c.req.raw, db);
	const input: PasswordUser = { email: body.email, name: body.name, password: body.password, role: "admin" };
	let userId: string;
	try {
		userId = await savePasswordUser(db, auth, input);
	} catch (error) {
		// No account came of it: give the claim back so setup can be retried.
		await db.delete(setupClaims).where(eq(setupClaims.claimId, claimId));
		throw error;
	}
	const user = await signInNewUser(c, auth, userId, input);
	const team = await currentTeam(db);
	emitEvent(c, { type: "member.joined", teamId: team.id, data: { member: toUser(user), via: "setup" } });
	return c.json<SignedInResponse>({ user: toUser(user) }, 201);
});

// ---------------------------------------------------------------------------
// Invites

type InviteRow = typeof invites.$inferSelect;

/** Why an invite can't be used now, or null if it can. */
function inviteProblem(invite: InviteRow | undefined, now: number): string | null {
	if (!invite) return "This invite link isn’t valid.";
	if (invite.revokedAt !== null) return "This invite was revoked.";
	if (invite.acceptedAt !== null) return "This invite has already been used.";
	if (invite.expiresAt <= now) return "This invite has expired.";
	return null;
}

async function usableInvite(db: Db, token: string): Promise<InviteRow> {
	const invite = /^[0-9A-Za-z]{20,100}$/.test(token)
		? await db
				.select()
				.from(invites)
				.where(eq(invites.tokenHash, await hashSecret(token)))
				.get()
		: undefined;
	const problem = inviteProblem(invite, Date.now());
	if (problem || !invite) apiError(410, "invite_unavailable", problem ?? "This invite link isn’t valid.");
	return invite;
}

function accountExists(): never {
	apiError(409, "account_exists", "An account with this email already exists.");
}

/**
 * Whether an invite can't make an account for this email: an active user
 * has it. Except a user from Cloudflare Access days (no password yet) when
 * the invite is pinned to their email: an admin vouched for them, and they
 * keep their user.
 */
async function emailTaken(db: Db, email: string, pinnedToIt: boolean): Promise<boolean> {
	const row = await db.get<{ removedAt: number | null; hasPassword: number }>(sql`
		select u.removed_at as removedAt,
			exists (select 1 from accounts a where a.user_id = u.id and a.provider_id = 'credential') as hasPassword
		from users u where u.email = ${email}`);
	if (!row || row.removedAt !== null) return false;
	return row.hasPassword === 1 || !pinnedToIt;
}

signinRoutes.get("/invites/:token", builtinOnly, async (c) => {
	const db = c.var.db;
	const invite = await usableInvite(db, c.req.param("token"));
	const team = await currentTeam(db);
	return c.json<InvitePreview>({
		teamName: team.name,
		email: invite.email,
		role: invite.role,
		expiresAt: invite.expiresAt,
	});
});

signinRoutes.post("/invites/:token/accept", builtinOnly, async (c) => {
	const body = await parseBody(c, acceptInviteBody);
	await throttle(c, `invite:ip:${clientIp(c)}`, INVITE_ACCEPT_PER_IP);
	const db = c.var.db;
	const invite = await usableInvite(db, c.req.param("token"));
	if (invite.email && body.email && body.email !== invite.email) {
		apiError(403, "invite_email_mismatch", "This invite is for a different email address.");
	}
	const email = invite.email ?? body.email;
	if (!email) apiError(400, "invalid_body", "email: Enter an email address.");
	const pinned = invite.email !== null;
	if (await emailTaken(db, email, pinned)) accountExists();

	// Take the invite, only while it's usable; claim_id marks the accept that won.
	const now = Date.now();
	const claimId = newId();
	const taken = await db
		.update(invites)
		.set({ acceptedAt: now, claimId })
		.where(
			and(
				eq(invites.id, invite.id),
				isNull(invites.acceptedAt),
				isNull(invites.revokedAt),
				gt(invites.expiresAt, now),
			),
		)
		.returning({ id: invites.id });
	if (taken.length === 0) {
		const after = await db.select().from(invites).where(eq(invites.id, invite.id)).get();
		apiError(410, "invite_unavailable", inviteProblem(after, now) ?? "This invite has already been used.");
	}

	const auth = createAuth(c.env, c.req.raw, db);
	const input: PasswordUser = { email, name: body.name, password: body.password, role: invite.role };
	let userId: string;
	try {
		// An account made for this email since the check above (another invite) wins.
		if (await emailTaken(db, email, pinned)) accountExists();
		userId = await savePasswordUser(db, auth, input);
	} catch (error) {
		// No account came of it: the invite stays usable.
		await db
			.update(invites)
			.set({ acceptedAt: null, claimId: null })
			.where(and(eq(invites.id, invite.id), eq(invites.claimId, claimId)));
		if (await emailTaken(db, email, pinned)) accountExists();
		throw error;
	}
	await db.update(invites).set({ acceptedByUserId: userId }).where(eq(invites.id, invite.id));
	const user = await signInNewUser(c, auth, userId, input);
	const team = await currentTeam(db);
	emitEvent(c, {
		type: "member.joined",
		teamId: team.id,
		data: { member: toUser(user), via: "invite", inviteId: invite.id },
	});
	return c.json<SignedInResponse>({ user: toUser(user) }, 201);
});

// ---------------------------------------------------------------------------
// Better Auth: only the endpoints Kinema uses reach it.

const BETTER_AUTH_PATHS = [
	"/sign-in/email",
	"/sign-out",
	"/get-session",
	"/change-password",
	"/revoke-sessions",
];

signinRoutes.on(["GET", "POST"], BETTER_AUTH_PATHS, builtinOnly, (c) =>
	createAuth(c.env, c.req.raw, c.var.db).handler(c.req.raw),
);

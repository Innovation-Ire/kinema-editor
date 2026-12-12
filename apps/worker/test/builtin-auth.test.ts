// Built-in sign-in (AUTH_MODE=builtin, Better Auth): mode selection, the
// one-time setup claim, sign-in and its throttle, sessions (expiry, sliding
// refresh, sign out, sign out everywhere, password change), invites, and that
// Access mode and API keys are unchanged. Calls go through the real app with
// the session cookie carried by hand.
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { ApiKeySecretResponse, WhoAmIResponse } from "#shared/api.ts";
import type { AuthConfig, CreatedInvite, Invite, InvitePreview } from "#shared/auth.ts";
import type { ListResponse } from "#shared/contract.ts";
import { hashSecret } from "../api/key-secret.ts";
import { authMode } from "../auth.ts";
import { getDb } from "../db/client.ts";
import { accounts, apiKeys, invites, sessions, setupClaims, verifications } from "../db/schema/auth.ts";
import { events, users } from "../db/schema.ts";
import { SESSION_EXPIRES_IN, SESSION_UPDATE_AGE } from "../signin/better-auth.ts";
import { type CallOptions, call, resetTables, setup } from "./api-helpers.ts";

const SETUP_TOKEN = "kinema-setup-token-for-tests-0123456789";
const BUILTIN: Partial<Env> = { AUTH_MODE: "builtin", SETUP_TOKEN };
/** Better Auth's session cookie on https (the tests' origin is https://localhost). */
const COOKIE = "__Secure-kinema.session_token";
const ORIGIN = "https://localhost";
const OWNER = { email: "owner@example.com", name: "Olive Owner", password: "correct horse battery" };
const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(async () => {
	await resetTables();
	const db = getDb(env);
	await db.batch([
		db.delete(sessions),
		db.delete(accounts),
		db.delete(verifications),
		db.delete(invites),
		db.delete(setupClaims),
	]);
});

let ipCounter = 0;
/** A fresh client IP per call, so the per-IP sign-in limit only bites where a test means it to. */
function nextIp(): string {
	ipCounter += 1;
	return `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

type Opts = Omit<CallOptions, "envOverrides" | "headers"> & {
	session?: string | null;
	headers?: Record<string, string>;
	envOverrides?: Partial<Env>;
};

/** A browser-like call: same-origin, from a fresh IP, with the session cookie if given. */
function send(path: string, options: Opts = {}): Promise<Response> {
	const { session, headers = {}, envOverrides, ...rest } = options;
	return call(path, {
		...rest,
		headers: {
			"cf-connecting-ip": nextIp(),
			origin: ORIGIN,
			...(session ? { cookie: `${COOKIE}=${session}` } : {}),
			...headers,
		},
		envOverrides: { ...BUILTIN, ...envOverrides },
	});
}

/** The session cookie a response set, "" when it cleared it, null when it didn't touch it. */
function setCookie(res: Response): string | null {
	for (const header of res.headers.getSetCookie()) {
		const [pair = ""] = header.split(";");
		const at = pair.indexOf("=");
		if (pair.slice(0, at) === COOKIE) return pair.slice(at + 1);
	}
	return null;
}

/** Kinema's error shape (glue routes and /api). */
async function expectError(res: Response, status: number, code: string) {
	const body = (await res.json()) as { error: { code: string; message: string } };
	expect({ status: res.status, code: body.error.code }).toEqual({ status, code });
	return body.error;
}

/** Better Auth's error shape (its own endpoints). */
async function expectAuthError(res: Response, status: number, code: string) {
	const body = (await res.json()) as { code: string; message: string };
	expect({ status: res.status, code: body.code }).toEqual({ status, code });
	return body;
}

async function claimSetup(overrides: Partial<typeof OWNER & { token: string }> = {}) {
	return send("/auth/setup", { method: "POST", body: { token: SETUP_TOKEN, ...OWNER, ...overrides } });
}

/** Claims setup and returns the owner's session cookie value. */
async function owner(): Promise<string> {
	const res = await claimSetup();
	expect(res.status).toBe(201);
	const token = setCookie(res);
	if (!token) throw new Error("setup set no cookie");
	return token;
}

async function signIn(email: string, password: string, headers: Record<string, string> = {}) {
	return send("/auth/sign-in/email", { method: "POST", body: { email, password }, headers });
}

async function whoami(session: string | null) {
	return send("/api/whoami", { session });
}

async function invite(adminSession: string, body: { role?: string; email?: string } = {}) {
	const res = await send("/api/team/invites", { method: "POST", body, session: adminSession });
	expect(res.status).toBe(201);
	const created = (await res.json()) as CreatedInvite;
	const token = created.url.split("/invite/")[1] ?? "";
	return { ...created, token };
}

async function accept(token: string, body: { email?: string; name: string; password: string }) {
	return send(`/auth/invites/${token}/accept`, { method: "POST", body });
}

describe("mode selection", () => {
	it("uses AUTH_MODE, else access when ACCESS_AUD is set, else builtin", () => {
		expect(authMode({ AUTH_MODE: "builtin", ACCESS_AUD: "aud" })).toBe("builtin");
		expect(authMode({ AUTH_MODE: " Access ", ACCESS_AUD: "" })).toBe("access");
		expect(authMode({ AUTH_MODE: "", ACCESS_AUD: "aud" })).toBe("access");
		expect(authMode({ AUTH_MODE: "", ACCESS_AUD: "  " })).toBe("builtin");
		expect(authMode({} as Env)).toBe("builtin");
		expect(() => authMode({ AUTH_MODE: "google", ACCESS_AUD: "" })).toThrow();
	});

	it("reports the mode on /auth/config without signing in", async () => {
		const builtin = await send("/auth/config", { envOverrides: { AUTH_MODE: undefined, ACCESS_AUD: "" } });
		expect(await builtin.json()).toEqual({
			mode: "builtin",
			setupRequired: true,
			setupTokenConfigured: true,
		} satisfies AuthConfig);
		expect(builtin.headers.get("cache-control")).toBe("no-store");
		const access = await send("/auth/config", { envOverrides: { AUTH_MODE: undefined, ACCESS_AUD: "aud" } });
		expect(await access.json()).toEqual({
			mode: "access",
			setupRequired: false,
			setupTokenConfigured: false,
		});
	});

	it("refuses /auth sign-in endpoints in Access mode", async () => {
		const res = await send("/auth/sign-in/email", {
			method: "POST",
			body: { email: OWNER.email, password: OWNER.password },
			envOverrides: { AUTH_MODE: "access" },
		});
		await expectError(res, 409, "builtin_auth_off");
	});

	it("only exposes the Better Auth endpoints Kinema uses", async () => {
		const signUp = await send("/auth/sign-up/email", {
			method: "POST",
			body: { email: "new@example.com", name: "New", password: "a long password" },
		});
		expect(signUp.status).toBe(404);
		expect((await send("/auth/update-user", { method: "POST", body: { name: "x" } })).status).toBe(404);
	});
});

describe("Access mode is unchanged", () => {
	it("still requires an Access JWT off localhost, and ignores a session cookie", async () => {
		const session = await owner();
		const res = await call("/api/whoami", {
			host: "kinema.example.com",
			headers: { cookie: `${COOKIE}=${session}` },
			envOverrides: {
				AUTH_MODE: undefined,
				ACCESS_AUD: "aud",
				ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
			},
		});
		const error = await expectError(res, 401, "unauthenticated");
		expect(error.message).toBe("Sign in with Cloudflare Access.");
	});

	it("keeps the localhost dev identity", async () => {
		const res = await call("/api/whoami", { as: "dev@example.com", envOverrides: { AUTH_MODE: "access" } });
		expect(res.status).toBe(200);
		expect(((await res.json()) as WhoAmIResponse).via).toBe("access");
	});
});

describe("builtin mode without a session", () => {
	it("is 401 with a sign-in pointer, and ignores DEV_ACCESS_EMAIL", async () => {
		const res = await whoami(null);
		const body = (await res.json()) as { error: { code: string; details: Record<string, unknown> } };
		expect(res.status).toBe(401);
		expect(body.error.code).toBe("unauthenticated");
		expect(body.error.details).toEqual({ authMode: "builtin", signIn: "/sign-in" });
	});

	it("is 401 for a forged cookie", async () => {
		await owner();
		await expectError(await whoami("not-a-real-session.signature"), 401, "unauthenticated");
	});
});

describe("setup", () => {
	it("needs SETUP_TOKEN set", async () => {
		const config = await send("/auth/config", { envOverrides: { SETUP_TOKEN: "" } });
		expect(await config.json()).toMatchObject({ setupRequired: true, setupTokenConfigured: false });
		const res = await send("/auth/setup", {
			method: "POST",
			body: { token: "anything", ...OWNER },
			envOverrides: { SETUP_TOKEN: "" },
		});
		await expectError(res, 503, "setup_token_missing");
	});

	it("refuses a wrong token and creates nothing", async () => {
		await expectError(await claimSetup({ token: "not-the-token" }), 403, "invalid_setup_token");
		expect(await getDb(env).select().from(users)).toEqual([]);
		expect(await getDb(env).select().from(setupClaims)).toEqual([]);
	});

	it("makes the first user an admin, signs them in and closes for good", async () => {
		const res = await claimSetup();
		expect(res.status).toBe(201);
		const cookie = res.headers.getSetCookie().find((h) => h.startsWith(`${COOKIE}=`)) ?? "";
		expect(cookie).toMatch(/HttpOnly/i);
		expect(cookie).toMatch(/Secure/i);
		expect(cookie).toMatch(/SameSite=Lax/i);
		expect(cookie).toMatch(/Path=\//i);
		expect(cookie).not.toMatch(/Domain=/i);
		const token = setCookie(res);
		const me = (await (await whoami(token)).json()) as WhoAmIResponse;
		expect(me).toMatchObject({ via: "session", key: null, user: { email: OWNER.email, role: "admin" } });

		// The cookie is the session token plus Better Auth's signature; the
		// password is stored only as a scrypt hash.
		const [row] = await getDb(env).select().from(sessions);
		expect(decodeURIComponent(token ?? "").startsWith(`${row?.token}.`)).toBe(true);
		const [credential] = await getDb(env).select().from(accounts);
		expect(credential).toMatchObject({ providerId: "credential", userId: me.user.id });
		expect(credential?.password).toMatch(/^[0-9a-f]+:[0-9a-f]+$/);
		expect(JSON.stringify(credential)).not.toContain(OWNER.password);

		await expectError(await claimSetup({ email: "second@example.com" }), 409, "setup_unavailable");
		const config = await send("/auth/config");
		expect(await config.json()).toMatchObject({ setupRequired: false, setupTokenConfigured: false });
	});

	it("takes over an Access-era user with the same email, keeping their id", async () => {
		const db = getDb(env);
		await db
			.insert(users)
			.values({ id: "access-user", email: OWNER.email, name: "Old", role: "member", createdAt: 1 });
		const res = await claimSetup();
		expect(res.status).toBe(201);
		expect(((await res.json()) as { user: { id: string; role: string } }).user).toMatchObject({
			id: "access-user",
			role: "admin",
		});
		expect(await db.select().from(users)).toHaveLength(1);
	});

	it("stays closed even if every user is later deleted", async () => {
		await owner();
		const db = getDb(env);
		await db.batch([db.delete(users), db.delete(accounts)]);
		await expectError(await claimSetup(), 409, "setup_unavailable");
	});

	it("lets exactly one of two simultaneous claims win", async () => {
		const [a, b] = await Promise.all([
			claimSetup({ email: "a@example.com" }),
			claimSetup({ email: "b@example.com" }),
		]);
		expect([a.status, b.status].sort()).toEqual([201, 409]);
		const loser = a.status === 409 ? a : b;
		await expectError(loser, 409, "setup_unavailable");
		const db = getDb(env);
		expect(await db.select().from(users)).toHaveLength(1);
		expect(await db.select().from(accounts)).toHaveLength(1);
		expect(await db.select().from(sessions)).toHaveLength(1);
		expect(setCookie(loser)).toBeNull();
	});
});

describe("sign-in", () => {
	beforeEach(owner);

	it("signs in with the right password, case-insensitively by email", async () => {
		const res = await signIn("Owner@Example.com", OWNER.password);
		expect(res.status).toBe(200);
		const token = setCookie(res);
		expect(token).toBeTruthy();
		expect((await whoami(token)).status).toBe(200);
		const session = (await (await send("/auth/get-session", { session: token })).json()) as {
			user: { email: string };
		};
		expect(session.user.email).toBe(OWNER.email);
	});

	it("gives the same answer for a wrong password and an unknown email", async () => {
		const wrong = await expectAuthError(
			await signIn(OWNER.email, "not the password"),
			401,
			"INVALID_EMAIL_OR_PASSWORD",
		);
		const unknown = await expectAuthError(
			await signIn("nobody@example.com", OWNER.password),
			401,
			"INVALID_EMAIL_OR_PASSWORD",
		);
		expect(unknown.message).toBe(wrong.message);
	});

	it("throttles by email, whatever the IP", async () => {
		const email = `throttle-${Date.now()}@example.com`;
		const statuses: number[] = [];
		for (let i = 0; i < 10; i++) statuses.push((await signIn(email, "wrong password")).status);
		expect(statuses.every((s) => s === 401)).toBe(true);
		const limited = await signIn(email.toUpperCase(), "wrong password");
		expect(limited.status).toBe(429);
		expect(limited.headers.get("x-retry-after")).toBe("60");
	});

	it("throttles by IP across emails", async () => {
		const ip = "203.0.113.77";
		let last = 0;
		for (let i = 0; i < 31; i++) {
			last = (await signIn(`ip-${i}-${Date.now()}@example.com`, "x", { "cf-connecting-ip": ip })).status;
		}
		expect(last).toBe(429);
	});

	it("refuses cross-site posts to every /auth write", async () => {
		const res = await signIn(OWNER.email, OWNER.password, { "sec-fetch-site": "cross-site" });
		await expectError(res, 403, "cross_site_request");
		for (const path of [
			"/auth/sign-in/email",
			"/auth/sign-out",
			"/auth/revoke-sessions",
			"/auth/change-password",
			"/auth/setup",
			"/auth/invites/abc/accept",
		]) {
			const blocked = await send(path, {
				method: "POST",
				body: {},
				headers: { origin: "https://evil.example" },
			});
			await expectError(blocked, 403, "cross_site_request");
		}
	});
});

describe("sessions", () => {
	let session: string;
	beforeEach(async () => {
		session = await owner();
	});

	it("expire after 30 days unused", async () => {
		const db = getDb(env);
		await db.update(sessions).set({ expiresAt: new Date(Date.now() - 1) });
		await expectError(await whoami(session), 401, "unauthenticated");
	});

	it("slide forward at most once a day", async () => {
		const db = getDb(env);
		const fresh = await whoami(session);
		expect(fresh.status).toBe(200);
		expect(setCookie(fresh)).toBeNull();

		// Last extended just over a day ago.
		const stale = Date.now() + SESSION_EXPIRES_IN * 1000 - SESSION_UPDATE_AGE * 1000 - 60_000;
		await db.update(sessions).set({ expiresAt: new Date(stale) });
		const before = Date.now();
		const refreshed = await whoami(session);
		expect(refreshed.status).toBe(200);
		expect(setCookie(refreshed)).toBeTruthy();
		const [row] = await db.select().from(sessions);
		expect(row?.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 30 * DAY_MS - 1000);

		const again = await whoami(session);
		expect(setCookie(again)).toBeNull();
	});

	it("end on sign out", async () => {
		const res = await send("/auth/sign-out", { method: "POST", session });
		expect(res.status).toBe(200);
		expect(setCookie(res)).toBe("");
		await expectError(await whoami(session), 401, "unauthenticated");
	});

	it("all end on sign out everywhere", async () => {
		const other = setCookie(await signIn(OWNER.email, OWNER.password));
		expect((await whoami(other)).status).toBe(200);
		const res = await send("/auth/revoke-sessions", { method: "POST", session, body: {} });
		expect(res.status).toBe(200);
		await expectError(await whoami(session), 401, "unauthenticated");
		await expectError(await whoami(other), 401, "unauthenticated");
		expect(await getDb(env).select().from(sessions)).toEqual([]);
	});

	it("other sessions end when the password changes", async () => {
		const other = setCookie(await signIn(OWNER.email, OWNER.password));
		const wrong = await send("/auth/change-password", {
			method: "POST",
			session,
			body: { currentPassword: "nope nope", newPassword: "a brand new passphrase" },
		});
		await expectAuthError(wrong, 400, "INVALID_PASSWORD");
		expect((await whoami(other)).status).toBe(200);

		// revokeOtherSessions isn't asked for: Kinema always applies it.
		const res = await send("/auth/change-password", {
			method: "POST",
			session,
			body: { currentPassword: OWNER.password, newPassword: "a brand new passphrase" },
		});
		expect(res.status).toBe(200);
		const renewed = setCookie(res);
		expect((await whoami(renewed)).status).toBe(200);
		await expectError(await whoami(other), 401, "unauthenticated");
		await expectAuthError(await signIn(OWNER.email, OWNER.password), 401, "INVALID_EMAIL_OR_PASSWORD");
		expect((await signIn(OWNER.email, "a brand new passphrase")).status).toBe(200);
	});

	it("stop working for a removed member, and removal deletes them", async () => {
		const { token } = await invite(session, { role: "member" });
		const joined = await accept(token, { email: "mo@example.com", name: "Mo", password: "member password" });
		const memberSession = setCookie(joined);
		const memberId = ((await joined.json()) as { user: { id: string } }).user.id;
		// Removed by hand first: the session is refused even before it is deleted.
		await getDb(env).update(users).set({ removedAt: Date.now() }).where(eq(users.id, memberId));
		await expectError(await whoami(memberSession), 403, "user_removed");
		await getDb(env).update(users).set({ removedAt: null }).where(eq(users.id, memberId));

		const removed = await send(`/api/team/members/${memberId}`, { method: "DELETE", session });
		expect(removed.status).toBe(200);
		expect(await getDb(env).select().from(sessions).where(eq(sessions.userId, memberId))).toEqual([]);
		await expectAuthError(
			await signIn("mo@example.com", "member password"),
			401,
			"INVALID_EMAIL_OR_PASSWORD",
		);
	});
});

describe("invites", () => {
	let admin: string;
	beforeEach(async () => {
		admin = await owner();
	});

	it("join with the invite's role, once", async () => {
		const created = await invite(admin, { role: "viewer" });
		expect(created.url).toMatch(/^https:\/\/kinema\.example\.com\/invite\/[0-9A-Za-z]{43}$/);
		expect(created.invite).toMatchObject({ email: null, role: "viewer", acceptedAt: null, revokedAt: null });
		expect(created.invite.expiresAt - created.invite.createdAt).toBe(7 * DAY_MS);
		// Only the hash is stored.
		const [row] = await getDb(env).select().from(invites);
		expect(row?.tokenHash).toBe(await hashSecret(created.token));

		const preview = await send(`/auth/invites/${created.token}`);
		expect(await preview.json()).toMatchObject({
			email: null,
			role: "viewer",
		} satisfies Partial<InvitePreview>);

		const res = await accept(created.token, {
			email: "Vi@Example.com",
			name: "Vi",
			password: "viewer password",
		});
		expect(res.status).toBe(201);
		const me = (await (await whoami(setCookie(res))).json()) as WhoAmIResponse;
		expect(me.user).toMatchObject({ email: "vi@example.com", name: "Vi", role: "viewer" });

		const again = await accept(created.token, {
			email: "x@example.com",
			name: "X",
			password: "another password",
		});
		const error = await expectError(again, 410, "invite_unavailable");
		expect(error.message).toBe("This invite has already been used.");
		const types = (await getDb(env).select({ type: events.type }).from(events)).map((e) => e.type);
		expect(types).toEqual(expect.arrayContaining(["member.joined", "member.invite.created"]));
	});

	it("lets only one of two simultaneous accepts in", async () => {
		const { token } = await invite(admin);
		const [a, b] = await Promise.all([
			accept(token, { email: "one@example.com", name: "One", password: "password one" }),
			accept(token, { email: "two@example.com", name: "Two", password: "password two" }),
		]);
		expect([a.status, b.status].sort()).toEqual([201, 410]);
		const members = await getDb(env).select().from(users);
		expect(members).toHaveLength(2); // the owner and the winner
	});

	it("refuse expired and revoked links", async () => {
		const expired = await invite(admin);
		await getDb(env)
			.update(invites)
			.set({ expiresAt: Date.now() - 1 })
			.where(eq(invites.id, expired.invite.id));
		const late = await accept(expired.token, {
			email: "late@example.com",
			name: "Late",
			password: "password late",
		});
		expect((await expectError(late, 410, "invite_unavailable")).message).toBe("This invite has expired.");

		const revoked = await invite(admin);
		const res = await send(`/api/team/invites/${revoked.invite.id}`, { method: "DELETE", session: admin });
		expect(((await res.json()) as { invite: Invite }).invite.revokedAt).not.toBeNull();
		const blocked = await accept(revoked.token, {
			email: "r@example.com",
			name: "R",
			password: "password rr",
		});
		expect((await expectError(blocked, 410, "invite_unavailable")).message).toBe("This invite was revoked.");
		await expectError(await send(`/auth/invites/${revoked.token}`), 410, "invite_unavailable");
		await expectError(await send("/auth/invites/not-a-real-token-at-all-0000"), 410, "invite_unavailable");
	});

	it("pinned to an email accept only that email", async () => {
		const pinned = await invite(admin, { email: "Pat@Example.com", role: "member" });
		expect(pinned.invite.email).toBe("pat@example.com");
		const other = await accept(pinned.token, {
			email: "eve@example.com",
			name: "Eve",
			password: "password eve",
		});
		await expectError(other, 403, "invite_email_mismatch");
		const res = await accept(pinned.token, { name: "Pat", password: "password pat" });
		expect(res.status).toBe(201);
		expect(((await res.json()) as { user: { email: string; role: string } }).user).toMatchObject({
			email: "pat@example.com",
			role: "member",
		});
	});

	it("can't make a second account for an existing email", async () => {
		const { token } = await invite(admin);
		const res = await accept(token, { email: OWNER.email, name: "Again", password: "password again" });
		await expectError(res, 409, "account_exists");
		// The invite is still usable by someone else.
		expect(
			(await accept(token, { email: "new@example.com", name: "N", password: "password new" })).status,
		).toBe(201);
	});

	it("let an Access-era user (no password) in only through an invite pinned to them", async () => {
		const db = getDb(env);
		await db
			.insert(users)
			.values({ id: "access-era", email: "al@example.com", name: "Al", role: "member", createdAt: 1 });
		const open = await invite(admin);
		await expectError(
			await accept(open.token, { email: "al@example.com", name: "Mallory", password: "takeover pw" }),
			409,
			"account_exists",
		);
		const pinned = await invite(admin, { email: "al@example.com", role: "member" });
		const res = await accept(pinned.token, { name: "Al", password: "al's password" });
		expect(res.status).toBe(201);
		expect(((await res.json()) as { user: { id: string } }).user.id).toBe("access-era");
		// Once they have a password, even a pinned invite can't reset it.
		const again = await invite(admin, { email: "al@example.com" });
		await expectError(
			await accept(again.token, { name: "Al", password: "other password" }),
			409,
			"account_exists",
		);
	});

	it("bring a removed member back under their old id, with the new password", async () => {
		const first = await invite(admin, { role: "member" });
		const joined = await accept(first.token, {
			email: "bo@example.com",
			name: "Bo",
			password: "old password",
		});
		const id = ((await joined.json()) as { user: { id: string } }).user.id;
		expect((await send(`/api/team/members/${id}`, { method: "DELETE", session: admin })).status).toBe(200);

		const second = await invite(admin, { role: "viewer" });
		const back = await accept(second.token, {
			email: "bo@example.com",
			name: "Bo",
			password: "new password",
		});
		expect(back.status).toBe(201);
		expect(((await back.json()) as { user: { id: string; role: string } }).user).toMatchObject({
			id,
			role: "viewer",
		});
		await expectAuthError(await signIn("bo@example.com", "old password"), 401, "INVALID_EMAIL_OR_PASSWORD");
		expect((await signIn("bo@example.com", "new password")).status).toBe(200);
	});

	it("are listed while pending, for admins only", async () => {
		const used = await invite(admin);
		const pending = await invite(admin, { email: "later@example.com" });
		const memberRes = await accept(used.token, {
			email: "m@example.com",
			name: "M",
			password: "member password",
		});
		const list = (await (await send("/api/team/invites", { session: admin })).json()) as ListResponse<Invite>;
		expect(list.data.map((i) => i.id)).toEqual([pending.invite.id]);
		expect(list.data[0]?.createdBy?.email).toBe(OWNER.email);

		const member = setCookie(memberRes);
		await expectError(await send("/api/team/invites", { session: member }), 403, "forbidden");
		await expectError(
			await send("/api/team/invites", { method: "POST", body: {}, session: member }),
			403,
			"forbidden",
		);
	});

	it("are refused in Access mode", async () => {
		const res = await call("/api/team/invites", {
			method: "POST",
			body: { role: "member" },
			envOverrides: { AUTH_MODE: "access" },
		});
		await expectError(res, 409, "builtin_auth_off");
	});
});

describe("API keys in builtin mode", () => {
	const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

	async function createKey(session: string, body: Record<string, unknown>) {
		const res = await send("/api/keys", { method: "POST", session, body: { name: "cli", ...body } });
		expect(res.status).toBe(201);
		return (await res.json()) as ApiKeySecretResponse;
	}

	it("are created from a session and work without one", async () => {
		const session = await owner();
		const { key, secret } = await createKey(session, { scopes: ["team:read"] });
		expect(secret).toMatch(/^knm_[A-Za-z]{64}$/);
		expect(key.hint).toBe(secret.slice(0, 12));
		const res = await send("/api/whoami", { headers: bearer(secret) });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			via: "api_key",
			key: { id: key.id, scopes: ["team:read"] },
			user: { email: OWNER.email },
		});
		const bad = await send("/api/whoami", { headers: bearer("knm_nope") });
		await expectError(bad, 401, "invalid_api_key");
	});

	it("refuse what their scopes don't allow", async () => {
		const session = await owner();
		const { secret } = await createKey(session, { preset: "read-only" });
		expect((await send("/api/folders", { headers: bearer(secret) })).status).toBe(200);
		const denied = await send("/api/folders", {
			method: "POST",
			body: { name: "Nope" },
			headers: bearer(secret),
		});
		await expectError(denied, 403, "insufficient_scope");
	});

	it("stop working when revoked or expired", async () => {
		const session = await owner();
		const revoked = await createKey(session, { scopes: ["team:read"] });
		expect((await send(`/api/keys/${revoked.key.id}`, { method: "DELETE", session })).status).toBe(200);
		await expectError(await send("/api/whoami", { headers: bearer(revoked.secret) }), 401, "api_key_revoked");

		const expired = await createKey(session, { scopes: ["team:read"] });
		await getDb(env)
			.update(apiKeys)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(apiKeys.id, expired.key.id));
		await expectError(await send("/api/whoami", { headers: bearer(expired.secret) }), 401, "api_key_expired");
		// Verifying never writes, so it stays expired (not deleted) until the plugin's sweep.
		await expectError(await send("/api/whoami", { headers: bearer(expired.secret) }), 401, "api_key_expired");
	});

	it("are rate limited per key", async () => {
		const session = await owner();
		const { secret } = await createKey(session, {
			scopes: ["team:read"],
			constraints: { rateLimitPerMinute: 2 },
		});
		expect((await send("/api/whoami", { headers: bearer(secret) })).status).toBe(200);
		expect((await send("/api/whoami", { headers: bearer(secret) })).status).toBe(200);
		const limited = await send("/api/whoami", { headers: bearer(secret) });
		expect(limited.headers.get("retry-after")).toBe("60");
		await expectError(limited, 429, "rate_limited");
	});

	it("are managed through /api only: Better Auth's api-key endpoints aren't exposed", async () => {
		const session = await owner();
		for (const path of ["/auth/api-key/create", "/auth/api-key/list", "/auth/api-key/verify"]) {
			const res = await send(path, { method: "POST", session, body: { name: "x" } });
			expect(res.status).toBe(404);
		}
	});
});

describe("API keys in Access mode", () => {
	const ACCESS: Partial<Env> = { AUTH_MODE: "access" };
	const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

	it("work with Better Auth running for keys only, and no sign-in endpoints", async () => {
		await setup();
		const res = await call("/api/keys", {
			method: "POST",
			body: { name: "agent", scopes: ["team:read"] },
			envOverrides: ACCESS,
		});
		expect(res.status).toBe(201);
		const { secret } = (await res.json()) as ApiKeySecretResponse;
		const me = await call("/api/whoami", {
			host: "kinema-api.test",
			headers: bearer(secret),
			envOverrides: ACCESS,
		});
		expect(me.status).toBe(200);
		expect(await me.json()).toMatchObject({ via: "api_key", effectiveScopes: ["team:read"] });

		const post = (path: string) => call(path, { method: "POST", body: {}, envOverrides: ACCESS });
		await expectError(await post("/auth/sign-in/email"), 409, "builtin_auth_off");
		await expectError(await post("/auth/get-session"), 409, "builtin_auth_off");
		expect((await post("/auth/api-key/create")).status).toBe(404);
	});
});

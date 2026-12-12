// API-key authentication (Better Auth's api-key plugin, Access mode here;
// builtin mode in builtin-auth.test.ts): every rejection path, keys carried
// over from before the plugin, IP allowlists, the rate limit, last-used
// tracking, whoami, and coexistence with Access.
import { createExecutionContext, type D1Migration, env, waitOnExecutionContext } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiKey, ApiKeySecretResponse, WhoAmIResponse } from "#shared/api.ts";
import { cidrWithin, ipAllowed, parseCidr, parseIp } from "../api/cidr.ts";
import { hashSecret, newSecret } from "../api/key-secret.ts";
import { scopesToPermissions } from "../api/key-store.ts";
import { app } from "../app.ts";
import { rateLimitDelta } from "../auth.ts";
import { getDb } from "../db/client.ts";
import { apiKeys } from "../db/schema/auth.ts";
import { users } from "../db/schema.ts";
import {
	ADMIN,
	call,
	createFolder,
	json,
	MEMBER,
	resetTables,
	setRole,
	setup,
	userId,
	VIEWER,
} from "./api-helpers.ts";

const API_HOST = "kinema-api.test";

/**
 * The API key table before Better Auth (migrations 0003-0013, dropped by 0016):
 * `knm_<id>_<secret>`, SHA-256(secret) in hex. Recreated in a test to prove the
 * copy (0014-0016) carries such keys over and their old tokens keep working.
 */
const legacyApiKeys = sqliteTable("api_keys", {
	id: text("id").primaryKey(),
	secretHash: text("secret_hash").notNull(),
	hint: text("hint").notNull(),
	name: text("name").notNull(),
	userId: text("user_id").notNull(),
	createdByKeyId: text("created_by_key_id"),
	scopes: text("scopes", { mode: "json" }).$type<string[]>().notNull(),
	folderIds: text("folder_ids", { mode: "json" }).$type<string[] | null>(),
	videoKinds: text("video_kinds", { mode: "json" }).$type<string[] | null>(),
	allowedIps: text("allowed_ips", { mode: "json" }).$type<string[] | null>(),
	rateLimitPerMinute: integer("rate_limit_per_minute"),
	createdAt: integer("created_at").notNull(),
	expiresAt: integer("expires_at"),
	lastUsedAt: integer("last_used_at"),
	lastUsedIp: text("last_used_ip"),
	revokedAt: integer("revoked_at"),
});
const CREATE_LEGACY_API_KEYS = `CREATE TABLE IF NOT EXISTS api_keys (
	id text PRIMARY KEY NOT NULL, secret_hash text NOT NULL, hint text NOT NULL, name text NOT NULL,
	user_id text NOT NULL, created_by_key_id text, scopes text NOT NULL, folder_ids text, video_kinds text,
	allowed_ips text, rate_limit_per_minute integer, created_at integer NOT NULL, expires_at integer,
	last_used_at integer, last_used_ip text, revoked_at integer
)`;

beforeEach(resetTables);

async function createKey(body: Record<string, unknown> = {}, as = ADMIN): Promise<ApiKeySecretResponse> {
	return json<ApiKeySecretResponse>(
		"/api/keys",
		{
			method: "POST",
			as,
			body: { name: "test", preset: "full", ...body },
		},
		201,
	);
}

type KeyCall = {
	method?: string;
	body?: unknown;
	headers?: Record<string, string>;
	envOverrides?: Partial<Env>;
};

function withKey(secret: string, path: string, options: KeyCall = {}) {
	return call(path, {
		...options,
		host: API_HOST,
		headers: { authorization: `Bearer ${secret}`, ...options.headers },
	});
}

/** D1 round trips, from the Server-Timing header (apps/worker/timing.ts). */
function trips(res: Response): number {
	const d1 = /d1;dur=[\d.]+;desc="\d+ queries, (\d+) trips?[,"]/.exec(res.headers.get("server-timing") ?? "");
	return d1 ? Number(d1[1]) : 0;
}

async function errorCode(res: Response): Promise<string> {
	return ((await res.json()) as { error: { code: string } }).error.code;
}

describe("CIDR matching", () => {
	it("parses IPv4 and IPv6, including compressed and IPv4-mapped forms", () => {
		expect(parseIp("10.1.2.3")?.family).toBe(4);
		expect(parseIp("2001:db8::1")?.family).toBe(6);
		expect(parseIp("::ffff:10.1.2.3")).toEqual(parseIp("10.1.2.3"));
		expect(parseIp("::")?.family).toBe(6);
		for (const bad of ["10.1.2", "10.1.2.256", "01.2.3.4", "1::2::3", "2001:db8::g", "fe80::1%eth0", ""]) {
			expect(parseIp(bad)).toBeNull();
		}
	});

	it("matches addresses against IPv4 and IPv6 ranges", () => {
		expect(ipAllowed("10.1.2.3", ["10.0.0.0/8"])).toBe(true);
		expect(ipAllowed("11.1.2.3", ["10.0.0.0/8"])).toBe(false);
		expect(ipAllowed("192.168.1.130", ["192.168.1.128/25"])).toBe(true);
		expect(ipAllowed("192.168.1.127", ["192.168.1.128/25"])).toBe(false);
		expect(ipAllowed("203.0.113.9", ["203.0.113.9"])).toBe(true);
		expect(ipAllowed("1.2.3.4", ["0.0.0.0/0"])).toBe(true);
		expect(ipAllowed("2001:db8:abcd::1", ["2001:db8::/32"])).toBe(true);
		expect(ipAllowed("2001:db9::1", ["2001:db8::/32"])).toBe(false);
		expect(ipAllowed("::ffff:10.0.0.1", ["10.0.0.0/8"])).toBe(true);
		expect(ipAllowed("10.0.0.1", ["::ffff:10.0.0.0/104"])).toBe(true);
		// Families never cross.
		expect(ipAllowed("10.0.0.1", ["::/0"])).toBe(false);
		expect(ipAllowed("2001:db8::1", ["0.0.0.0/0"])).toBe(false);
		// Garbage matches nothing.
		expect(ipAllowed("nope", ["0.0.0.0/0"])).toBe(false);
		expect(ipAllowed("10.0.0.1", ["10.0.0.0/33", "bad"])).toBe(false);
	});

	it("tells whether one range is inside another", () => {
		const range = (s: string) => {
			const cidr = parseCidr(s);
			if (!cidr) throw new Error(s);
			return cidr;
		};
		expect(cidrWithin(range("10.1.0.0/16"), range("10.0.0.0/8"))).toBe(true);
		expect(cidrWithin(range("10.0.0.0/8"), range("10.1.0.0/16"))).toBe(false);
		expect(cidrWithin(range("10.1.2.3"), range("10.1.2.0/24"))).toBe(true);
		expect(cidrWithin(range("2001:db8:1::/48"), range("2001:db8::/32"))).toBe(true);
		expect(cidrWithin(range("10.0.0.0/8"), range("::/0"))).toBe(false);
	});
});

describe("API key authentication", () => {
	it("authenticates a key as its owner on the API host, without Access", async () => {
		await setup();
		const { key, secret } = await createKey({ preset: undefined, scopes: ["team:read", "videos:read"] });
		expect(secret).toMatch(/^knm_[A-Za-z]{64}$/);
		expect(key.hint).toBe(secret.slice(0, 12));
		// Better Auth stores only the hash, the scopes as permissions and Kinema's limits as metadata.
		const stored = await getDb(env).select().from(apiKeys).where(eq(apiKeys.id, key.id)).get();
		expect(stored?.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(stored?.key).not.toContain(secret.slice(12));
		expect(stored?.prefix).toBe("knm_");
		expect(JSON.parse(stored?.permissions ?? "null")).toEqual({ team: ["read"], videos: ["read"] });
		expect(JSON.parse(stored?.metadata ?? "null")).toMatchObject({
			folderIds: null,
			rateLimitPerMinute: null,
		});

		const me = await withKey(secret, "/api/whoami");
		expect(me.status).toBe(200);
		expect(((await me.json()) as WhoAmIResponse).user.email).toBe(ADMIN);
	});

	it.each([
		["a non-knm token", "abc"],
		["a short secret", "knm_AAAAAAAAAAAAAAAA_short"],
		["an unknown key", `knm_${"A".repeat(64)}`],
		["an unknown old-format key", `knm_${"A".repeat(16)}_${"B".repeat(43)}`],
	])("rejects %s with 401 invalid_api_key", async (_label, token) => {
		await setup();
		const res = await withKey(token, "/api/whoami");
		expect(res.status).toBe(401);
		expect(await errorCode(res)).toBe("invalid_api_key");
	});

	it("rejects a secret one character off", async () => {
		await setup();
		const { secret } = await createKey();
		const last = secret.at(-1) === "a" ? "b" : "a";
		const res = await withKey(`${secret.slice(0, -1)}${last}`, "/api/whoami");
		expect(res.status).toBe(401);
		expect(await errorCode(res)).toBe("invalid_api_key");
	});

	it("rejects a revoked key with api_key_revoked and an expired one with api_key_expired", async () => {
		await setup();
		const revoked = await createKey();
		await json(`/api/keys/${revoked.key.id}`, { method: "DELETE" });
		const res = await withKey(revoked.secret, "/api/whoami");
		expect(res.status).toBe(401);
		expect(await errorCode(res)).toBe("api_key_revoked");

		const expired = await createKey();
		await getDb(env)
			.update(apiKeys)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(apiKeys.id, expired.key.id));
		const res2 = await withKey(expired.secret, "/api/whoami");
		expect(res2.status).toBe(401);
		expect(await errorCode(res2)).toBe("api_key_expired");
		// Verifying never writes: the key stays until the plugin's sweep deletes it.
		const again = await withKey(expired.secret, "/api/whoami");
		expect(await errorCode(again)).toBe("api_key_expired");
	});

	it("keeps keys made before Better Auth working (0014-0016 carry them over)", async () => {
		await setup();
		const project = await createFolder("Legacy");
		const db = getDb(env);
		await env.DB.prepare(CREATE_LEGACY_API_KEYS).run();
		const id = "LegacyKey0000001";
		const secret = newSecret();
		await db.insert(legacyApiKeys).values({
			id,
			secretHash: await hashSecret(secret),
			hint: `${secret.slice(0, 4)}...${secret.slice(-4)}`,
			name: "old agent",
			userId: await userId(MEMBER),
			scopes: ["team:read", "folders:read", "videos:write"],
			folderIds: [project.id],
			rateLimitPerMinute: 120,
			createdAt: Date.now() - 1000,
		});
		const revokedSecret = newSecret();
		await db.insert(legacyApiKeys).values({
			id: "LegacyKey0000002",
			secretHash: await hashSecret(revokedSecret),
			hint: "x",
			name: "old revoked",
			userId: await userId(MEMBER),
			scopes: ["team:read"],
			createdAt: Date.now() - 1000,
			revokedAt: Date.now() - 500,
		});
		await db.insert(legacyApiKeys).values({
			id: "LegacyKey0000003",
			secretHash: await hashSecret(newSecret()),
			hint: "x",
			name: "old expired",
			userId: await userId(MEMBER),
			scopes: ["team:read"],
			createdAt: Date.now() - 1000,
			expiresAt: Date.now() - 500,
		});
		// 0016's copy (the same as 0014's and 0015's), run on these rows, then its drop.
		const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
		const migration = TEST_MIGRATIONS.find((m) => m.name.startsWith("0016_"));
		const statements = migration?.queries.filter((q) =>
			/INSERT INTO `apikeys`|UPDATE `apikeys`|DROP TABLE/.test(q),
		);
		if (statements?.length !== 3) throw new Error("0016's copy, revoke and drop statements not found");
		for (const statement of statements) await env.DB.prepare(statement).run();

		const res = await withKey(`knm_${id}_${secret}`, "/api/whoami");
		expect(res.status).toBe(200);
		const me = (await res.json()) as WhoAmIResponse;
		expect(me).toMatchObject({
			via: "api_key",
			user: { email: MEMBER },
			key: { id, name: "old agent", hint: `${secret.slice(0, 4)}...${secret.slice(-4)}` },
			effectiveScopes: ["team:read", "folders:read", "videos:write"],
			constraints: { folderIds: [project.id], rateLimitPerMinute: 120 },
		});
		const stored = await db.select().from(apiKeys).where(eq(apiKeys.id, id)).get();
		expect(JSON.parse(stored?.permissions ?? "null")).toEqual(
			scopesToPermissions(["team:read", "folders:read", "videos:write"]),
		);
		// The whole old token is needed: its id part with the secret, and the knm_ prefix.
		expect((await withKey(`knm_${"Z".repeat(16)}_${secret}`, "/api/whoami")).status).toBe(401);
		expect((await withKey(secret, "/api/whoami")).status).toBe(401);
		const revoked = await withKey(`knm_LegacyKey0000002_${revokedSecret}`, "/api/whoami");
		expect(await errorCode(revoked)).toBe("api_key_revoked");
		expect(await db.select().from(apiKeys).where(eq(apiKeys.id, "LegacyKey0000003")).get()).toBeUndefined();
	});

	it("rejects a key whose user no longer exists", async () => {
		await setup();
		const { secret } = await createKey({ preset: "read-only" }, MEMBER);
		await getDb(env).delete(users).where(eq(users.email, MEMBER));
		const res = await withKey(secret, "/api/whoami");
		expect(res.status).toBe(401);
		expect(await errorCode(res)).toBe("invalid_api_key");
	});

	it("enforces allowedIps on CF-Connecting-IP", async () => {
		await setup();
		const { secret } = await createKey({
			constraints: { allowedIps: ["203.0.113.0/24", "2001:db8::/32"] },
		});
		const from = (ip?: string) =>
			withKey(secret, "/api/whoami", { headers: ip ? { "cf-connecting-ip": ip } : {} });
		expect((await from("203.0.113.7")).status).toBe(200);
		expect((await from("2001:db8::5")).status).toBe(200);
		const outside = await from("198.51.100.1");
		expect(outside.status).toBe(403);
		expect(await errorCode(outside)).toBe("ip_not_allowed");
		const unknown = await from();
		expect(unknown.status).toBe(403);
	});

	it("rejects an invalid allowedIps entry when creating a key", async () => {
		await setup();
		const res = await call("/api/keys", {
			method: "POST",
			body: { name: "x", preset: "full", constraints: { allowedIps: ["10.0.0.0/40"] } },
		});
		expect(res.status).toBe(400);
		expect(await errorCode(res)).toBe("invalid_body");
	});

	it("rate-limits a key with 429 rate_limited and Retry-After", async () => {
		await setup();
		const { secret } = await createKey({ constraints: { rateLimitPerMinute: 2 } });
		expect((await withKey(secret, "/api/whoami")).status).toBe(200);
		expect((await withKey(secret, "/api/whoami")).status).toBe(200);
		const limited = await withKey(secret, "/api/whoami");
		expect(limited.status).toBe(429);
		expect(limited.headers.get("retry-after")).toBe("60");
		expect(await errorCode(limited)).toBe("rate_limited");
	});

	it("spends a larger delta of the shared 600/min limiter for a lower per-key limit", async () => {
		expect(rateLimitDelta(null)).toBe(2); // default 300
		expect(rateLimitDelta(600)).toBe(1);
		expect(rateLimitDelta(7)).toBe(86);
		expect(rateLimitDelta(1)).toBe(600);

		await setup();
		const { key, secret } = await createKey({ constraints: { rateLimitPerMinute: 60 } });
		const limit = vi.fn(async () => ({ success: true }));
		const res = await withKey(secret, "/api/whoami", { envOverrides: { API_KEY_LIMITER: { limit } } });
		expect(res.status).toBe(200);
		expect(limit).toHaveBeenCalledWith({ key: key.id, delta: 10 });
	});

	it("records last use (the plugin's lastRequest) at most once a minute", async () => {
		await setup();
		const { key, secret } = await createKey();
		expect(key.lastUsedAt).toBeNull();
		const stored = () => getDb(env).select().from(apiKeys).where(eq(apiKeys.id, key.id)).get();
		const before = Date.now();
		expect((await withKey(secret, "/api/whoami")).status).toBe(200);
		const first = (await stored())?.lastRequest?.getTime();
		expect(first).toBeGreaterThanOrEqual(before);
		const [listed] = (await json<{ data: ApiKey[] }>("/api/keys")).data;
		expect(listed?.lastUsedAt).toBe(first);

		expect((await withKey(secret, "/api/whoami")).status).toBe(200);
		expect((await stored())?.lastRequest?.getTime()).toBe(first);

		await getDb(env)
			.update(apiKeys)
			.set({ lastRequest: new Date(Date.now() - 61_000) })
			.where(eq(apiKeys.id, key.id));
		expect((await withKey(secret, "/api/whoami")).status).toBe(200);
		expect((await stored())?.lastRequest?.getTime()).toBeGreaterThanOrEqual(before);
		// The plugin's own limiter and counters stay untouched.
		expect(await stored()).toMatchObject({ rateLimitEnabled: false, requestCount: 0 });
	});

	it("authenticates with one D1 read and never awaits a write", async () => {
		await setup();
		const { key, secret } = await createKey();
		// Holds every write to apikeys until released, and records each statement.
		const statements: string[] = [];
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const real = env.DB;
		const prepare = (query: string) => {
			statements.push(query);
			const stmt = real.prepare(query);
			if (!/^update "apikeys"/i.test(query)) return stmt;
			return {
				bind: (...values: unknown[]) => ({
					run: async () => {
						await gate;
						return stmt.bind(...values).run();
					},
				}),
			};
		};
		const DB = new Proxy(real, {
			get(target, prop) {
				if (prop === "prepare") return prepare;
				const value = Reflect.get(target, prop);
				return typeof value === "function"
					? (...args: unknown[]) => Reflect.apply(value as (...a: unknown[]) => unknown, target, args)
					: value;
			},
		});
		const whoami = async () => {
			const ctx = createExecutionContext();
			const res = await app.request(
				`https://${API_HOST}/api/whoami`,
				{ headers: { authorization: `Bearer ${secret}` } },
				{ ...env, DB },
				ctx,
			);
			return { res, ctx };
		};

		const first = await whoami();
		// The response is out while the lastRequest write still waits.
		expect(first.res.status).toBe(200);
		expect(statements.filter((q) => !/^select/i.test(q))).toEqual([
			expect.stringMatching(/^update "apikeys"/i),
		]);
		const stored = () => getDb(env).select().from(apiKeys).where(eq(apiKeys.id, key.id)).get();
		expect((await stored())?.lastRequest).toBeNull();
		release();
		await waitOnExecutionContext(first.ctx);
		expect((await stored())?.lastRequest).not.toBeNull();

		// Used again within the minute: one read, nothing else.
		statements.length = 0;
		const second = await whoami();
		await waitOnExecutionContext(second.ctx);
		expect(second.res.status).toBe(200);
		expect(statements).toHaveLength(1);
		expect(statements[0]).toMatch(/^select .* from "apikeys"/i);
		expect(trips(second.res)).toBe(1);
	});
});

describe("coexistence with Access", () => {
	it("prefers the bearer key over the dev bypass and Access headers", async () => {
		await setup();
		const { secret } = await createKey({ preset: "read-only" }, MEMBER);
		// Local host with DEV_ACCESS_EMAIL = ADMIN, plus a junk Access JWT: the key still wins.
		const res = await call("/api/whoami", {
			headers: { authorization: `Bearer ${secret}`, "cf-access-jwt-assertion": "x.y.z" },
		});
		expect(res.status).toBe(200);
		expect(((await res.json()) as WhoAmIResponse).user.email).toBe(MEMBER);
		// Without the header the dev bypass still works.
		expect((await json<WhoAmIResponse>("/api/whoami")).user.email).toBe(ADMIN);
	});

	it("lets cross-site bearer writes through the CSRF guard, but not cookie ones", async () => {
		await setup();
		const { secret } = await createKey();
		const crossSite = { "sec-fetch-site": "cross-site", origin: "https://evil.example" };
		const withBearer = await withKey(secret, "/api/folders", {
			method: "POST",
			body: { name: "From an agent" },
			headers: crossSite,
		});
		expect(withBearer.status).toBe(201);
		const withCookie = await call("/api/folders", {
			method: "POST",
			body: { name: "Forged" },
			headers: crossSite,
		});
		expect(withCookie.status).toBe(403);
	});
});

describe("whoami and effective scopes", () => {
	it("describes an Access user", async () => {
		await setup();
		const me = await json<WhoAmIResponse>("/api/whoami", { as: VIEWER });
		expect(me.via).toBe("access");
		expect(me.key).toBeNull();
		expect(me.constraints).toBeNull();
		expect(me.effectiveScopes).toEqual([
			"team:read",
			"folders:read",
			"videos:read",
			"media:read",
			"media:download",
			"comments:read",
			"comments:write",
			"comments:delete",
			"events:read",
			"selects:read",
			"collections:read",
			"views:write",
			"notifications:read",
			"notifications:write",
		]);
		const member = await json<WhoAmIResponse>("/api/whoami", { as: MEMBER });
		expect(member.effectiveScopes).not.toContain("members:write");
		expect(member.effectiveScopes).not.toContain("audit:read");
		expect(member.effectiveScopes).toContain("keys:manage");
	});

	it("describes a key, its constraints, and scopes ∩ role", async () => {
		await setup();
		const project = await createFolder("Scoped");
		const { key, secret } = await createKey(
			{ preset: undefined, scopes: ["team:read", "videos:read"], constraints: { folderIds: [project.id] } },
			MEMBER,
		);
		// A stored scope the owner's role doesn't allow stays inert.
		await getDb(env)
			.update(apiKeys)
			.set({
				permissions: JSON.stringify(scopesToPermissions(["team:read", "videos:read", "members:write"])),
			})
			.where(eq(apiKeys.id, key.id));
		const res = await withKey(secret, "/api/whoami");
		const me = (await res.json()) as WhoAmIResponse;
		expect(me.via).toBe("api_key");
		expect((me.key as ApiKey).id).toBe(key.id);
		expect(me.user.email).toBe(MEMBER);
		expect(me.effectiveScopes).toEqual(["team:read", "videos:read"]);
		expect(me.constraints?.folderIds).toEqual([project.id]);
	});

	it("shrinks a member's key when they're demoted to viewer, and restores it when promoted", async () => {
		await setup();
		const { secret } = await createKey({ preset: "editor" }, MEMBER);
		const create = () => withKey(secret, "/api/folders", { method: "POST", body: { name: "Agent folder" } });
		expect((await create()).status).toBe(201);

		await setRole(MEMBER, "viewer");
		const denied = await create();
		expect(denied.status).toBe(403);
		expect(await errorCode(denied)).toBe("insufficient_scope");
		const me = (await (await withKey(secret, "/api/whoami")).json()) as WhoAmIResponse;
		expect(me.effectiveScopes).not.toContain("folders:write");
		// Reads still work.
		expect((await withKey(secret, "/api/folders")).status).toBe(200);

		await setRole(MEMBER, "member");
		expect((await create()).status).toBe(201);
	});
});

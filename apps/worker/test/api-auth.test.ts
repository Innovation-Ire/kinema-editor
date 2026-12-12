import { env } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SCOPES, type WhoAmIResponse } from "#shared/api.ts";
import { getDb } from "../db/client.ts";
import { teams } from "../db/schema.ts";
import {
	ADMIN,
	call,
	json,
	MEMBER,
	resetTables,
	seedApiKey,
	seedFolder,
	setup,
	VIEWER,
} from "./api-helpers.ts";

beforeEach(resetTables);

const TEAM_DOMAIN = "kinema-auth-test.cloudflareaccess.com";
const AUD = "aud-kinema-test";
const ACCESS_ENV = { ACCESS_TEAM_DOMAIN: `https://${TEAM_DOMAIN}/`, ACCESS_AUD: AUD };
const PROD_HOST = "kinema.example.com";

let privateKey: CryptoKey;
let jwks: { keys: unknown[] };

beforeAll(async () => {
	const pair = await generateKeyPair("RS256", { extractable: true });
	privateKey = pair.privateKey;
	jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "test-key", alg: "RS256", use: "sig" }] };
});

afterEach(() => {
	vi.restoreAllMocks();
});

function stubJwksFetch() {
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url === `https://${TEAM_DOMAIN}/cdn-cgi/access/certs`) {
			return new Response(JSON.stringify(jwks), { headers: { "content-type": "application/json" } });
		}
		throw new Error(`unexpected fetch ${url}`);
	});
}

function withJwt(headers: Record<string, string>) {
	return call("/api/whoami", { host: PROD_HOST, headers, envOverrides: ACCESS_ENV });
}

function sign(claims: Record<string, unknown>, options: { aud?: string; iss?: string; exp?: string } = {}) {
	return new SignJWT(claims)
		.setProtectedHeader({ alg: "RS256", kid: "test-key" })
		.setIssuedAt()
		.setIssuer(options.iss ?? `https://${TEAM_DOMAIN}`)
		.setAudience(options.aud ?? AUD)
		.setExpirationTime(options.exp ?? "5m")
		.sign(privateKey);
}

describe("Access JWT", () => {
	it("rejects a request with no JWT on a non-local host", async () => {
		const res = await call("/api/whoami", { host: PROD_HOST, envOverrides: ACCESS_ENV });
		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({ error: { code: "unauthenticated" } });
	});

	it("accepts a valid JWT and uses its lowercased email", async () => {
		const fetchSpy = stubJwksFetch();
		const token = await sign({ email: "Jane.Doe@Example.com" });
		const ok = await withJwt({ "cf-access-jwt-assertion": token });
		expect(ok.status).toBe(200);
		const body = (await ok.json()) as WhoAmIResponse;
		expect(body.user.email).toBe("jane.doe@example.com");
		expect(body.user.name).toBe("Jane Doe");
		expect(fetchSpy).toHaveBeenCalled();
	});

	it("accepts the JWT from the CF_Authorization cookie", async () => {
		stubJwksFetch();
		const token = await sign({ email: "cookie@example.com" });
		const res = await withJwt({ cookie: `CF_Authorization=${token}` });
		expect(res.status).toBe(200);
		expect(((await res.json()) as WhoAmIResponse).user.email).toBe("cookie@example.com");
	});

	it.each([
		["wrong audience", { aud: "someone-else" }],
		["wrong issuer", { iss: "https://evil.cloudflareaccess.com" }],
		["expired", { exp: "-1m" }],
	])("rejects a JWT with the %s", async (_label, options) => {
		stubJwksFetch();
		const token = await sign({ email: "jane@example.com" }, options);
		const res = await withJwt({ "cf-access-jwt-assertion": token });
		expect(res.status).toBe(401);
	});

	it("rejects a JWT signed by another key", async () => {
		stubJwksFetch();
		const other = await generateKeyPair("RS256");
		const token = await new SignJWT({ email: "jane@example.com" })
			.setProtectedHeader({ alg: "RS256", kid: "test-key" })
			.setIssuer(`https://${TEAM_DOMAIN}`)
			.setAudience(AUD)
			.setExpirationTime("5m")
			.sign(other.privateKey);
		const res = await withJwt({ "cf-access-jwt-assertion": token });
		expect(res.status).toBe(401);
	});

	it("rejects service tokens with 403", async () => {
		stubJwksFetch();
		const token = await sign({ common_name: "ci.access" });
		const res = await withJwt({ "cf-access-jwt-assertion": token });
		expect(res.status).toBe(403);
	});

	it("fails closed when Access isn't configured", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const res = await call("/api/whoami", {
			host: PROD_HOST,
			headers: { "cf-access-jwt-assertion": "x.y.z" },
			envOverrides: { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" },
		});
		expect(res.status).toBe(500);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

describe("dev bypass", () => {
	it.each(["localhost", "127.0.0.1", "kinema.test"])("uses DEV_ACCESS_EMAIL on %s", async (host) => {
		const body = await json<WhoAmIResponse>("/api/whoami", { host });
		expect(body.user.email).toBe(ADMIN);
	});

	it("is off without DEV_ACCESS_EMAIL", async () => {
		const res = await call("/api/whoami", { as: "" });
		expect(res.status).toBe(401);
	});

	it("is off on other hosts even with DEV_ACCESS_EMAIL set", async () => {
		const res = await call("/api/whoami", { host: "kinema.workers.dev" });
		expect(res.status).toBe(401);
	});

	it("is off when a JWT is present", async () => {
		stubJwksFetch();
		const res = await call("/api/whoami", {
			headers: { "cf-access-jwt-assertion": "not-a-jwt" },
			envOverrides: ACCESS_ENV,
		});
		expect(res.status).toBe(401);
	});
});

describe("users and roles", () => {
	it("with ADMIN_EMAILS set, makes only listed emails admins", async () => {
		// The test env sets ADMIN_EMAILS=admin@example.com.
		const first = await json<WhoAmIResponse>("/api/whoami", { as: "first@example.com" });
		expect(first.user.role).toBe("member");
		expect(first.team).toEqual({ id: expect.any(String), name: "Kinema", slug: "kinema" });
		const second = await json<WhoAmIResponse>("/api/whoami", { as: "second@example.com" });
		expect(second.user.role).toBe("member");
		const listed = await json<WhoAmIResponse>("/api/whoami", { as: "admin@example.com" });
		expect(listed.user.role).toBe("admin");
		// Calling it again doesn't create a second team or user.
		const again = await json<WhoAmIResponse>("/api/whoami", { as: "second@example.com" });
		expect(again.team.id).toBe(first.team.id);
		expect(again.user.id).toBe(second.user.id);
		expect(await getDb(env).select().from(teams)).toHaveLength(1);
	});

	it("with ADMIN_EMAILS empty, makes the first user admin and everyone else a member", async () => {
		const envOverrides = { ADMIN_EMAILS: "" };
		const first = await json<WhoAmIResponse>("/api/whoami", { as: "first@example.com", envOverrides });
		expect(first.user.role).toBe("admin");
		const second = await json<WhoAmIResponse>("/api/whoami", { as: "second@example.com", envOverrides });
		expect(second.user.role).toBe("member");
	});

	it("refuses sign-in to a removed member", async () => {
		const { member } = await setup();
		await json(`/api/team/members/${member.id}`, { method: "DELETE" });
		const res = await call("/api/whoami", { as: MEMBER });
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ error: { code: "user_removed" } });
		// Through a JWT too, not just the dev bypass.
		stubJwksFetch();
		const token = await sign({ email: MEMBER });
		expect((await withJwt({ "cf-access-jwt-assertion": token })).status).toBe(403);
	});
});

describe("GET /whoami", () => {
	it("describes an Access user: every scope their role allows, no key, no constraints", async () => {
		const { team } = await setup();
		const admin = await json<WhoAmIResponse>("/api/whoami");
		expect(admin).toMatchObject({
			user: { email: ADMIN, role: "admin" },
			team: { id: team.id, name: team.name, slug: team.slug },
			via: "access",
			key: null,
			constraints: null,
		});
		expect(admin.effectiveScopes).toEqual([...SCOPES]);
		const viewer = await json<WhoAmIResponse>("/api/whoami", { as: VIEWER });
		expect(viewer.effectiveScopes).not.toContain("folders:write");
		expect(viewer.effectiveScopes).toContain("comments:write");
	});

	it("needs no scope: a key with only events:read sees itself, its constraints and the team", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "Mine");
		const { id, token } = await seedApiKey(VIEWER, {
			name: "agent",
			scopes: ["events:read", "folders:write"],
			folderIds: [folder],
			videoKinds: ["raw"],
		});
		const me = await json<WhoAmIResponse>("/api/whoami", {
			headers: { authorization: `Bearer ${token}` },
		});
		expect(me).toMatchObject({
			user: { email: VIEWER, role: "viewer" },
			team: { id: team.id },
			via: "api_key",
			key: { id, name: "agent", owner: { email: VIEWER }, scopes: ["folders:write", "events:read"] },
			constraints: { folderIds: [folder], videoKinds: ["raw"], allowedIps: null, rateLimitPerMinute: null },
		});
		// A viewer's key can't write folders, whatever it stores.
		expect(me.effectiveScopes).toEqual(["events:read"]);
	});
});

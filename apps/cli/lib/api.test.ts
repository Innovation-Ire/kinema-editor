import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { fakeServer } from "../test/fake-server.ts";
import {
	API_SERVER,
	ApiError,
	AuthError,
	accessAuth,
	bearerAuth,
	KinemaApi,
	listAll,
	noAuth,
	parseRetryAfter,
	queryString,
	serverAuthMode,
} from "./api.ts";
import { describeError, EXIT } from "./errors.ts";

const KEY = "knm_abc123_s3cret";

/** The error a call rejects with, described the way the CLI prints it. */
async function failure(promise: Promise<unknown>) {
	try {
		await promise;
	} catch (error) {
		return { error, described: describeError(error) };
	}
	throw new Error("expected the call to fail");
}

describe("API key auth", () => {
	const fake = fakeServer({ apiKey: KEY });
	const api = new KinemaApi(fake.origin, bearerAuth(KEY));
	afterAll(() => fake.server.stop(true));
	beforeEach(() => fake.reset());

	test("sends the key as a bearer token and nothing for Access", async () => {
		const { user, team } = await api.whoami();
		expect(user.email).toBe("ada@example.com");
		expect(team.slug).toBe("acme");
		const req = fake.requests[0];
		expect(req?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(req?.headers.get("cf-access-token")).toBeNull();
	});

	test("a wrong key gets the server's invalid_api_key, exit 3", async () => {
		const wrong = new KinemaApi(fake.origin, bearerAuth("knm_abc123_wrong"));
		const { error, described } = await failure(wrong.whoami());
		expect(error).toBeInstanceOf(ApiError);
		expect(described).toMatchObject({ code: "invalid_api_key", exitCode: EXIT.auth, status: 401 });
		expect(described.hint).toContain("kinema login --key");
	});

	test("every POST carries an Idempotency-Key, unchanged across a 429 retry", async () => {
		fake.respondOnce(
			"POST /api/comments",
			fake.apiError(429, "rate_limited", "slow down", { "retry-after": "0" }),
		);
		const { comment } = await api.createComment({ videoId: "v1", text: "hi", timestampSeconds: 1 });
		expect(comment.text).toBe("hi");
		const posts = fake.requests.filter((r) => r.method === "POST");
		expect(posts).toHaveLength(2);
		const key = posts[0]?.headers.get("idempotency-key");
		expect(key).toMatch(/^[0-9a-f-]{36}$/);
		expect(posts[1]?.headers.get("idempotency-key")).toBe(key as string);
		expect(
			fake.requests.filter((r) => r.method === "GET").every((r) => !r.headers.has("idempotency-key")),
		).toBe(true);
	});

	test("a keyed write survives a 5xx: the retry carries the same key", async () => {
		fake.respondOnce("POST /api/comments", fake.apiError(503, "unavailable", "busy"));
		const { comment } = await api.createComment({ videoId: "v1", text: "again", timestampSeconds: 2 });
		expect(comment.text).toBe("again");
		const posts = fake.requests.filter((r) => r.method === "POST");
		expect(posts).toHaveLength(2);
		expect(posts[1]?.headers.get("idempotency-key")).toBe(posts[0]?.headers.get("idempotency-key") as string);
	});

	test("If-Match is sent quoted; a 412 carries the current etag and exits 5", async () => {
		const { video } = await api.getVideo("v1");
		const ok = await api.updateVideo("v1", { title: "Renamed" }, { ifMatch: video.etag });
		expect(fake.requests.at(-1)?.headers.get("if-match")).toBe(`"${video.etag}"`);
		const { error, described } = await failure(
			api.updateVideo("v1", { title: "Again" }, { ifMatch: video.etag }),
		);
		expect((error as ApiError).details).toMatchObject({ etag: ok.video.etag });
		expect(described).toMatchObject({
			code: "precondition_failed",
			exitCode: EXIT.conflict,
			etag: ok.video.etag,
		});
		expect(described.hint).toContain("--if-match");
		expect(described.requestId).toBe("req_fake");
	});

	test("listAll follows nextCursor to the end", async () => {
		const pages: Record<string, { data: number[]; nextCursor: string | null }> = {
			"": { data: [1, 2], nextCursor: "a" },
			a: { data: [3], nextCursor: "b" },
			b: { data: [4], nextCursor: null },
		};
		const all = await listAll(
			async (cursor) => pages[cursor ?? ""] as { data: number[]; nextCursor: string | null },
		);
		expect(all).toEqual({ data: [1, 2, 3, 4], nextCursor: null });
	});

	test("query strings drop empty values", () => {
		expect(queryString({ a: "1", b: undefined, c: null, d: 0 })).toBe("?a=1&d=0");
		expect(queryString({})).toBe("");
	});
});

describe("error mapping", () => {
	const fake = fakeServer();
	const api = new KinemaApi(fake.origin, bearerAuth(KEY));
	afterAll(() => fake.server.stop(true));
	beforeEach(() => fake.reset());

	test("insufficient_scope names the scope and how to get it", async () => {
		fake.respondOnce(
			"POST /api/comments",
			fake.apiError(
				403,
				"insufficient_scope",
				"this key lacks a scope",
				{},
				{
					details: { missingScopes: ["comments:write"] },
				},
			),
		);
		const { described } = await failure(api.createComment({ videoId: "v1", text: "x", timestampSeconds: 0 }));
		expect(described).toMatchObject({
			code: "insufficient_scope",
			scope: "comments:write",
			exitCode: EXIT.auth,
		});
		expect(described.hint).toContain("--scopes comments:write");
		expect(described.hint).toContain("kinema whoami");
	});

	test("outside_key_constraints, ip_not_allowed, expired and revoked keys are auth errors with a next step", async () => {
		const cases = [
			["outside_key_constraints", 403, "kinema whoami shows the limits"],
			["ip_not_allowed", 403, "IP ranges"],
			["api_key_expired", 401, "expired"],
			["api_key_revoked", 401, "revoked"],
		] as const;
		for (const [code, status, hint] of cases) {
			fake.respondOnce("GET /api/videos/v1", fake.apiError(status, code));
			const { described } = await failure(api.getVideo("v1"));
			expect(described.code).toBe(code);
			expect(described.exitCode).toBe(EXIT.auth);
			expect(described.hint).toContain(hint);
		}
	});

	test("404 exits 4, 409 exits 5, 400 exits 2, a 500 on an unretried POST exits 1", async () => {
		expect((await failure(api.getVideo("missing"))).described.exitCode).toBe(EXIT.notFound);
		fake.respondOnce("PATCH /api/videos/v1", fake.apiError(409, "conflict", "already moving"));
		expect((await failure(api.updateVideo("v1", { title: "x" }))).described.exitCode).toBe(EXIT.conflict);
		fake.respondOnce("PATCH /api/videos/v1", fake.apiError(400, "bad_request", "no"));
		expect((await failure(api.updateVideo("v1", { title: "x" }))).described.exitCode).toBe(EXIT.usage);
		fake.respondOnce("POST /api/batch", fake.apiError(500, "internal", "boom"));
		const { described } = await failure(
			api.batch({ requests: [{ method: "GET", path: "/whoami" }], stopOnError: false }),
		);
		expect(described).toMatchObject({ code: "internal", exitCode: EXIT.error });
	});

	test("rate_limited: a short Retry-After is waited out", async () => {
		fake.respondOnce(
			"GET /api/videos/v1",
			fake.apiError(429, "rate_limited", "slow", { "retry-after": "1" }),
		);
		const started = performance.now();
		const res = await api.getVideo("v1");
		expect(res.video.id).toBe("v1");
		expect(performance.now() - started).toBeGreaterThanOrEqual(950);
		expect(fake.requests.filter((r) => r.path === "/api/videos/v1")).toHaveLength(2);
	});

	test("rate_limited: a long Retry-After is reported with the wait, not slept on", async () => {
		fake.respondOnce(
			"GET /api/videos/v1",
			fake.apiError(429, "rate_limited", "slow", { "retry-after": "120" }),
		);
		const { error, described } = await failure(api.getVideo("v1"));
		expect((error as ApiError).retryAfterSeconds).toBe(120);
		expect(described).toMatchObject({ code: "rate_limited", retryAfterSeconds: 120, exitCode: EXIT.error });
		expect(described.hint).toContain("wait 120 s");
		expect(fake.requests).toHaveLength(1);
	});

	test("Retry-After as seconds or an HTTP date", () => {
		expect(parseRetryAfter("7")).toBe(7);
		expect(parseRetryAfter("0.2")).toBe(1);
		expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6);
		expect(parseRetryAfter(null)).toBeUndefined();
		expect(parseRetryAfter("soon")).toBeUndefined();
	});

	test("a key sent to a host behind Cloudflare Access says to use the API host", async () => {
		fake.respondOnce(
			"GET /api/whoami",
			() => new Response(null, { status: 302, headers: { location: "https://x.cloudflareaccess.com" } }),
		);
		const { error, described } = await failure(api.whoami());
		expect(error).toBeInstanceOf(AuthError);
		expect(described).toMatchObject({ code: "access_required", exitCode: EXIT.auth });
		expect(described.hint).toContain(API_SERVER);
	});
});

describe("a server with Kinema's own sign-in (AUTH_MODE=builtin)", () => {
	const server = Bun.serve({
		port: 0,
		fetch(req) {
			const path = new URL(req.url).pathname;
			if (path === "/auth/config") {
				return Response.json({ mode: "builtin", setupRequired: false, setupTokenConfigured: false });
			}
			return Response.json(
				{
					error: {
						code: "unauthenticated",
						message: "Sign in to Kinema.",
						hint: "Sign in at /sign-in, or send an API key.",
						docs: "",
						details: { authMode: "builtin", signIn: "/sign-in" },
						requestId: "req_1",
					},
				},
				{ status: 401 },
			);
		},
	});
	const origin = `http://localhost:${server.port}`;
	afterAll(() => server.stop(true));

	test("reports builtin on /auth/config; an older or Access-fronted server reports nothing", async () => {
		expect(await serverAuthMode(origin)).toBe("builtin");
		const old = Bun.serve({ port: 0, fetch: () => new Response("no", { status: 404 }) });
		const redirect = Bun.serve({
			port: 0,
			fetch: () =>
				new Response(null, { status: 302, headers: { location: "https://x.cloudflareaccess.com" } }),
		});
		try {
			expect(await serverAuthMode(`http://localhost:${old.port}`)).toBeNull();
			expect(await serverAuthMode(`http://localhost:${redirect.port}`)).toBeNull();
		} finally {
			old.stop(true);
			redirect.stop(true);
		}
	});

	test("Access sign-in says to use an API key instead of running cloudflared", async () => {
		const auth = accessAuth(origin, { interactive: false });
		const { error, described } = await failure(auth.headers());
		expect(error).toBeInstanceOf(AuthError);
		expect(described).toMatchObject({ code: "api_key_required", exitCode: EXIT.auth });
		expect(described.hint).toContain("Settings → API keys");
		expect(described.hint).toContain("kinema login --key");
		expect(described.hint).not.toContain("Cloudflare");
	});

	test("its 401 points at API keys, not Cloudflare Access", async () => {
		const { described } = await failure(new KinemaApi(origin, noAuth).whoami());
		expect(described).toMatchObject({ code: "unauthenticated", exitCode: EXIT.auth, status: 401 });
		expect(described.hint).toContain("Settings → API keys");
		expect(described.hint).not.toContain("Cloudflare");
	});
});

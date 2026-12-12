// Authentication folded into the hot routes' first D1 batch
// (apps/worker/api/prefetch.ts). The route's reads go out with the auth reads,
// gated in SQL on the caller, and are used only when every auth check passed
// for an unconstrained caller. These tests read what D1 returned for that
// batch: a caller that fails any check (or has limits) must get no route rows
// back, today's error, and, when it has limits, today's scoped result.
import { env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { READ_SCOPES, type Scope } from "#shared/api.ts";
import { getDb } from "../db/client.ts";
import { apiKeys } from "../db/schema/auth.ts";
import { users, videoFiles } from "../db/schema.ts";
import {
	ADMIN,
	type CallOptions,
	call,
	json,
	MEMBER,
	resetTables,
	type SeedKey,
	seedApiKey,
	seedFolder,
	seedVideo,
	setup,
} from "./api-helpers.ts";

beforeEach(resetTables);

const SHA = "a".repeat(64);

/** env.DB, recording what every db.batch returned (per statement: its rows). */
function recordingDb() {
	const batches: unknown[][][] = [];
	const real = env.DB;
	const DB = new Proxy(real, {
		get(target, prop) {
			if (prop === "batch") {
				return async (statements: D1PreparedStatement[]) => {
					const results = await target.batch(statements);
					batches.push(results.map((r) => (r.results ?? []) as unknown[]));
					return results;
				};
			}
			const value = Reflect.get(target, prop);
			return typeof value === "function"
				? (...args: unknown[]) => Reflect.apply(value as (...a: unknown[]) => unknown, target, args)
				: value;
		},
	});
	return { DB, batches };
}

/**
 * The route data in a batch's rows after its first `authStatements`
 * statements: every value that isn't 0 or null (a gated count reads 0).
 */
function routeData(batch: unknown[][], authStatements: number): unknown[] {
	return batch
		.slice(authStatements)
		.flatMap((rows) => rows.flatMap((row) => Object.values(row as Record<string, unknown>)))
		.filter((value) => value !== 0 && value !== null);
}

function d1(res: Response): { queries: number; trips: number } {
	const match = /d1;dur=[\d.]+;desc="(\d+) quer(?:y|ies), (\d+) trips?[,"]/.exec(
		res.headers.get("server-timing") ?? "",
	);
	return match ? { queries: Number(match[1]), trips: Number(match[2]) } : { queries: 0, trips: 0 };
}

async function errorCode(res: Response): Promise<string> {
	return ((await res.json()) as { error: { code: string } }).error.code;
}

/** Two folders; a linked cut and raw clip with a note in Shoot, a clip in Other; the raw clip's source has SHA. */
async function world() {
	const { team } = await setup();
	const shoot = await seedFolder(team.id, "Shoot");
	const other = await seedFolder(team.id, "Other");
	const cut = await seedVideo(shoot, { kind: "cut", title: "Cut" });
	const raw = await seedVideo(shoot, { kind: "raw", title: "Raw" });
	const elsewhere = await seedVideo(other, { kind: "raw", title: "Elsewhere" });
	await getDb(env)
		.update(videoFiles)
		.set({ sha256: SHA, status: "ready" })
		.where(and(eq(videoFiles.videoId, raw), eq(videoFiles.role, "source")));
	expect((await call(`/api/videos/${cut}/links`, { method: "PUT", body: { videoIds: [raw] } })).status).toBe(
		200,
	);
	await json(
		"/api/comments",
		{ method: "POST", body: { videoId: cut, text: "Logo", timestampSeconds: 1 } },
		201,
	);
	return { team, shoot, other, cut, raw, elsewhere };
}

type World = Awaited<ReturnType<typeof world>>;

/** Every hot route, with the expansions that put the most reads in its first wave. */
function hotPaths(w: World): [string, string][] {
	return [
		["team.get", "/api/team"],
		["folders.list", "/api/folders?parent=root&expand=path,counts"],
		["videos.list", "/api/videos?expand=folder"],
		["videos.get", `/api/videos/${w.cut}?expand=folder,versions,variants,links,comments`],
		["files.lookup", `/api/files?sha256=${SHA}`],
	];
}

async function key(options: SeedKey = {}): Promise<string> {
	return (await seedApiKey(MEMBER, { scopes: READ_SCOPES, ...options })).token;
}

/** A bearer-key request on the API host, recording D1 batches. */
async function asKey(path: string, token: string, options: CallOptions & { ip?: string } = {}) {
	const recorder = recordingDb();
	const res = await call(path, {
		...options,
		host: "kinema-api.test",
		headers: { authorization: `Bearer ${token}`, ...(options.ip ? { "cf-connecting-ip": options.ip } : {}) },
		envOverrides: { DB: recorder.DB },
	});
	return { res, batches: recorder.batches };
}

/** A dev-identity (Access path) request, recording D1 batches. */
async function asIdentity(path: string, as = ADMIN) {
	const recorder = recordingDb();
	const res = await call(path, { as, envOverrides: { DB: recorder.DB } });
	return { res, batches: recorder.batches };
}

/** The key's first request writes lastRequest in the background; later ones within the minute don't. */
async function warm(token: string, ip?: string) {
	expect((await asKey("/api/whoami", token, { ip })).res.status).toBe(200);
}

describe("an unconstrained caller", () => {
	it("gets each hot route in one D1 round trip, as a key or an Access identity", async () => {
		const w = await world();
		const token = await key();
		await warm(token);
		for (const [op, path] of hotPaths(w)) {
			const viaKey = await asKey(path, token);
			expect(viaKey.res.status, op).toBe(200);
			expect(d1(viaKey.res), op).toEqual({ queries: 1, trips: 1 });
			const viaAccess = await asIdentity(path);
			expect(viaAccess.res.status, op).toBe(200);
			expect(d1(viaAccess.res), op).toEqual({ queries: 1, trips: 1 });
		}
	});

	it("gets exactly what the two-trip path returns", async () => {
		const w = await world();
		const open = await key();
		// An IP allowlist doesn't limit what a key reads, but it isn't folded: today's path.
		const listed = await key({ allowedIps: ["203.0.113.0/24"] });
		await warm(open);
		await warm(listed, "203.0.113.9");
		for (const [op, path] of hotPaths(w)) {
			const folded = await asKey(path, open);
			const plain = await asKey(path, listed, { ip: "203.0.113.9" });
			expect(d1(folded.res).trips, op).toBe(1);
			expect(d1(plain.res).trips, op).toBe(2);
			expect(await folded.res.json(), op).toEqual(await plain.res.json());
		}
	});

	it("folds the documented maximum of 100 ids (one bound JSON parameter)", async () => {
		const w = await world();
		const token = await key();
		await warm(token);
		const ids = [w.cut, ...Array.from({ length: 99 }, (_, i) => `v_missing_${i}`)].join(",");
		const { res } = await asKey(`/api/videos?ids=${ids}`, token);
		expect(res.status).toBe(200);
		expect(d1(res).trips).toBe(1);
		expect(((await res.json()) as { data: { id: string }[] }).data.map((v) => v.id)).toEqual([w.cut]);
	});

	it("falls back when the folded batch fails", async () => {
		const w = await world();
		const token = await key();
		await warm(token);
		// The first db.batch (the folded one) fails, as a statement past D1's limits would.
		let failed = false;
		const DB = new Proxy(env.DB, {
			get(target, prop) {
				if (prop === "batch" && !failed) {
					return async () => {
						failed = true;
						throw new Error("D1_ERROR: too many SQL variables");
					};
				}
				const value = Reflect.get(target, prop);
				return typeof value === "function"
					? (...args: unknown[]) => Reflect.apply(value as (...a: unknown[]) => unknown, target, args)
					: value;
			},
		});
		const res = await call(`/api/videos/${w.cut}`, {
			host: "kinema-api.test",
			headers: { authorization: `Bearer ${token}` },
			envOverrides: { DB },
		});
		expect(failed).toBe(true);
		expect(res.status).toBe(200);
		expect(((await res.json()) as { video: { id: string } }).video.id).toBe(w.cut);
	});

	it("still answers an invalid query after authentication: 401 without a valid key, 400 with one", async () => {
		await world();
		const token = await key();
		const forged = `knm_${"Q".repeat(64)}`;
		expect(await errorCode((await asKey("/api/videos?sort=bogus", forged)).res)).toBe("invalid_api_key");
		const res = (await asKey("/api/videos?sort=bogus", token)).res;
		expect(res.status).toBe(400);
		expect(await errorCode(res)).toBe("invalid_query");
	});
});

describe("a key that fails a check reads no route data", () => {
	async function expectRejected(
		w: World,
		token: string,
		status: number,
		code: string,
		options: { ip?: string } = {},
	) {
		for (const [op, path] of hotPaths(w)) {
			const { res, batches } = await asKey(path, token, options);
			expect(res.status, op).toBe(status);
			expect(await errorCode(res), op).toBe(code);
			// One batch: the key read with the route's gated reads, and nothing after it.
			expect(batches, op).toHaveLength(1);
			const [batch = []] = batches;
			expect(batch.length, op).toBeGreaterThan(1);
			expect(routeData(batch, 1), op).toEqual([]);
		}
	}

	it("a forged key", async () => {
		const w = await world();
		const token = await key();
		const last = token.at(-1) === "a" ? "b" : "a";
		await expectRejected(w, `${token.slice(0, -1)}${last}`, 401, "invalid_api_key");
	});

	it("a revoked key", async () => {
		const w = await world();
		const token = await key();
		await getDb(env).update(apiKeys).set({ enabled: false });
		await expectRejected(w, token, 401, "api_key_revoked");
	});

	it("an expired key", async () => {
		const w = await world();
		const token = await key();
		await getDb(env)
			.update(apiKeys)
			.set({ expiresAt: new Date(Date.now() - 1000) });
		await expectRejected(w, token, 401, "api_key_expired");
	});

	it("a removed user's key", async () => {
		const w = await world();
		const token = await key();
		await getDb(env).update(users).set({ removedAt: Date.now() }).where(eq(users.email, MEMBER));
		await expectRejected(w, token, 403, "user_removed");
	});

	it("a deleted user's key", async () => {
		const w = await world();
		const token = await key();
		await getDb(env).delete(users).where(eq(users.email, MEMBER));
		await expectRejected(w, token, 401, "invalid_api_key");
	});

	it("a key used from an IP outside its allowlist", async () => {
		const w = await world();
		const token = await key({ allowedIps: ["203.0.113.0/24"] });
		await expectRejected(w, token, 403, "ip_not_allowed", { ip: "198.51.100.7" });
	});

	it("a key without the route's scope", async () => {
		const w = await world();
		await expectRejected(w, await key({ scopes: ["events:read"] }), 403, "insufficient_scope");
	});

	it("a key without comments:read asking for expand=comments", async () => {
		const w = await world();
		const scopes = READ_SCOPES.filter((s) => s !== "comments:read") as Scope[];
		const token = await key({ scopes });
		const { res, batches } = await asKey(`/api/videos/${w.cut}?expand=comments`, token);
		expect(res.status).toBe(403);
		expect(await errorCode(res)).toBe("insufficient_scope");
		expect(routeData(batches[0] ?? [], 1)).toEqual([]);
		// Without that expansion the same key is folded.
		const plain = await asKey(`/api/videos/${w.cut}`, token);
		expect(plain.res.status).toBe(200);
		expect(d1(plain.res).trips).toBe(1);
	});
});

describe("a key with limits falls back and sees only its scope", () => {
	/** The first batch read nothing for the route; the answer came from today's path after it. */
	function expectFellBack(batches: unknown[][][], label: string) {
		expect(routeData(batches[0] ?? [], 1), label).toEqual([]);
		expect(batches.length, label).toBeGreaterThan(1);
	}

	it("a folder-limited key", async () => {
		const w = await world();
		const token = await key({ folderIds: [w.shoot] });
		await warm(token);

		const team = await asKey("/api/team", token);
		expectFellBack(team.batches, "team.get");
		expect(await team.res.json()).toMatchObject({ team: { counts: { folders: 1, videos: 2 } } });

		const folders = await asKey("/api/folders?parent=root&expand=path,counts", token);
		expectFellBack(folders.batches, "folders.list");
		const folderList = (await folders.res.json()) as { data: { id: string }[] };
		expect(folderList.data.map((f) => f.id)).toEqual([w.shoot]);

		const videos = await asKey("/api/videos?expand=folder", token);
		expectFellBack(videos.batches, "videos.list");
		const videoList = (await videos.res.json()) as { data: { id: string }[] };
		expect(videoList.data.map((v) => v.id).sort()).toEqual([w.cut, w.raw].sort());

		const inside = await asKey(`/api/videos/${w.cut}?expand=links,comments`, token);
		expectFellBack(inside.batches, "videos.get");
		expect(inside.res.status).toBe(200);
		const outside = await asKey(`/api/videos/${w.elsewhere}`, token);
		expect(outside.res.status).toBe(404);
		expect(routeData(outside.batches[0] ?? [], 1)).toEqual([]);

		const files = await asKey(`/api/files?sha256=${SHA}`, token);
		expectFellBack(files.batches, "files.lookup");
		expect(((await files.res.json()) as { data: { videoId: string }[] }).data.map((f) => f.videoId)).toEqual([
			w.raw,
		]);
	});

	it("a kind-limited key", async () => {
		const w = await world();
		const token = await key({ videoKinds: ["cut"] });
		await warm(token);
		const videos = await asKey("/api/videos", token);
		expectFellBack(videos.batches, "videos.list");
		expect(((await videos.res.json()) as { data: { id: string }[] }).data.map((v) => v.id)).toEqual([w.cut]);
		const raw = await asKey(`/api/videos/${w.raw}`, token);
		expect(raw.res.status).toBe(404);
		const files = await asKey(`/api/files?sha256=${SHA}`, token);
		expectFellBack(files.batches, "files.lookup");
		expect(((await files.res.json()) as { data: unknown[] }).data).toEqual([]);
	});
});

describe("the Access path", () => {
	it("reads no route data for a removed user", async () => {
		const w = await world();
		await getDb(env).update(users).set({ removedAt: Date.now() }).where(eq(users.email, MEMBER));
		for (const [op, path] of hotPaths(w)) {
			const { res, batches } = await asIdentity(path, MEMBER);
			expect(res.status, op).toBe(403);
			expect(await errorCode(res), op).toBe("user_removed");
			expect(batches, op).toHaveLength(1);
			// Two auth statements: the users row and the team.
			expect(routeData(batches[0] ?? [], 2), op).toEqual([]);
		}
	});

	it("plans again for a user signing in for the first time", async () => {
		const w = await world();
		const { res, batches } = await asIdentity("/api/videos", "new.person@example.com");
		expect(res.status).toBe(200);
		expect(routeData(batches[0] ?? [], 2)).toEqual([]);
		const listed = (await res.json()) as { data: { id: string }[] };
		expect(listed.data.map((v) => v.id).sort()).toEqual([w.cut, w.raw, w.elsewhere].sort());
	});
});

// /mcp: a tools/call whose first /api call is a hot GET sends that call with
// the caller's key, so /mcp's key read rides in the route's first batch.
describe("/mcp tool calls on a hot route", () => {
	type McpOptions = { path?: string; ip?: string; envOverrides?: Partial<Env> };

	/** One JSON-RPC request to /mcp with a key, recording D1 batches. */
	async function mcp(
		token: string,
		method: string,
		params: Record<string, unknown>,
		options: McpOptions = {},
	) {
		const recorder = recordingDb();
		const res = await call(options.path ?? "/mcp", {
			method: "POST",
			host: "kinema-api.test",
			as: "",
			headers: {
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": "2025-06-18",
				authorization: `Bearer ${token}`,
				...(options.ip ? { "cf-connecting-ip": options.ip } : {}),
			},
			body: { jsonrpc: "2.0", id: 1, method, params },
			envOverrides: { DB: recorder.DB, ...options.envOverrides },
		});
		return { res, batches: recorder.batches };
	}

	type ToolResult = { isError?: boolean; content: { type: string; text?: string }[] };

	async function toolResult(res: Response): Promise<ToolResult> {
		expect(res.status).toBe(200);
		const body = (await res.json()) as { result?: ToolResult; error?: unknown };
		expect(body.error).toBeUndefined();
		return body.result as ToolResult;
	}

	const data = (result: ToolResult) =>
		JSON.parse(result.content[0]?.text ?? "null") as Record<string, unknown>;

	type ToolCall = { label: string; name: string; arguments: Record<string, unknown>; path?: string };

	/** Every hot route through `api`, plus a per-operation tool and the composite that starts with one hot GET. */
	function hotCalls(w: World): ToolCall[] {
		return [
			{ label: "api team.get", name: "api", arguments: { op: "team.get" } },
			{
				label: "api folders.list",
				name: "api",
				arguments: { op: "folders.list", args: { parent: "root", expand: "path,counts" } },
			},
			{ label: "api videos.list", name: "api", arguments: { op: "videos.list", args: { expand: "folder" } } },
			{
				label: "api videos.get",
				name: "api",
				arguments: {
					op: "videos.get",
					args: { videoId: w.cut, expand: "folder,versions,variants,links,comments" },
				},
			},
			{ label: "api files.lookup", name: "api", arguments: { op: "files.lookup", args: { sha256: SHA } } },
			{
				label: "videos_get (ops)",
				name: "videos_get",
				arguments: { videoId: w.cut },
				path: "/mcp?tools=ops",
			},
			{ label: "wait_for_video_ready", name: "wait_for_video_ready", arguments: { videoId: w.cut } },
		];
	}

	const callTool = (token: string, tool: ToolCall, options: McpOptions = {}) =>
		mcp(token, "tools/call", { name: tool.name, arguments: tool.arguments }, { path: tool.path, ...options });

	it("answers each in one D1 round trip, and requests without a tool call stay at one", async () => {
		const w = await world();
		const token = await key();
		await warm(token);
		for (const tool of hotCalls(w)) {
			const { res } = await callTool(token, tool);
			expect(d1(res), tool.label).toEqual({ queries: 1, trips: 1 });
			expect((await toolResult(res)).isError, tool.label).toBeUndefined();
		}
		const plain: [string, Record<string, unknown>][] = [
			[
				"initialize",
				{ protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
			],
			["tools/list", {}],
			["resources/list", {}],
		];
		for (const [method, params] of plain) {
			const { res } = await mcp(token, method, params);
			expect(res.status, method).toBe(200);
			expect(d1(res), method).toEqual({ queries: 1, trips: 1 });
		}
	});

	it("returns exactly what the unfolded path returns", async () => {
		const w = await world();
		const open = await key();
		// An IP allowlist doesn't limit what a key reads, but it isn't folded: today's path.
		const listed = await key({ allowedIps: ["203.0.113.0/24"] });
		await warm(open);
		await warm(listed, "203.0.113.9");
		for (const tool of hotCalls(w)) {
			const folded = await callTool(open, tool);
			const plain = await callTool(listed, tool, { ip: "203.0.113.9" });
			expect(d1(folded.res).trips, tool.label).toBe(1);
			expect(d1(plain.res).trips, tool.label).toBe(2);
			expect(await toolResult(folded.res), tool.label).toEqual(await toolResult(plain.res));
		}
	});

	it("falls back when the folded batch fails", async () => {
		const w = await world();
		const token = await key();
		await warm(token);
		let failed = false;
		const DB = new Proxy(env.DB, {
			get(target, prop) {
				if (prop === "batch" && !failed) {
					return async () => {
						failed = true;
						throw new Error("D1_ERROR: too many SQL variables");
					};
				}
				const value = Reflect.get(target, prop);
				return typeof value === "function"
					? (...args: unknown[]) => Reflect.apply(value as (...a: unknown[]) => unknown, target, args)
					: value;
			},
		});
		const { res } = await mcp(
			token,
			"tools/call",
			{ name: "api", arguments: { op: "videos.get", args: { videoId: w.cut } } },
			{ envOverrides: { DB } },
		);
		expect(failed).toBe(true);
		expect((data(await toolResult(res)).video as { id: string }).id).toBe(w.cut);
	});

	/** /mcp's HTTP error, without the per-request id. */
	async function refusal(res: Response) {
		const body = (await res.json()) as { error: Record<string, unknown> };
		const { requestId, ...error } = body.error;
		expect(requestId).toBeTruthy();
		return {
			status: res.status,
			wwwAuthenticate: res.headers.get("www-authenticate"),
			retryAfter: res.headers.get("retry-after"),
			error,
		};
	}

	/**
	 * Every hot tool call is refused exactly as tools/list (which reads the key
	 * alone, as every /mcp request did before) is, after one batch that read no
	 * route rows (a rate-limited key passed the gate: like /api, its rows are
	 * read and dropped).
	 */
	async function expectRefused(
		w: World,
		token: string,
		status: number,
		code: string,
		options: McpOptions & { gateHeld?: boolean } = {},
	) {
		const today = await refusal((await mcp(token, "tools/list", {}, options)).res);
		expect(today.status).toBe(status);
		expect(today.error.code).toBe(code);
		for (const tool of hotCalls(w)) {
			const { res, batches } = await callTool(token, tool, options);
			expect(await refusal(res), tool.label).toEqual(today);
			expect(batches, tool.label).toHaveLength(1);
			const [batch = []] = batches;
			expect(batch.length, tool.label).toBeGreaterThan(1);
			if (!options.gateHeld) expect(routeData(batch, 1), tool.label).toEqual([]);
		}
	}

	it("a forged key reads no route data and gets today's error", async () => {
		const w = await world();
		const token = await key();
		const last = token.at(-1) === "a" ? "b" : "a";
		await expectRefused(w, `${token.slice(0, -1)}${last}`, 401, "invalid_api_key");
	});

	it("a revoked key reads no route data and gets today's error", async () => {
		const w = await world();
		const token = await key();
		await getDb(env).update(apiKeys).set({ enabled: false });
		await expectRefused(w, token, 401, "api_key_revoked");
	});

	it("an expired key reads no route data and gets today's error", async () => {
		const w = await world();
		const token = await key();
		await getDb(env)
			.update(apiKeys)
			.set({ expiresAt: new Date(Date.now() - 1000) });
		await expectRefused(w, token, 401, "api_key_expired");
	});

	it("a removed user's key reads no route data and gets today's error", async () => {
		const w = await world();
		const token = await key();
		await getDb(env).update(users).set({ removedAt: Date.now() }).where(eq(users.email, MEMBER));
		await expectRefused(w, token, 403, "user_removed");
	});

	it("a deleted user's key reads no route data and gets today's error", async () => {
		const w = await world();
		const token = await key();
		await getDb(env).delete(users).where(eq(users.email, MEMBER));
		await expectRefused(w, token, 401, "invalid_api_key");
	});

	it("a key used from outside its IP allowlist reads no route data and gets today's error", async () => {
		const w = await world();
		const token = await key({ allowedIps: ["203.0.113.0/24"] });
		await expectRefused(w, token, 403, "ip_not_allowed", { ip: "198.51.100.7" });
	});

	it("a rate-limited key gets today's 429", async () => {
		const w = await world();
		const token = await key();
		const limit = async () => ({ success: false });
		await expectRefused(w, token, 429, "rate_limited", {
			envOverrides: { API_KEY_LIMITER: { limit } },
			gateHeld: true,
		});
	});

	it("a key without the route's scope reads no route data and gets today's tool error", async () => {
		const w = await world();
		const token = await key({ scopes: ["events:read"] });
		const { res, batches } = await mcp(token, "tools/call", {
			name: "api",
			arguments: { op: "videos.get", args: { videoId: w.cut } },
		});
		expect(routeData(batches[0] ?? [], 1)).toEqual([]);
		const result = await toolResult(res);
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain('Unknown or not allowed operation "videos.get"');
	});

	/** The first batch read nothing for the route; the answer came from today's path after it. */
	function expectFellBack(res: Response, batches: unknown[][][], label: string) {
		expect(routeData(batches[0] ?? [], 1), label).toEqual([]);
		expect(batches.length, label).toBeGreaterThan(1);
		expect(d1(res).trips, label).toBeGreaterThan(1);
	}

	const apiCall = (token: string, op: string, args: Record<string, unknown> = {}) =>
		mcp(token, "tools/call", { name: "api", arguments: { op, args } });

	it("a folder-limited key falls back and sees only its folders", async () => {
		const w = await world();
		const token = await key({ folderIds: [w.shoot] });
		await warm(token);

		const team = await apiCall(token, "team.get");
		expectFellBack(team.res, team.batches, "team.get");
		expect(data(await toolResult(team.res))).toMatchObject({ team: { counts: { folders: 1, videos: 2 } } });

		const folders = await apiCall(token, "folders.list", { parent: "root", expand: "path,counts" });
		expectFellBack(folders.res, folders.batches, "folders.list");
		const folderList = data(await toolResult(folders.res)) as { data: { id: string }[] };
		expect(folderList.data.map((f) => f.id)).toEqual([w.shoot]);

		const videos = await apiCall(token, "videos.list", { expand: "folder" });
		expectFellBack(videos.res, videos.batches, "videos.list");
		const videoList = data(await toolResult(videos.res)) as { data: { id: string }[] };
		expect(videoList.data.map((v) => v.id).sort()).toEqual([w.cut, w.raw].sort());

		const inside = await apiCall(token, "videos.get", { videoId: w.cut, expand: "links,comments" });
		expectFellBack(inside.res, inside.batches, "videos.get");
		expect((data(await toolResult(inside.res)).video as { id: string }).id).toBe(w.cut);

		const outside = await apiCall(token, "videos.get", { videoId: w.elsewhere });
		expect(routeData(outside.batches[0] ?? [], 1)).toEqual([]);
		const missing = await toolResult(outside.res);
		expect(missing.isError).toBe(true);
		expect(missing.content[0]?.text).toMatch(/^404 not_found:/);

		const files = await apiCall(token, "files.lookup", { sha256: SHA });
		expectFellBack(files.res, files.batches, "files.lookup");
		const found = data(await toolResult(files.res)) as { data: { videoId: string }[] };
		expect(found.data.map((f) => f.videoId)).toEqual([w.raw]);
	});

	it("a kind-limited key falls back and sees only its kind", async () => {
		const w = await world();
		const token = await key({ videoKinds: ["cut"] });
		await warm(token);
		const videos = await apiCall(token, "videos.list");
		expectFellBack(videos.res, videos.batches, "videos.list");
		const list = data(await toolResult(videos.res)) as { data: { id: string }[] };
		expect(list.data.map((v) => v.id)).toEqual([w.cut]);
		const raw = await apiCall(token, "videos.get", { videoId: w.raw });
		expect(routeData(raw.batches[0] ?? [], 1)).toEqual([]);
		expect((await toolResult(raw.res)).content[0]?.text).toMatch(/^404 not_found:/);
	});
});

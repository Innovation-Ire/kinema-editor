// Review fixes: CSRF, JSON-only bodies, atomic folder moves/deletes and video
// creates, empty ids, dev bypass gating and /api/whoami writes.
//
// Races are made deterministic by handing the request a D1 binding that runs
// a competing write (through the real binding) right before a chosen
// statement or batch executes.
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WhoAmIResponse } from "#shared/api.ts";
import type { Folder, ListResponse, VersionGroup } from "#shared/contract.ts";
import { getDb } from "../db/client.ts";
import { comments, projects, videoFiles, videos } from "../db/schema.ts";
import { call, createFolder, createVersion, createVideo, json, resetTables, setup } from "./api-helpers.ts";

beforeEach(resetTables);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

type Hook = {
	/** Run before the first prepared statement whose SQL matches executes. */
	beforeStatement?: { match: RegExp; run: () => Promise<void> };
	/** Run before the first `batch()` executes. */
	beforeBatch?: () => Promise<void>;
	/** Sees every SQL string the request prepares. */
	onPrepare?: (query: string) => void;
};

function bindAll<T extends object>(target: T, prop: string | symbol): unknown {
	const value = Reflect.get(target, prop, target);
	return typeof value === "function" && prop !== "constructor" ? value.bind(target) : value;
}

function hookedDb(hook: Hook): D1Database {
	let statementFired = false;
	let batchFired = false;
	const wrapStatement = (stmt: D1PreparedStatement): D1PreparedStatement =>
		new Proxy(stmt, {
			get(target, prop) {
				if (prop === "bind") return (...args: unknown[]) => wrapStatement(target.bind(...args));
				if (prop === "all" || prop === "run" || prop === "raw" || prop === "first") {
					return async (...args: unknown[]) => {
						if (!statementFired && hook.beforeStatement) {
							statementFired = true;
							await hook.beforeStatement.run();
						}
						return (target[prop] as (...a: unknown[]) => unknown).apply(target, args);
					};
				}
				return bindAll(target, prop);
			},
		});
	return new Proxy(env.DB, {
		get(target, prop) {
			if (prop === "prepare") {
				return (query: string) => {
					hook.onPrepare?.(query);
					const stmt = target.prepare(query);
					return hook.beforeStatement?.match.test(query) ? wrapStatement(stmt) : stmt;
				};
			}
			if (prop === "batch") {
				return async (statements: D1PreparedStatement[]) => {
					if (!batchFired && hook.beforeBatch) {
						batchFired = true;
						await hook.beforeBatch();
					}
					return target.batch(statements);
				};
			}
			return bindAll(target, prop);
		},
	});
}

describe("CSRF", () => {
	async function createAs(headers: Record<string, string>) {
		await setup();
		const res = await call("/api/folders", { method: "POST", body: { name: "Forged" }, headers });
		const rows = await getDb(env).select().from(projects);
		return { res, created: rows.length };
	}

	it.each([
		["Sec-Fetch-Site cross-site", { "sec-fetch-site": "cross-site" }],
		["Sec-Fetch-Site same-site", { "sec-fetch-site": "same-site", origin: "https://localhost" }],
		["Sec-Fetch-Site none", { "sec-fetch-site": "none" }],
		["a foreign Origin without Sec-Fetch-Site", { origin: "https://evil.example" }],
		["Origin null", { origin: "null" }],
	])("rejects a POST with %s", async (_label, headers) => {
		const { res, created } = await createAs(headers);
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ error: { code: "cross_site_request" } });
		expect(created).toBe(0);
	});

	it("rejects cross-site DELETE, PATCH and batches too", async () => {
		await setup();
		const p = await createFolder("P");
		const headers = { "sec-fetch-site": "cross-site" };
		expect((await call(`/api/folders/${p.id}`, { method: "DELETE", headers })).status).toBe(403);
		expect(
			(await call(`/api/folders/${p.id}`, { method: "PATCH", body: { name: "x" }, headers })).status,
		).toBe(403);
		const batch = await call("/api/batch", {
			method: "POST",
			headers,
			body: { requests: [{ method: "DELETE", path: `/folders/${p.id}` }] },
		});
		expect(batch.status).toBe(403);
		expect(await getDb(env).select().from(projects)).toHaveLength(1);
	});

	it("allows a same-origin POST", async () => {
		const { res, created } = await createAs({ "sec-fetch-site": "same-origin", origin: "https://localhost" });
		expect(res.status).toBe(201);
		expect(created).toBe(1);
	});

	it("allows a matching Origin without Sec-Fetch-Site", async () => {
		const { res } = await createAs({ origin: "https://localhost" });
		expect(res.status).toBe(201);
	});

	it("allows a POST with neither header (CLI, curl)", async () => {
		const { res, created } = await createAs({});
		expect(res.status).toBe(201);
		expect(created).toBe(1);
	});

	it("leaves cross-site GETs alone", async () => {
		const res = await call("/api/whoami", { headers: { "sec-fetch-site": "cross-site" } });
		expect(res.status).toBe(200);
	});

	it("rejects a body that isn't sent as application/json", async () => {
		await setup();
		const res = await call("/api/folders", {
			method: "POST",
			body: { name: "Plain" },
			headers: { "content-type": "text/plain" },
		});
		expect(res.status).toBe(415);
		expect(await res.json()).toMatchObject({ error: { code: "unsupported_media_type" } });
		const ok = await call("/api/folders", {
			method: "POST",
			body: { name: "Json" },
			headers: { "content-type": "application/json; charset=utf-8" },
		});
		expect(ok.status).toBe(201);
	});
});

describe("folder move race", () => {
	it("rejects a move that a concurrent move turned into a cycle", async () => {
		await setup();
		const a = await createFolder("A");
		const b = await createFolder("B");
		// Between the friendly pre-check and the UPDATE, B moves under A.
		const DB = hookedDb({
			beforeStatement: {
				match: /^update "projects"/i,
				run: async () => {
					await getDb(env).update(projects).set({ parentId: a.id }).where(eq(projects.id, b.id));
				},
			},
		});
		const res = await call(`/api/folders/${a.id}`, {
			method: "PATCH",
			body: { parentId: b.id },
			envOverrides: { DB },
		});
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ error: { code: "cycle" } });
		const after = await getDb(env).select().from(projects).where(eq(projects.id, a.id)).get();
		expect(after?.parentId).toBeNull();
	});

	it("rejects a move whose new parent was deleted in between", async () => {
		await setup();
		const a = await createFolder("A");
		const b = await createFolder("B");
		const DB = hookedDb({
			beforeStatement: {
				match: /^update "projects"/i,
				run: async () => {
					await getDb(env).delete(projects).where(eq(projects.id, b.id));
				},
			},
		});
		const res = await call(`/api/folders/${a.id}`, {
			method: "PATCH",
			body: { parentId: b.id },
			envOverrides: { DB },
		});
		expect(res.status).toBe(400);
		const after = await getDb(env).select().from(projects).where(eq(projects.id, a.id)).get();
		expect(after?.parentId).toBeNull();
	});
});

describe("folder delete race", () => {
	it("also deletes folders, videos, files and comments added to the subtree after the read", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
		const { team, admin } = await setup();
		const root = await createFolder("Root");
		const child = await createFolder("Child", root.id);
		const keep = await createFolder("Keep");
		const kept = await createVideo(keep.id, { title: "Kept" });
		const lateProjectId = crypto.randomUUID();
		const lateVideoId = crypto.randomUUID();
		const DB = hookedDb({
			beforeBatch: async () => {
				const db = getDb(env);
				const now = Date.now();
				await db.batch([
					db.insert(projects).values({
						id: lateProjectId,
						teamId: team.id,
						parentId: child.id,
						name: "Late",
						createdAt: now,
						updatedAt: now,
					}),
					db.insert(videos).values({
						id: lateVideoId,
						projectId: lateProjectId,
						kind: "cut",
						title: "Late",
						status: "uploading",
						resolutionTier: "1080p",
						versionStackId: lateVideoId,
						versionNumber: 1,
						uploadedById: admin.id,
						createdAt: now,
						updatedAt: now,
					}),
					db
						.insert(videoFiles)
						.values({ videoId: lateVideoId, role: "source", status: "missing", updatedAt: now }),
					db.insert(comments).values({
						id: crypto.randomUUID(),
						videoId: lateVideoId,
						authorId: admin.id,
						text: "late",
						timestampSeconds: 0,
						createdAt: now,
						updatedAt: now,
					}),
				]);
			},
		});
		const res = await call(`/api/folders/${root.id}`, { method: "DELETE", envOverrides: { DB } });
		expect(res.status).toBe(200);

		const db = getDb(env);
		expect((await db.select().from(projects)).map((p) => p.id)).toEqual([keep.id]);
		expect((await db.select().from(videos)).map((v) => v.id)).toEqual([kept.id]);
		expect((await db.select().from(videoFiles)).every((f) => f.videoId === kept.id)).toBe(true);
		expect(await db.select().from(comments)).toEqual([]);
	});
});

describe("video create races", () => {
	it("404s when the folder is deleted before the insert, leaving no rows", async () => {
		await setup();
		const p = await createFolder("P");
		const DB = hookedDb({
			beforeBatch: async () => {
				await getDb(env).delete(projects).where(eq(projects.id, p.id));
			},
		});
		const res = await call("/api/videos", {
			method: "POST",
			body: { folderId: p.id, kind: "cut", title: "Orphan" },
			envOverrides: { DB },
		});
		expect(res.status).toBe(404);
		const db = getDb(env);
		expect(await db.select().from(videos)).toEqual([]);
		expect(await db.select().from(videoFiles)).toEqual([]);
	});

	it("gives concurrent new versions distinct numbers and one head", async () => {
		await setup();
		const p = await createFolder("P");
		const v1 = await createVideo(p.id, { title: "Edit" });
		let competing: string | undefined;
		// Both requests read the stack before either inserts: the competing
		// version is created in full between this request's read and its batch.
		const DB = hookedDb({
			beforeBatch: async () => {
				competing = (await createVersion(v1.id, { title: "Edit v2a" })).id;
			},
		});
		const { video } = await json<{ video: { id: string; versionNumber: number } }>(
			`/api/videos/${v1.id}/versions`,
			{ method: "POST", body: { title: "Edit v2b" }, envOverrides: { DB } },
			201,
		);
		const { data } = await json<ListResponse<VersionGroup>>(`/api/videos/${v1.id}/versions`);
		expect(data.flatMap((g) => g.variants.map((v) => [v.id, v.versionNumber, v.isHead]))).toEqual([
			[v1.id, 1, false],
			[competing, 2, false],
			[video.id, 3, true],
		]);
	});
});

describe("empty ids", () => {
	it("rejects an empty parentId, folderId or comment parentId with 400", async () => {
		await setup();
		const p = await createFolder("P");
		const v = await createVideo(p.id, { title: "Cut" });
		const cases: [string, string, unknown][] = [
			["POST", "/api/folders", { name: "x", parentId: "" }],
			["PATCH", `/api/folders/${p.id}`, { parentId: "" }],
			["POST", "/api/comments", { videoId: v.id, text: "x", timestampSeconds: 0, parentId: "" }],
			["POST", "/api/comments", { videoId: "", text: "x", timestampSeconds: 0 }],
			["POST", "/api/videos", { folderId: "", kind: "cut", title: "x" }],
			["PATCH", `/api/videos/${v.id}`, { folderId: "" }],
		];
		for (const [method, path, body] of cases) {
			const res = await call(path, { method, body });
			expect(res.status, `${method} ${path} ${JSON.stringify(body)}`).toBe(400);
			expect(await res.json()).toMatchObject({ error: { code: "invalid_body" } });
		}
		const unchanged = await json<{ folder: Folder }>(`/api/folders/${p.id}`);
		expect(unchanged.folder.parentId).toBeNull();
	});
});

describe("dev bypass build gate", () => {
	it("is off when the build isn't a dev build, even on localhost", async () => {
		vi.stubEnv("DEV", false);
		const res = await call("/api/whoami");
		expect(res.status).toBe(401);
		vi.unstubAllEnvs();
		expect((await call("/api/whoami")).status).toBe(200);
	});
});

describe("/api/whoami", () => {
	it("doesn't write to D1 once the user and team exist", async () => {
		await json<WhoAmIResponse>("/api/whoami");
		const writes: string[] = [];
		const DB = hookedDb({
			onPrepare: (query) => {
				if (/^\s*(insert|update|delete)/i.test(query)) writes.push(query);
			},
		});
		const me = await json<WhoAmIResponse>("/api/whoami", { envOverrides: { DB } });
		expect(me.team.id).toBeTruthy();
		expect(writes).toEqual([]);
	});
});

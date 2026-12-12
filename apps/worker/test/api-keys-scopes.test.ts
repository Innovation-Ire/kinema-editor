// API-key scopes and constraints: every operation needs exactly its scope,
// and folder/kind constraints hold for direct access (404, like a missing id),
// writes that name resources outside (403 outside_key_constraints), moves
// across the boundary, links and team-wide writes. Filtering of lists,
// search, expansions, trees, events and batches is in api-constraints.test.ts.
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { type ApiKeySecretResponse, SCOPES } from "#shared/api.ts";
import type { Comment, Folder, Video } from "#shared/contract.ts";
import { OPERATIONS, type Operation } from "#shared/operations.ts";
import { matchOperation } from "../api/enforce.ts";
import { scopesToPermissions } from "../api/key-store.ts";
import { getDb } from "../db/client.ts";
import { apiKeys } from "../db/schema/auth.ts";
import { events } from "../db/schema.ts";
import {
	ADMIN,
	call,
	createFolder,
	createVideo,
	json,
	MEMBER,
	resetTables,
	setup,
	userId,
} from "./api-helpers.ts";

const API_HOST = "kinema-api.test";

beforeEach(resetTables);

async function createKey(body: Record<string, unknown> = {}, as = ADMIN): Promise<ApiKeySecretResponse> {
	return json<ApiKeySecretResponse>(
		"/api/keys",
		{ method: "POST", as, body: { name: "test", preset: "full", ...body } },
		201,
	);
}

type KeyCall = { method?: string; body?: unknown; headers?: Record<string, string> };

function withKey(secret: string, path: string, options: KeyCall = {}) {
	return call(path, {
		...options,
		host: API_HOST,
		headers: { authorization: `Bearer ${secret}`, ...options.headers },
	});
}

async function errorCode(res: Response): Promise<string> {
	return ((await res.json()) as { error: { code: string } }).error.code;
}

const ops = OPERATIONS as readonly Operation[];

describe("operation matching", () => {
	it("matches paths with parameters, literals first", () => {
		expect(matchOperation("GET", "/api/events/stream")?.op.id).toBe("events.stream");
		expect(matchOperation("GET", "/api/events")?.op.id).toBe("events.list");
		expect(matchOperation("HEAD", "/api/team")?.op.id).toBe("team.get");
		expect(matchOperation("POST", "/api/videos/bulk-update")?.op.id).toBe("videos.bulk_update");
		expect(matchOperation("POST", "/api/uploads/u%201/parts")).toMatchObject({
			op: { id: "uploads.sign_parts" },
			params: { uploadId: "u 1" },
		});
		expect(matchOperation("GET", "/api/rooms/team")?.op.id).toBe("rooms.team");
		expect(matchOperation("GET", "/api/whoami/")).toBeNull();
		expect(matchOperation("PUT", "/api/whoami")).toBeNull();
		expect(matchOperation("GET", "/whoami")).toBeNull();
	});

	it("refuses API keys on routes that aren't registered", async () => {
		await setup();
		const { secret } = await createKey();
		const res = await withKey(secret, "/api/not-a-route");
		expect(res.status).toBe(403);
		expect(await errorCode(res)).toBe("insufficient_scope");
	});
});

describe("scope matrix", () => {
	function requestFor(op: Operation): { path: string; method: string; body?: unknown } {
		const path = `/api${op.path}`.replace(":role", "source").replace(/:[A-Za-z]+/g, "missing-id");
		if (op.method === "GET" || op.method === "DELETE") return { path, method: op.method };
		return { path, method: op.method, body: op.id === "comments.update" ? { text: "x" } : {} };
	}

	it("lets any key call whoami and batch, even with no matching scope", async () => {
		await setup();
		const { secret } = await createKey({ preset: undefined, scopes: ["comments:read"] });
		const res = await withKey(secret, "/api/whoami");
		expect(res.status).toBe(200);
		expect(((await res.json()) as { effectiveScopes: string[] }).effectiveScopes).toEqual(["comments:read"]);
		const batch = await withKey(secret, "/api/batch", {
			method: "POST",
			body: { requests: [{ method: "GET", path: "/whoami" }] },
		});
		expect(batch.status).toBe(200);
	});

	it.each(
		ops.filter((op) => op.scope !== null).map((op) => [op.id, op] as const),
	)("%s needs exactly its scope", async (_id, op) => {
		await setup();
		const all = await createKey({ preset: undefined, scopes: [...SCOPES] });
		const without = await createKey({ preset: undefined, scopes: SCOPES.filter((s) => s !== op.scope) });
		const request = requestFor(op);

		const denied = await withKey(without.secret, request.path, request);
		expect(denied.status).toBe(403);
		const body = (await denied.json()) as { error: { code: string; message: string } };
		expect(body.error.code).toBe("insufficient_scope");
		expect(body.error.message).toContain(op.scope);

		const allowed = await withKey(all.secret, request.path, request);
		await allowed.body?.cancel();
		expect(allowed.status).not.toBe(403);
	});

	it("needs comments:resolve to resolve and comments:write to edit", async () => {
		await setup();
		const folder = await createFolder("P");
		const video = await createVideo(folder.id);
		const { comment } = await json<{ comment: Comment }>(
			"/api/comments",
			{ method: "POST", body: { videoId: video.id, text: "hi", timestampSeconds: 1 } },
			201,
		);
		const writer = await createKey({ preset: undefined, scopes: ["comments:write"] });
		const resolver = await createKey({ preset: undefined, scopes: ["comments:resolve"] });
		const patch = (secret: string, body: unknown) =>
			withKey(secret, `/api/comments/${comment.id}`, { method: "PATCH", body });

		const resolveAsWriter = await patch(writer.secret, { resolved: true });
		expect(resolveAsWriter.status).toBe(403);
		expect((await resolveAsWriter.json()) as unknown).toMatchObject({
			error: { code: "insufficient_scope", message: expect.stringContaining("comments:resolve") },
		});
		expect((await patch(resolver.secret, { resolved: true })).status).toBe(200);
		expect((await patch(resolver.secret, { text: "edited" })).status).toBe(403);
		expect((await patch(writer.secret, { text: "edited" })).status).toBe(200);
		expect((await patch(writer.secret, { text: "again", resolved: false })).status).toBe(403);

		const types = (await getDb(env).select().from(events))
			.map((e) => e.type)
			.filter((t) => t.startsWith("comment."))
			.sort();
		expect(types).toEqual(["comment.created", "comment.resolved", "comment.updated"]);
	});

	it("treats a stored scope above the user's role as missing", async () => {
		await setup();
		const { key, secret } = await createKey({ preset: "read-only" }, MEMBER);
		await getDb(env)
			.update(apiKeys)
			.set({ permissions: JSON.stringify(scopesToPermissions(["team:read", "members:write"])) })
			.where(eq(apiKeys.id, key.id));
		const res = await withKey(secret, `/api/team/members/${await userId(ADMIN)}`, {
			method: "PATCH",
			body: { role: "admin" },
		});
		expect(res.status).toBe(403);
		expect((await res.json()) as unknown).toMatchObject({
			error: { code: "insufficient_scope", message: expect.stringContaining("current role") },
		});
	});
});

describe("folder constraints", () => {
	async function world() {
		await setup();
		const a = await createFolder("Alpha");
		const a1 = await createFolder("Alpha child", a.id);
		const b = await createFolder("Beta");
		const b1 = await createFolder("Beta child", b.id);
		const cutA = await createVideo(a.id, { kind: "cut", title: "Clip cut A" });
		const rawA = await createVideo(a1.id, { kind: "raw", title: "Clip raw A" });
		const cutB = await createVideo(b.id, { kind: "cut", title: "Clip cut B" });
		const rawB = await createVideo(b.id, { kind: "raw", title: "Clip raw B" });
		const { secret, key } = await createKey({ constraints: { folderIds: [a.id] } });
		return { a, a1, b, b1, cutA, rawA, cutB, rawB, secret, key };
	}

	it("allows the folder subtree and hides everything else as 404", async () => {
		const w = await world();
		expect((await withKey(w.secret, `/api/folders/${w.a.id}`)).status).toBe(200);
		expect((await withKey(w.secret, `/api/folders/${w.a1.id}`)).status).toBe(200);
		expect((await withKey(w.secret, `/api/videos/${w.rawA.id}`)).status).toBe(200);
		const { comment } = await json<{ comment: Comment }>(
			"/api/comments",
			{ method: "POST", body: { videoId: w.cutB.id, text: "outside", timestampSeconds: 0 } },
			201,
		);
		for (const path of [
			`/api/folders/${w.b.id}`,
			`/api/folders/${w.b.id}/tree`,
			`/api/videos/${w.cutB.id}`,
			`/api/videos/${w.cutB.id}/files`,
			`/api/videos/${w.cutB.id}/versions`,
			`/api/comments/${comment.id}`,
		]) {
			const res = await withKey(w.secret, path);
			expect(res.status, path).toBe(404);
			expect(await errorCode(res)).toBe("not_found");
		}
		// Same answer as an id that doesn't exist.
		const missing = await withKey(w.secret, "/api/videos/does-not-exist");
		expect(missing.status).toBe(404);

		expect((await withKey(w.secret, `/api/comments/${comment.id}`, { method: "DELETE" })).status).toBe(404);
		expect((await withKey(w.secret, `/api/videos/${w.cutB.id}`, { method: "DELETE" })).status).toBe(404);
		expect((await withKey(w.secret, `/api/folders/${w.b.id}`, { method: "DELETE" })).status).toBe(404);
	});

	it("creates folders, videos and comments only inside its folders", async () => {
		const w = await world();
		const createFolderAt = (parentId: string | null) =>
			withKey(w.secret, "/api/folders", { method: "POST", body: { name: "New", parentId } });
		const top = await createFolderAt(null);
		expect(top.status).toBe(403);
		expect(await errorCode(top)).toBe("outside_key_constraints");
		expect((await createFolderAt(w.b.id)).status).toBe(403);
		expect((await createFolderAt("missing")).status).toBe(403);
		expect((await createFolderAt(w.a1.id)).status).toBe(201);
		const types = (await getDb(env).select().from(events)).map((e) => e.type);
		expect(types.filter((t) => t === "folder.created").length).toBeGreaterThan(0);

		const newVideo = (folderId: string) =>
			withKey(w.secret, "/api/videos", { method: "POST", body: { folderId, kind: "cut", title: "New" } });
		expect((await newVideo(w.b.id)).status).toBe(403);
		expect((await newVideo(w.a1.id)).status).toBe(201);

		const comment = (videoId: string) =>
			withKey(w.secret, "/api/comments", {
				method: "POST",
				body: { videoId, text: "note", timestampSeconds: 1 },
			});
		const outside = await comment(w.cutB.id);
		expect(outside.status).toBe(403);
		expect(await errorCode(outside)).toBe("outside_key_constraints");
		expect((await comment(w.cutA.id)).status).toBe(201);
	});

	it("needs both ends of a move inside its folders", async () => {
		const w = await world();
		const moveVideo = (id: string, folderId: string) =>
			withKey(w.secret, `/api/videos/${id}`, { method: "PATCH", body: { folderId } });
		const out = await moveVideo(w.cutA.id, w.b.id);
		expect(out.status).toBe(403);
		expect(await errorCode(out)).toBe("outside_key_constraints");
		expect((await moveVideo(w.cutB.id, w.a.id)).status).toBe(404);
		expect((await moveVideo(w.cutA.id, w.a1.id)).status).toBe(200);

		const moveFolder = (id: string, parentId: string | null) =>
			withKey(w.secret, `/api/folders/${id}`, { method: "PATCH", body: { parentId } });
		expect((await moveFolder(w.a1.id, w.b.id)).status).toBe(403);
		expect((await moveFolder(w.a1.id, null)).status).toBe(403);
		expect((await moveFolder(w.b1.id, w.a.id)).status).toBe(404);
		// Renaming inside is fine.
		const rename = await withKey(w.secret, `/api/folders/${w.a1.id}`, {
			method: "PATCH",
			body: { name: "Renamed" },
		});
		expect(rename.status).toBe(200);
		expect(((await rename.json()) as { folder: Folder }).folder.name).toBe("Renamed");

		// Bulk moves check every video and the destination.
		const bulk = (ids: string[], folderId: string) =>
			withKey(w.secret, "/api/videos/bulk-update", { method: "POST", body: { ids, patch: { folderId } } });
		expect((await bulk([w.cutA.id, w.cutB.id], w.a.id)).status).toBe(403);
		expect((await bulk([w.cutA.id], w.b.id)).status).toBe(403);
	});

	it("links only clips inside its folders", async () => {
		const w = await world();
		const link = (videoIds: string[]) =>
			withKey(w.secret, `/api/videos/${w.cutA.id}/links`, { method: "PUT", body: { videoIds } });
		expect((await link([w.rawB.id])).status).toBe(403);
		expect((await link(["missing"])).status).toBe(403);
		expect((await link([w.rawA.id])).status).toBe(200);
		const one = await withKey(w.secret, `/api/videos/${w.cutA.id}/links/${w.rawB.id}`, { method: "POST" });
		expect(one.status).toBe(404);
	});

	it("refuses team-wide writes and reads it can't filter", async () => {
		const w = await world();
		const members = await withKey(w.secret, `/api/team/members/${await userId(MEMBER)}`, {
			method: "PATCH",
			body: { role: "viewer" },
		});
		expect(members.status).toBe(403);
		expect(await errorCode(members)).toBe("outside_key_constraints");
		const rename = await withKey(w.secret, "/api/team", { method: "PATCH", body: { name: "Hijacked" } });
		expect(rename.status).toBe(403);
		expect(await errorCode(rename)).toBe("outside_key_constraints");
		const audit = await withKey(w.secret, "/api/audit");
		expect(audit.status).toBe(403);
		const room = await withKey(w.secret, "/api/rooms/team", { headers: { upgrade: "websocket" } });
		expect(room.status).toBe(403);
		expect(await errorCode(room)).toBe("outside_key_constraints");
	});

	it("opens the video room only for videos inside its folders", async () => {
		const w = await world();
		const outside = await withKey(w.secret, `/api/rooms/video/${w.cutB.id}`, {
			headers: { upgrade: "websocket" },
		});
		expect(outside.status).toBe(404);
		const inside = await withKey(w.secret, `/api/rooms/video/${w.cutA.id}`, {
			headers: { upgrade: "websocket" },
		});
		expect(inside.status).toBe(101);
		inside.webSocket?.accept();
		inside.webSocket?.close();
	});
});

describe("video kind constraints", () => {
	it("hides other kinds and refuses to create them", async () => {
		await setup();
		const p = await createFolder("P");
		const cut = await createVideo(p.id, { kind: "cut", title: "The cut" });
		const raw = await createVideo(p.id, { kind: "raw", title: "The raw" });
		const { secret } = await createKey({ constraints: { videoKinds: ["cut"] } });

		expect((await withKey(secret, `/api/videos/${cut.id}`)).status).toBe(200);
		expect((await withKey(secret, `/api/videos/${raw.id}`)).status).toBe(404);
		const make = (kind: string) =>
			withKey(secret, "/api/videos", { method: "POST", body: { folderId: p.id, kind, title: "New" } });
		const rawMade = await make("raw");
		expect(rawMade.status).toBe(403);
		expect(await errorCode(rawMade)).toBe("outside_key_constraints");
		expect((await make("cut")).status).toBe(201);

		// Top-level folders are fine for a kind-only key.
		const top = await withKey(secret, "/api/folders", { method: "POST", body: { name: "Top" } });
		expect(top.status).toBe(201);
		const listed = (await (await withKey(secret, `/api/videos?folder=${p.id}`)).json()) as { data: Video[] };
		expect(listed.data.every((v) => v.kind === "cut")).toBe(true);
	});
});

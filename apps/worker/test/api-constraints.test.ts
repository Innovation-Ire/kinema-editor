// Folder- and kind-limited API keys must not see anything outside their
// limits through any read path: list filters (folder, ancestor, parent, ids,
// stack, linkedTo), search of every type, expansions and folder paths, trees,
// events and POST /batch. Every response read here is also scanned for the ids
// and names of things outside the key, so a leak through any field fails.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ApiKeySecretResponse, BatchResponse, EventListResponse } from "#shared/api.ts";
import type {
	Comment,
	Folder,
	FolderExpanded,
	FolderTree,
	ListResponse,
	SearchHit,
	Video,
	VideoExpanded,
} from "#shared/contract.ts";
import { getDb } from "../db/client.ts";
import { events, transcriptSegments } from "../db/schema.ts";
import { emitEventFromEnv } from "../events/emit.ts";
import { call, checkResponse, createFolder, createVideo, json, resetTables, setup } from "./api-helpers.ts";

const API_HOST = "kinema-api.test";

beforeEach(resetTables);

async function createKey(body: Record<string, unknown>): Promise<ApiKeySecretResponse> {
	return json<ApiKeySecretResponse>(
		"/api/keys",
		{ method: "POST", body: { name: "limited", preset: "full", ...body } },
		201,
	);
}

async function comment(videoId: string, text: string): Promise<Comment> {
	const { comment } = await json<{ comment: Comment }>(
		"/api/comments",
		{ method: "POST", body: { videoId, text, timestampSeconds: 3 } },
		201,
	);
	return comment;
}

/**
 * The world: "Secret parent" > "Needle A1" (the key's folder) > "Needle A1 child",
 * and "Needle B" > "Needle B1" outside. A cut and a raw clip in A1 and in B,
 * the cuts linked to both raw clips, a comment and a transcript line on each.
 */
async function world() {
	const { team } = await setup();
	const parent = await createFolder("Secret parent");
	const a1 = await createFolder("Needle A1", parent.id);
	const a1child = await createFolder("Needle A1 child", a1.id);
	const b = await createFolder("Needle B");
	const b1 = await createFolder("Needle B1", b.id);
	const cutA = await createVideo(a1.id, { kind: "cut", title: "Needle cut A" });
	const rawA = await createVideo(a1child.id, { kind: "raw", title: "Needle raw A" });
	const cutB = await createVideo(b.id, { kind: "cut", title: "Needle cut B" });
	const rawB = await createVideo(b1.id, { kind: "raw", title: "Needle raw B" });
	for (const cut of [cutA, cutB]) {
		await json(`/api/videos/${cut.id}/links`, { method: "PUT", body: { videoIds: [rawA.id, rawB.id] } });
	}
	const commentCutA = await comment(cutA.id, "needle on cut A");
	const commentRawA = await comment(rawA.id, "needle on raw A");
	const commentCutB = await comment(cutB.id, "needle on cut B");
	const commentRawB = await comment(rawB.id, "needle on raw B");
	const db = getDb(env);
	for (const video of [cutA, rawA, cutB, rawB]) {
		await db.insert(transcriptSegments).values({
			videoId: video.id,
			assetId: "asset",
			idx: 0,
			startSeconds: 1.5,
			endSeconds: 4,
			text: `spoken needle in ${video.title}`,
		});
	}
	await db.delete(events);
	return {
		team,
		parent,
		a1,
		a1child,
		b,
		b1,
		cutA,
		rawA,
		cutB,
		rawB,
		commentCutA,
		commentRawA,
		commentCutB,
		commentRawB,
	};
}

type World = Awaited<ReturnType<typeof world>>;

function keyCaller(secret: string) {
	/** GET as the key; expects 200, checks the response schema, and returns the body and its text. */
	async function get<T>(path: string): Promise<{ body: T; text: string }> {
		const res = await call(path, { host: API_HOST, headers: { authorization: `Bearer ${secret}` } });
		const text = await res.text();
		if (res.status !== 200) throw new Error(`GET ${path}: ${res.status} ${text}`);
		const body = JSON.parse(text) as T;
		checkResponse("GET", path, res.status, body);
		return { body, text };
	}
	function raw(path: string, method = "GET", body?: unknown): Promise<Response> {
		return call(path, { host: API_HOST, method, body, headers: { authorization: `Bearer ${secret}` } });
	}
	async function status(path: string, method = "GET", body?: unknown): Promise<number> {
		const res = await raw(path, method, body);
		await res.body?.cancel();
		return res.status;
	}
	return { get, status, raw, secret };
}

/** No id or name in `hidden` appears anywhere in the text. */
function expectNoLeak(text: string, hidden: readonly string[], where: string) {
	for (const value of hidden) expect(text, `${where} leaks ${value}`).not.toContain(value);
}

describe("folder-limited key", () => {
	let w: World;
	let key: ReturnType<typeof keyCaller>;
	let hidden: string[];

	beforeEach(async () => {
		w = await world();
		const { secret } = await createKey({ constraints: { folderIds: [w.a1.id] } });
		key = keyCaller(secret);
		hidden = [
			"Secret parent",
			w.parent.id,
			w.b.id,
			w.b1.id,
			"Needle B",
			w.cutB.id,
			w.rawB.id,
			"Needle cut B",
			"Needle raw B",
			w.commentCutB.id,
			w.commentRawB.id,
			"needle on cut B",
			"needle on raw B",
		];
	});

	it("GET /folders: top level, parent, ancestor and q stay inside, with trimmed paths", async () => {
		const top = await key.get<ListResponse<FolderExpanded>>("/api/folders?expand=path");
		expect(top.body.data.map((f) => f.id)).toEqual([w.a1.id]);
		expect(top.body.data[0]?.path?.map((c) => c.id)).toEqual([w.a1.id]);
		expectNoLeak(top.text, hidden, "GET /folders");

		for (const query of [
			`parent=${w.b.id}`,
			`ancestor=${w.b.id}`,
			`parent=${w.parent.id}`,
			"parent=root",
			`ancestor=${w.parent.id}&expand=path`,
			"q=needle&expand=path",
			"q=secret",
		]) {
			const { body, text } = await key.get<ListResponse<FolderExpanded>>(`/api/folders?${query}`);
			expectNoLeak(text, hidden, `GET /folders?${query}`);
			for (const folder of body.data) expect([w.a1.id, w.a1child.id], query).toContain(folder.id);
		}
		const below = await key.get<ListResponse<FolderExpanded>>(`/api/folders?ancestor=${w.a1.id}&expand=path`);
		expect(below.body.data.map((f) => f.id)).toEqual([w.a1child.id]);
		expect(below.body.data[0]?.path?.map((c) => c.id)).toEqual([w.a1.id, w.a1child.id]);
		const found = await key.get<ListResponse<Folder>>("/api/folders?q=needle");
		expect(found.body.data.map((f) => f.id).sort()).toEqual([w.a1.id, w.a1child.id].sort());
	});

	// The key's own top folder reads as top-level: parentId is null, not the hidden parent's id.
	it("doesn't reveal the id of the folder above its own in parentId", async () => {
		for (const path of [
			"/api/folders",
			`/api/folders/${w.a1.id}`,
			`/api/folders/${w.a1.id}/tree`,
			"/api/search?q=needle&types=folders",
		]) {
			expectNoLeak((await key.get(path)).text, [w.parent.id], path);
		}
	});

	it("GET /folders/:id expansions and the tree stay inside, with trimmed paths", async () => {
		const one = await key.get<{ folder: FolderExpanded }>(
			`/api/folders/${w.a1child.id}?expand=path,children,videos,counts,storage`,
		);
		expect(one.body.folder.path?.map((c) => c.id)).toEqual([w.a1.id, w.a1child.id]);
		expect(one.body.folder.videos?.data.map((v) => v.id)).toEqual([w.rawA.id]);
		expectNoLeak(one.text, hidden, "GET /folders/:id?expand");

		const tree = await key.get<FolderTree>(`/api/folders/${w.a1.id}/tree`);
		expectNoLeak(tree.text, hidden, "GET /folders/:id/tree");
		expect(tree.text).toContain(w.a1child.id);
		expect(tree.text).toContain(w.rawA.id);
		for (const outside of [w.parent.id, w.b.id, w.b1.id]) {
			expect(await key.status(`/api/folders/${outside}/tree`)).toBe(404);
			expect(await key.status(`/api/folders/${outside}`)).toBe(404);
		}
	});

	it("GET /videos: folder, ancestor, ids, stack and linkedTo stay inside", async () => {
		const all = await key.get<ListResponse<VideoExpanded>>("/api/videos?expand=folder");
		expect(all.body.data.map((v) => v.id).sort()).toEqual([w.cutA.id, w.rawA.id].sort());
		for (const video of all.body.data) {
			expect(video.folder?.path[0]?.id).toBe(w.a1.id);
		}
		expectNoLeak(all.text, hidden, "GET /videos");

		const cases: [string, string[]][] = [
			[`folder=${w.b.id}`, []],
			[`ancestor=${w.b.id}`, []],
			[`ancestor=${w.parent.id}`, [w.cutA.id, w.rawA.id]],
			[`ids=${w.cutA.id},${w.cutB.id},${w.rawB.id}`, [w.cutA.id]],
			[`stack=${w.cutB.id}`, []],
			[`stack=${w.cutA.id}`, [w.cutA.id]],
			[`linkedTo=${w.cutA.id}`, [w.rawA.id]],
			[`linkedTo=${w.cutB.id}`, []],
			[`linkedTo=${w.rawB.id}`, []],
		];
		for (const [query, expected] of cases) {
			const res = await key.raw(`/api/videos?${query}`);
			// A filter naming a hidden video may be an empty list or a 404; never its data.
			const text = await res.text();
			expectNoLeak(text, hidden, `GET /videos?${query}`);
			if (res.status === 200) {
				const body = JSON.parse(text) as ListResponse<Video>;
				expect(body.data.map((v) => v.id).sort(), query).toEqual([...expected].sort());
			} else {
				expect(res.status, query).toBe(404);
				expect(expected, query).toEqual([]);
			}
		}
	});

	it("GET /videos/:id expansions hide linked footage, paths and comments outside", async () => {
		const { body, text } = await key.get<{ video: VideoExpanded }>(
			`/api/videos/${w.cutA.id}?expand=links,folder,comments,versions,variants`,
		);
		expect(body.video.links?.data.map((v) => v.id)).toEqual([w.rawA.id]);
		expect(body.video.folder?.path.map((c) => c.id)).toEqual([w.a1.id]);
		expect(body.video.comments?.data.map((c) => c.id)).toEqual([w.commentCutA.id]);
		expectNoLeak(text, hidden, "GET /videos/:id?expand");
		const raw = await key.get<{ video: VideoExpanded }>(`/api/videos/${w.rawA.id}?expand=links,folder`);
		expect(raw.body.video.links?.data.map((v) => v.id)).toEqual([w.cutA.id]);
		expect(raw.body.video.folder?.path.map((c) => c.id)).toEqual([w.a1.id, w.a1child.id]);
		expectNoLeak(raw.text, hidden, "GET /videos/:id?expand (raw)");
		const links = await key.get<ListResponse<Video>>(`/api/videos/${w.cutA.id}/links`);
		expect(links.body.data.map((v) => v.id)).toEqual([w.rawA.id]);
		expect(await key.status(`/api/videos/${w.cutB.id}?expand=links`)).toBe(404);
	});

	it("GET /comments: video, stack, folder and ancestor stay inside", async () => {
		const all = await key.get<ListResponse<Comment>>("/api/comments?expand=video");
		expect(all.body.data.map((c) => c.id).sort()).toEqual([w.commentCutA.id, w.commentRawA.id].sort());
		expectNoLeak(all.text, hidden, "GET /comments");
		for (const query of [
			`video=${w.cutB.id}`,
			`stack=${w.cutB.id}`,
			`folder=${w.b.id}`,
			`ancestor=${w.b.id}`,
			"q=cut B",
		]) {
			const res = await key.raw(`/api/comments?${query}`);
			const text = await res.text();
			expectNoLeak(text, hidden, `GET /comments?${query}`);
			if (res.status === 200) expect((JSON.parse(text) as ListResponse<Comment>).data, query).toEqual([]);
			else expect(res.status, query).toBe(404);
		}
		const underParent = await key.get<ListResponse<Comment>>(`/api/comments?ancestor=${w.parent.id}`);
		expect(underParent.body.data.map((c) => c.id).sort()).toEqual(
			[w.commentCutA.id, w.commentRawA.id].sort(),
		);
		expect(await key.status(`/api/comments/${w.commentCutB.id}`)).toBe(404);
	});

	it("GET /search finds folders, videos, comments and transcripts inside only, with trimmed paths", async () => {
		const { body, text } = await key.get<ListResponse<SearchHit>>(
			"/api/search?q=needle&types=folders,videos,comments,transcripts&limit=200",
		);
		expectNoLeak(text, hidden, "GET /search");
		const byType = (type: SearchHit["type"]) =>
			body.data
				.filter((h) => h.type === type)
				.map((h) => (type === "comment" ? h.comment?.id : h.id))
				.sort();
		expect(byType("folder")).toEqual([w.a1.id, w.a1child.id].sort());
		expect(byType("video")).toEqual([w.cutA.id, w.rawA.id].sort());
		expect(byType("comment")).toEqual([w.commentCutA.id, w.commentRawA.id].sort());
		expect(byType("transcript")).toEqual([w.cutA.id, w.rawA.id].sort());
		for (const hit of body.data) expect(hit.path[0]?.id, `${hit.type} ${hit.id}`).toBe(w.a1.id);

		for (const query of [`ancestor=${w.b.id}`, `folder=${w.b.id}`, "q=Needle B"]) {
			const scoped = await key.get<ListResponse<SearchHit>>(
				`/api/search?${query.startsWith("q=") ? query : `q=needle&${query}`}`,
			);
			expectNoLeak(scoped.text, hidden, `GET /search?${query}`);
			expect(scoped.body.data, query).toEqual([]);
		}
	});

	it("events stay inside, whatever the filters", async () => {
		const db = getDb(env);
		const emit = (type: "video.updated" | "folder.updated", ids: { videoId?: string; folderId?: string }) =>
			emitEventFromEnv(env, db, { type, teamId: w.team.id, data: {}, ...ids });
		const inside = await emit("video.updated", { videoId: w.cutA.id });
		await emit("video.updated", { videoId: w.cutB.id });
		await emit("folder.updated", { folderId: w.parent.id });
		await emit("folder.updated", { folderId: w.b1.id });
		const all = await key.get<EventListResponse>("/api/events");
		expect(all.body.data.map((e) => e.id)).toEqual([inside]);
		for (const query of [
			`folder=${w.b.id}`,
			`video=${w.cutB.id}`,
			`folder=${w.parent.id}&types=folder.updated`,
		]) {
			const { body, text } = await key.get<EventListResponse>(`/api/events?${query}`);
			expect(body.data, query).toEqual([]);
			expectNoLeak(text, hidden, `GET /events?${query}`);
		}
	});

	it("POST /batch gives each sub-request the answer it would get alone", async () => {
		const requests = [
			{ method: "GET", path: `/videos/${w.cutB.id}` },
			{ method: "GET", path: `/folders/${w.b.id}/tree` },
			{ method: "GET", path: `/comments/${w.commentCutB.id}` },
			{ method: "POST", path: "/folders", body: { name: "Sneaky", parentId: w.b.id } },
			{ method: "PATCH", path: `/videos/${w.cutA.id}`, body: { folderId: w.b.id } },
			{ method: "GET", path: `/videos?ancestor=${w.b.id}` },
			{ method: "GET", path: "/search?q=needle" },
			{ method: "GET", path: `/videos/${w.cutA.id}?expand=links,folder` },
			{ method: "GET", path: "/audit" },
		];
		const res = await key.raw("/api/batch", "POST", { requests });
		expect(res.status).toBe(200);
		const text = await res.text();
		expectNoLeak(text, hidden, "POST /batch");
		const { results } = JSON.parse(text) as BatchResponse;
		const alone: number[] = [];
		for (const r of requests) alone.push(await key.status(`/api${r.path}`, r.method, r.body));
		expect(results.map((r) => r.status)).toEqual(alone);
		expect(alone).toEqual([404, 404, 404, 403, 403, 200, 200, 200, 403]);
		expect(results[3]?.body).toMatchObject({ error: { code: "outside_key_constraints" } });
		expect((results[7]?.body as { video: VideoExpanded }).video.links?.data.map((v) => v.id)).toEqual([
			w.rawA.id,
		]);
	});
});

describe("kind-limited key (cuts only)", () => {
	let w: World;
	let key: ReturnType<typeof keyCaller>;
	let hidden: string[];

	beforeEach(async () => {
		w = await world();
		const { secret } = await createKey({ constraints: { videoKinds: ["cut"] } });
		key = keyCaller(secret);
		hidden = [
			w.rawA.id,
			w.rawB.id,
			"Needle raw A",
			"Needle raw B",
			w.commentRawA.id,
			w.commentRawB.id,
			"needle on raw A",
			"needle on raw B",
		];
	});

	it("lists, filters and expansions never show raw clips", async () => {
		const all = await key.get<ListResponse<Video>>("/api/videos");
		expect(all.body.data.map((v) => v.id).sort()).toEqual([w.cutA.id, w.cutB.id].sort());
		expectNoLeak(all.text, hidden, "GET /videos");
		for (const query of [
			"kind=raw",
			`ids=${w.rawA.id},${w.rawB.id}`,
			`linkedTo=${w.cutA.id}`,
			`stack=${w.rawA.id}`,
		]) {
			const { body, text } = await key.get<ListResponse<Video>>(`/api/videos?${query}`);
			expect(body.data, query).toEqual([]);
			expectNoLeak(text, hidden, `GET /videos?${query}`);
		}
		const cut = await key.get<{ video: VideoExpanded }>(`/api/videos/${w.cutA.id}?expand=links,comments`);
		expect(cut.body.video.links?.data).toEqual([]);
		expectNoLeak(cut.text, hidden, "GET /videos/:id?expand");
		expect(await key.status(`/api/videos/${w.rawA.id}`)).toBe(404);

		const folder = await key.get<{ folder: FolderExpanded }>(`/api/folders/${w.a1.id}?expand=videos,counts`);
		expect(folder.body.folder.videos?.data.map((v) => v.id)).toEqual([w.cutA.id]);
		expectNoLeak(folder.text, hidden, "GET /folders/:id?expand=videos");
		const tree = await key.get<FolderTree>(`/api/folders/${w.a1.id}/tree`);
		expectNoLeak(tree.text, hidden, "GET /folders/:id/tree");
		expect(tree.text).toContain(w.cutA.id);
	});

	it("comments and search never show raw clips or their comments", async () => {
		const comments = await key.get<ListResponse<Comment>>("/api/comments");
		expect(comments.body.data.map((c) => c.id).sort()).toEqual([w.commentCutA.id, w.commentCutB.id].sort());
		expectNoLeak(comments.text, hidden, "GET /comments");
		const onRaw = await key.get<ListResponse<Comment>>(`/api/comments?video=${w.rawA.id}`).catch(() => null);
		if (onRaw) expect(onRaw.body.data).toEqual([]);

		const search = await key.get<ListResponse<SearchHit>>(
			"/api/search?q=needle&types=videos,comments,transcripts&limit=200",
		);
		expectNoLeak(search.text, hidden, "GET /search");
		expect(search.body.data.length).toBeGreaterThan(0);
		const raw = await key.get<ListResponse<SearchHit>>("/api/search?q=needle&kind=raw");
		expect(raw.body.data.filter((h) => h.type !== "folder")).toEqual([]);
	});

	it("events about raw clips are hidden", async () => {
		const db = getDb(env);
		const onCut = await emitEventFromEnv(env, db, {
			type: "video.updated",
			teamId: w.team.id,
			videoId: w.cutA.id,
			data: {},
		});
		await emitEventFromEnv(env, db, {
			type: "video.updated",
			teamId: w.team.id,
			videoId: w.rawA.id,
			data: {},
		});
		const { body } = await key.get<EventListResponse>("/api/events?types=video.updated");
		expect(body.data.map((e) => e.id)).toEqual([onCut]);
	});
});

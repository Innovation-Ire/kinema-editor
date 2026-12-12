// Folders: list, create, get with expansions, tree, update (rename, move,
// If-Match), delete (dryRun), and how folder- and kind-limited API keys see
// them.
import { env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Scope } from "#shared/api.ts";
import type {
	DeleteResult,
	Folder,
	FolderExpanded,
	FolderTree,
	ListResponse,
	VideoKind,
} from "#shared/contract.ts";
import { MAX_BREADCRUMB_DEPTH } from "../api/folder-scope.ts";
import { getDb } from "../db/client.ts";
import { comments, events, projects, transcriptSegments, videoFiles, videos } from "../db/schema.ts";
import {
	ADMIN,
	call,
	createFolder,
	json,
	MEMBER,
	resetTables,
	seedApiKey,
	seedFolder,
	seedVideo,
	setup,
	userId,
	VIEWER,
} from "./api-helpers.ts";

beforeEach(resetTables);
afterEach(() => {
	vi.restoreAllMocks();
});

const db = () => getDb(env);

async function seedKey(
	email: string,
	options: { scopes?: readonly Scope[]; folderIds?: string[]; videoKinds?: VideoKind[] } = {},
): Promise<string> {
	return (await seedApiKey(email, options)).token;
}

const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

async function errorCode(res: Response): Promise<string> {
	return ((await res.json()) as { error: { code: string } }).error.code;
}

const names = (list: { data: { name: string }[] }) => list.data.map((f) => f.name);

async function seedComment(videoId: string, options: { resolved?: boolean; parentId?: string } = {}) {
	const id = crypto.randomUUID();
	const now = Date.now();
	await db()
		.insert(comments)
		.values({
			id,
			videoId,
			authorId: await userId(ADMIN),
			text: "note",
			timestampSeconds: 1,
			resolved: options.resolved ?? false,
			parentId: options.parentId ?? null,
			createdAt: now,
			updatedAt: now,
		});
	return id;
}

async function readyFile(videoId: string, role: "source" | "proxy", sizeBytes: number) {
	await db()
		.update(videoFiles)
		.set({ status: "ready", sizeBytes, key: `${videoId}/${role}` })
		.where(and(eq(videoFiles.videoId, videoId), eq(videoFiles.role, role)));
}

describe("POST /folders", () => {
	it("creates top-level and nested folders and emits folder.created", async () => {
		await setup();
		const res = await call("/api/folders", {
			method: "POST",
			body: { name: " Shoots ", description: "All shoots" },
		});
		expect(res.status).toBe(201);
		const { folder } = (await res.json()) as { folder: Folder };
		expect(folder).toMatchObject({ name: "Shoots", parentId: null, description: "All shoots" });
		expect(folder.etag).toBe(String(folder.updatedAt));
		const child = await createFolder("Day 1", folder.id, MEMBER);
		expect(child.parentId).toBe(folder.id);

		const created = await db().select().from(events).where(eq(events.type, "folder.created"));
		expect(created.map((e) => e.projectId).sort()).toEqual([folder.id, child.id].sort());
		expect(created[0]?.data).toMatchObject({ folder: { id: expect.any(String) } });
	});

	it("validates bodies and parents and refuses viewers", async () => {
		await setup();
		const empty = await call("/api/folders", { method: "POST", body: { name: "  " } });
		expect(await errorCode(empty)).toBe("invalid_body");
		const badParent = await call("/api/folders", { method: "POST", body: { name: "x", parentId: "nope" } });
		expect(badParent.status).toBe(400);
		expect(await errorCode(badParent)).toBe("invalid_parent");
		const viewer = await call("/api/folders", { as: VIEWER, method: "POST", body: { name: "x" } });
		expect(viewer.status).toBe(403);
	});
});

describe("GET /folders", () => {
	it("lists the top level by default, one level with parent, a subtree with ancestor, and by name with q", async () => {
		const { team } = await setup();
		const shoots = await seedFolder(team.id, "Shoots");
		const dec = await seedFolder(team.id, "December", shoots);
		await seedFolder(team.id, "Day 1", dec);
		await seedFolder(team.id, "Archive");

		expect(names(await json<ListResponse<Folder>>("/api/folders", { as: VIEWER }))).toEqual([
			"Archive",
			"Shoots",
		]);
		expect(names(await json<ListResponse<Folder>>("/api/folders?parent=root"))).toEqual([
			"Archive",
			"Shoots",
		]);
		expect(names(await json<ListResponse<Folder>>(`/api/folders?parent=${shoots}`))).toEqual(["December"]);
		expect(names(await json<ListResponse<Folder>>(`/api/folders?ancestor=${shoots}`))).toEqual([
			"Day 1",
			"December",
		]);
		expect(names(await json<ListResponse<Folder>>("/api/folders?q=DAY"))).toEqual(["Day 1"]);
		// q searches the whole team unless parent is given.
		expect(names(await json<ListResponse<Folder>>("/api/folders?q=c"))).toEqual(["Archive", "December"]);
		expect(names(await json<ListResponse<Folder>>("/api/folders?q=c&parent=root"))).toEqual(["Archive"]);
		expect(names(await json<ListResponse<Folder>>("/api/folders?q=%25"))).toEqual([]);
		expect((await json<ListResponse<Folder>>("/api/folders?parent=missing")).data).toEqual([]);
	});

	it("sorts, pages with cursors and expands path and counts", async () => {
		const { team } = await setup();
		const a = await seedFolder(team.id, "A");
		await new Promise((r) => setTimeout(r, 2));
		const b = await seedFolder(team.id, "B");
		await new Promise((r) => setTimeout(r, 2));
		await seedFolder(team.id, "C");
		const sub = await seedFolder(team.id, "Sub", b);
		await seedFolder(team.id, "Subsub", sub);
		const cut = await seedVideo(b, { title: "Cut" });
		await seedVideo(b, { title: "Cut v2", stackId: cut, versionNumber: 2 });
		const raw = await seedVideo(b, { kind: "raw" });
		await seedComment(cut);
		await seedComment(raw, { resolved: true });

		expect(names(await json<ListResponse<Folder>>("/api/folders?sort=-name"))).toEqual(["C", "B", "A"]);
		expect(names(await json<ListResponse<Folder>>("/api/folders?sort=-created"))).toEqual(["C", "B", "A"]);
		expect(names(await json<ListResponse<Folder>>("/api/folders?sort=created"))).toEqual(["A", "B", "C"]);
		expect((await call("/api/folders?sort=size")).status).toBe(400);

		const seen: string[] = [];
		let cursor: string | null = null;
		do {
			const page: ListResponse<Folder> = await json(
				`/api/folders?limit=2${cursor ? `&cursor=${cursor}` : ""}`,
			);
			expect(page.data.length).toBeGreaterThan(0);
			seen.push(...names(page));
			cursor = page.nextCursor;
		} while (cursor);
		expect(seen).toEqual(["A", "B", "C"]);
		expect(await errorCode(await call("/api/folders?cursor=bad!"))).toBe("invalid_cursor");

		const expanded = await json<ListResponse<FolderExpanded>>(`/api/folders?ancestor=${a}&expand=path`);
		expect(expanded.data).toEqual([]);
		const deep = await json<ListResponse<FolderExpanded>>(`/api/folders?ancestor=${b}&expand=path,counts`);
		const subsub = deep.data.find((f) => f.name === "Subsub");
		expect(subsub?.path?.map((p) => p.name)).toEqual(["B", "Sub", "Subsub"]);
		const top = await json<ListResponse<FolderExpanded>>("/api/folders?expand=counts");
		expect(top.data.find((f) => f.id === b)?.counts).toEqual({
			folders: 1,
			videos: 2,
			cuts: 1,
			rawClips: 1,
			openComments: 1,
		});
		expect(top.data.find((f) => f.id === a)?.counts).toEqual({
			folders: 0,
			videos: 0,
			cuts: 0,
			rawClips: 0,
			openComments: 0,
		});
		expect(top.data[0]?.path).toBeUndefined();
		expect(await errorCode(await call("/api/folders?expand=videos"))).toBe("invalid_expand");
	});
});

describe("GET /folders/:folderId", () => {
	it("returns the folder with an ETag, and each expansion on request", async () => {
		const { team } = await setup();
		const root = await seedFolder(team.id, "Root");
		const mid = await seedFolder(team.id, "Mid", root);
		await seedFolder(team.id, "Leaf B", mid);
		await seedFolder(team.id, "Leaf A", mid);
		const old = await seedVideo(mid, { title: "Old", createdAt: Date.now() - 1000 });
		const cut = await seedVideo(mid, { title: "Cut v1" });
		const head = await seedVideo(mid, { title: "Cut v2", stackId: cut, versionNumber: 2 });
		const below = await seedVideo(await seedFolder(team.id, "Deeper", mid), { kind: "raw" });
		await readyFile(head, "source", 1000);
		await readyFile(head, "proxy", 10);
		await readyFile(below, "source", 500);
		await seedComment(head);

		const res = await call(`/api/folders/${mid}`);
		expect(res.status).toBe(200);
		const plain = (await res.json()) as { folder: FolderExpanded };
		expect(res.headers.get("etag")).toBe(`"${plain.folder.etag}"`);
		expect(Object.keys(plain.folder).sort()).toEqual(
			["createdAt", "description", "etag", "id", "name", "parentId", "updatedAt"].sort(),
		);

		const { folder } = await json<{ folder: FolderExpanded }>(
			`/api/folders/${mid}?expand=path,children,videos,counts,storage`,
		);
		expect(folder.path).toEqual([
			{ id: root, name: "Root" },
			{ id: mid, name: "Mid" },
		]);
		expect(folder.children?.data.map((f) => f.name)).toEqual(["Deeper", "Leaf A", "Leaf B"]);
		expect(folder.children?.truncated).toBe(false);
		expect(folder.videos?.data.map((v) => v.id)).toEqual([head, old]);
		expect(folder.counts).toEqual({ folders: 3, videos: 2, cuts: 2, rawClips: 0, openComments: 1 });
		expect(folder.storage).toEqual({ bytes: 1510, sourceBytes: 1500, proxyBytes: 10 });

		expect((await call("/api/folders/missing")).status).toBe(404);
		expect(await errorCode(await call(`/api/folders/${mid}?expand=nope`))).toBe("invalid_expand");
	});

	it("caps inlined children and reports truncated", async () => {
		const { team } = await setup();
		const parent = await seedFolder(team.id, "Big");
		const now = Date.now();
		const rows = Array.from({ length: 201 }, (_, i) => ({
			id: `f_child_${String(i).padStart(3, "0")}`,
			teamId: team.id,
			parentId: parent,
			name: `Child ${String(i).padStart(3, "0")}`,
			description: null,
			createdAt: now,
			updatedAt: now,
		}));
		for (let i = 0; i < rows.length; i += 10)
			await db()
				.insert(projects)
				.values(rows.slice(i, i + 10));
		const { folder } = await json<{ folder: FolderExpanded }>(`/api/folders/${parent}?expand=children`);
		expect(folder.children?.data).toHaveLength(200);
		expect(folder.children?.truncated).toBe(true);
	});
});

describe("GET /folders/:folderId/tree", () => {
	it("returns every folder below with depth, parents first, and every stack head", async () => {
		const { team } = await setup();
		const root = await seedFolder(team.id, "Root");
		const b = await seedFolder(team.id, "B", root);
		const a = await seedFolder(team.id, "A", root);
		const a1 = await seedFolder(team.id, "A1", a);
		await seedFolder(team.id, "Elsewhere");
		const top = await seedVideo(root, { title: "Top" });
		const v1 = await seedVideo(a1, { title: "Deep v1" });
		const v2 = await seedVideo(a1, { title: "Deep v2", stackId: v1, versionNumber: 2 });
		const raw = await seedVideo(b, { kind: "raw" });
		await seedComment(v2);

		const tree = await json<FolderTree>(`/api/folders/${root}/tree`);
		expect(tree.folder.id).toBe(root);
		expect(tree.folders.map((f) => [f.name, f.depth])).toEqual([
			["A", 1],
			["B", 1],
			["A1", 2],
		]);
		expect(tree.folders.map((f) => f.id)).toEqual([a, b, a1]);
		expect(tree.videos.map((v) => v.id).sort()).toEqual([top, v2, raw].sort());
		expect(tree.videos.find((v) => v.id === v2)).toMatchObject({
			versionNumber: 2,
			unresolvedCommentCount: 1,
		});
		expect(tree.truncated).toBe(false);

		const leaf = await json<FolderTree>(`/api/folders/${a1}/tree`);
		expect(leaf.folders).toEqual([]);
		expect(leaf.videos.map((v) => v.id)).toEqual([v2]);
		expect((await call("/api/folders/missing/tree")).status).toBe(404);
	});
});

describe("PATCH /folders/:folderId", () => {
	it("renames, describes and moves, honours If-Match, and emits folder.updated", async () => {
		const { team } = await setup();
		const a = await seedFolder(team.id, "A");
		const b = await seedFolder(team.id, "B");
		const before = await json<{ folder: Folder }>(`/api/folders/${a}`);

		const stale = await call(`/api/folders/${a}`, {
			method: "PATCH",
			body: { name: "A2" },
			headers: { "if-match": '"1"' },
		});
		expect(stale.status).toBe(412);
		expect(await errorCode(stale)).toBe("precondition_failed");

		const res = await call(`/api/folders/${a}`, {
			as: MEMBER,
			method: "PATCH",
			body: { name: "A2", description: "Notes", parentId: b },
			headers: { "if-match": `"${before.folder.etag}"` },
		});
		expect(res.status).toBe(200);
		const { folder } = (await res.json()) as { folder: Folder };
		expect(folder).toMatchObject({ name: "A2", description: "Notes", parentId: b });
		expect(folder.etag).not.toBe(before.folder.etag);
		expect(res.headers.get("etag")).toBe(`"${folder.etag}"`);

		// The old etag is now stale.
		const again = await call(`/api/folders/${a}`, {
			method: "PATCH",
			body: { description: null },
			headers: { "if-match": before.folder.etag },
		});
		expect(again.status).toBe(412);

		const back = await json<{ folder: Folder }>(`/api/folders/${a}`, {
			method: "PATCH",
			body: { parentId: null, description: null },
		});
		expect(back.folder).toMatchObject({ parentId: null, description: null });

		// No change: no event, same folder.
		const same = await json<{ folder: Folder }>(`/api/folders/${a}`, {
			method: "PATCH",
			body: { name: "A2" },
		});
		expect(same.folder.etag).toBe(back.folder.etag);

		const updates = await db().select().from(events).where(eq(events.type, "folder.updated"));
		expect(updates).toHaveLength(2);
		expect(updates[0]?.data).toMatchObject({
			folder: { name: "A2", parentId: b },
			previous: { name: "A", description: null, parentId: null },
		});
	});

	it("rejects cycles, missing parents and viewers", async () => {
		const { team } = await setup();
		const a = await seedFolder(team.id, "A");
		const b = await seedFolder(team.id, "B", a);
		const c = await seedFolder(team.id, "C", b);

		const self = await call(`/api/folders/${a}`, { method: "PATCH", body: { parentId: a } });
		expect(await errorCode(self)).toBe("cycle");
		const intoGrandchild = await call(`/api/folders/${a}`, { method: "PATCH", body: { parentId: c } });
		expect(intoGrandchild.status).toBe(409);
		const missing = await call(`/api/folders/${a}`, { method: "PATCH", body: { parentId: "nope" } });
		expect(await errorCode(missing)).toBe("invalid_parent");
		expect(
			(await call(`/api/folders/${a}`, { as: VIEWER, method: "PATCH", body: { name: "x" } })).status,
		).toBe(403);
		expect((await call("/api/folders/nope", { method: "PATCH", body: { name: "x" } })).status).toBe(404);

		const moved = await json<{ folder: Folder }>(`/api/folders/${c}`, {
			method: "PATCH",
			body: { parentId: null, name: "C2" },
		});
		expect(moved.folder).toMatchObject({ parentId: null, name: "C2" });
	});
});

describe("DELETE /folders/:folderId", () => {
	it("lists and deletes the whole tree even beyond the breadcrumb limit", async () => {
		const { team } = await setup();
		const root = await seedFolder(team.id, "Root");
		let leaf = root;
		for (let i = 0; i <= MAX_BREADCRUMB_DEPTH; i++) {
			leaf = await seedFolder(team.id, String(i), leaf);
		}
		const video = await seedVideo(leaf);
		const path = `/api/folders/${root}`;
		const key = bearer(await seedKey(MEMBER, { folderIds: [root] }));
		expect((await call(`/api/folders/${leaf}`, key)).status).toBe(200);
		const outside = await seedFolder(team.id, "Other");
		expect((await call(`/api/folders/${outside}`, key)).status).toBe(404);
		const cycle = await call(path, { method: "PATCH", body: { parentId: leaf } });
		expect(await errorCode(cycle)).toBe("cycle");
		const tree = await json<FolderTree>(`${path}/tree`, key);
		expect(tree.folders.at(-1)?.id).toBe(leaf);
		expect(tree.videos.map((v) => v.id)).toEqual([video]);

		const dry = await json<DeleteResult>(`${path}?dryRun=true`, { method: "DELETE" });
		expect(dry.folderIds).toContain(leaf);
		expect(dry.videoIds).toEqual([video]);
		const done = await json<DeleteResult>(path, { method: "DELETE" });
		expect(done.removes).toEqual(dry.removes);
		expect((await call(`/api/folders/${leaf}`)).status).toBe(404);
	});

	it("dry-runs, then deletes the subtree with its videos, comments, files and transcripts", async () => {
		// Storage cleanup calls R2/Mux; nothing real may be reached from a test.
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
		const { team } = await setup();
		const root = await seedFolder(team.id, "Root");
		const child = await seedFolder(team.id, "Child", root);
		const keep = await seedFolder(team.id, "Keep");
		const v1 = await seedVideo(child, { title: "Cut" });
		const v2 = await seedVideo(root, { kind: "raw" });
		const kept = await seedVideo(keep, { title: "Kept" });
		await readyFile(v1, "source", 1000);
		await readyFile(v2, "proxy", 20);
		const note = await seedComment(v1);
		const reply = await seedComment(v1, { parentId: note });
		await db().insert(transcriptSegments).values({
			videoId: v1,
			assetId: "a",
			idx: 0,
			startSeconds: 0,
			endSeconds: 1,
			text: "hello",
		});

		const dry = await json<DeleteResult>(`/api/folders/${root}?dryRun=true`, { method: "DELETE" });
		expect(dry).toEqual({
			id: root,
			dryRun: true,
			deleted: false,
			removes: { folders: 2, videos: 2, comments: 2, files: 2, bytes: 1020 },
			folderIds: expect.arrayContaining([root, child]),
			videoIds: expect.arrayContaining([v1, v2]),
			commentIds: expect.arrayContaining([note, reply]),
		});
		expect((await db().select().from(projects)).length).toBe(3);
		expect((await call(`/api/folders/${root}`, { as: VIEWER, method: "DELETE" })).status).toBe(403);

		const done = await json<DeleteResult>(`/api/folders/${root}`, { as: MEMBER, method: "DELETE" });
		expect(done).toMatchObject({ dryRun: false, deleted: true, removes: dry.removes });

		expect((await db().select().from(projects)).map((p) => p.id)).toEqual([keep]);
		expect((await db().select().from(videos)).map((v) => v.id)).toEqual([kept]);
		expect((await db().select().from(videoFiles)).every((f) => f.videoId === kept)).toBe(true);
		expect(await db().select().from(comments)).toEqual([]);
		expect(await db().select().from(transcriptSegments)).toEqual([]);
		expect((await call(`/api/folders/${child}`)).status).toBe(404);
		expect((await call(`/api/folders/${root}`, { method: "DELETE" })).status).toBe(404);

		const [event] = await db().select().from(events).where(eq(events.type, "folder.deleted"));
		expect(event?.projectId).toBeNull();
		expect(event?.data).toMatchObject({
			previous: { id: root, name: "Root", videoIds: expect.arrayContaining([v1, v2]) },
		});
		const { data } = await json<{ data: { id: string }[] }>("/api/trash");
		expect(data).toMatchObject([{ rootId: root, folders: 2, videos: 2 }]);
		const restore = `/api/trash/${data[0]?.id}/restore`;
		expect((await call(restore, { as: VIEWER, method: "POST" })).status).toBe(403);
		expect(await json(restore, { as: MEMBER, method: "POST" })).toEqual({ restored: root });
		expect((await call(restore, { method: "POST" })).status).toBe(404);
		expect((await json<FolderTree>(`/api/folders/${root}/tree`)).folders.map((f) => f.id)).toContain(child);
		expect((await db().select().from(comments)).find((c) => c.id === reply)?.parentId).toBe(note);
		expect(await db().select().from(transcriptSegments)).toMatchObject([{ text: "hello" }]);
		expect((await db().select().from(videoFiles)).some((f) => f.videoId === v1 && f.sizeBytes === 1000)).toBe(
			true,
		);
	});
});

describe("folder-limited and kind-limited API keys", () => {
	async function world() {
		const { team } = await setup();
		const top = await seedFolder(team.id, "Top");
		const mine = await seedFolder(team.id, "Mine", top);
		const inside = await seedFolder(team.id, "Inside", mine);
		const sibling = await seedFolder(team.id, "Sibling", top);
		const other = await seedFolder(team.id, "Other");
		const cut = await seedVideo(mine, { title: "Cut" });
		const raw = await seedVideo(inside, { kind: "raw", title: "Raw" });
		await seedVideo(sibling, { title: "Hidden" });
		const token = await seedKey(MEMBER, { folderIds: [mine] });
		return { team, top, mine, inside, sibling, other, cut, raw, token };
	}

	it("lists only the key's folders, and parent/ancestor outside them match nothing", async () => {
		const w = await world();
		const key = bearer(w.token);
		expect(names(await json<ListResponse<Folder>>("/api/folders", key))).toEqual(["Mine"]);
		expect(names(await json<ListResponse<Folder>>(`/api/folders?parent=${w.mine}`, key))).toEqual(["Inside"]);
		expect((await json<ListResponse<Folder>>(`/api/folders?parent=${w.top}`, key)).data).toEqual([]);
		expect((await json<ListResponse<Folder>>(`/api/folders?ancestor=${w.top}`, key)).data).toEqual([]);
		expect((await json<ListResponse<Folder>>(`/api/folders?ancestor=${w.other}`, key)).data).toEqual([]);
		expect(names(await json<ListResponse<Folder>>(`/api/folders?ancestor=${w.mine}`, key))).toEqual([
			"Inside",
		]);
		expect(names(await json<ListResponse<Folder>>("/api/folders?q=i", key))).toEqual(["Inside", "Mine"]);
		expect(names(await json<ListResponse<Folder>>("/api/folders?sort=-name", key))).toEqual(["Mine"]);

		// Paths start at the key's own folder: "Top" is never named.
		const withPath = await json<ListResponse<FolderExpanded>>(
			`/api/folders?parent=${w.mine}&expand=path`,
			key,
		);
		expect(withPath.data[0]?.path).toEqual([
			{ id: w.mine, name: "Mine" },
			{ id: w.inside, name: "Inside" },
		]);
		const got = await json<{ folder: FolderExpanded }>(`/api/folders/${w.inside}?expand=path`, key);
		expect(got.folder.path?.map((p) => p.name)).toEqual(["Mine", "Inside"]);
	});

	it("hides folders outside the key (404) and refuses writes that leave it", async () => {
		const w = await world();
		const key = bearer(w.token);
		expect((await call(`/api/folders/${w.top}`, key)).status).toBe(404);
		expect((await call(`/api/folders/${w.sibling}/tree`, key)).status).toBe(404);
		expect((await call(`/api/folders/${w.other}`, { ...key, method: "DELETE" })).status).toBe(404);

		const topLevel = await call("/api/folders", { ...key, method: "POST", body: { name: "x" } });
		expect(await errorCode(topLevel)).toBe("outside_key_constraints");
		const elsewhere = await call("/api/folders", {
			...key,
			method: "POST",
			body: { name: "x", parentId: w.other },
		});
		expect(await errorCode(elsewhere)).toBe("outside_key_constraints");
		const ok = await call("/api/folders", {
			...key,
			method: "POST",
			body: { name: "New", parentId: w.inside },
		});
		expect(ok.status).toBe(201);

		const moveOut = await call(`/api/folders/${w.inside}`, {
			...key,
			method: "PATCH",
			body: { parentId: w.other },
		});
		expect(await errorCode(moveOut)).toBe("outside_key_constraints");
		const toTop = await call(`/api/folders/${w.inside}`, {
			...key,
			method: "PATCH",
			body: { parentId: null },
		});
		expect(await errorCode(toTop)).toBe("outside_key_constraints");
		const rename = await call(`/api/folders/${w.inside}`, {
			...key,
			method: "PATCH",
			body: { name: "Renamed" },
		});
		expect(rename.status).toBe(200);

		const tree = await json<FolderTree>(`/api/folders/${w.mine}/tree`, key);
		expect(tree.folders.map((f) => f.name).sort()).toEqual(["New", "Renamed"]);
		expect(tree.videos.map((v) => v.id).sort()).toEqual([w.cut, w.raw].sort());
	});

	it("filters videos by the key's kinds and won't delete folders holding other kinds", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
		const w = await world();
		const rawOnly = bearer(await seedKey(MEMBER, { videoKinds: ["raw"] }));
		const got = await json<{ folder: FolderExpanded }>(
			`/api/folders/${w.mine}?expand=videos,counts`,
			rawOnly,
		);
		expect(got.folder.videos?.data).toEqual([]);
		expect(got.folder.counts).toMatchObject({ videos: 0, cuts: 0 });
		const tree = await json<FolderTree>(`/api/folders/${w.top}/tree`, rawOnly);
		expect(tree.videos.map((v) => v.id)).toEqual([w.raw]);

		const refused = await call(`/api/folders/${w.mine}?dryRun=true`, { ...rawOnly, method: "DELETE" });
		expect(refused.status).toBe(403);
		expect(await errorCode(refused)).toBe("outside_key_constraints");
		const allowed = await call(`/api/folders/${w.inside}`, { ...rawOnly, method: "DELETE" });
		expect(allowed.status).toBe(200);
	});

	it("needs the folder scopes", async () => {
		const w = await world();
		const readOnly = bearer(await seedKey(MEMBER, { scopes: ["folders:read"] }));
		expect((await call("/api/folders", readOnly)).status).toBe(200);
		const write = await call("/api/folders", { ...readOnly, method: "POST", body: { name: "x" } });
		expect(await errorCode(write)).toBe("insufficient_scope");
		const del = await call(`/api/folders/${w.other}`, { ...readOnly, method: "DELETE" });
		expect(await errorCode(del)).toBe("insufficient_scope");
		// A viewer's key never writes, whatever scopes it stores.
		const viewerKey = bearer(await seedKey(VIEWER, { scopes: ["folders:write"] }));
		const viewerWrite = await call("/api/folders", { ...viewerKey, method: "POST", body: { name: "x" } });
		expect(viewerWrite.status).toBe(403);
	});
});

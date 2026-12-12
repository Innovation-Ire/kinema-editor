// Videos: GET /videos (every filter, sort and paging), create, get with
// expand, PATCH (fields, If-Match, move, variant rename, pick), delete (one,
// whole stack, dryRun) and bulk update, plus folder- and kind-limited API keys.
import { env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiKeySecretResponse } from "#shared/api.ts";
import type { DeleteResult, ListResponse, Video, VideoExpanded } from "#shared/contract.ts";
import { getDb } from "../db/client.ts";
import { comments, events, videoFiles, videoLinks, videos } from "../db/schema.ts";
import {
	ADMIN,
	call,
	createVersion,
	createVideo,
	json,
	MEMBER,
	resetTables,
	seedFolder,
	seedVideo,
	setup,
	VIEWER,
} from "./api-helpers.ts";

beforeEach(resetTables);
afterEach(() => {
	vi.restoreAllMocks();
});

const db = () => getDb(env);

async function eventsOf(type: string) {
	return db().select().from(events).where(eq(events.type, type)).orderBy(events.id);
}

async function errorCode(res: Response): Promise<string> {
	return ((await res.json()) as { error: { code: string } }).error.code;
}

async function getVideo(id: string, expand?: string, as = ADMIN): Promise<VideoExpanded> {
	const q = expand ? `?expand=${expand}` : "";
	return (await json<{ video: VideoExpanded }>(`/api/videos/${id}${q}`, { as })).video;
}

async function list(query: string, headers?: Record<string, string>): Promise<ListResponse<VideoExpanded>> {
	return json<ListResponse<VideoExpanded>>(`/api/videos${query}`, { headers });
}

const ids = (page: { data: { id: string }[] }) => page.data.map((v) => v.id);

async function createKey(constraints: Record<string, unknown>): Promise<string> {
	const res = await call("/api/keys", {
		method: "POST",
		body: { name: "agent", preset: "full", constraints },
	});
	expect([200, 201]).toContain(res.status);
	return ((await res.json()) as ApiKeySecretResponse).secret;
}
const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

async function seedComment(
	videoId: string,
	authorId: string,
	fields: Partial<typeof comments.$inferInsert> = {},
) {
	const id = `c_${crypto.randomUUID()}`;
	const now = Date.now();
	await db()
		.insert(comments)
		.values({
			id,
			videoId,
			authorId,
			text: "note",
			timestampSeconds: 1,
			createdAt: now,
			updatedAt: now,
			...fields,
		});
	return id;
}

describe("POST /videos", () => {
	it("creates version 1 of a new stack awaiting files, 201 with an ETag", async () => {
		const { team, admin } = await setup();
		const folder = await seedFolder(team.id, "Launch");
		const res = await call("/api/videos", {
			method: "POST",
			body: { folderId: folder, kind: "raw", title: "C0143" },
		});
		expect(res.status).toBe(201);
		const { video } = (await res.json()) as { video: Video };
		expect(res.headers.get("etag")).toBe(`"${video.etag}"`);
		expect(video).toMatchObject({
			folderId: folder,
			kind: "raw",
			title: "C0143",
			status: "uploading",
			workflowStatus: "review",
			resolutionTier: "1080p",
			stackId: video.id,
			versionNumber: 1,
			variant: null,
			picked: false,
			isHead: true,
			uploadedBy: { id: admin.id },
			source: { role: "source", status: "missing" },
			proxy: { role: "proxy", status: "missing" },
			commentCount: 0,
		});
		const files = await db().select().from(videoFiles).where(eq(videoFiles.videoId, video.id));
		expect(files.map((f) => f.role).sort()).toEqual(["proxy", "source"]);
		const [event] = await eventsOf("video.created");
		expect(event).toMatchObject({ videoId: video.id, projectId: folder });
		expect((event?.data as { video: Video }).video.id).toBe(video.id);
	});

	it("labels the first variant when asked", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const video = await createVideo(folder, { title: "Grade", variant: "Warm" });
		expect(video).toMatchObject({ variant: "Warm", versionNumber: 1, isHead: true, picked: false });
	});

	it("refuses viewers, missing folders and bad bodies", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const body = { folderId: folder, kind: "cut", title: "x" };
		const viewer = await call("/api/videos", { as: VIEWER, method: "POST", body });
		expect(viewer.status).toBe(403);
		const missing = await call("/api/videos", { method: "POST", body: { ...body, folderId: "nope" } });
		expect(missing.status).toBe(404);
		expect(await errorCode(missing)).toBe("not_found");
		const bad = await call("/api/videos", { method: "POST", body: { ...body, kind: "draft" } });
		expect(bad.status).toBe(400);
		expect(await errorCode(bad)).toBe("invalid_body");
		const members = await call("/api/videos", { as: MEMBER, method: "POST", body });
		expect(members.status).toBe(201);
		expect(await db().select().from(videos)).toHaveLength(1);
	});
});

describe("GET /videos/:videoId", () => {
	it("returns the video with an ETag, 404 for unknown ids and 400 for unknown expands", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const id = await seedVideo(folder, { title: "Cut" });
		const res = await call(`/api/videos/${id}`);
		const { video } = (await res.json()) as { video: VideoExpanded };
		expect(res.headers.get("etag")).toBe(`"${video.etag}"`);
		expect(video).toMatchObject({ id, title: "Cut", isHead: true });
		expect(video.versions).toBeUndefined();
		expect((await call("/api/videos/nope")).status).toBe(404);
		const bad = await call(`/api/videos/${id}?expand=files,versions`);
		expect(bad.status).toBe(400);
		expect(await errorCode(bad)).toBe("invalid_expand");
	});

	it("expands folder, versions, variants, links and comments in one call", async () => {
		const { team, admin } = await setup();
		const root = await seedFolder(team.id, "Launch");
		const sub = await seedFolder(team.id, "Cuts", root);
		const v1 = await seedVideo(sub, { title: "Edit", createdAt: 1000 });
		const warm = await seedVideo(sub, {
			title: "Edit",
			stackId: v1,
			versionNumber: 2,
			variant: "Warm",
			createdAt: 2000,
		});
		const steel = await seedVideo(sub, {
			title: "Edit",
			stackId: v1,
			versionNumber: 2,
			variant: "Steel",
			createdAt: 3000,
		});
		const rawA = await seedVideo(sub, { kind: "raw", title: "A" });
		const rawB = await seedVideo(sub, { kind: "raw", title: "B" });
		await db()
			.insert(videoLinks)
			.values([
				{ cutId: warm, rawId: rawB, createdAt: 1 },
				{ cutId: warm, rawId: rawA, createdAt: 1 },
			]);
		const open = await seedComment(warm, admin.id, { timestampSeconds: 5, createdAt: 1 });
		const reply = await seedComment(warm, admin.id, { parentId: open, timestampSeconds: 5, createdAt: 2 });
		const resolved = await seedComment(warm, admin.id, { timestampSeconds: 2, resolved: true, createdAt: 3 });
		await seedComment(warm, admin.id, { parentId: resolved, timestampSeconds: 2, createdAt: 4 });

		const video = await getVideo(warm, "folder,versions,variants,links,comments.open");
		expect(video.folder).toEqual({
			id: sub,
			name: "Cuts",
			path: [
				{ id: root, name: "Launch" },
				{ id: sub, name: "Cuts" },
			],
		});
		expect(video.versions?.truncated).toBe(false);
		expect(
			video.versions?.data.map((g) => [g.versionNumber, g.pickedId, g.variants.map((v) => v.id)]),
		).toEqual([
			[1, null, [v1]],
			[2, null, [warm, steel]],
		]);
		expect(video.variants?.data.map((v) => v.id)).toEqual([warm, steel]);
		expect(video.links?.data.map((v) => v.title)).toEqual(["A", "B"]);
		expect(video.comments?.data.map((c) => c.id)).toEqual([open, reply]);

		const all = await getVideo(warm, "comments");
		expect(all.comments?.data).toHaveLength(4);
		expect(all.comments?.data[0]?.id).toBe(resolved);
		// The newest variant of the highest version is the head.
		expect(all.isHead).toBe(false);
		expect((await getVideo(steel)).isHead).toBe(true);
	});

	it("caps inlined comments and reports truncated", async () => {
		const { team, admin } = await setup();
		const folder = await seedFolder(team.id, "F");
		const id = await seedVideo(folder);
		const now = Date.now();
		const rows = Array.from({ length: 201 }, (_, i) => ({
			id: `c${i}`,
			videoId: id,
			authorId: admin.id,
			text: "x",
			timestampSeconds: i,
			createdAt: now,
			updatedAt: now,
		}));
		for (let i = 0; i < rows.length; i += 10)
			await db()
				.insert(comments)
				.values(rows.slice(i, i + 10));
		const video = await getVideo(id, "comments");
		expect(video.comments?.data).toHaveLength(200);
		expect(video.comments?.truncated).toBe(true);
	});
});

describe("PATCH /videos/:videoId", () => {
	it("edits fields, emits video.updated with previous, and honours If-Match", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const created = await createVideo(folder, { title: "Edit" });
		const stale = await call(`/api/videos/${created.id}`, {
			method: "PATCH",
			headers: { "if-match": '"123"' },
			body: { title: "Nope" },
		});
		expect(stale.status).toBe(412);
		expect(await errorCode(stale)).toBe("precondition_failed");

		await new Promise((r) => setTimeout(r, 2));
		const res = await call(`/api/videos/${created.id}`, {
			method: "PATCH",
			headers: { "if-match": `"${created.etag}"` },
			body: { title: "Final", workflowStatus: "done", description: "Approved", thumbnailTimeSeconds: 4.5 },
		});
		expect(res.status).toBe(200);
		const { video } = (await res.json()) as { video: Video };
		expect(video).toMatchObject({
			title: "Final",
			workflowStatus: "done",
			description: "Approved",
			thumbnailTimeSeconds: 4.5,
		});
		expect(video.etag).not.toBe(created.etag);
		expect(res.headers.get("etag")).toBe(`"${video.etag}"`);
		const [event] = await eventsOf("video.updated");
		expect(event?.data).toMatchObject({
			video: { title: "Final" },
			previous: { title: "Edit", workflowStatus: "review", description: null, thumbnailTimeSeconds: null },
		});

		// The old etag is now stale.
		const again = await call(`/api/videos/${created.id}`, {
			method: "PATCH",
			headers: { "if-match": `"${created.etag}"` },
			body: { title: "Again" },
		});
		expect(again.status).toBe(412);
		// A no-op changes nothing and emits nothing.
		await json(`/api/videos/${created.id}`, { method: "PATCH", body: { title: "Final" } });
		expect(await eventsOf("video.updated")).toHaveLength(1);
		expect(
			(await call(`/api/videos/${created.id}`, { as: VIEWER, method: "PATCH", body: { title: "z" } })).status,
		).toBe(403);
	});

	it("moves the whole stack and refuses unknown folders", async () => {
		const { team } = await setup();
		const a = await seedFolder(team.id, "A");
		const b = await seedFolder(team.id, "B");
		const v1 = await createVideo(a, { title: "Edit" });
		const v2 = await createVersion(v1.id);
		const { video } = await json<{ video: Video }>(`/api/videos/${v2.id}`, {
			method: "PATCH",
			body: { folderId: b },
		});
		expect(video.folderId).toBe(b);
		expect((await getVideo(v1.id)).folderId).toBe(b);
		const [event] = await eventsOf("video.updated");
		expect(event?.data).toMatchObject({ previous: { folderId: a } });
		const bad = await call(`/api/videos/${v2.id}`, { method: "PATCH", body: { folderId: "nope" } });
		expect(bad.status).toBe(400);
		expect(await errorCode(bad)).toBe("invalid_folder");
	});

	it("renames variants, unique within the version (409 variant_exists)", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const base = await createVideo(folder, { variant: "Warm" });
		const steel = (
			await json<{ video: Video }>(
				`/api/videos/${base.id}/variants`,
				{
					method: "POST",
					body: { variant: "Steel" },
				},
				201,
			)
		).video;
		const clash = await call(`/api/videos/${steel.id}`, { method: "PATCH", body: { variant: "Warm" } });
		expect(clash.status).toBe(409);
		expect(await errorCode(clash)).toBe("variant_exists");
		const renamed = await json<{ video: Video }>(`/api/videos/${steel.id}`, {
			method: "PATCH",
			body: { variant: "Steel blue" },
		});
		expect(renamed.video.variant).toBe("Steel blue");
		// null makes it unlabelled; a second unlabelled video in the version is a clash too.
		await json(`/api/videos/${base.id}`, { method: "PATCH", body: { variant: null } });
		const second = await call(`/api/videos/${steel.id}`, { method: "PATCH", body: { variant: null } });
		expect(second.status).toBe(409);
		// The database enforces it as well.
		await expect(
			db().insert(videos).values({
				id: "dup",
				projectId: folder,
				kind: "cut",
				title: "x",
				status: "uploading",
				resolutionTier: "1080p",
				versionStackId: base.stackId,
				versionNumber: 1,
				variant: "Steel blue",
				uploadedById: base.uploadedBy.id,
				createdAt: 1,
				updatedAt: 1,
			}),
		).rejects.toThrow();
	});

	it("picks a variant: clears its siblings, moves the head, emits video.variant.picked", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const v1 = await seedVideo(folder, { createdAt: 1000 });
		const warm = await seedVideo(folder, {
			stackId: v1,
			versionNumber: 2,
			variant: "Warm",
			picked: true,
			createdAt: 2000,
		});
		const steel = await seedVideo(folder, {
			stackId: v1,
			versionNumber: 2,
			variant: "Steel",
			createdAt: 3000,
		});
		expect((await getVideo(warm)).isHead).toBe(true);

		const { video } = await json<{ video: Video }>(`/api/videos/${steel}`, {
			method: "PATCH",
			body: { picked: true },
		});
		expect(video).toMatchObject({ picked: true, isHead: true });
		expect(await getVideo(warm)).toMatchObject({ picked: false, isHead: false });
		const picked = await eventsOf("video.variant.picked");
		expect(picked).toHaveLength(1);
		expect(picked[0]?.data).toMatchObject({ video: { id: steel }, previous: { picked: false } });
		expect(await eventsOf("video.updated")).toHaveLength(0);

		// Picking an older version's variant doesn't make it the head.
		await json(`/api/videos/${v1}`, { method: "PATCH", body: { picked: true } });
		expect((await getVideo(v1)).isHead).toBe(false);
		expect((await getVideo(steel)).isHead).toBe(true);

		// Unpicking falls back to the newest variant of the highest version.
		await json(`/api/videos/${steel}`, { method: "PATCH", body: { picked: false } });
		expect((await getVideo(steel)).isHead).toBe(true);
		await json(`/api/videos/${warm}`, { method: "PATCH", body: { picked: true } });
		expect((await getVideo(warm)).isHead).toBe(true);
		expect(await eventsOf("video.variant.picked")).toHaveLength(3);
		expect(await eventsOf("video.updated")).toHaveLength(1);
	});
});

describe("DELETE /videos/:videoId", () => {
	it("deletes one version and makes the next head", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const v1 = await createVideo(folder);
		const v2 = await createVersion(v1.id);
		const v3 = await createVersion(v1.id);
		const result = await json<DeleteResult>(`/api/videos/${v3.id}`, { method: "DELETE" });
		expect(result).toMatchObject({ id: v3.id, dryRun: false, deleted: true, videoIds: [v3.id] });
		expect((await call(`/api/videos/${v3.id}`)).status).toBe(404);
		expect((await getVideo(v2.id)).isHead).toBe(true);
		const [event] = await eventsOf("video.deleted");
		expect(event).toMatchObject({ videoId: v3.id, projectId: folder });
		expect(event?.data).toMatchObject({ previous: { id: v3.id }, stack: false, videoIds: [v3.id] });
		expect((await call(`/api/videos/${v2.id}`, { as: VIEWER, method: "DELETE" })).status).toBe(403);
		const replacement = await createVersion(v1.id);
		const trash = await json<{ data: { id: string }[] }>("/api/trash");
		await json(`/api/trash/${trash.data[0]?.id}/restore`, { method: "POST" });
		expect((await getVideo(replacement.id)).versionNumber).toBe(3);
		expect(await getVideo(v3.id)).toMatchObject({ versionNumber: 4, isHead: true });
	});

	it("dry-runs and deletes a whole stack with its comments, files and links", async () => {
		const { team, admin } = await setup();
		const folder = await seedFolder(team.id, "F");
		const v1 = await seedVideo(folder, { createdAt: 1 });
		const v2 = await seedVideo(folder, { stackId: v1, versionNumber: 2, createdAt: 2 });
		const other = await seedVideo(folder, { title: "Other" });
		const raw = await seedVideo(folder, { kind: "raw" });
		await db().insert(videoLinks).values({ cutId: v2, rawId: raw, createdAt: 1 });
		const c1 = await seedComment(v1, admin.id);
		const c2 = await seedComment(v2, admin.id);
		await db()
			.update(videoFiles)
			.set({ status: "ready", key: `videos/${v2}/source`, sizeBytes: 1000 })
			.where(and(eq(videoFiles.videoId, v2), eq(videoFiles.role, "source")));

		const dry = await json<DeleteResult>(`/api/videos/${v1}?stack=true&dryRun=true`, { method: "DELETE" });
		expect(dry).toMatchObject({
			id: v1,
			dryRun: true,
			deleted: false,
			removes: { folders: 0, videos: 2, comments: 2, files: 1, bytes: 1000 },
			folderIds: [],
		});
		expect(dry.videoIds.sort()).toEqual([v1, v2].sort());
		expect(dry.commentIds.sort()).toEqual([c1, c2].sort());
		expect(await db().select().from(videos)).toHaveLength(4);
		expect(await eventsOf("video.deleted")).toHaveLength(0);

		const real = await json<DeleteResult>(`/api/videos/${v1}?stack=true`, { method: "DELETE" });
		expect(real).toMatchObject({ dryRun: false, deleted: true, removes: { videos: 2, comments: 2 } });
		expect((await db().select().from(videos)).map((v) => v.id).sort()).toEqual([other, raw].sort());
		expect(await db().select().from(comments)).toHaveLength(0);
		expect(await db().select().from(videoLinks)).toHaveLength(0);
		expect(await eventsOf("video.deleted")).toHaveLength(1);
		const trash = await json<{ data: { id: string }[] }>("/api/trash");
		await json(`/api/trash/${trash.data[0]?.id}/restore`, { method: "POST" });
		expect(await db().select().from(videoLinks)).toMatchObject([{ cutId: v2, rawId: raw }]);
		expect((await db().select().from(videos)).find((v) => v.id === v1)?.supersededById).toBe(v2);
		expect(await db().select().from(comments)).toHaveLength(2);
	});
});

describe("Team metadata", () => {
	it("validates choices, persists fields and filters the library", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "Campaign");
		const id = await seedVideo(folder);
		await seedVideo(folder);
		const before = await getVideo(id);
		const body = { name: "Platform", type: "choice", options: ["Web", "TV"] };
		const { field } = await json<{ field: { id: string } }>(
			"/api/metadata-fields",
			{ method: "POST", body, as: MEMBER },
			201,
		);
		expect((await call("/api/metadata-fields", { method: "POST", body })).status).toBe(409);
		const patch = (value: string) =>
			call(`/api/videos/${id}`, { method: "PATCH", body: { metadata: { [field.id]: value } } });
		expect((await patch("Unknown")).status).toBe(400);
		expect((await patch("Web")).status).toBe(200);
		expect(
			(
				await call(`/api/videos/${id}`, {
					method: "PATCH",
					headers: { "if-match": before.etag },
					body: { metadata: {} },
				})
			).status,
		).toBe(412);
		const { collection } = await json<{ collection: { id: string } }>(
			"/api/collections",
			{ method: "POST", body: { kind: "smart", name: "Online", filter: { field: field.id, value: "Web" } } },
			201,
		);
		expect(await json(`/api/collections/${collection.id}/videos`)).toMatchObject({ data: [{ id }] });
		expect(await json(`/api/videos?field=${field.id}&value=Web`)).toMatchObject({
			data: [{ id, metadata: { [field.id]: "Web" } }],
		});
		expect(await json(`/api/videos?field=${field.id}&value=TV`)).toMatchObject({ data: [] });
	});
});
describe("POST /videos/bulk-update", () => {
	it("updates every video in one go and emits one event per changed video", async () => {
		const { team } = await setup();
		const a = await seedFolder(team.id, "A");
		const b = await seedFolder(team.id, "B");
		const one = await seedVideo(a, { title: "One" });
		const two = await seedVideo(a, { title: "Two" });
		const two2 = await seedVideo(a, { title: "Two", stackId: two, versionNumber: 2 });
		await db().update(videos).set({ workflowStatus: "done" }).where(eq(videos.id, one));

		const res = await json<ListResponse<Video>>("/api/videos/bulk-update", {
			method: "POST",
			body: { ids: [two2, one], patch: { workflowStatus: "done", folderId: b } },
		});
		expect(res.nextCursor).toBeNull();
		expect(res.data.map((v) => [v.id, v.workflowStatus, v.folderId])).toEqual([
			[two2, "done", b],
			[one, "done", b],
		]);
		// The whole stack moved.
		expect((await getVideo(two)).folderId).toBe(b);
		const updated = await eventsOf("video.updated");
		expect(updated).toHaveLength(2);
		const byVideo = new Map(updated.map((e) => [e.videoId, e.data]));
		expect(byVideo.get(one)).toMatchObject({ previous: { folderId: a } });
		expect(byVideo.get(one)).not.toHaveProperty("previous.workflowStatus");
		expect(byVideo.get(two2)).toMatchObject({ previous: { folderId: a, workflowStatus: "review" } });
	});

	it("is all or nothing", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const one = await seedVideo(folder, { title: "One" });
		const missing = await call("/api/videos/bulk-update", {
			method: "POST",
			body: { ids: [one, "nope"], patch: { title: "Changed" } },
		});
		expect(missing.status).toBe(404);
		const badFolder = await call("/api/videos/bulk-update", {
			method: "POST",
			body: { ids: [one], patch: { title: "Changed", folderId: "nope" } },
		});
		expect(badFolder.status).toBe(400);
		expect(await errorCode(badFolder)).toBe("invalid_folder");
		expect((await getVideo(one)).title).toBe("One");
		expect(await eventsOf("video.updated")).toHaveLength(0);
		const viewer = await call("/api/videos/bulk-update", {
			as: VIEWER,
			method: "POST",
			body: { ids: [one], patch: { title: "x" } },
		});
		expect(viewer.status).toBe(403);
		const tooMany = await call("/api/videos/bulk-update", {
			method: "POST",
			body: { ids: Array.from({ length: 101 }, (_, i) => `v${i}`), patch: { title: "x" } },
		});
		expect(tooMany.status).toBe(400);
	});
});

describe("GET /videos", () => {
	async function seedLibrary() {
		const { team } = await setup();
		const root = await seedFolder(team.id, "Root");
		const sub = await seedFolder(team.id, "Sub", root);
		const other = await seedFolder(team.id, "Other");
		const cut = await seedVideo(root, { title: "Launch 100%", createdAt: 1000 });
		const cut2 = await seedVideo(root, { title: "Launch", stackId: cut, versionNumber: 2, createdAt: 2000 });
		const raw = await seedVideo(sub, { kind: "raw", title: "A001", status: "processing", createdAt: 3000 });
		const raw2 = await seedVideo(sub, { kind: "raw", title: "b002", createdAt: 4000 });
		const teaser = await seedVideo(other, { title: "Teaser", createdAt: 5000 });
		await db().update(videos).set({ workflowStatus: "done" }).where(eq(videos.id, teaser));
		await db()
			.insert(videoLinks)
			.values([
				{ cutId: cut2, rawId: raw, createdAt: 1 },
				{ cutId: cut, rawId: raw2, createdAt: 1 },
			]);
		return { team, root, sub, other, cut, cut2, raw, raw2, teaser };
	}

	it("lists stack heads across the team, most recently changed first", async () => {
		const s = await seedLibrary();
		const page = await list("");
		expect(ids(page)).toEqual([s.teaser, s.raw2, s.raw, s.cut2]);
		expect(page.nextCursor).toBeNull();
		expect(page.data[0]?.folder).toBeUndefined();
		expect(ids(await list("?latestOnly=false"))).toEqual([s.teaser, s.raw2, s.raw, s.cut2, s.cut]);
	});

	it("filters by folder, ancestor, kind, status, workflowStatus, q and updatedAfter", async () => {
		const s = await seedLibrary();
		expect(ids(await list(`?folder=${s.root}`))).toEqual([s.cut2]);
		expect(ids(await list(`?folder=${s.sub}`))).toEqual([s.raw2, s.raw]);
		expect(ids(await list(`?ancestor=${s.root}`))).toEqual([s.raw2, s.raw, s.cut2]);
		expect(ids(await list("?kind=raw"))).toEqual([s.raw2, s.raw]);
		expect(ids(await list("?kind=cut,raw"))).toHaveLength(4);
		expect(ids(await list("?status=processing"))).toEqual([s.raw]);
		expect(ids(await list("?workflowStatus=done,rework"))).toEqual([s.teaser]);
		expect(ids(await list("?q=launch"))).toEqual([s.cut2]);
		expect(ids(await list("?q=100%25&latestOnly=false"))).toEqual([s.cut]);
		expect(ids(await list("?q=_"))).toEqual([]);
		expect(ids(await list("?updatedAfter=3500"))).toEqual([s.teaser, s.raw2]);
		const bad = await call("/api/videos?kind=draft");
		expect(bad.status).toBe(400);
		expect(await errorCode(bad)).toBe("invalid_query");
		expect((await call("/api/videos?sort=size")).status).toBe(400);
		expect((await call("/api/videos?expand=versions")).status).toBe(400);
	});

	it("filters by linkedTo, stack and ids", async () => {
		const s = await seedLibrary();
		expect(ids(await list(`?linkedTo=${s.cut2}`))).toEqual([s.raw]);
		expect(ids(await list(`?linkedTo=${s.raw2}`))).toEqual([]);
		expect(ids(await list(`?linkedTo=${s.raw2}&latestOnly=false`))).toEqual([s.cut]);
		expect(ids(await list("?linkedTo=nope"))).toEqual([]);
		expect(ids(await list(`?stack=${s.cut2}&sort=created`))).toEqual([s.cut, s.cut2]);
		expect(ids(await list(`?stack=${s.cut}&latestOnly=true`))).toEqual([s.cut2]);
		expect(ids(await list(`?ids=${s.cut},${s.teaser},missing&sort=created`))).toEqual([s.cut, s.teaser]);
		// The documented maximum works, with every other filter bound too (D1 allows 100 parameters a statement).
		const hundred = [s.cut, ...Array.from({ length: 99 }, (_, i) => `v${i}`)].join(",");
		expect(ids(await list(`?ids=${hundred}&kind=cut&updatedAfter=0`))).toEqual([s.cut]);
		const tooMany = Array.from({ length: 101 }, (_, i) => `v${i}`).join(",");
		expect((await call(`/api/videos?ids=${tooMany}`)).status).toBe(400);
	});

	it("sorts and pages with cursors", async () => {
		const s = await seedLibrary();
		expect(ids(await list("?sort=created"))).toEqual([s.cut2, s.raw, s.raw2, s.teaser]);
		expect(ids(await list("?sort=-created"))).toEqual([s.teaser, s.raw2, s.raw, s.cut2]);
		expect(ids(await list("?sort=title"))).toEqual([s.raw, s.raw2, s.cut2, s.teaser]);

		const first = await list("?sort=created&limit=3");
		expect(ids(first)).toEqual([s.cut2, s.raw, s.raw2]);
		expect(first.nextCursor).toEqual(expect.any(String));
		const second = await list(`?sort=created&limit=3&cursor=${first.nextCursor}`);
		expect(ids(second)).toEqual([s.teaser]);
		expect(second.nextCursor).toBeNull();
		const bad = await call("/api/videos?cursor=garbage!");
		expect(bad.status).toBe(400);
		expect(await errorCode(bad)).toBe("invalid_cursor");
	});

	it("expands folder with its path", async () => {
		const s = await seedLibrary();
		const page = await list(`?kind=raw&expand=folder&limit=1`);
		expect(page.data[0]?.folder).toEqual({
			id: s.sub,
			name: "Sub",
			path: [
				{ id: s.root, name: "Root" },
				{ id: s.sub, name: "Sub" },
			],
		});
	});
});

describe("folder- and kind-limited API keys", () => {
	async function seedSplit() {
		const { team } = await setup();
		const outer = await seedFolder(team.id, "Outer");
		const inner = await seedFolder(team.id, "Inner", outer);
		const deep = await seedFolder(team.id, "Deep", inner);
		const secret = await seedFolder(team.id, "Secret");
		const cut = await seedVideo(inner, { title: "Cut" });
		const deepRaw = await seedVideo(deep, { kind: "raw", title: "Deep raw" });
		const hiddenRaw = await seedVideo(secret, { kind: "raw", title: "Hidden raw" });
		const hiddenCut = await seedVideo(secret, { title: "Hidden cut" });
		await db()
			.insert(videoLinks)
			.values([
				{ cutId: cut, rawId: deepRaw, createdAt: 1 },
				{ cutId: cut, rawId: hiddenRaw, createdAt: 1 },
				{ cutId: hiddenCut, rawId: deepRaw, createdAt: 1 },
			]);
		const key = await createKey({ folderIds: [inner] });
		return { team, outer, inner, deep, secret, cut, deepRaw, hiddenRaw, hiddenCut, key };
	}

	it("lists only what the key can see, whatever the filter", async () => {
		const s = await seedSplit();
		const h = bearer(s.key);
		expect(ids(await list("?sort=title", h))).toEqual([s.cut, s.deepRaw]);
		expect(ids(await list(`?ancestor=${s.outer}&sort=title`, h))).toEqual([s.cut, s.deepRaw]);
		expect(ids(await list(`?ancestor=${s.secret}`, h))).toEqual([]);
		expect(ids(await list(`?folder=${s.secret}`, h))).toEqual([]);
		expect(ids(await list(`?ids=${s.cut},${s.hiddenRaw},${s.hiddenCut}`, h))).toEqual([s.cut]);
		expect(ids(await list(`?linkedTo=${s.cut}`, h))).toEqual([s.deepRaw]);
		// The other end is outside the key: nothing, not even the visible clips it links to.
		expect(ids(await list(`?linkedTo=${s.hiddenCut}`, h))).toEqual([]);
		expect(ids(await list(`?stack=${s.hiddenCut}`, h))).toEqual([]);
	});

	it("trims folder paths and drops hidden links from expansions", async () => {
		const s = await seedSplit();
		const h = bearer(s.key);
		const { video } = await json<{ video: VideoExpanded }>(`/api/videos/${s.cut}?expand=folder,links`, {
			headers: h,
		});
		expect(video.folder?.path).toEqual([{ id: s.inner, name: "Inner" }]);
		expect(video.links?.data.map((v) => v.id)).toEqual([s.deepRaw]);
		const page = await list(`?kind=raw&expand=folder`, h);
		expect(page.data[0]?.folder?.path).toEqual([
			{ id: s.inner, name: "Inner" },
			{ id: s.deep, name: "Deep" },
		]);
		const raw = await json<{ video: VideoExpanded }>(`/api/videos/${s.deepRaw}?expand=links`, { headers: h });
		expect(raw.video.links?.data.map((v) => v.id)).toEqual([s.cut]);
		expect((await call(`/api/videos/${s.hiddenCut}`, { headers: h })).status).toBe(404);
	});

	it("refuses writes outside the key's folders", async () => {
		const s = await seedSplit();
		const h = bearer(s.key);
		const outside = await call("/api/videos", {
			method: "POST",
			headers: h,
			body: { folderId: s.secret, kind: "cut", title: "x" },
		});
		expect(outside.status).toBe(403);
		expect(await errorCode(outside)).toBe("outside_key_constraints");
		const inside = await call("/api/videos", {
			method: "POST",
			headers: h,
			body: { folderId: s.deep, kind: "cut", title: "x" },
		});
		expect(inside.status).toBe(201);
		const bulk = await call("/api/videos/bulk-update", {
			method: "POST",
			headers: h,
			body: { ids: [s.cut, s.hiddenCut], patch: { title: "x" } },
		});
		expect(bulk.status).toBe(403);
		const move = await call(`/api/videos/${s.cut}`, {
			method: "PATCH",
			headers: h,
			body: { folderId: s.secret },
		});
		expect(move.status).toBe(403);
		expect((await call(`/api/videos/${s.hiddenCut}`, { method: "DELETE", headers: h })).status).toBe(404);
	});

	it("applies kind limits to lists and creates", async () => {
		const s = await seedSplit();
		const rawOnly = bearer(await createKey({ videoKinds: ["raw"] }));
		expect(ids(await list("?sort=title", rawOnly))).toEqual([s.deepRaw, s.hiddenRaw]);
		const { video } = await json<{ video: VideoExpanded }>(`/api/videos/${s.deepRaw}?expand=links`, {
			headers: rawOnly,
		});
		expect(video.links?.data).toEqual([]);
		const cut = await call("/api/videos", {
			method: "POST",
			headers: rawOnly,
			body: { folderId: s.inner, kind: "cut", title: "x" },
		});
		expect(cut.status).toBe(403);
	});

	it("needs comments:read to inline comments", async () => {
		const s = await seedSplit();
		const res = await call("/api/keys", {
			method: "POST",
			body: { name: "videos only", scopes: ["videos:read"] },
		});
		const { secret } = (await res.json()) as ApiKeySecretResponse;
		const denied = await call(`/api/videos/${s.cut}?expand=comments.open`, { headers: bearer(secret) });
		expect(denied.status).toBe(403);
		expect(await errorCode(denied)).toBe("insufficient_scope");
		expect((await call(`/api/videos/${s.cut}?expand=links`, { headers: bearer(secret) })).status).toBe(200);
	});
});

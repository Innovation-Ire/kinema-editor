// Versions and variants: POST /videos/:id/versions, POST /videos/:id/variants,
// GET and PATCH (reorder) /videos/:id/versions, and the stack head rule after
// every kind of change (new version, new variant, pick, delete, reorder).
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { ListResponse, VersionGroup, Video, VideoExpanded } from "#shared/contract.ts";
import { getDb } from "../db/client.ts";
import { events, videoLinks, videos } from "../db/schema.ts";
import {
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

const db = () => getDb(env);

async function eventsOf(type: string) {
	return db().select().from(events).where(eq(events.type, type)).orderBy(events.id);
}

async function errorCode(res: Response): Promise<string> {
	return ((await res.json()) as { error: { code: string } }).error.code;
}

async function createVariant(videoId: string, body: Record<string, unknown>): Promise<Video> {
	return (await json<{ video: Video }>(`/api/videos/${videoId}/variants`, { method: "POST", body }, 201))
		.video;
}

async function groups(videoId: string): Promise<ListResponse<VersionGroup>> {
	return json<ListResponse<VersionGroup>>(`/api/videos/${videoId}/versions`);
}

/** [versionNumber, pickedId, variant ids] per version. */
const shape = (list: { data: VersionGroup[] }) =>
	list.data.map((g) => [g.versionNumber, g.pickedId, g.variants.map((v) => v.id)]);

async function headOf(stackId: string): Promise<string[]> {
	const page = await json<ListResponse<Video>>(`/api/videos?stack=${stackId}&latestOnly=true`);
	return page.data.map((v) => v.id);
}

const tick = () => new Promise((r) => setTimeout(r, 2));

describe("POST /videos/:videoId/versions", () => {
	it("adds the next version, moves the head and inherits title, tier and links", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const v1 = await createVideo(folder, { title: "Launch" });
		const raw = await createVideo(folder, { kind: "raw", title: "A001" });
		await json(`/api/videos/${v1.id}/links`, { method: "PUT", body: { videoIds: [raw.id] } });
		await db().update(videos).set({ resolutionTier: "2160p" }).where(eq(videos.id, v1.id));

		const res = await call(`/api/videos/${v1.id}/versions`, { method: "POST", body: {} });
		expect(res.status).toBe(201);
		const { video: v2 } = (await res.json()) as { video: Video };
		expect(v2).toMatchObject({
			stackId: v1.id,
			versionNumber: 2,
			title: "Launch",
			resolutionTier: "2160p",
			folderId: folder,
			status: "uploading",
			isHead: true,
			variant: null,
		});
		expect(res.headers.get("etag")).toBe(`"${v2.etag}"`);
		const links = await json<ListResponse<Video>>(`/api/videos/${v2.id}/links`);
		expect(links.data.map((v) => v.id)).toEqual([raw.id]);

		// From any member of the stack, with a title and a variant label.
		const v3 = await createVersion(v1.id, { title: "Launch final", variant: "Warm" });
		expect(v3).toMatchObject({ versionNumber: 3, title: "Launch final", variant: "Warm" });
		expect(await headOf(v1.id)).toEqual([v3.id]);
		expect((await json<{ video: Video }>(`/api/videos/${v1.id}`)).video.isHead).toBe(false);

		const created = await eventsOf("video.created");
		expect(created.at(-1)?.data).toMatchObject({ video: { id: v3.id }, versionOf: v1.id });
	});

	it("refuses raw clips, viewers and unknown videos", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const raw = await createVideo(folder, { kind: "raw" });
		const res = await call(`/api/videos/${raw.id}/versions`, { method: "POST", body: {} });
		expect(res.status).toBe(400);
		expect(await errorCode(res)).toBe("invalid_version");
		const cut = await createVideo(folder);
		expect(
			(await call(`/api/videos/${cut.id}/versions`, { as: VIEWER, method: "POST", body: {} })).status,
		).toBe(403);
		expect(
			(await call(`/api/videos/${cut.id}/versions`, { as: MEMBER, method: "POST", body: {} })).status,
		).toBe(201);
		expect((await call("/api/videos/nope/versions", { method: "POST", body: {} })).status).toBe(404);
	});

	it("never gives two concurrent versions the same number", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const v1 = await createVideo(folder);
		const created = await Promise.all(Array.from({ length: 5 }, () => createVersion(v1.id)));
		expect(created.map((v) => v.versionNumber).sort()).toEqual([2, 3, 4, 5, 6]);
		const heads = await headOf(v1.id);
		expect(heads).toHaveLength(1);
		expect(created.find((v) => v.versionNumber === 6)?.id).toBe(heads[0]);
	});
});

describe("POST /videos/:videoId/variants", () => {
	it("adds a sibling at the same version; the newest unpicked variant is the head", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const v1 = await createVideo(folder, { title: "Launch" });
		const warm = await createVersion(v1.id, { variant: "Warm" });
		const raw = await createVideo(folder, { kind: "raw" });
		await json(`/api/videos/${warm.id}/links`, { method: "PUT", body: { videoIds: [raw.id] } });
		await tick();

		const steel = await createVariant(warm.id, { variant: "Steel blue" });
		expect(steel).toMatchObject({
			stackId: v1.id,
			versionNumber: 2,
			variant: "Steel blue",
			title: "Launch",
			picked: false,
			isHead: true,
		});
		const links = await json<ListResponse<Video>>(`/api/videos/${steel.id}/links`);
		expect(links.data.map((v) => v.id)).toEqual([raw.id]);
		expect(shape(await groups(v1.id))).toEqual([
			[1, null, [v1.id]],
			[2, null, [warm.id, steel.id]],
		]);
		const [event] = await eventsOf("video.variant.created");
		expect(event?.data).toMatchObject({ video: { id: steel.id }, variantOf: warm.id });

		// A picked variant keeps the head when another variant arrives.
		await json(`/api/videos/${warm.id}`, { method: "PATCH", body: { picked: true } });
		await tick();
		const neutral = await createVariant(steel.id, { variant: "Neutral" });
		expect(neutral.isHead).toBe(false);
		expect(await headOf(v1.id)).toEqual([warm.id]);
		expect(shape(await groups(v1.id))).toEqual([
			[1, null, [v1.id]],
			[2, warm.id, [warm.id, steel.id, neutral.id]],
		]);

		// Variants of an older version never take the head.
		const old = await createVariant(v1.id, { variant: "Alt" });
		expect(old).toMatchObject({ versionNumber: 1, isHead: false });
		expect(await headOf(v1.id)).toEqual([warm.id]);
	});

	it("keeps variant names unique within a version (409 variant_exists)", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const v1 = await createVideo(folder, { variant: "Warm" });
		const dup = await call(`/api/videos/${v1.id}/variants`, { method: "POST", body: { variant: "Warm" } });
		expect(dup.status).toBe(409);
		expect(await errorCode(dup)).toBe("variant_exists");
		// The same name in another version is fine.
		const v2 = await createVersion(v1.id);
		expect((await createVariant(v2.id, { variant: "Warm" })).versionNumber).toBe(2);
		const empty = await call(`/api/videos/${v1.id}/variants`, { method: "POST", body: { variant: "  " } });
		expect(empty.status).toBe(400);
		expect(await db().select().from(videos)).toHaveLength(3);
	});

	it("refuses raw clips and viewers", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const raw = await createVideo(folder, { kind: "raw" });
		const res = await call(`/api/videos/${raw.id}/variants`, { method: "POST", body: { variant: "Graded" } });
		expect(res.status).toBe(400);
		expect(await errorCode(res)).toBe("invalid_version");
		const cut = await createVideo(folder);
		const viewer = await call(`/api/videos/${cut.id}/variants`, {
			as: VIEWER,
			method: "POST",
			body: { variant: "Warm" },
		});
		expect(viewer.status).toBe(403);
	});
});

describe("GET /videos/:videoId/versions", () => {
	it("groups the stack by version, oldest first, with pickedId", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const v1 = await seedVideo(folder, { createdAt: 1 });
		const a = await seedVideo(folder, { stackId: v1, versionNumber: 2, variant: "A", createdAt: 2 });
		const b = await seedVideo(folder, {
			stackId: v1,
			versionNumber: 2,
			variant: "B",
			picked: true,
			createdAt: 3,
		});
		const v3 = await seedVideo(folder, { stackId: v1, versionNumber: 3, createdAt: 4 });
		const list = await groups(b);
		expect(list.nextCursor).toBeNull();
		expect(shape(list)).toEqual([
			[1, null, [v1]],
			[2, b, [a, b]],
			[3, null, [v3]],
		]);
		expect(list.data[2]?.variants[0]?.isHead).toBe(true);

		const { video } = await json<{ video: VideoExpanded }>(`/api/videos/${a}?expand=versions,variants`);
		expect(video.versions?.data.map((g) => g.versionNumber)).toEqual([1, 2, 3]);
		expect(video.variants?.data.map((v) => v.id)).toEqual([a, b]);
		expect((await call("/api/videos/nope/versions")).status).toBe(404);
	});
});

describe("the head rule", () => {
	it("follows deletes: of the head, of a picked variant, of a whole version", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const v1 = await seedVideo(folder, { createdAt: 1 });
		const warm = await seedVideo(folder, { stackId: v1, versionNumber: 2, variant: "Warm", createdAt: 2 });
		const steel = await seedVideo(folder, {
			stackId: v1,
			versionNumber: 2,
			variant: "Steel",
			picked: true,
			createdAt: 3,
		});
		const v3 = await seedVideo(folder, { stackId: v1, versionNumber: 3, createdAt: 4 });
		expect(await headOf(v1)).toEqual([v3]);

		await json(`/api/videos/${v3}`, { method: "DELETE" });
		expect(await headOf(v1)).toEqual([steel]);
		await json(`/api/videos/${steel}`, { method: "DELETE" });
		expect(await headOf(v1)).toEqual([warm]);
		await json(`/api/videos/${warm}`, { method: "DELETE" });
		expect(await headOf(v1)).toEqual([v1]);
		// latestOnly lists show one row per stack throughout.
		const page = await json<ListResponse<Video>>(`/api/videos?folder=${folder}`);
		expect(page.data.map((v) => v.id)).toEqual([v1]);
	});

	it("shows only heads in latestOnly lists, whatever the variants", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const v1 = await createVideo(folder, { title: "Edit" });
		const v2 = await createVersion(v1.id, { variant: "Warm" });
		await tick();
		const steel = await createVariant(v2.id, { variant: "Steel" });
		await createVariant(v1.id, { variant: "Alt" });
		const raw = await createVideo(folder, { kind: "raw" });
		const page = await json<ListResponse<Video>>(`/api/videos?folder=${folder}&sort=title`);
		expect(page.data.map((v) => v.id).sort()).toEqual([steel.id, raw.id].sort());
		const all = await json<ListResponse<Video>>(`/api/videos?folder=${folder}&latestOnly=false`);
		expect(all.data).toHaveLength(5);
	});
});

describe("PATCH /videos/:videoId/versions", () => {
	it("renumbers versions (variants move with theirs) and recomputes the head", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const v1 = await seedVideo(folder, { createdAt: 1 });
		const a = await seedVideo(folder, { stackId: v1, versionNumber: 2, variant: "A", createdAt: 2 });
		const b = await seedVideo(folder, {
			stackId: v1,
			versionNumber: 2,
			variant: "B",
			picked: true,
			createdAt: 3,
		});
		const v3 = await seedVideo(folder, { stackId: v1, versionNumber: 3, createdAt: 4 });
		expect(await headOf(v1)).toEqual([v3]);

		// Move version 2 (named by its unpicked variant) to the top.
		const res = await json<ListResponse<VersionGroup>>(`/api/videos/${v1}/versions`, {
			method: "PATCH",
			body: { order: [v1, v3, a] },
		});
		expect(res.nextCursor).toBeNull();
		expect(shape(res)).toEqual([
			[1, null, [v1]],
			[2, null, [v3]],
			[3, b, [a, b]],
		]);
		expect(await headOf(v1)).toEqual([b]);
		const [event] = await eventsOf("video.updated");
		expect(event?.data).toMatchObject({ order: [v1, v3, a], previous: { order: [v1, a, v3] } });

		// The same order again changes nothing and emits nothing.
		await json(`/api/videos/${v1}/versions`, { method: "PATCH", body: { order: [v1, v3, b] } });
		expect(await eventsOf("video.updated")).toHaveLength(1);

		// Reverse everything.
		const reversed = await json<ListResponse<VersionGroup>>(`/api/videos/${v3}/versions`, {
			method: "PATCH",
			body: { order: [b, v3, v1] },
		});
		expect(shape(reversed)).toEqual([
			[1, b, [a, b]],
			[2, null, [v3]],
			[3, null, [v1]],
		]);
		expect(await headOf(v1)).toEqual([v1]);
	});

	it("rejects orders that miss, repeat or borrow versions", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const v1 = await seedVideo(folder, { createdAt: 1 });
		const a = await seedVideo(folder, { stackId: v1, versionNumber: 2, variant: "A", createdAt: 2 });
		const b = await seedVideo(folder, { stackId: v1, versionNumber: 2, variant: "B", createdAt: 3 });
		const other = await seedVideo(folder);
		for (const order of [[v1], [v1, a, b], [a, v1, other], [v1, v1, a], []]) {
			const res = await call(`/api/videos/${v1}/versions`, { method: "PATCH", body: { order } });
			expect(res.status, JSON.stringify(order)).toBe(400);
			expect(await errorCode(res)).toBe(order.length === 0 ? "invalid_body" : "invalid_order");
		}
		expect(shape(await groups(v1))).toEqual([
			[1, null, [v1]],
			[2, null, [a, b]],
		]);
		const viewer = await call(`/api/videos/${v1}/versions`, {
			as: VIEWER,
			method: "PATCH",
			body: { order: [a, v1] },
		});
		expect(viewer.status).toBe(403);
	});

	it("keeps links and comments with their videos", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "F");
		const v1 = await seedVideo(folder, { createdAt: 1 });
		const v2 = await seedVideo(folder, { stackId: v1, versionNumber: 2, createdAt: 2 });
		const raw = await seedVideo(folder, { kind: "raw" });
		await db().insert(videoLinks).values({ cutId: v1, rawId: raw, createdAt: 1 });
		await json(`/api/videos/${v1}/versions`, { method: "PATCH", body: { order: [v2, v1] } });
		const { video } = await json<{ video: VideoExpanded }>(`/api/videos/${v1}?expand=links`);
		expect(video).toMatchObject({ versionNumber: 2, isHead: true });
		expect(video.links?.data.map((v) => v.id)).toEqual([raw]);
	});
});

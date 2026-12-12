// Multipart uploads through the full app: POST /videos/:id/files/:role/uploads,
// then /uploads/:uploadId/{parts,complete} and DELETE /uploads/:uploadId,
// against the fake R2 and Mux in media-fixtures.ts.
import { env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KinemaEvent } from "#shared/api.ts";
import {
	type ListResponse,
	PART_SIZE_BYTES,
	type Upload,
	type Video,
	type VideoFile,
} from "#shared/contract.ts";
import { objectKeyFor, sanitizeFilename } from "../api/files.ts";
import { getDb } from "../db/client.ts";
import { events, videoFiles, videos } from "../db/schema.ts";
import { MEMBER, resetTables, seedFolder, seedVideo, setup, VIEWER } from "./api-helpers.ts";
import { FakeCloud, mediaApi, seedKey, withKey } from "./media-fixtures.ts";

afterEach(() => {
	vi.unstubAllGlobals();
});

beforeEach(async () => {
	await resetTables();
});

const api = mediaApi();
const db = () => getDb(env);

async function context() {
	const cloud = new FakeCloud();
	cloud.install();
	const { team } = await setup();
	const folderId = await seedFolder(team.id, "Shoot");
	return { cloud, folderId };
}

async function fileRow(videoId: string, role: "source" | "proxy") {
	return await db()
		.select()
		.from(videoFiles)
		.where(and(eq(videoFiles.videoId, videoId), eq(videoFiles.role, role)))
		.get();
}

const start = (videoId: string, role: string, body: Record<string, unknown>, as = MEMBER) =>
	api.call(`/api/videos/${videoId}/files/${role}/uploads`, { method: "POST", as, body });

describe("object keys", () => {
	it("keys by kind, video and role, keeping a readable filename", () => {
		expect(objectKeyFor({ id: "v1", kind: "raw" }, "source", "C0143.MP4")).toBe("raw/v1/source/C0143.MP4");
		expect(objectKeyFor({ id: "v1", kind: "cut" }, "proxy", "dir/../x\ny.mp4")).toBe(
			"cuts/v1/proxy/dir_.._x_y.mp4",
		);
		expect(sanitizeFilename("..")).toBe("file");
	});
});

describe("multipart upload", () => {
	it("start -> sign -> put -> list -> complete ingests the file in Mux", async () => {
		const { cloud, folderId } = await context();
		const videoId = await seedVideo(folderId, { kind: "raw", status: "uploading" });
		await db().update(videos).set({ resolutionTier: "2160p" }).where(eq(videos.id, videoId));
		const sizeBytes = 2 * PART_SIZE_BYTES + 123;

		const { upload } = await api.json<{ upload: Upload }>(
			`/api/videos/${videoId}/files/source/uploads`,
			{ method: "POST", as: MEMBER, body: { filename: "C0143.MP4", contentType: "video/mp4", sizeBytes } },
			201,
		);
		expect(upload).toMatchObject({
			videoId,
			role: "source",
			key: `raw/${videoId}/source/C0143.MP4`,
			sizeBytes,
			partSizeBytes: PART_SIZE_BYTES,
			partCount: 3,
		});
		const base = `/api/uploads/${encodeURIComponent(upload.uploadId)}`;

		// The file shows the upload in progress.
		const before = await api.json<ListResponse<VideoFile>>(`/api/videos/${videoId}/files`);
		expect(before.nextCursor).toBeNull();
		expect(before.data.map((f) => f.role)).toEqual(["source", "proxy"]);
		expect(before.data[0]).toMatchObject({
			status: "uploading",
			method: "multipart",
			uploadId: upload.uploadId,
			uploadedBytes: 0,
			uploadedFraction: 0,
		});

		const { parts } = await api.json<{ parts: { partNumber: number; url: string }[] }>(`${base}/parts`, {
			method: "POST",
			as: MEMBER,
			body: { partNumbers: [1, 2, 3] },
		});
		const sizes = [PART_SIZE_BYTES, PART_SIZE_BYTES, 123];
		const etags: { partNumber: number; etag: string }[] = [];
		for (const p of parts) {
			etags.push({
				partNumber: p.partNumber,
				etag: await cloud.putPart(p.url, sizes[p.partNumber - 1] ?? 0),
			});
		}
		const outOfRange = await api.call(`${base}/parts`, {
			method: "POST",
			as: MEMBER,
			body: { partNumbers: [4] },
		});
		expect(outOfRange.status).toBe(400);

		const listed = await api.json<ListResponse<{ partNumber: number }>>(`${base}/parts`);
		expect(listed).toMatchObject({ nextCursor: null });
		expect(listed.data.map((p) => p.partNumber)).toEqual([1, 2, 3]);
		expect(await fileRow(videoId, "source")).toMatchObject({ uploadedParts: 3, partCount: 3 });
		const progress = await api.json<ListResponse<VideoFile>>(`/api/videos/${videoId}/files`);
		expect(progress.data[0]).toMatchObject({ uploadedBytes: sizeBytes, uploadedFraction: 1 });

		// Missing a part: rejected, upload left intact for a retry.
		const short = await api.call(`${base}/complete`, {
			method: "POST",
			as: MEMBER,
			body: { parts: etags.slice(0, 2) },
		});
		expect(short.status).toBe(400);
		expect(((await short.json()) as { error: { code: string } }).error.code).toBe("incomplete_upload");

		const sha256 = "AB".repeat(32);
		const { video } = await api.json<{ video: Video }>(`${base}/complete`, {
			method: "POST",
			as: MEMBER,
			body: { parts: etags, sha256 },
		});
		expect(cloud.objects.has(`raw/${videoId}/source/C0143.MP4`)).toBe(true);
		expect(video.status).toBe("processing");
		expect(video.source).toMatchObject({
			status: "ready",
			method: "multipart",
			sha256: sha256.toLowerCase(),
			uploadId: null,
			uploadedBytes: null,
		});

		const row = await db().select().from(videos).where(eq(videos.id, videoId)).get();
		expect(row).toMatchObject({ status: "processing", muxInputRole: "source", errorMessage: null });
		const asset = cloud.assets.get(row?.muxAssetId ?? "");
		expect(asset).toMatchObject({ passthrough: videoId, tier: "2160p" });
		const input = new URL(asset?.inputUrl ?? "");
		expect(input.pathname).toBe(`/kinema-test/raw/${videoId}/source/C0143.MP4`);
		expect(input.searchParams.get("X-Amz-Expires")).toBe(String(24 * 60 * 60));

		const completed = await db().select().from(events).where(eq(events.type, "video.upload.completed")).all();
		expect(completed).toHaveLength(1);
		expect((completed[0]?.data as KinemaEvent["data"]).role).toBe("source");
		expect((completed[0]?.data as KinemaEvent["data"]).method).toBe("multipart");

		// The upload is gone once complete.
		expect((await api.call(`${base}/parts`)).status).toBe(404);
	});

	it("uses the part size the client chose, within R2's limits", async () => {
		const { cloud, folderId } = await context();
		const videoId = await seedVideo(folderId, { status: "uploading" });
		const MiB = 1024 ** 2;
		const sizeBytes = 2 * 8 * MiB + 5;
		const { upload } = await api.json<{ upload: Upload }>(
			`/api/videos/${videoId}/files/proxy/uploads`,
			{
				method: "POST",
				body: { filename: "p.mp4", contentType: "video/mp4", sizeBytes, partSizeBytes: 8 * MiB },
			},
			201,
		);
		expect(upload).toMatchObject({ partSizeBytes: 8 * MiB, partCount: 3 });
		expect(await fileRow(videoId, "proxy")).toMatchObject({ partSizeBytes: 8 * MiB, partCount: 3 });

		const base = `/api/uploads/${encodeURIComponent(upload.uploadId)}`;
		const { parts } = await api.json<{ parts: { partNumber: number; url: string }[] }>(`${base}/parts`, {
			method: "POST",
			body: { partNumbers: [1, 2, 3] },
		});
		const sizes = [8 * MiB, 8 * MiB, 5];
		const etags = [];
		for (const p of parts)
			etags.push({
				partNumber: p.partNumber,
				etag: await cloud.putPart(p.url, sizes[p.partNumber - 1] ?? 0),
			});
		const { video } = await api.json<{ video: Video }>(`${base}/complete`, {
			method: "POST",
			body: { parts: etags },
		});
		expect(video.proxy).toMatchObject({ status: "ready", method: "multipart" });

		// Below R2's 5 MiB minimum, above its 5 GiB maximum, or over 10,000 parts: refused.
		const other = await seedVideo(folderId, { status: "uploading" });
		const body = { filename: "a.mp4", contentType: "video/mp4", sizeBytes: 100 };
		expect((await start(other, "source", { ...body, partSizeBytes: MiB })).status).toBe(400);
		expect((await start(other, "source", { ...body, partSizeBytes: 6 * 1024 ** 3 })).status).toBe(400);
		const tooMany = await start(other, "source", {
			...body,
			sizeBytes: 10_001 * 5 * MiB,
			partSizeBytes: 5 * MiB,
		});
		expect(tooMany.status).toBe(400);
		expect(((await tooMany.json()) as { error: { code: string } }).error.code).toBe("too_many_parts");
	});

	it("rejects a part whose size doesn't match the plan", async () => {
		const { cloud, folderId } = await context();
		const videoId = await seedVideo(folderId, { status: "uploading" });
		const { upload } = await api.json<{ upload: Upload }>(
			`/api/videos/${videoId}/files/proxy/uploads`,
			{
				method: "POST",
				body: { filename: "p.mp4", contentType: "video/mp4", sizeBytes: PART_SIZE_BYTES + 10 },
			},
			201,
		);
		const base = `/api/uploads/${encodeURIComponent(upload.uploadId)}`;
		const { parts } = await api.json<{ parts: { partNumber: number; url: string }[] }>(`${base}/parts`, {
			method: "POST",
			body: { partNumbers: [1, 2] },
		});
		const etags = [];
		for (const p of parts) etags.push({ partNumber: p.partNumber, etag: await cloud.putPart(p.url, 10) });
		const res = await api.call(`${base}/complete`, { method: "POST", body: { parts: etags } });
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: { code: string } }).error.code).toBe("part_size_mismatch");
		expect(cloud.assets.size).toBe(0);
	});

	it("restarting aborts the previous upload; abort marks the file missing and fails an empty video", async () => {
		const { cloud, folderId } = await context();
		const videoId = await seedVideo(folderId, { status: "uploading" });
		const body = { filename: "a.mp4", contentType: "video/mp4", sizeBytes: 100 };
		const first = ((await (await start(videoId, "source", body)).json()) as { upload: Upload }).upload;
		const second = ((await (await start(videoId, "source", body)).json()) as { upload: Upload }).upload;
		expect(second.uploadId).not.toBe(first.uploadId);
		expect(cloud.aborted).toEqual([first.uploadId]);
		// The replaced upload's id no longer resolves.
		expect((await api.call(`/api/uploads/${encodeURIComponent(first.uploadId)}/parts`)).status).toBe(404);

		const { video } = await api.json<{ video: Video }>(
			`/api/uploads/${encodeURIComponent(second.uploadId)}`,
			{
				method: "DELETE",
				as: MEMBER,
			},
		);
		expect(video).toMatchObject({ status: "failed", errorMessage: "Upload cancelled." });
		expect(video.source).toMatchObject({ status: "missing", uploadId: null });
		expect(cloud.aborted).toEqual([first.uploadId, second.uploadId]);
		expect(await fileRow(videoId, "source")).toMatchObject({ status: "missing", uploadId: null, key: null });
		expect(
			(await api.call(`/api/uploads/${encodeURIComponent(second.uploadId)}`, { method: "DELETE" })).status,
		).toBe(404);

		// Starting again revives it.
		expect((await start(videoId, "source", body)).status).toBe(201);
		expect((await db().select().from(videos).where(eq(videos.id, videoId)).get())?.status).toBe("uploading");
	});

	it("refuses a file that is already ready", async () => {
		const { folderId } = await context();
		const videoId = await seedVideo(folderId);
		await db()
			.update(videoFiles)
			.set({ status: "ready", key: "cuts/x/source/a.mp4" })
			.where(and(eq(videoFiles.videoId, videoId), eq(videoFiles.role, "source")));
		const res = await start(videoId, "source", {
			filename: "a.mp4",
			contentType: "video/mp4",
			sizeBytes: 100,
		});
		expect(res.status).toBe(409);
		expect(((await res.json()) as { error: { code: string } }).error.code).toBe("file_exists");
	});

	it("stores the probed size at start; a restart overwrites it and omitting it clears it", async () => {
		const { folderId } = await context();
		const videoId = await seedVideo(folderId, { status: "uploading" });
		const begin = (extra: Record<string, unknown>) =>
			start(videoId, "source", { filename: "a.mp4", contentType: "video/mp4", sizeBytes: 100, ...extra });
		const sizeOf = async () => {
			const { data } = await api.json<ListResponse<VideoFile>>(`/api/videos/${videoId}/files`);
			return { width: data[0]?.width, height: data[0]?.height };
		};
		expect((await begin({ width: 1920, height: 1080 })).status).toBe(201);
		expect(await sizeOf()).toEqual({ width: 1920, height: 1080 });
		expect((await begin({ width: 2160, height: 3840 })).status).toBe(201);
		expect(await sizeOf()).toEqual({ width: 2160, height: 3840 });
		expect((await begin({})).status).toBe(201);
		expect(await sizeOf()).toEqual({ width: null, height: null });
		expect((await begin({ width: 20_000, height: 1080 })).status).toBe(400);
	});

	it("viewers can't upload and unknown roles or videos 404", async () => {
		const { folderId } = await context();
		const videoId = await seedVideo(folderId, { status: "uploading" });
		const body = { filename: "a.mp4", contentType: "video/mp4", sizeBytes: 100 };
		expect((await start(videoId, "source", body, VIEWER)).status).toBe(403);
		expect((await start(videoId, "master", body)).status).toBe(404);
		expect((await start("nope", "source", body)).status).toBe(404);
	});
});

describe("upload scopes", () => {
	it("lists parts with a videos:read key; signing needs uploads:write", async () => {
		const { folderId } = await context();
		const videoId = await seedVideo(folderId, { status: "uploading" });
		const { upload } = await api.json<{ upload: Upload }>(
			`/api/videos/${videoId}/files/source/uploads`,
			{ method: "POST", body: { filename: "a.mp4", contentType: "video/mp4", sizeBytes: 100 } },
			201,
		);
		const base = `/api/uploads/${encodeURIComponent(upload.uploadId)}`;
		const reader = await seedKey(MEMBER, ["videos:read"]);
		const listed = await api.json<ListResponse<unknown>>(`${base}/parts`, withKey(reader));
		expect(listed).toEqual({ data: [], nextCursor: null });
		const sign = await api.call(
			`${base}/parts`,
			withKey(reader, { method: "POST", body: { partNumbers: [1] } }),
		);
		expect(sign.status).toBe(403);
		expect(((await sign.json()) as { error: { code: string } }).error.code).toBe("insufficient_scope");

		const writer = await seedKey(MEMBER, ["uploads:write"]);
		const signed = await api.call(
			`${base}/parts`,
			withKey(writer, { method: "POST", body: { partNumbers: [1] } }),
		);
		expect(signed.status).toBe(200);
	});

	it("hides another folder's uploads from a folder-limited key", async () => {
		const { folderId } = await context();
		const { team } = await setup();
		const other = await seedFolder(team.id, "Elsewhere");
		const videoId = await seedVideo(folderId, { status: "uploading" });
		const { upload } = await api.json<{ upload: Upload }>(
			`/api/videos/${videoId}/files/source/uploads`,
			{ method: "POST", body: { filename: "a.mp4", contentType: "video/mp4", sizeBytes: 100 } },
			201,
		);
		const limited = await seedKey(MEMBER, ["videos:read"], { folderIds: [other] });
		const res = await api.call(`/api/uploads/${encodeURIComponent(upload.uploadId)}/parts`, withKey(limited));
		expect(res.status).toBe(404);
	});
});

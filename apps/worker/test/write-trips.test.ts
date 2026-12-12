// D1 round trips of the common writes, from the Server-Timing header
// (apps/worker/timing.ts): each sequential trip costs ~20 ms on prod, so these are
// ceilings to keep, like the read ops' d1_trips in the API bench.
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PART_SIZE_BYTES, type Upload } from "#shared/contract.ts";
import { getDb } from "../db/client.ts";
import { videos } from "../db/schema.ts";
import { MEMBER, resetTables, seedFolder, seedVideo, setup } from "./api-helpers.ts";
import { FakeCloud, mediaApi } from "./media-fixtures.ts";

afterEach(() => {
	vi.unstubAllGlobals();
});

beforeEach(async () => {
	await resetTables();
});

const api = mediaApi();

function trips(res: Response): number {
	const d1 = /d1;dur=[\d.]+;desc="\d+ queries, (\d+) trips?[,"]/.exec(res.headers.get("server-timing") ?? "");
	return d1 ? Number(d1[1]) : 0;
}

async function measured(
	path: string,
	method: string,
	body: unknown,
	status: number,
): Promise<[number, unknown]> {
	const res = await api.call(path, { method, as: MEMBER, body });
	const json = await res.json();
	expect(res.status, JSON.stringify(json)).toBe(status);
	return [trips(res), json];
}

describe("D1 round trips of writes", () => {
	it("comments.create, videos.update, uploads start / sign / complete", async () => {
		const cloud = new FakeCloud();
		cloud.install();
		const { team } = await setup();
		const folderId = await seedFolder(team.id, "Shoot");
		const cut = await seedVideo(folderId, { kind: "cut", status: "ready" });
		const raw = await seedVideo(folderId, { kind: "raw", status: "uploading" });
		await getDb(env).update(videos).set({ resolutionTier: "1080p" }).where(eq(videos.id, raw));
		const counts: Record<string, number> = {};

		[counts["comments.create"]] = await measured(
			"/api/comments",
			"POST",
			{ videoId: cut, text: "a note", timestampSeconds: 3 },
			201,
		);
		[counts["videos.update"]] = await measured(`/api/videos/${cut}`, "PATCH", { title: "renamed" }, 200);
		const sizeBytes = PART_SIZE_BYTES + 10;
		const [startTrips, started] = await measured(
			`/api/videos/${raw}/files/source/uploads`,
			"POST",
			{ filename: "A001.MP4", contentType: "video/mp4", sizeBytes },
			201,
		);
		counts["uploads.start"] = startTrips;
		const { upload } = started as { upload: Upload };
		const base = `/api/uploads/${encodeURIComponent(upload.uploadId)}`;
		const [signTrips, signed] = await measured(`${base}/parts`, "POST", { partNumbers: [1, 2] }, 200);
		counts["uploads.sign_parts"] = signTrips;
		const sizes = [PART_SIZE_BYTES, 10];
		const parts: { partNumber: number; etag: string }[] = [];
		for (const p of (signed as { parts: { partNumber: number; url: string }[] }).parts) {
			parts.push({
				partNumber: p.partNumber,
				etag: await cloud.putPart(p.url, sizes[p.partNumber - 1] ?? 0),
			});
		}
		[counts["uploads.complete"]] = await measured(`${base}/complete`, "POST", { parts }, 200);

		// Access identity: 2 of each are auth (JWT user upsert batch, then the request's own reads).
		// Round 3 started at 6, 10, 5, 5, 15; uploads.complete was 12 before
		// round 4 (one batch marks the file ready and reads it back; one signal;
		// the response reuses the video.processing event's shaping).
		expect(counts).toEqual({
			"comments.create": 4,
			"videos.update": 4,
			"uploads.start": 4,
			"uploads.sign_parts": 4,
			"uploads.complete": 8,
		});
	});
});

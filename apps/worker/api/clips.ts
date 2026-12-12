// Clip export routes: a time range of a video as a review MP4 (cut by the
// video provider) or as a byte range of the original file. Registry:
// shared/operations/storage.ts; clip rows, names and signing:
// apps/worker/media/clips.ts.
//
// Key constraints: videoId and clipId resolve through apps/worker/api/enforce.ts.
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { type Clip, createClipBody } from "#shared/schemas/storage.ts";
import type { VideoRow } from "../db/client.ts";
import { clips } from "../db/schema/storage.ts";
import { projects, videos } from "../db/schema.ts";
import { emitEvent } from "../events/emit.ts";
import { type AppEnv, apiError, newId } from "../http.ts";
import {
	CLIP_POLL_INTERVAL_MS,
	type ClipRow,
	clipFilename,
	refreshReviewClip,
	reviewClipFilename,
	toClip,
} from "../media/clips.ts";
import { mp4RangeHint, r2Reader } from "../media/mp4-index.ts";
import { videoProvider } from "../video/select.ts";
import { getVideoOr404, parseBody, requireWrite } from "./access.ts";
import { isDryRun } from "./conventions.ts";
import { getFile } from "./files.ts";
import { requireReadyFile } from "./storage-classes.ts";
import { folderTeamId } from "./video-store.ts";

export const clipsRoutes = new Hono<AppEnv>();

/**
 * A clip as events carry it: no signed URL (GET /clips/:clipId signs a fresh
 * one) and no ffmpeg command, which embeds that URL.
 */
function eventClip(clip: Clip): Clip {
	return {
		...clip,
		url: null,
		expiresAt: null,
		original: clip.original ? { ...clip.original, ffmpeg: "" } : null,
	};
}

async function clipEvent(c: Context<AppEnv>, video: VideoRow, clip: Clip): Promise<void> {
	const teamId = await folderTeamId(c.var.db, video.projectId);
	if (!teamId) return;
	emitEvent(c, {
		type: "clip.ready",
		teamId,
		folderId: video.projectId,
		videoId: video.id,
		data: { clip: eventClip(clip) },
	});
}

const ORIGINAL_INDEXABLE = /\.(mp4|mov|m4v)$/i;

// POST /videos/:videoId/clips
clipsRoutes.post("/videos/:videoId/clips", async (c) => {
	const { db, user, principal } = c.var;
	requireWrite(user);
	const video = await getVideoOr404(db, c.req.param("videoId"));
	const body = await parseBody(c, createClipBody);
	if (video.durationSeconds !== null && body.end > video.durationSeconds + 0.001) {
		apiError(400, "invalid_body", `end: the video is ${video.durationSeconds} seconds long.`);
	}
	const now = Date.now();
	const id = `clp_${newId()}`;
	const source = await getFile(db, video.id, "source");
	const base = {
		id,
		videoId: video.id,
		source: body.source,
		startSeconds: body.start,
		endSeconds: body.end,
		requestedByUserId: principal.user.id,
		requestedByKeyId: principal.key?.id ?? null,
		createdAt: now,
		updatedAt: now,
	};
	let row: ClipRow;
	if (body.source === "review") {
		if (video.status !== "ready" || !video.muxAssetId) {
			apiError(
				409,
				"not_ready",
				"The video isn't playable yet, so there's nothing to cut a review clip from.",
			);
		}
		let created: { assetId: string; playbackId: string | null };
		try {
			created = await videoProvider(c.env).createClip({
				sourceAssetId: video.muxAssetId,
				start: body.start,
				end: body.end,
				clipId: id,
			});
		} catch (error) {
			console.error("mux clip create failed", video.id, error);
			apiError(502, "mux_error", error instanceof Error ? error.message : "Mux didn't create the clip.");
		}
		row = await db
			.insert(clips)
			.values({
				...base,
				status: "preparing",
				muxAssetId: created.assetId,
				muxPlaybackId: created.playbackId,
				filename: reviewClipFilename(video.title, body.start, body.end),
			})
			.returning()
			.get();
	} else {
		const file = requireReadyFile(source, "source");
		let rangeHint: ClipRow["rangeHint"] = null;
		if (file.sizeBytes && ORIGINAL_INDEXABLE.test(file.filename ?? file.key)) {
			try {
				const hint = await mp4RangeHint(
					r2Reader(c.env.BUCKET, file.key),
					file.sizeBytes,
					body.start,
					body.end,
				);
				rangeHint = { byteRange: hint.byteRange, allIntra: hint.allIntra };
			} catch (error) {
				console.warn("mp4 range hint failed", video.id, error);
			}
		}
		const range = rangeHint?.byteRange;
		row = await db
			.insert(clips)
			.values({
				...base,
				status: "ready",
				key: file.key,
				filename: clipFilename(file.filename, body.start, body.end, video.title),
				sizeBytes: range ? range.end - range.start + 1 : null,
				rangeHint,
				readyAt: now,
			})
			.returning()
			.get();
	}
	const clip = await toClip(c.env, row, video, source);
	if (clip.status === "ready") await clipEvent(c, video, clip);
	return c.json({ clip }, 201);
});

// GET /clips/:clipId
clipsRoutes.get("/clips/:clipId", async (c) => {
	const db = c.var.db;
	let row = await db
		.select()
		.from(clips)
		.where(eq(clips.id, c.req.param("clipId")))
		.get();
	if (!row) apiError(404, "not_found", "Clip not found.");
	const video = await getVideoOr404(db, row.videoId);
	if (row.status === "preparing" && (row.lastPolledAt ?? 0) < Date.now() - CLIP_POLL_INTERVAL_MS) {
		const refreshed = await refreshReviewClip(c.env, db, row);
		row = refreshed.row;
		if (refreshed.becameReady) {
			await clipEvent(c, video, await toClip(c.env, row, video, await getFile(db, video.id, "source")));
		}
	}
	return c.json({ clip: await toClip(c.env, row, video, await getFile(db, video.id, "source")) });
});

// DELETE /clips/:clipId[?dryRun=true]
// Original clips point into the original file (row.key is the file's key), so
// nothing in R2 belongs to a clip: only a review clip's Mux asset goes.
clipsRoutes.delete("/clips/:clipId", async (c) => {
	const db = c.var.db;
	requireWrite(c.var.user);
	const dryRun = isDryRun(c);
	const found = await db
		.select({ clip: clips, video: videos, teamId: projects.teamId })
		.from(clips)
		.innerJoin(videos, eq(videos.id, clips.videoId))
		.innerJoin(projects, eq(projects.id, videos.projectId))
		.where(eq(clips.id, c.req.param("clipId")))
		.get();
	if (!found) apiError(404, "not_found", "Clip not found.");
	const { clip: row, video, teamId } = found;
	// As it was, without a URL: the clip is going away, so nothing is signed.
	const unsigned = await toClip(c.env, { ...row, status: "expired" }, video, undefined);
	const clip = { ...unsigned, status: row.status };
	const muxAsset = row.source === "review" && !!row.muxAssetId && row.status !== "expired";
	if (!dryRun) {
		if (muxAsset && row.muxAssetId) {
			try {
				await videoProvider(c.env).deleteClip(row.muxAssetId);
			} catch (error) {
				console.error("mux clip delete failed", row.id, error);
				apiError(502, "mux_error", error instanceof Error ? error.message : "Mux didn't delete the clip.");
			}
		}
		await db.delete(clips).where(eq(clips.id, row.id)).run();
		emitEvent(c, {
			type: "clip.deleted",
			teamId,
			folderId: video.projectId,
			videoId: video.id,
			data: { clip: eventClip(clip) },
		});
	}
	return c.json({ id: row.id, dryRun, deleted: !dryRun, clip, removes: { muxAsset } });
});

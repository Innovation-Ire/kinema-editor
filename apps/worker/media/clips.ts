// Clip export (POST /videos/:id/clips, GET /clips/:id).
//
// review: a clip asset the video provider cuts from the video's asset, with
// an MP4 rendition (VideoProvider.createClip / pollClip; for Mux see
// apps/worker/mux/client.ts). The MP4 is a signed URL (VideoProvider.renditionUrl).
// Clip assets cost encoding and storage, so they are deleted
// CLIP_RETENTION_MS after ready.
//
// original: no job. A signed R2 URL, the range's camera timecode, the byte
// range of its samples (apps/worker/media/mp4-index.ts) and an ffmpeg command.
import { and, eq, sql } from "drizzle-orm";
import { sourceTimecodeAt } from "#shared/camera.ts";
import { CLIP_RETENTION_MS, type Clip } from "#shared/schemas/storage.ts";
import { formatFullTimecode } from "#shared/timecode.ts";
import { parseCamera } from "../api/mappers.ts";
import { folderTeamId } from "../api/video-store.ts";
import type { Db, VideoFileRow, VideoRow } from "../db/client.ts";
import { clips } from "../db/schema/storage.ts";
import { videos } from "../db/schema.ts";
import { emitEventFromEnv } from "../events/emit.ts";
import { presignGet } from "../storage/r2.ts";
import { type ClipPoll, VideoProviderError } from "../video/provider.ts";
import { videoProvider } from "../video/select.ts";

export type ClipRow = typeof clips.$inferSelect;

export const ORIGINAL_URL_TTL_SECONDS = 60 * 60;
export const REVIEW_URL_TTL_SECONDS = 6 * 60 * 60;
/** GET /clips/:id asks the provider again at most this often while a clip is preparing. */
export const CLIP_POLL_INTERVAL_MS = 5_000;
/** A review clip still preparing after this long has failed. */
export const CLIP_PREPARE_TIMEOUT_MS = 6 * 3_600_000;

// ---------------------------------------------------------------------------
// Shaping

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const seconds = (n: number) => String(Math.round(n * 1000) / 1000);

/** "C0040.MP4" + 600..640 -> "C0040_600-640.mp4" (same container as the source). */
export function clipFilename(filename: string | null, start: number, end: number, fallback: string): string {
	const base = filename ?? fallback;
	const dot = base.lastIndexOf(".");
	const stem = (dot > 0 ? base.slice(0, dot) : base).replace(/[^\w.-]+/g, "_").slice(0, 80) || "clip";
	const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "mp4";
	return `${stem}_${seconds(start)}-${seconds(end)}.${/^(mp4|mov|m4v|mxf)$/.test(ext) ? ext : "mp4"}`;
}

/**
 * The ffmpeg command an agent runs to pull the range out of the original.
 * Input-side -ss/-to make ffmpeg seek with the file's index and range-read
 * only what it needs over HTTP. Video and audio only: Sony's rtmd metadata
 * track can't be stream-copied into MP4 (checked with ffmpeg 9.1 on FX3
 * XAVC S-I files).
 */
export function ffmpegCommand(url: string, start: number, end: number, output: string): string {
	return `ffmpeg -ss ${seconds(start)} -to ${seconds(end)} -i ${shellQuote(url)} -map 0:v -map '0:a?' -c copy ${shellQuote(output)}`;
}

export function originalNote(allIntra: boolean | null, hasRange: boolean): string {
	const cut =
		allIntra === true
			? "Every frame is a keyframe (intra-frame codec), so stream copy cuts on the exact frames."
			: allIntra === false
				? "Long-GOP video: stream copy starts at the keyframe before start; re-encode (drop -c copy) for an exact first frame."
				: "The codec's keyframe spacing is unknown; stream copy starts at the keyframe at or before start.";
	const range = hasRange
		? " byteRange spans the range's samples (video and interleaved audio); ffmpeg range-reads the file's index and about this span, not the whole file."
		: " No byte range: the file isn't an MP4/MOV whose index could be read.";
	return cut + range;
}

/** A clip row as the API returns it, with a fresh signed URL when ready. */
export async function toClip(
	env: Env,
	row: ClipRow,
	video: Pick<VideoRow, "frameRate">,
	file: Pick<VideoFileRow, "camera"> | undefined,
	now = Date.now(),
): Promise<Clip> {
	let url: string | null = null;
	let expiresAt: number | null = null;
	if (row.status === "ready") {
		if (row.source === "review" && row.muxPlaybackId && row.renditionName) {
			expiresAt = now + REVIEW_URL_TTL_SECONDS * 1000;
			url = await videoProvider(env).renditionUrl(row.muxPlaybackId, row.renditionName, expiresAt);
		} else if (row.source === "original" && row.key) {
			expiresAt = now + ORIGINAL_URL_TTL_SECONDS * 1000;
			url = await presignGet(env, row.key, { expiresInSeconds: ORIGINAL_URL_TTL_SECONDS });
		}
	}
	const camera = parseCamera(file?.camera);
	const tcStart = sourceTimecodeAt(camera, row.startSeconds, video.frameRate);
	const tcEnd = sourceTimecodeAt(camera, row.endSeconds, video.frameRate);
	const hint = row.rangeHint;
	return {
		id: row.id,
		videoId: row.videoId,
		source: row.source,
		start: row.startSeconds,
		end: row.endSeconds,
		status: row.status,
		url,
		expiresAt,
		filename: row.filename,
		sizeBytes: row.sizeBytes,
		sourceTimecode: tcStart && tcEnd ? { start: tcStart, end: tcEnd } : null,
		original:
			row.source === "original"
				? {
						byteRange: hint?.byteRange ?? null,
						allIntra: hint?.allIntra ?? null,
						ffmpeg: ffmpegCommand(
							url ?? "<signed url: GET /clips/:clipId>",
							row.startSeconds,
							row.endSeconds,
							row.filename ?? "clip.mp4",
						),
						note: originalNote(hint?.allIntra ?? null, !!hint?.byteRange),
					}
				: null,
		error: row.error,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		readyAt: row.readyAt,
	};
}

/** "Launch film 00:00:12.000-00:00:27.500.mp4" for a review clip. */
export function reviewClipFilename(title: string, start: number, end: number): string {
	const safe =
		title
			.replace(/[^\w .-]+/g, "_")
			.trim()
			.slice(0, 80) || "clip";
	return `${safe} ${formatFullTimecode(start, null)}-${formatFullTimecode(end, null)}.mp4`;
}

/**
 * Brings a preparing review clip up to date with the provider. Returns the
 * row after, and whether it just became ready (the caller emits clip.ready).
 */
export async function refreshReviewClip(
	env: Env,
	db: Db,
	row: ClipRow,
	now = Date.now(),
): Promise<{ row: ClipRow; becameReady: boolean }> {
	if (row.source !== "review" || row.status !== "preparing" || !row.muxAssetId)
		return { row, becameReady: false };
	let poll: ClipPoll;
	try {
		poll = await videoProvider(env).pollClip(row.muxAssetId);
	} catch (error) {
		if (error instanceof VideoProviderError && error.status === 404) {
			poll = { status: "failed", error: "The Mux clip asset no longer exists." };
		} else {
			console.warn("clip poll failed", row.id, error);
			await db.update(clips).set({ lastPolledAt: now }).where(eq(clips.id, row.id)).run();
			return { row: { ...row, lastPolledAt: now }, becameReady: false };
		}
	}
	let set: Partial<ClipRow> = { lastPolledAt: now };
	if (poll.status === "ready") {
		set = {
			...set,
			status: "ready",
			muxPlaybackId: poll.playbackId,
			renditionName: poll.renditionName,
			sizeBytes: poll.sizeBytes,
			readyAt: now,
			updatedAt: now,
			error: null,
		};
	} else if (poll.status === "failed") {
		set = { ...set, status: "failed", error: poll.error, updatedAt: now };
	} else if (now - row.createdAt > CLIP_PREPARE_TIMEOUT_MS) {
		set = { ...set, status: "failed", error: "Mux didn't finish the clip in time.", updatedAt: now };
	} else if (poll.playbackId && !row.muxPlaybackId) {
		set = { ...set, muxPlaybackId: poll.playbackId };
	}
	// Compare-and-set on status so two pollers don't both announce it.
	const updated = await db
		.update(clips)
		.set(set)
		.where(and(eq(clips.id, row.id), eq(clips.status, "preparing")))
		.returning()
		.get();
	if (!updated) {
		const current = await db.select().from(clips).where(eq(clips.id, row.id)).get();
		return { row: current ?? row, becameReady: false };
	}
	return { row: updated, becameReady: updated.status === "ready" };
}

// ---------------------------------------------------------------------------
// Cron

/** Cron: bring preparing review clips up to date, expire old ones, and announce the newly ready. */
export async function sweepClips(
	env: Env,
	db: Db,
	now = Date.now(),
): Promise<{ ready: number; expired: number }> {
	let ready = 0;
	let expired = 0;
	const preparing = await db.select().from(clips).where(eq(clips.status, "preparing")).limit(50).all();
	for (const row of preparing) {
		const refreshed = await refreshReviewClip(env, db, row, now);
		if (!refreshed.becameReady) continue;
		ready++;
		const video = await db.select().from(videos).where(eq(videos.id, row.videoId)).get();
		const teamId = video ? await folderTeamId(db, video.projectId) : null;
		if (!video || !teamId) continue;
		const clip = await toClip(env, refreshed.row, video, undefined, now);
		await emitEventFromEnv(env, db, {
			type: "clip.ready",
			teamId,
			folderId: video.projectId,
			videoId: video.id,
			data: { clip: { ...clip, url: null, expiresAt: null } },
			actor: refreshed.row.requestedByUserId
				? { userId: refreshed.row.requestedByUserId, keyId: refreshed.row.requestedByKeyId }
				: null,
		});
	}
	const old = await db
		.select()
		.from(clips)
		.where(
			and(
				eq(clips.source, "review"),
				eq(clips.status, "ready"),
				sql`${clips.readyAt} < ${now - CLIP_RETENTION_MS}`,
			),
		)
		.limit(50)
		.all();
	for (const row of old) {
		try {
			if (row.muxAssetId) await videoProvider(env).deleteClip(row.muxAssetId);
			await db.update(clips).set({ status: "expired", updatedAt: now }).where(eq(clips.id, row.id)).run();
			expired++;
		} catch (error) {
			console.warn("clip expiry failed", row.id, error);
		}
	}
	return { ready, expired };
}

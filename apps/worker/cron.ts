// Scheduled jobs (see wrangler.jsonc triggers). Owned by the uploads/Mux
// workstream; event-log and audit-log retention by the events workstream.
// Each job is idempotent; an overlapping run only repeats work.
// Adapted from pingdotgg/lawn (MIT): convex/crons.ts and convex/videoActions.ts
// (sweepStaleUploads, sweepMuxAssetStatuses).
import { and, eq, isNotNull, isNull, lt, or } from "drizzle-orm";
import { sweepAttachments } from "./api/attachment-store.ts";
import { purgeExpiredIdempotencyKeys } from "./api/idempotency.ts";
import { purgeExpiredTrash } from "./api/trash.ts";
import { type Db, getDb } from "./db/client.ts";
import { videoFiles, videos } from "./db/schema.ts";
import { pruneAuditLog, pruneEventLog } from "./events/retention.ts";
import { sweepClips } from "./media/clips.ts";
import { applyMuxAsset, failIfNothingLeft, signalVideoChanged } from "./media/process.ts";
import { runStorageHourly } from "./storage/jobs.ts";
import { abortMultipart } from "./storage/r2.ts";
import { type VideoAsset, VideoProviderError } from "./video/provider.ts";
import { videoProvider } from "./video/select.ts";

export const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000;
export const MUX_POLL_INTERVAL_MS = 5 * 60 * 1000;
const STALE_UPLOAD_BATCH = 50;
const MUX_POLL_BATCH = 25;

const MISSING_ASSET: VideoAsset = {
	id: "",
	status: "errored",
	playbackId: null,
	durationSeconds: null,
	width: null,
	height: null,
	frameRate: null,
	codec: null,
	errorMessage: "The Mux asset no longer exists.",
};

/** Uploads with no progress (no part signed or listed) for 24h: abort and mark failed. */
export async function sweepStaleUploads(env: Env, db: Db, now = Date.now()): Promise<number> {
	const stale = await db
		.select()
		.from(videoFiles)
		.where(and(eq(videoFiles.status, "uploading"), lt(videoFiles.updatedAt, now - STALE_UPLOAD_MS)))
		.limit(STALE_UPLOAD_BATCH)
		.all();
	let reclaimed = 0;
	for (const file of stale) {
		try {
			// Claim first (compare-and-set on updatedAt) so a client resuming right now wins.
			const claimed = await db
				.update(videoFiles)
				.set({ status: "failed", uploadId: null, updatedAt: now })
				.where(
					and(
						eq(videoFiles.videoId, file.videoId),
						eq(videoFiles.role, file.role),
						eq(videoFiles.status, "uploading"),
						eq(videoFiles.updatedAt, file.updatedAt),
					),
				)
				.returning({ videoId: videoFiles.videoId })
				.get();
			if (!claimed) continue;
			if (file.key && file.uploadId) await abortMultipart(env, file.key, file.uploadId);
			await failIfNothingLeft(db, file.videoId, "The upload stopped and didn't finish within 24 hours.", env);
			const video = await db
				.select({ id: videos.id, projectId: videos.projectId })
				.from(videos)
				.where(eq(videos.id, file.videoId))
				.get();
			if (video) await signalVideoChanged(env, db, video);
			reclaimed++;
		} catch (error) {
			console.error("stale upload sweep failed", file.videoId, file.role, error);
		}
	}
	return reclaimed;
}

/** Backup for the webhook: poll assets still processing (and pending reprocesses) not polled in 5 minutes. */
export async function reconcileMuxAssets(env: Env, db: Db, now = Date.now()): Promise<number> {
	const due = await db
		.select()
		.from(videos)
		.where(
			and(
				or(
					and(eq(videos.status, "processing"), isNotNull(videos.muxAssetId)),
					isNotNull(videos.pendingMuxAssetId),
				),
				or(isNull(videos.muxLastPolledAt), lt(videos.muxLastPolledAt, now - MUX_POLL_INTERVAL_MS)),
			),
		)
		.limit(MUX_POLL_BATCH)
		.all();
	let changed = 0;
	for (const video of due) {
		const assetIds = [
			video.status === "processing" ? video.muxAssetId : null,
			video.pendingMuxAssetId,
		].filter((id): id is string => !!id);
		for (const assetId of assetIds) {
			try {
				let asset: VideoAsset;
				try {
					asset = await videoProvider(env).getAsset(assetId);
				} catch (error) {
					if (!(error instanceof VideoProviderError && error.status === 404)) throw error;
					// Deleted in Mux: treat as errored so the video doesn't poll forever.
					asset = { ...MISSING_ASSET, id: assetId };
				}
				const result = await applyMuxAsset(env, db, asset, video.id);
				if (result?.changed) {
					changed++;
					await signalVideoChanged(env, db, result.video);
				}
			} catch (error) {
				console.error("mux reconcile failed", video.id, assetId, error);
			}
		}
		// Count the attempt even if Mux failed, so one bad asset doesn't hog every run.
		await db.update(videos).set({ muxLastPolledAt: now }).where(eq(videos.id, video.id)).run();
	}
	return changed;
}

export async function runScheduled(controller: ScheduledController, env: Env): Promise<void> {
	const db = getDb(env);
	switch (controller.cron) {
		case "0 * * * *":
			await sweepStaleUploads(env, db);
			// Events older than 90 days, webhook deliveries older than 30.
			try {
				await pruneEventLog(db);
			} catch (error) {
				console.error("event log pruning failed", error);
			}
			// Audit entries older than a year.
			try {
				await pruneAuditLog(db);
			} catch (error) {
				console.error("audit log pruning failed", error);
			}
			// Idempotency-Key replays older than 24 hours.
			try {
				await purgeExpiredIdempotencyKeys(db);
			} catch (error) {
				console.error("idempotency key purge failed", error);
			}
			// Comment attachments never posted within a day, or left by a deleted comment or video.
			try {
				await sweepAttachments(env, db);
			} catch (error) {
				console.error("attachment sweep failed", error);
			}
			try {
				await purgeExpiredTrash(env);
			} catch (error) {
				console.error("trash cleanup failed", error);
			}
			// Storage classes moved by lifecycle rules, stalled storage jobs (apps/worker/storage/jobs.ts).
			try {
				await runStorageHourly(env, db);
			} catch (error) {
				console.error("storage sweep failed", error);
			}
			break;
		case "*/5 * * * *":
			await reconcileMuxAssets(env, db);
			// Review clips: poll Mux, announce ready ones, expire old ones (apps/worker/media/clips.ts).
			try {
				await sweepClips(env, db);
			} catch (error) {
				console.error("clip sweep failed", error);
			}
			break;
		default:
			console.warn("unknown cron", controller.cron);
	}
}

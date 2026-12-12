// The media index sweep, every 5 minutes (apps/worker/index.ts scheduled). Webhooks
// are the primary trigger; this catches the rest, a few videos per run:
// 1. deleted videos: delete their vectors, rows and cached frames;
// 2. ready videos with no index for their current asset (a missed webhook,
//    the cron reconcile marking them ready, a re-encode swapped in), if they
//    changed in the last 2 hours: older ones are the backfill's job
//    (scripts/backfill-index.ts), so a deploy never indexes the whole library;
// 3. moved videos (vector metadata carries the folder) and runs built with an
//    older INDEX_VERSION: rebuild;
// 4. runs stuck queued/running with no consumer and no re-check scheduled.
import { and, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { chunk, runBatch } from "../../api/access.ts";
import type { Db } from "../../db/client.ts";
import {
	mediaIndexRuns,
	shotTags,
	transcriptChunks,
	videoFrames,
	videoShots,
} from "../../db/schema/media-index.ts";
import { videos } from "../../db/schema.ts";
import { depsFromEnv, type MediaIndexDeps } from "./deps.ts";
import { enqueueIndex, framePrefix, INDEX_VERSION } from "./runs.ts";

const BATCH = 25;
const RECENT_MS = 2 * 60 * 60 * 1000;
const STUCK_MS = 60 * 60 * 1000;

export type SweepResult = { deleted: number; queued: number };

/** Deletes everything the index holds for videos that no longer exist. */
export async function purgeIndex(
	env: Env,
	db: Db,
	deps: MediaIndexDeps,
	videoIds: readonly string[],
): Promise<void> {
	if (videoIds.length === 0) return;
	const ids = [...videoIds];
	const vectorIds: string[] = [];
	for (const part of chunk(ids)) {
		const [frames, chunks, shots] = await Promise.all([
			db
				.select({ id: videoFrames.vectorId })
				.from(videoFrames)
				.where(inArray(videoFrames.videoId, part))
				.all(),
			db
				.select({ id: transcriptChunks.vectorId })
				.from(transcriptChunks)
				.where(inArray(transcriptChunks.videoId, part))
				.all(),
			db.select({ id: videoShots.vectorId }).from(videoShots).where(inArray(videoShots.videoId, part)).all(),
		]);
		for (const row of [...frames, ...chunks, ...shots]) if (row.id) vectorIds.push(row.id);
	}
	if (vectorIds.length > 0) await deps.deleteByIds(vectorIds);
	for (const videoId of ids) {
		let cursor: string | undefined;
		do {
			const page = await env.BUCKET.list({ prefix: framePrefix(videoId), cursor });
			if (page.objects.length > 0) await env.BUCKET.delete(page.objects.map((o) => o.key));
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
	}
	await runBatch(
		db,
		chunk(ids).flatMap((part) => [
			db.delete(videoFrames).where(inArray(videoFrames.videoId, part)),
			db.delete(transcriptChunks).where(inArray(transcriptChunks.videoId, part)),
			db.delete(shotTags).where(inArray(shotTags.videoId, part)),
			db.delete(videoShots).where(inArray(videoShots.videoId, part)),
			db.delete(mediaIndexRuns).where(inArray(mediaIndexRuns.videoId, part)),
		]),
	);
}

export async function sweepMediaIndex(
	env: Env,
	db: Db,
	deps: MediaIndexDeps = depsFromEnv(env),
	now = Date.now(),
): Promise<SweepResult> {
	const orphans = await db
		.select({ videoId: mediaIndexRuns.videoId })
		.from(mediaIndexRuns)
		.where(
			sql`${mediaIndexRuns.videoId} not in (select id from videos) and ${mediaIndexRuns.videoId} not in (select json_extract(payload,'$.id') from trash_rows where entity='videos')`,
		)
		.limit(BATCH)
		.all();
	await purgeIndex(
		env,
		db,
		deps,
		orphans.map((o) => o.videoId),
	);

	const queue = new Map<string, "asset_ready" | "version" | "sweep">();
	const missed = await db
		.select({ id: videos.id })
		.from(videos)
		.leftJoin(mediaIndexRuns, eq(mediaIndexRuns.videoId, videos.id))
		.where(
			and(
				eq(videos.status, "ready"),
				sql`${videos.muxAssetId} is not null`,
				sql`${videos.muxPlaybackId} is not null`,
				or(
					and(isNull(mediaIndexRuns.videoId), sql`${videos.updatedAt} > ${now - RECENT_MS}`),
					ne(mediaIndexRuns.assetId, videos.muxAssetId),
					ne(mediaIndexRuns.folderId, videos.projectId),
				),
			),
		)
		.limit(BATCH)
		.all();
	for (const { id } of missed) queue.set(id, "asset_ready");

	const outdated = await db
		.select({ videoId: mediaIndexRuns.videoId })
		.from(mediaIndexRuns)
		.where(and(lt(mediaIndexRuns.indexVersion, INDEX_VERSION), isNull(mediaIndexRuns.leaseUntil)))
		.limit(BATCH)
		.all();
	for (const { videoId } of outdated) if (!queue.has(videoId)) queue.set(videoId, "version");

	const stuck = await db
		.select({ videoId: mediaIndexRuns.videoId })
		.from(mediaIndexRuns)
		.where(
			and(
				inArray(mediaIndexRuns.status, ["queued", "running"]),
				or(isNull(mediaIndexRuns.leaseUntil), lt(mediaIndexRuns.leaseUntil, now)),
				or(isNull(mediaIndexRuns.nextWakeAt), lt(mediaIndexRuns.nextWakeAt, now - STUCK_MS)),
				lt(mediaIndexRuns.updatedAt, now - STUCK_MS),
			),
		)
		.limit(BATCH)
		.all();
	for (const { videoId } of stuck) if (!queue.has(videoId)) queue.set(videoId, "sweep");

	let queued = 0;
	for (const [videoId, reason] of queue) if (await enqueueIndex(env, videoId, reason)) queued++;
	return { deleted: orphans.length, queued };
}

// Indexing runs: the version, queue messages, vector ids, and the run row
// shaped for the API.
import { eq } from "drizzle-orm";
import type { MediaIndex } from "#shared/operations/media-index.ts";
import type { Db } from "../../db/client.ts";
import { type MediaIndexRunRow, mediaIndexRuns } from "../../db/schema/media-index.ts";

/**
 * Bump to rebuild every index (new labels, sampling or model): the sweep
 * re-queues runs built with an older version, a few at a time, and each
 * rebuild deletes the vectors it supersedes. Frames come from the R2 cache,
 * so a rebuild asks Mux for no new thumbnails.
 */
export const INDEX_VERSION = 1;

/** Queue message `kind`, shared with the webhook and import messages on apps/worker/index.ts's consumer. */
export const MEDIA_INDEX_MESSAGE_KIND = "media-index";

export type IndexReason =
	| "asset_ready"
	| "shots_ready"
	| "transcript_ready"
	| "reindex"
	| "backfill"
	| "version"
	| "sweep"
	| "wake";

export type IndexJob = {
	kind: typeof MEDIA_INDEX_MESSAGE_KIND;
	videoId: string;
	reason: IndexReason;
	/** Start a new generation even if asset and version are unchanged. */
	force?: boolean;
	/** Ask Mux for shots when the asset has none. */
	requestShots?: boolean;
	/** Delayed re-checks so far in this wait chain. */
	waits?: number;
	/** Times this job found the run busy and backed off. */
	busy?: number;
};

export function isIndexJob(body: unknown): body is IndexJob {
	const value = body as { kind?: unknown; videoId?: unknown } | null;
	return value?.kind === MEDIA_INDEX_MESSAGE_KIND && typeof value.videoId === "string";
}

/** Queues an index job. Never throws: the sweep catches anything missed. */
export async function enqueueIndex(
	env: Env,
	videoId: string,
	reason: IndexReason,
	options: { force?: boolean; requestShots?: boolean; delaySeconds?: number } = {},
): Promise<boolean> {
	const job: IndexJob = { kind: MEDIA_INDEX_MESSAGE_KIND, videoId, reason };
	if (options.force) job.force = true;
	if (options.requestShots) job.requestShots = true;
	try {
		await env.INDEX_QUEUE.send(
			job,
			options.delaySeconds ? { delaySeconds: options.delaySeconds } : undefined,
		);
		return true;
	} catch (error) {
		console.error("media index enqueue failed", videoId, reason, error);
		return false;
	}
}

// ---------------------------------------------------------------------------
// Vector ids: `<videoId>:<generation>:<f|h|s><n>` (frame, shot, speech).
// Vectorize ids are at most 64 bytes; a UUID video id leaves room.

export function frameVectorId(videoId: string, generation: number, n: number): string {
	return `${videoId}:${generation}:f${n}`;
}
export function shotVectorId(videoId: string, generation: number, idx: number): string {
	return `${videoId}:${generation}:h${idx}`;
}
export function speechVectorId(videoId: string, generation: number, n: number): string {
	return `${videoId}:${generation}:s${n}`;
}

/** R2 key of a cached frame. Per asset, so a re-encode never reuses another encode's frames. */
export function frameKey(videoId: string, assetId: string, seconds: number): string {
	return `${framePrefix(videoId)}${assetId}/${seconds.toFixed(2)}.jpg`;
}
export function framePrefix(videoId: string): string {
	return `index/${videoId}/`;
}

// ---------------------------------------------------------------------------

export async function loadRun(db: Db, videoId: string): Promise<MediaIndexRunRow | undefined> {
	return await db.select().from(mediaIndexRuns).where(eq(mediaIndexRuns.videoId, videoId)).get();
}

export function toMediaIndex(videoId: string, run: MediaIndexRunRow | undefined): MediaIndex {
	if (!run) {
		return {
			videoId,
			status: "not_indexed",
			indexVersion: null,
			currentIndexVersion: INDEX_VERSION,
			steps: { shots: "pending", frames: "pending", transcript: "pending" },
			counts: { shots: 0, frames: 0, transcriptChunks: 0 },
			error: null,
			queuedAt: null,
			startedAt: null,
			completedAt: null,
		};
	}
	return {
		videoId,
		status: run.status,
		indexVersion: run.indexVersion,
		currentIndexVersion: INDEX_VERSION,
		steps: { shots: run.shotsStatus, frames: run.framesStatus, transcript: run.transcriptStatus },
		counts: { shots: run.shotCount, frames: run.frameCount, transcriptChunks: run.chunkCount },
		error: run.error,
		queuedAt: run.queuedAt,
		startedAt: run.startedAt,
		completedAt: run.completedAt,
	};
}

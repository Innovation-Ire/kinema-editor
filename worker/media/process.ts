// Ingest through the video provider (worker/video/provider.ts; Mux today) and
// the asset state machine, shared by the upload endpoints, the webhook and the
// cron reconcile. Columns and names still say Mux (docs/video-providers.md).
//
// Processing rule (shared/contract.ts): when a file upload completes, Mux
// ingests the proxy if it is ready, otherwise the source. When the source
// finishes after a proxy-based asset exists, nothing is re-ingested; the source
// is kept for download and for `reprocess`, which builds a second asset into
// `pendingMuxAssetId` and swaps it in when Mux reports it ready.
//
// Every write that depends on the asset id is compare-and-set on that id, so a
// late webhook, an overlapping cron run or a racing upload can't clobber a
// newer asset. An asset we create but lose the race for is deleted.
//
// Adapted from pingdotgg/lawn (MIT): convex/muxActions.ts (processWebhook) and
// convex/videoActions.ts (reconcileMuxAssetStatus).
import { and, eq, isNull, type SQL } from "drizzle-orm";
import type { FileRole, ResolutionTier, Video } from "#shared/contract.ts";
import { isPhoto } from "#shared/photos.ts";
import type { EventType } from "../../shared/api.ts";
import { shapeVideoPage, videoHydrationQueries } from "../api/mappers.ts";
import type { Db, VideoFileRow, VideoRow } from "../db/client.ts";
import { projects, videoFiles, videos } from "../db/schema.ts";
import { emitEventFromEnv } from "../events/emit.ts";
import { apiError } from "../http.ts";
import { signalTeam, signalVideo } from "../rooms/signal.ts";
import { presignGet } from "../storage/r2.ts";
import type { VideoAsset } from "../video/provider.ts";
import { videoProvider } from "../video/select.ts";

/** Mux fetches the input itself; a 90 GB pull can take hours. */
export const MUX_INPUT_URL_TTL_SECONDS = 24 * 60 * 60;

type FilesByRole = Partial<Record<FileRole, VideoFileRow>>;

async function loadVideo(db: Db, videoId: string): Promise<VideoRow | undefined> {
	return await db.select().from(videos).where(eq(videos.id, videoId)).get();
}

export async function loadFiles(db: Db, videoId: string): Promise<FilesByRole> {
	return filesByRole(await db.select().from(videoFiles).where(eq(videoFiles.videoId, videoId)).all());
}

function isReady(file: VideoFileRow | undefined): file is VideoFileRow & { key: string } {
	return file?.status === "ready" && !!file.key;
}

/** `mux_asset_id = ?`, or `IS NULL` when there is none. */
function assetIs(column: typeof videos.muxAssetId | typeof videos.pendingMuxAssetId, id: string | null): SQL {
	return id ? eq(column, id) : isNull(column);
}

async function deleteAssetQuietly(env: Env, assetId: string): Promise<void> {
	try {
		await videoProvider(env).deleteAsset(assetId);
	} catch (error) {
		console.warn("mux asset delete failed", assetId, error);
	}
}

/** video.changed to the video page and the team dashboard. Never throws. */
export async function signalVideoChanged(
	env: Env,
	db: Db,
	video: Pick<VideoRow, "id" | "projectId">,
): Promise<void> {
	try {
		await signalVideo(env, video.id, { type: "video.changed", videoId: video.id });
		const project = await db
			.select({ teamId: projects.teamId })
			.from(projects)
			.where(eq(projects.id, video.projectId))
			.get();
		if (project) {
			await signalTeam(env, project.teamId, {
				type: "video.changed",
				videoId: video.id,
				folderId: video.projectId,
			});
		}
	} catch (error) {
		console.error("video.changed signal failed", video.id, error);
	}
}

/** The folder's team and the hydrated video an event carried, for callers that need the same. */
export type ShapedVideo = { teamId: string; video: Video };

/**
 * A system event (actor null) for a processing transition: Mux webhooks, the
 * cron reconcile and upload sweeps have no request context. Never throws.
 * Returns the team and hydrated video it used (null when it emitted nothing).
 */
async function emitVideoSystemEvent(
	env: Env,
	db: Db,
	video: VideoRow,
	type: EventType,
	extra: Record<string, unknown> = {},
): Promise<ShapedVideo | null> {
	try {
		// The folder's team and the video's shaping in one batch.
		const [project, files, counts, uploaders] = await db.batch([
			db.select({ teamId: projects.teamId }).from(projects).where(eq(projects.id, video.projectId)).limit(1),
			...videoHydrationQueries(db, db.select({ id: videos.id }).from(videos).where(eq(videos.id, video.id))),
		]);
		const teamId = project[0]?.teamId;
		const [hydrated] = shapeVideoPage([video], files, counts, uploaders);
		if (!teamId || !hydrated) return null;
		await emitEventFromEnv(env, db, {
			type,
			teamId,
			folderId: video.projectId,
			videoId: video.id,
			actor: null,
			data: { video: hydrated, ...extra },
		});
		return { teamId, video: hydrated };
	} catch (error) {
		console.error("video system event failed", type, video.id, error);
		return null;
	}
}

/**
 * After a file stops uploading (cancelled or stale): fail a video that is
 * still `uploading` with no asset and no other file uploading or ready.
 */
export async function failIfNothingLeft(
	db: Db,
	videoId: string,
	message: string,
	/** Pass to emit `video.failed`; omit only where the caller emits itself. */
	env?: Env,
): Promise<boolean> {
	const video = await loadVideo(db, videoId);
	if (!video || video.status !== "uploading" || video.muxPlaybackId) return false;
	const files = await loadFiles(db, videoId);
	if (Object.values(files).some((f) => f.status === "uploading" || f.status === "ready")) return false;
	const row = await db
		.update(videos)
		.set({ status: "failed", errorMessage: message, updatedAt: Date.now() })
		.where(and(eq(videos.id, videoId), eq(videos.status, "uploading")))
		.returning()
		.get();
	if (row && env) await emitVideoSystemEvent(env, db, row, "video.failed");
	return !!row;
}

/** Creates a provider asset from a 24h presigned GET of `file`. */
async function createAssetFromFile(
	env: Env,
	video: VideoRow,
	file: VideoFileRow & { key: string },
	tier: ResolutionTier,
): Promise<VideoAsset> {
	const url = await presignGet(env, file.key, { expiresInSeconds: MUX_INPUT_URL_TTL_SECONDS });
	return await videoProvider(env).createAsset({ url, resolutionTier: tier, passthrough: video.id });
}

/**
 * Starts the primary asset for a video with nothing playable. Replaces a failed
 * (or, from `reprocess`, a still-processing) asset. Returns the updated row.
 */
async function ingestPrimary(
	env: Env,
	db: Db,
	video: VideoRow,
	role: FileRole,
	file: VideoFileRow & { key: string },
	tier: ResolutionTier,
): Promise<VideoRow> {
	const now = Date.now();
	let asset: VideoAsset;
	try {
		asset = await createAssetFromFile(env, video, file, tier);
	} catch (error) {
		console.error("mux asset create failed", video.id, error);
		const message = error instanceof Error ? error.message : "Mux request failed.";
		const failed = await db
			.update(videos)
			.set({ status: "failed", errorMessage: `Couldn't start processing. ${message}`, updatedAt: now })
			.where(and(eq(videos.id, video.id), assetIs(videos.muxAssetId, video.muxAssetId)))
			.returning()
			.get();
		return failed ?? (await loadVideo(db, video.id)) ?? video;
	}

	const updated = await db
		.update(videos)
		.set({
			status: "processing",
			resolutionTier: tier,
			muxAssetId: asset.id,
			muxPlaybackId: null,
			muxInputRole: role,
			muxLastPolledAt: null,
			errorMessage: null,
			updatedAt: now,
		})
		.where(and(eq(videos.id, video.id), assetIs(videos.muxAssetId, video.muxAssetId)))
		.returning()
		.get();
	if (!updated) {
		// Another request attached an asset first; ours is surplus.
		await deleteAssetQuietly(env, asset.id);
		return (await loadVideo(db, video.id)) ?? video;
	}
	if (video.muxAssetId) await deleteAssetQuietly(env, video.muxAssetId);
	return updated;
}

export type ProcessOptions = {
	/** false when the caller signals video.changed itself afterwards (no second signal in the request). */
	signal?: boolean;
	/** The video and its files, when the caller already read them (e.g. in the batch that marked a file ready). */
	loaded?: { video: VideoRow | undefined; files: readonly VideoFileRow[] };
};

export type Processed = {
	video: VideoRow;
	/** What the video.processing / video.failed event carried, when processVideo emitted one. */
	shaped: ShapedVideo | null;
};

/** A video's file rows by role. */
export function filesByRole(rows: readonly VideoFileRow[]): FilesByRole {
	const out: FilesByRole = {};
	for (const row of rows) out[row.role] = row;
	return out;
}

/**
 * Called after a file upload completes. Ingests the proxy if ready, else the
 * source. A video that already has a live asset (processing or ready) keeps it.
 */
export async function processVideo(env: Env, db: Db, videoId: string): Promise<VideoRow | null> {
	return (await processUpload(env, db, videoId))?.video ?? null;
}

/**
 * processVideo for the upload routes: takes rows the caller already read,
 * can leave the video.changed signal to the caller, and returns what its
 * event carried so the caller doesn't read it again.
 */
export async function processUpload(
	env: Env,
	db: Db,
	videoId: string,
	options: ProcessOptions = {},
): Promise<Processed | null> {
	// The video and its files in one round trip (the files are unused when it's already processing).
	const [video, files] = options.loaded
		? [options.loaded.video, filesByRole(options.loaded.files)]
		: await Promise.all([loadVideo(db, videoId), loadFiles(db, videoId)]);
	if (!video) return null;
	const unchanged = { video, shaped: null };
	if (video.muxAssetId && (video.status === "processing" || video.status === "ready")) return unchanged;

	const source = files.source;
	if (isReady(source) && isPhoto(source.contentType)) {
		if (video.status === "ready") return unchanged;
		const updated = await db
			.update(videos)
			.set({
				status: "ready",
				codec: source.contentType,
				width: source.width,
				height: source.height,
				errorMessage: null,
				updatedAt: Date.now(),
			})
			.where(and(eq(videos.id, video.id), eq(videos.status, video.status), isNull(videos.muxAssetId)))
			.returning()
			.get();
		if (!updated) return unchanged;
		if (options.signal !== false) await signalVideoChanged(env, db, updated);
		const shaped = await emitVideoSystemEvent(env, db, updated, "video.ready");
		return { video: updated, shaped };
	}
	let role: FileRole | null = isReady(files.proxy) ? "proxy" : isReady(files.source) ? "source" : null;
	// An asset id on a video that isn't processing or ready is one Mux rejected.
	// If that was the proxy, retry from the source when it's here.
	if (role === "proxy" && video.muxAssetId && video.muxInputRole === "proxy" && isReady(files.source)) {
		role = "source";
	}
	if (!role) return unchanged;
	const file = files[role];
	if (!isReady(file)) return unchanged;

	const updated = await ingestPrimary(env, db, video, role, file, video.resolutionTier);
	if (options.signal !== false) await signalVideoChanged(env, db, updated);
	let shaped: ShapedVideo | null = null;
	if (updated.status !== video.status && (updated.status === "processing" || updated.status === "failed")) {
		shaped = await emitVideoSystemEvent(
			env,
			db,
			updated,
			updated.status === "processing" ? "video.processing" : "video.failed",
		);
	}
	return { video: updated, shaped };
}

/** The file `reprocess` encodes: the source when it's here, else the proxy. */
export function reprocessInputRole(files: FilesByRole): FileRole | null {
	return isReady(files.source) ? "source" : isReady(files.proxy) ? "proxy" : null;
}

/**
 * POST /api/videos/:videoId/reprocess. Re-ingests from the source (fallback:
 * proxy) at `tier`. A playing video keeps playing: the new asset goes into
 * `pendingMuxAssetId` and is swapped in by `applyMuxAsset` once ready.
 */
export async function reprocessVideo(
	env: Env,
	db: Db,
	videoId: string,
	tier: ResolutionTier,
): Promise<VideoRow> {
	const video = await loadVideo(db, videoId);
	if (!video) apiError(404, "not_found", "Video not found.");
	const files = await loadFiles(db, videoId);
	if (isPhoto(video.codec) || isPhoto(files.source?.contentType))
		apiError(409, "not_ready", "Photos do not need encoding.");
	const role = reprocessInputRole(files);
	const file = role ? files[role] : undefined;
	if (!role || !isReady(file)) apiError(409, "not_ready", "Upload a file before reprocessing.");

	if (video.status !== "ready" || !video.muxPlaybackId) {
		// Nothing playable yet: rebuild the primary asset directly.
		const updated = await ingestPrimary(env, db, video, role, file, tier);
		await signalVideoChanged(env, db, updated);
		return updated;
	}

	let asset: VideoAsset;
	try {
		asset = await createAssetFromFile(env, video, file, tier);
	} catch (error) {
		console.error("mux reprocess create failed", video.id, error);
		apiError(502, "mux_error", error instanceof Error ? error.message : "Mux request failed.");
	}
	const updated = await db
		.update(videos)
		.set({
			pendingMuxAssetId: asset.id,
			pendingResolutionTier: tier,
			errorMessage: null,
			updatedAt: Date.now(),
		})
		.where(and(eq(videos.id, video.id), assetIs(videos.pendingMuxAssetId, video.pendingMuxAssetId)))
		.returning()
		.get();
	if (!updated) {
		await deleteAssetQuietly(env, asset.id);
		apiError(409, "conflict", "This video is already being reprocessed. Try again.");
	}
	if (video.pendingMuxAssetId) await deleteAssetQuietly(env, video.pendingMuxAssetId);
	await signalVideoChanged(env, db, updated);
	return updated;
}

export type ApplyResult = { video: VideoRow; changed: boolean; slot: "primary" | "pending" } | null;

/**
 * Applies a Mux asset's state to the video that owns it (by `muxAssetId`, then
 * `pendingMuxAssetId`, then `passthrough` for a video with no asset yet).
 * Shared by the webhook and the cron reconcile; idempotent.
 */
export async function applyMuxAsset(
	env: Env,
	db: Db,
	asset: VideoAsset,
	passthrough?: string | null,
): Promise<ApplyResult> {
	const result = await applyMuxAssetToRow(env, db, asset, passthrough);
	if (result?.changed) {
		const { video, slot } = result;
		if (slot === "pending") {
			const failed = video.errorMessage?.startsWith("Reprocessing failed") ?? false;
			await emitVideoSystemEvent(env, db, video, "video.reprocess.completed", {
				succeeded: !failed,
				...(failed ? { error: video.errorMessage } : {}),
			});
		} else if (video.status === "ready") {
			await emitVideoSystemEvent(env, db, video, "video.ready");
		} else if (video.status === "failed") {
			await emitVideoSystemEvent(env, db, video, "video.failed");
		}
	}
	return result;
}

async function applyMuxAssetToRow(
	env: Env,
	db: Db,
	asset: VideoAsset,
	passthrough?: string | null,
): Promise<ApplyResult> {
	const now = Date.now();
	let video = await db.select().from(videos).where(eq(videos.muxAssetId, asset.id)).get();
	let slot: "primary" | "pending" = "primary";
	if (!video) {
		video = await db.select().from(videos).where(eq(videos.pendingMuxAssetId, asset.id)).get();
		slot = "pending";
	}
	if (!video && passthrough) {
		// The webhook beat our own write of the asset id; adopt it only if the slot is empty.
		const candidate = await loadVideo(db, passthrough);
		if (candidate && !candidate.muxAssetId) {
			video = candidate;
			slot = "primary";
		}
	}
	if (!video) return null;

	const metadata = {
		durationSeconds: asset.durationSeconds ?? video.durationSeconds,
		width: asset.width ?? video.width,
		height: asset.height ?? video.height,
		frameRate: asset.frameRate ?? video.frameRate,
		codec: asset.codec ?? video.codec,
	};

	if (slot === "primary") {
		const where = and(eq(videos.id, video.id), assetIs(videos.muxAssetId, video.muxAssetId));
		if (asset.status === "preparing") {
			const row = await db
				.update(videos)
				.set({ muxAssetId: asset.id, muxLastPolledAt: now })
				.where(where)
				.returning()
				.get();
			return row ? { video: row, changed: false, slot } : null;
		}
		if (asset.status === "ready" && asset.playbackId) {
			const changed = video.status !== "ready" || video.muxPlaybackId !== asset.playbackId;
			const row = await db
				.update(videos)
				.set({
					...metadata,
					status: "ready",
					muxAssetId: asset.id,
					muxPlaybackId: asset.playbackId,
					errorMessage: null,
					muxLastPolledAt: now,
					updatedAt: changed ? now : video.updatedAt,
				})
				.where(where)
				.returning()
				.get();
			return row ? { video: row, changed, slot } : null;
		}
		// Errored, or ready without a signed playback id (we only create signed ones).
		if (video.status === "ready" && video.muxPlaybackId) return { video, changed: false, slot };
		const errorMessage = asset.errorMessage ?? "Mux finished without a signed playback ID.";
		const changed = video.status !== "failed" || video.errorMessage !== errorMessage;
		const row = await db
			.update(videos)
			.set({
				status: "failed",
				muxAssetId: asset.id,
				errorMessage,
				muxLastPolledAt: now,
				updatedAt: changed ? now : video.updatedAt,
			})
			.where(where)
			.returning()
			.get();
		return row ? { video: row, changed, slot } : null;
	}

	// Pending reprocess asset.
	const where = and(eq(videos.id, video.id), eq(videos.pendingMuxAssetId, asset.id));
	if (asset.status === "preparing") {
		const row = await db.update(videos).set({ muxLastPolledAt: now }).where(where).returning().get();
		return row ? { video: row, changed: false, slot } : null;
	}
	if (asset.status === "ready" && asset.playbackId) {
		// Reprocess prefers the source, so the swapped-in asset came from it when it's here.
		const files = await loadFiles(db, video.id);
		const row = await db
			.update(videos)
			.set({
				...metadata,
				status: "ready",
				resolutionTier: video.pendingResolutionTier ?? video.resolutionTier,
				muxAssetId: asset.id,
				muxPlaybackId: asset.playbackId,
				muxInputRole: isReady(files.source) ? "source" : "proxy",
				pendingMuxAssetId: null,
				pendingResolutionTier: null,
				errorMessage: null,
				muxLastPolledAt: now,
				updatedAt: now,
			})
			.where(where)
			.returning()
			.get();
		if (!row) return null;
		if (video.muxAssetId && video.muxAssetId !== asset.id) await deleteAssetQuietly(env, video.muxAssetId);
		return { video: row, changed: true, slot };
	}
	// The reprocess failed; keep playing the current asset.
	const row = await db
		.update(videos)
		.set({
			pendingMuxAssetId: null,
			pendingResolutionTier: null,
			errorMessage: `Reprocessing failed. ${asset.errorMessage ?? "Mux finished without a signed playback ID."}`,
			muxLastPolledAt: now,
			updatedAt: now,
		})
		.where(where)
		.returning()
		.get();
	if (!row) return null;
	await deleteAssetQuietly(env, asset.id);
	return { video: row, changed: true, slot };
}

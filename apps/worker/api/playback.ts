// Playback sessions (signed Mux tokens), downloads (presigned R2 GETs) and
// reprocess (a new Mux asset at another resolution tier).
import { Hono } from "hono";
import {
	type DownloadResponse,
	type FileRole,
	type PlaybackSession,
	reprocessBody,
} from "#shared/contract.ts";
import { isPhoto } from "#shared/photos.ts";
import type { VideoFileRow, VideoRow } from "../db/client.ts";
import { type AppEnv, apiError } from "../http.ts";
import { loadFiles, reprocessInputRole, reprocessVideo } from "../media/process.ts";
import { presignGet } from "../storage/r2.ts";
import { videoProvider } from "../video/select.ts";
import { getVideoOr404, parseBody, requireWrite } from "./access.ts";
import { operationQuery, parseQuery } from "./conventions.ts";
import { getFile, parseRole } from "./files.ts";
import { hydrateVideo } from "./mappers.ts";
import { emitVideoEvent } from "./video-store.ts";

export const playbackRoutes = new Hono<AppEnv>();

const DOWNLOAD_URL_TTL_SECONDS = 60 * 60;

/** A 1080p-tier asset has no 2160p rendition to unlock. */
export function clampMaxResolution(requested: "1080p" | "2160p", tier: "1080p" | "2160p"): "1080p" | "2160p" {
	return requested === "2160p" && tier === "1080p" ? "1080p" : requested;
}

// GET /api/videos/:videoId/playback?maxResolution -> PlaybackSession
playbackRoutes.get("/videos/:videoId/playback", async (c) => {
	const { maxResolution } = parseQuery(c, operationQuery("media.playback")) as {
		maxResolution: "1080p" | "2160p";
	};
	const video = await getVideoOr404(c.get("db"), c.req.param("videoId"));
	if (video.status !== "ready" || !video.muxPlaybackId) {
		apiError(409, "not_ready", "This video isn't ready to play yet.");
	}
	let session: PlaybackSession;
	try {
		session = await videoProvider(c.env).createPlaybackSession(
			video.muxPlaybackId,
			clampMaxResolution(maxResolution, video.resolutionTier),
		);
	} catch (error) {
		console.error("playback token signing failed", error);
		apiError(500, "playback_unavailable", "Couldn't create a playback session.");
	}
	c.header("Cache-Control", "private, no-store");
	return c.json(session);
});

// GET /api/videos/:videoId/files/:role/download -> DownloadResponse
playbackRoutes.get("/videos/:videoId/files/:role/download", async (c) => {
	const db = c.get("db");
	const role = parseRole(c.req.param("role"));
	const video = await getVideoOr404(db, c.req.param("videoId"));
	const file = await getFile(db, video.id, role);
	if (file?.status !== "ready" || !file.key) {
		apiError(409, "not_ready", `The ${role} file isn't uploaded yet.`, {
			hint: "GET /videos/:videoId/files shows which files are ready.",
		});
	}
	const filename = file.filename ?? file.key.split("/").pop() ?? "video";
	const expiresAt = Date.now() + DOWNLOAD_URL_TTL_SECONDS * 1000;
	const url = await presignGet(c.env, file.key, {
		expiresInSeconds: DOWNLOAD_URL_TTL_SECONDS,
		...(c.req.query("inline") === "1" && isPhoto(file.contentType)
			? { responseContentType: file.contentType }
			: { downloadFilename: filename }),
	});
	c.header("Cache-Control", "private, no-store");
	return c.json({ url, filename, expiresAt } satisfies DownloadResponse);
});

/**
 * Size of the file `reprocess` would encode, when we know it; null when we
 * don't. First choice is the size the uploader probed and sent when it
 * started that file's upload (`video_files.width`/`height`). Older uploads
 * and uploaders that don't send it fall back to the current Mux asset, but
 * only when that asset was made from the same file (`muxInputRole`): Mux's
 * input-info gives the input's real size, while the asset's stored size
 * (`videos.width`/`height`) is capped by its tier, so it's used only on a
 * 2160p asset. Otherwise nothing is known and the reprocess is allowed.
 */
async function reprocessInputSize(
	env: Env,
	video: VideoRow,
	role: FileRole,
	file: VideoFileRow | undefined,
): Promise<{ width: number; height: number } | null> {
	if (file?.width && file.height) return { width: file.width, height: file.height };
	if (video.muxInputRole !== role || !video.muxAssetId) return null;
	try {
		const size = await videoProvider(env).getInputVideoSize(video.muxAssetId);
		if (size) return size;
	} catch (error) {
		console.warn("mux input-info failed", video.muxAssetId, error);
	}
	if (video.status === "ready" && video.resolutionTier === "2160p" && video.width && video.height) {
		return { width: video.width, height: video.height };
	}
	return null;
}

// POST /api/videos/:videoId/reprocess reprocessBody -> { video: Video }
playbackRoutes.post("/videos/:videoId/reprocess", async (c) => {
	const db = c.get("db");
	requireWrite(c.get("user"));
	const body = await parseBody(c, reprocessBody);
	const video = await getVideoOr404(db, c.req.param("videoId"));
	if (body.resolutionTier === "2160p") {
		// Mux can't encode above the input, so 4K from a file of 1080 lines or
		// fewer costs a re-encode and plays no sharper. The short side counts
		// as the line count, so a vertical 1080x1920 clip isn't mistaken for 4K.
		const files = await loadFiles(db, video.id);
		const role = reprocessInputRole(files);
		const size = role ? await reprocessInputSize(c.env, video, role, files[role]) : null;
		if (size && Math.min(size.width, size.height) <= 1080) {
			apiError(
				409,
				"source_not_4k",
				`The ${role === "proxy" ? "review copy" : "original"} is ${size.width}x${size.height}, so 4K wouldn't look any sharper.`,
			);
		}
	}
	const updated = await reprocessVideo(c.env, db, video.id, body.resolutionTier);
	const started =
		updated.pendingMuxAssetId !== video.pendingMuxAssetId ||
		(updated.status === "processing" && updated.muxAssetId !== video.muxAssetId);
	if (started) await emitVideoEvent(c, updated, "video.processing");
	else if (updated.status === "failed" && video.status !== "failed") {
		await emitVideoEvent(c, updated, "video.failed");
	}
	return c.json({ video: await hydrateVideo(db, updated) });
});

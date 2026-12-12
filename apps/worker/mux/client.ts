// Mux Video REST calls: the one HTTP client for api.mux.com (one MUX_API, one
// Basic auth). Plain fetch, no SDK in the Worker. Used only through the
// VideoProvider in apps/worker/mux/provider.ts.
// Adapted from pingdotgg/lawn (MIT): convex/mux.ts.
//
// Clips: a clip asset is cut from the video's asset (inputs: [{ url:
// "mux://assets/{id}", start_time, end_time }], seconds), signed playback,
// with a static MP4 rendition (`static_renditions: [{ resolution: "highest"
// }]`; if the clip asset doesn't get one, it is added with POST
// /assets/{id}/static-renditions once the asset is ready). Mux's "instant
// clipping" (asset_start_time on stream URLs) trims HLS manifests only, so it
// can't give an MP4. Sources: mux.com/docs/guides/create-clips-from-your-videos,
// /enable-static-mp4-renditions, /create-instant-clips (read 2026-12-10).
//
// Static renditions (conform proxies): POST /assets/{id}/static-renditions {
// resolution } adds one MP4 ("720p" -> 720p.mp4; never upscaled: a smaller
// asset gets status "skipped"). GET /assets/{id} lists them in
// static_renditions.files[] ({ id, name, ext, status: preparing | ready |
// skipped | errored, resolution, filesize (string), width, height }).
// Billing: explicit resolutions are "advanced" renditions, charged per minute
// to prepare; "highest" is free to prepare; every rendition is stored per
// minute-month. Sources: mux.com/docs/guides/enable-static-mp4-renditions,
// /api-reference/video/assets/create-asset-static-rendition,
// /pricing/overview (read 2026-12-10).
//
// Shots: GET /assets/{id}/shots gives `shots_manifest_url` once `status` is
// `completed`; the manifest is `{ shots: [{ start_time,
// shot_preview_image_url }] }` (Mux's own sample once spells it
// `shot_previewimage_url`, so both are read). Verified 2026-12-10 on a
// basic-quality asset with a signed playback id: the preview is a WebP
// contact sheet of the shot (one 640x360 tile per second), on
// artifacts.mux.com with a Mux signature that lasts about 7 days.
import type { ResolutionTier } from "#shared/contract.ts";
import type { ProxyResolution } from "#shared/operations/conform.ts";
import { timedFetch } from "../timing.ts";
import {
	type ClipPoll,
	type DetectedShot,
	type RenditionState,
	type ShotDetection,
	type VideoAsset,
	VideoProviderError,
	type VideoTrack,
} from "../video/provider.ts";

const MUX_API = "https://api.mux.com/video/v1";

/** Auto-generated English subtitles, requested on every new asset (no extra Mux charge for VOD). */
export const GENERATED_SUBTITLES = [{ language_code: "en", name: "English (generated)" }] as const;

/** Mux credentials (Settings -> Access Tokens, Mux Video read + write). */
export type MuxCredentials = { tokenId: string; tokenSecret: string };

/** One request to the Mux Video API. Errors become VideoProviderError with Mux's first message. */
async function muxFetch<T>(creds: MuxCredentials, path: string, init: RequestInit = {}): Promise<T | null> {
	const headers = new Headers(init.headers);
	headers.set("Authorization", `Basic ${btoa(`${creds.tokenId}:${creds.tokenSecret}`)}`);
	if (init.body) headers.set("Content-Type", "application/json");
	const res = await timedFetch("mux", `${MUX_API}${path}`, { ...init, headers });
	if (res.status === 204) return null;
	const text = await res.text();
	if (!res.ok) {
		let message = `Mux request failed with HTTP ${res.status}.`;
		try {
			const body = JSON.parse(text) as { error?: { messages?: unknown[]; type?: string } };
			const first = body.error?.messages?.find((m) => typeof m === "string");
			if (typeof first === "string") message = `Mux: ${first}`;
			else if (body.error?.type) message = `Mux: ${body.error.type}`;
		} catch {
			// Non-JSON error body; keep the generic message.
		}
		throw new VideoProviderError(res.status, message);
	}
	return text ? (JSON.parse(text) as T) : null;
}

const assetPath = (assetId: string) => `/assets/${encodeURIComponent(assetId)}`;

function num(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

// ---------------------------------------------------------------------------
// Assets

type MuxFile = {
	name?: unknown;
	ext?: unknown;
	status?: unknown;
	resolution?: unknown;
	filesize?: unknown;
	width?: unknown;
	height?: unknown;
};

/** The subset of a Mux asset object (REST response or webhook `data`) we read. */
type MuxAssetObject = {
	id?: unknown;
	status?: unknown;
	duration?: unknown;
	passthrough?: unknown;
	playback_ids?: { id?: unknown; policy?: unknown }[];
	tracks?: {
		id?: unknown;
		type?: unknown;
		status?: unknown;
		max_width?: unknown;
		max_height?: unknown;
		max_frame_rate?: unknown;
		text_source?: unknown;
		language_code?: unknown;
		name?: unknown;
		primary?: unknown;
	}[];
	static_renditions?: { files?: MuxFile[] };
	errors?: { type?: unknown; messages?: unknown };
};

type MuxInputInfo = {
	file?: { tracks?: { type?: unknown; encoding?: unknown; width?: unknown; height?: unknown }[] };
}[];

function toTracks(tracks: MuxAssetObject["tracks"]): VideoTrack[] {
	const out: VideoTrack[] = [];
	for (const t of Array.isArray(tracks) ? tracks : []) {
		const id = str(t.id);
		if (!id || (t.type !== "video" && t.type !== "audio" && t.type !== "text")) continue;
		out.push({
			id,
			type: t.type,
			status: str(t.status),
			generated: t.text_source === "generated_vod",
			languageCode: str(t.language_code),
			name: str(t.name),
			primary: t.primary === true,
		});
	}
	return out;
}

/** The signed playback id, if the asset has one. */
function signedPlaybackId(asset: MuxAssetObject): string | null {
	const playbackIds = Array.isArray(asset.playback_ids) ? asset.playback_ids : [];
	return str(playbackIds.find((p) => p.policy === "signed" && str(p.id))?.id);
}

/** Maps a Mux asset object to a VideoAsset. `codec` comes from input-info, so it's null here. */
function toVideoAsset(asset: MuxAssetObject): VideoAsset {
	const id = str(asset.id);
	if (!id) throw new VideoProviderError(502, "Mux asset has no id.");
	const status = asset.status === "ready" || asset.status === "errored" ? asset.status : "preparing";
	const video = (Array.isArray(asset.tracks) ? asset.tracks : []).find((t) => t.type === "video");
	const frameRate = num(video?.max_frame_rate);
	let errorMessage: string | null = null;
	if (status === "errored") {
		const messages = Array.isArray(asset.errors?.messages) ? asset.errors.messages : [];
		errorMessage =
			messages.map(str).find((m): m is string => m !== null) ??
			str(asset.errors?.type) ??
			"Mux couldn't process this video.";
	}
	return {
		id,
		status,
		playbackId: signedPlaybackId(asset),
		durationSeconds: num(asset.duration),
		width: num(video?.max_width),
		height: num(video?.max_height),
		// Mux reports -1 when it can't determine the frame rate.
		frameRate: frameRate !== null && frameRate > 0 ? frameRate : null,
		codec: null,
		errorMessage,
		tracks: toTracks(asset.tracks),
	};
}

/** Creates an asset from a URL Mux fetches itself; signed playback only. `passthrough` is our video id. */
export async function createMuxAsset(
	creds: MuxCredentials,
	input: { url: string; resolutionTier: ResolutionTier; passthrough: string },
): Promise<VideoAsset> {
	const body = await muxFetch<{ data: MuxAssetObject }>(creds, "/assets", {
		method: "POST",
		body: JSON.stringify({
			// Subtitles are generated from this input's audio after ingest; an asset
			// with no audio gets a `skipped` text track.
			inputs: [{ url: input.url, generated_subtitles: GENERATED_SUBTITLES }],
			playback_policies: ["signed"],
			video_quality: "basic",
			max_resolution_tier: input.resolutionTier,
			passthrough: input.passthrough,
			// Shot boundaries for the media index (apps/worker/media/index); $0.001 per source minute.
			generate_shots: true,
		}),
	});
	if (!body?.data) throw new VideoProviderError(502, "Mux returned no asset.");
	return toVideoAsset(body.data);
}

async function getInputInfo(creds: MuxCredentials, assetId: string): Promise<MuxInputInfo> {
	const body = await muxFetch<{ data: MuxInputInfo }>(creds, `${assetPath(assetId)}/input-info`);
	return body?.data ?? [];
}

/**
 * Size of the input file's video track, from input-info. Unlike the asset's
 * track size, this isn't capped by `max_resolution_tier`.
 */
export async function getMuxInputVideoSize(
	creds: MuxCredentials,
	assetId: string,
): Promise<{ width: number; height: number } | null> {
	for (const input of await getInputInfo(creds, assetId)) {
		const video = input.file?.tracks?.find((t) => t.type === "video");
		const width = num(video?.width);
		const height = num(video?.height);
		if (width && height) return { width, height };
	}
	return null;
}

/** Codec of the input's video track (e.g. "h264", "prores"), from input-info. */
async function getInputCodec(creds: MuxCredentials, assetId: string): Promise<string | null> {
	for (const input of await getInputInfo(creds, assetId)) {
		const video = input.file?.tracks?.find((t) => t.type === "video");
		const codec = str(video?.encoding);
		if (codec) return codec;
	}
	return null;
}

async function getAssetObject(creds: MuxCredentials, assetId: string): Promise<MuxAssetObject | null> {
	return (await muxFetch<{ data: MuxAssetObject }>(creds, assetPath(assetId)))?.data ?? null;
}

export async function getMuxAsset(creds: MuxCredentials, assetId: string): Promise<VideoAsset> {
	const data = await getAssetObject(creds, assetId);
	if (!data) throw new VideoProviderError(502, "Mux returned no asset.");
	const asset = toVideoAsset(data);
	if (asset.status === "ready") {
		try {
			asset.codec = await getInputCodec(creds, assetId);
		} catch (error) {
			// Codec is informational; never block the ready transition on it.
			console.warn("mux input-info failed", assetId, error);
		}
	}
	return asset;
}

/** Idempotent: a missing asset counts as deleted. */
export async function deleteMuxAsset(creds: MuxCredentials, assetId: string): Promise<void> {
	try {
		await muxFetch(creds, assetPath(assetId), { method: "DELETE" });
	} catch (error) {
		if (error instanceof VideoProviderError && error.status === 404) return;
		throw error;
	}
}

/**
 * Asks Mux to transcribe an existing asset's audio track into an auto-generated
 * subtitle track (POST /assets/{id}/tracks/{audioTrackId}/generate-subtitles).
 * The new text track starts `preparing`.
 */
export async function generateMuxSubtitles(
	creds: MuxCredentials,
	assetId: string,
	audioTrackId: string,
): Promise<void> {
	await muxFetch(
		creds,
		`${assetPath(assetId)}/tracks/${encodeURIComponent(audioTrackId)}/generate-subtitles`,
		{
			method: "POST",
			body: JSON.stringify({ generated_subtitles: GENERATED_SUBTITLES }),
		},
	);
}

// ---------------------------------------------------------------------------
// Shots

/** Parses a shot manifest body; throws on a shape that isn't one. */
export function parseShotManifest(body: unknown): DetectedShot[] {
	const shots = (body as { shots?: unknown } | null)?.shots;
	if (!Array.isArray(shots)) throw new Error("The Mux shot manifest has no shots list.");
	const out: DetectedShot[] = [];
	for (const raw of shots) {
		const shot = raw as Record<string, unknown> | null;
		const start = Number(shot?.start_time);
		if (!Number.isFinite(start) || start < 0) continue;
		const url = shot?.shot_preview_image_url ?? shot?.shot_previewimage_url;
		out.push({ start, previewUrl: typeof url === "string" && url.startsWith("https://") ? url : null });
	}
	return out.sort((a, b) => a.start - b.start);
}

async function fetchShotManifest(url: string): Promise<DetectedShot[]> {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`The Mux shot manifest answered HTTP ${res.status}.`);
	return parseShotManifest(await res.json());
}

type MuxShotsData = { status?: unknown; shots_manifest_url?: unknown } | undefined;

/** The job's status; a completed job's manifest is fetched and parsed. */
async function toShotDetection(data: MuxShotsData): Promise<ShotDetection> {
	const known = ["pending", "completed", "errored", "skipped", "deleted"] as const;
	const status = known.find((s) => s === data?.status) ?? "errored";
	const manifestUrl = str(data?.shots_manifest_url);
	return {
		status,
		shots: status === "completed" && manifestUrl ? await fetchShotManifest(manifestUrl) : null,
	};
}

/** The asset's shot detection job (GET /assets/{id}/shots). A 404 means shots were never requested for it. */
export async function getMuxShots(creds: MuxCredentials, assetId: string): Promise<ShotDetection> {
	let body: { data?: MuxShotsData } | null;
	try {
		body = await muxFetch<{ data?: MuxShotsData }>(creds, `${assetPath(assetId)}/shots`);
	} catch (error) {
		if (error instanceof VideoProviderError && error.status === 404) return { status: "none", shots: null };
		throw error;
	}
	return await toShotDetection(body?.data);
}

/**
 * Starts shot detection on an existing asset (POST /assets/{id}/shots); for
 * assets created before `generate_shots`. Billed each time it runs.
 */
export async function requestMuxShots(creds: MuxCredentials, assetId: string): Promise<ShotDetection> {
	const body = await muxFetch<{ data?: MuxShotsData }>(creds, `${assetPath(assetId)}/shots`, {
		method: "POST",
		body: JSON.stringify({}),
	});
	return await toShotDetection(body?.data);
}

// ---------------------------------------------------------------------------
// Static MP4 renditions

const int = (value: unknown): number | null => {
	const n = typeof value === "string" ? Number(value) : value;
	return typeof n === "number" && Number.isFinite(n) ? Math.round(n) : null;
};

/** The name Mux gives the MP4 for a resolution: 720p -> 720p.mp4. */
export function renditionName(resolution: ProxyResolution): string {
	return `${resolution}.mp4`;
}

/** The state of one file in an asset's static_renditions (pure; exported for tests). */
export function renditionStateOf(files: readonly MuxFile[], resolution: ProxyResolution): RenditionState {
	const wanted = renditionName(resolution);
	const file = files.find((f) => f.ext === "mp4" && (f.name === wanted || f.resolution === resolution));
	if (!file) return { status: "absent" };
	const name = typeof file.name === "string" ? file.name : wanted;
	switch (file.status) {
		case "ready":
			return {
				status: "ready",
				name,
				sizeBytes: int(file.filesize),
				width: int(file.width),
				height: int(file.height),
			};
		case "skipped":
			return {
				status: "unavailable",
				name,
				error: `The review encode is smaller than ${resolution}, so Mux skipped it; ask for a smaller resolution or highest.`,
			};
		case "errored":
			return { status: "unavailable", name, error: "Mux couldn't make the MP4 rendition." };
		default:
			return { status: "preparing", name };
	}
}

/** GET the asset and read the rendition for `resolution`. A missing asset is unavailable. */
export async function readMuxRendition(
	creds: MuxCredentials,
	assetId: string,
	resolution: ProxyResolution,
): Promise<RenditionState> {
	try {
		const asset = await getAssetObject(creds, assetId);
		return renditionStateOf(asset?.static_renditions?.files ?? [], resolution);
	} catch (error) {
		if (error instanceof VideoProviderError && error.status === 404) {
			return { status: "unavailable", name: null, error: "The review encode is gone from Mux." };
		}
		throw error;
	}
}

/** POST a static rendition request (bills Mux; "highest" is free to prepare). */
export async function requestMuxRendition(
	creds: MuxCredentials,
	assetId: string,
	resolution: ProxyResolution | "highest",
): Promise<void> {
	await muxFetch(creds, `${assetPath(assetId)}/static-renditions`, {
		method: "POST",
		body: JSON.stringify({ resolution }),
	});
}

// ---------------------------------------------------------------------------
// Clips

/** Creates the Mux clip asset. Returns its id and signed playback id. */
export async function createMuxClip(
	creds: MuxCredentials,
	input: { sourceAssetId: string; start: number; end: number; clipId: string },
): Promise<{ assetId: string; playbackId: string | null }> {
	const body = await muxFetch<{ data: MuxAssetObject }>(creds, "/assets", {
		method: "POST",
		body: JSON.stringify({
			inputs: [{ url: `mux://assets/${input.sourceAssetId}`, start_time: input.start, end_time: input.end }],
			playback_policies: ["signed"],
			video_quality: "basic",
			static_renditions: [{ resolution: "highest" }],
			// Not a video id: the webhook handler finds no video for it and ignores it.
			passthrough: `kinema-clip:${input.clipId}`,
		}),
	});
	const asset = body?.data;
	if (typeof asset?.id !== "string") throw new VideoProviderError(502, "Mux returned no asset.");
	return { assetId: asset.id, playbackId: signedPlaybackId(asset) };
}

/**
 * Asks Mux where a clip asset is. Adds the MP4 rendition if a ready asset has
 * none (and no request for one is pending).
 */
export async function pollMuxClip(creds: MuxCredentials, assetId: string): Promise<ClipPoll> {
	const asset = await getAssetObject(creds, assetId);
	if (!asset) return { status: "failed", error: "Mux returned no asset." };
	if (asset.status === "errored") {
		const messages = Array.isArray(asset.errors?.messages) ? asset.errors.messages : [];
		const message = messages.find((m): m is string => typeof m === "string");
		return { status: "failed", error: message ? `Mux: ${message}` : "Mux couldn't make the clip." };
	}
	const playbackId = signedPlaybackId(asset);
	if (asset.status !== "ready") return { status: "preparing", playbackId };
	const files = asset.static_renditions?.files ?? [];
	const mp4 = files.find((f) => f.ext === "mp4" && typeof f.name === "string");
	if (!mp4) {
		await requestMuxRendition(creds, assetId, "highest");
		return { status: "preparing", playbackId };
	}
	if (mp4.status === "errored" || mp4.status === "skipped") {
		return { status: "failed", error: `Mux couldn't make the MP4 (${String(mp4.status)}).` };
	}
	if (mp4.status !== "ready" || !playbackId) return { status: "preparing", playbackId };
	return {
		status: "ready",
		playbackId,
		renditionName: String(mp4.name),
		sizeBytes:
			typeof mp4.filesize === "number"
				? mp4.filesize
				: typeof mp4.filesize === "string"
					? Number(mp4.filesize) || null
					: null,
	};
}

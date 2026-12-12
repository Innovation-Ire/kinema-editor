// The video backend: everything the Worker asks of the service that encodes
// uploads and serves review playback. Callers depend on this interface only;
// apps/worker/video/select.ts picks the implementation from the VIDEO_PROVIDER var
// (default "mux", the only one today: apps/worker/mux/provider.ts).
//
// Still Mux-named, deliberately unchanged for now: the database columns
// (mux_asset_id, mux_playback_id, ...), the API fields and error code that
// expose them (muxAssetId, mux_error, ...), the playback session's token
// fields and the web player. docs/video-providers.md lists them and where a
// later rename would go.
import type { PlaybackSession, ResolutionTier, TranscriptCue } from "#shared/contract.ts";
import type { ProxyResolution } from "#shared/operations/conform.ts";

export type VideoProviderId = "mux";
export const VIDEO_PROVIDER_IDS: readonly VideoProviderId[] = ["mux"];

/**
 * Any failed provider call. `status` is the provider's HTTP status (404: the
 * asset is gone), or 502 when it answered with something unusable.
 */
export class VideoProviderError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "VideoProviderError";
	}
}

/**
 * What a provider can do beyond ingest and playback. The API and UI can use
 * these to hide features a provider lacks (not wired up yet). `shots` is true
 * exactly when `VideoProvider.shots` is set.
 */
export type VideoCapabilities = {
	/** Shot boundaries for the media index. Without them frames are sampled evenly. */
	shots: boolean;
	/** Auto-generated captions, read back as transcripts. */
	generatedCaptions: boolean;
	/** Review clips cut from an asset, with an MP4 download. */
	clips: boolean;
	/** Static MP4 renditions of an asset (conform proxies). */
	staticRenditions: boolean;
	/** Storyboard sprites with a WebVTT tile map. */
	storyboards: boolean;
};

/** A track on an asset. Text tracks carry `generated` (auto-generated captions) and a language once known. */
export type VideoTrack = {
	id: string;
	type: "video" | "audio" | "text";
	/** "preparing" | "ready" | "errored" | "deleted" | "skipped" (no audio to caption), or null. */
	status: string | null;
	generated: boolean;
	/** null, or "auto" until detection settles. */
	languageCode: string | null;
	name: string | null;
	primary: boolean;
};

export type VideoAsset = {
	id: string;
	status: "preparing" | "ready" | "errored";
	/** The signed playback id; null until there is one. */
	playbackId: string | null;
	durationSeconds: number | null;
	width: number | null;
	height: number | null;
	frameRate: number | null;
	/** The input's video codec (e.g. "h264", "prores"); only read once the asset is ready. */
	codec: string | null;
	errorMessage: string | null;
	/** Optional so hand-built assets (the cron's missing-asset stand-in) needn't list any. */
	tracks?: VideoTrack[];
};

export type SignedFrame = { url: string; timeSeconds: number; expiresAt: number };
export type SignedStoryboard = { imageUrl: string; vttUrl: string; expiresAt: number };

/** A static MP4 rendition of an asset at one resolution. */
export type RenditionState =
	| { status: "absent" }
	| { status: "preparing"; name: string }
	| { status: "ready"; name: string; sizeBytes: number | null; width: number | null; height: number | null }
	| { status: "unavailable"; name: string | null; error: string };

/** Where a review clip asset is. */
export type ClipPoll =
	| { status: "preparing"; playbackId: string | null }
	| { status: "ready"; playbackId: string; renditionName: string; sizeBytes: number | null }
	| { status: "failed"; error: string };

export type DetectedShot = { start: number; previewUrl: string | null };

/** An asset's shot detection job. `none`: never requested. `shots` is set once it completed. */
export type ShotDetection = {
	status: "pending" | "completed" | "errored" | "skipped" | "deleted" | "none";
	shots: DetectedShot[] | null;
};

export type ShotDetector = {
	get(assetId: string): Promise<ShotDetection>;
	/** Starts detection on an asset created without it. May be billed each time. */
	request(assetId: string): Promise<ShotDetection>;
};

export type WebhookVerifyResult =
	| { ok: true }
	| { ok: false; reason: "no_secret" | "missing_header" | "malformed_header" | "stale" | "bad_signature" };

/**
 * A provider webhook, provider-neutral. `name` is the provider's own event
 * type, echoed in the response when ignored.
 * - asset: an asset finished (ready or errored); read it back with getAsset.
 * - index: something the media index waits for is ready; `assetIds` are
 *   every id the event names, tried against the video's current asset.
 * - notice: worth a log line, nothing to do.
 */
export type VideoWebhookEvent = { name: string } & (
	| { kind: "asset"; assetId: string; passthrough: string | null }
	| { kind: "index"; reason: "shots_ready" | "transcript_ready"; assetIds: string[] }
	| { kind: "notice"; message: string; assetId: string | null; passthrough: string | null }
	| { kind: "ignored" }
);

export interface VideoProvider {
	readonly id: VideoProviderId;
	readonly capabilities: VideoCapabilities;

	// Ingest and assets
	/** Creates an asset the provider fetches from `url` (a presigned R2 GET); signed playback only. `passthrough` is our video id. */
	createAsset(input: {
		url: string;
		resolutionTier: ResolutionTier;
		passthrough: string;
	}): Promise<VideoAsset>;
	/** The asset now; `codec` is filled in once it is ready. 404 when it's gone. */
	getAsset(assetId: string): Promise<VideoAsset>;
	/** The input file's video size, not capped by the resolution tier. */
	getInputVideoSize(assetId: string): Promise<{ width: number; height: number } | null>;
	/** Idempotent: a missing asset counts as deleted. */
	deleteAsset(assetId: string): Promise<void>;

	// Signed URLs (the playback token TTL), capped at the session's resolution
	createPlaybackSession(playbackId: string, maxResolution: "1080p" | "2160p"): Promise<PlaybackSession>;
	signFrameUrls(
		playbackId: string,
		frames: readonly { timeSeconds: number; width: number }[],
	): Promise<SignedFrame[]>;
	signStoryboardUrls(playbackId: string): Promise<SignedStoryboard>;
	signTextTrackUrl(playbackId: string, trackId: string, ext: "vtt" | "txt"): Promise<string>;

	// Generated captions
	/** Asks for captions generated from an audio track of an existing asset; a new text track starts preparing. */
	generateCaptions(assetId: string, audioTrackId: string): Promise<void>;
	/** A ready text track, parsed into cues. */
	fetchTranscript(playbackId: string, trackId: string): Promise<TranscriptCue[]>;

	// Static MP4 renditions
	readRendition(assetId: string, resolution: ProxyResolution): Promise<RenditionState>;
	/** Requests a rendition (may be billed). */
	requestRendition(assetId: string, resolution: ProxyResolution): Promise<void>;
	renditionUrl(playbackId: string, renditionName: string, expiresAt: number): Promise<string>;

	// Review clips: an asset cut from another, with an MP4 rendition
	createClip(input: {
		sourceAssetId: string;
		start: number;
		end: number;
		clipId: string;
	}): Promise<{ assetId: string; playbackId: string | null }>;
	/** Where a clip asset is; adds its MP4 rendition once the asset is ready, if it has none. */
	pollClip(assetId: string): Promise<ClipPoll>;
	/** Idempotent: a missing asset counts as deleted. */
	deleteClip(assetId: string): Promise<void>;

	/** Shot detection, when the provider has it (capabilities.shots). */
	readonly shots?: ShotDetector;

	// Webhooks
	verifyWebhook(headers: Headers, rawBody: string): Promise<WebhookVerifyResult>;
	/** null when the body isn't a JSON event. */
	parseWebhook(rawBody: string): VideoWebhookEvent | null;
}

// Agent-facing media: frames, storyboard and transcript. They let a model look
// at and listen to a video without downloading it: the video provider's signed
// image URLs (thumbnails, storyboard) and the text of its auto-generated
// captions (apps/worker/video/provider.ts; Mux today).
// Every URL expires with the playback token TTL. Key folder/kind constraints
// are enforced from the registry (apps/worker/api/enforce.ts, access "path").
//
// Transcripts are cached in R2 per Mux asset and indexed into
// transcript_segments (one row per cue) so GET /search finds spoken words.

import type { Context } from "hono";
import { Hono } from "hono";
import { cuesBetween, cuesToText, formatSrt, formatVtt } from "#shared/captions.ts";
import type {
	FrameResponse,
	StoryboardResponse,
	TranscriptCue,
	TranscriptResponse,
} from "#shared/contract.ts";
import { DEFAULT_FRAME_COUNT, MAX_FRAME_COUNT } from "#shared/operations/files.ts";
import { transcriptEditBody } from "#shared/operations/library.ts";
import { splitList } from "#shared/query.ts";
import type { Db, VideoRow } from "../db/client.ts";
import { type AppEnv, apiError, newId } from "../http.ts";
import { enqueueIndex } from "../media/index/runs.ts";
import { signalVideoChanged } from "../media/process.ts";
import { VideoProviderError, type VideoTrack } from "../video/provider.ts";
import { videoProvider } from "../video/select.ts";
import { afterResponse, getVideoOr404, parseBody, requireWrite } from "./access.ts";
import { operationQuery, parseQuery } from "./conventions.ts";
import { emitVideoEvent } from "./video-store.ts";

export const agentMediaRoutes = new Hono<AppEnv>();

type ReadyVideo = VideoRow & { muxAssetId: string; muxPlaybackId: string };

/** The video (404 when missing), ready to play (409 otherwise). */
async function readyVideo(c: Context<AppEnv>): Promise<ReadyVideo> {
	const video = await getVideoOr404(c.get("db"), c.req.param("videoId") ?? "");
	if (video.status !== "ready" || !video.muxPlaybackId || !video.muxAssetId) {
		apiError(409, "not_ready", "This video isn't ready yet.");
	}
	return video as ReadyVideo;
}

const roundMs = (seconds: number) => Math.round(seconds * 1000) / 1000;

/** `t` clamped to [0, duration] (no upper bound when the duration is unknown). */
export function clampFrameTime(t: number, durationSeconds: number | null): number {
	const upper = durationSeconds !== null && durationSeconds > 0 ? durationSeconds : Number.POSITIVE_INFINITY;
	return roundMs(Math.min(Math.max(t, 0), upper));
}

/** `count` evenly spaced times: the midpoint of each of `count` equal slices, so never 0 or the end. */
export function frameTimes(durationSeconds: number, count: number): number[] {
	return Array.from({ length: count }, (_, i) => roundMs((durationSeconds * (i + 0.5)) / count));
}

/** `t=1,5.5,9` -> seconds; 400 invalid_query for anything that isn't a number or too many. */
export function parseFrameTimes(value: string): number[] {
	const parts = splitList(value);
	if (parts.length === 0) apiError(400, "invalid_query", "t: give one or more times in seconds.");
	if (parts.length > MAX_FRAME_COUNT) {
		apiError(400, "invalid_query", `t: at most ${MAX_FRAME_COUNT} times per call.`);
	}
	return parts.map((part) => {
		const n = Number(part);
		if (!Number.isFinite(n)) apiError(400, "invalid_query", `t: "${part}" is not a number of seconds.`);
		return n;
	});
}

async function signFramesOr500(
	env: Env,
	playbackId: string,
	frames: { timeSeconds: number; width: number }[],
): Promise<FrameResponse[]> {
	try {
		return await videoProvider(env).signFrameUrls(playbackId, frames);
	} catch (error) {
		console.error("frame token signing failed", error);
		apiError(500, "playback_unavailable", "Couldn't sign the frame URLs.");
	}
}

// GET /api/videos/:videoId/frames?t=|count=&width= -> { frames: Frame[] }
agentMediaRoutes.get("/videos/:videoId/frames", async (c) => {
	const query = parseQuery(c, operationQuery("media.frames")) as {
		t?: string;
		count?: number;
		width: number;
	};
	if (query.t !== undefined && query.count !== undefined) {
		apiError(400, "invalid_query", "Give t or count, not both.");
	}
	const times = query.t !== undefined ? parseFrameTimes(query.t) : null;
	const video = await readyVideo(c);
	let seconds: number[];
	if (times) {
		seconds = times.map((t) => clampFrameTime(t, video.durationSeconds));
	} else {
		const duration = video.durationSeconds;
		if (!duration || duration <= 0) apiError(409, "not_ready", "This video's duration isn't known yet.");
		seconds = frameTimes(duration, query.count ?? DEFAULT_FRAME_COUNT);
	}
	const frames = await signFramesOr500(
		c.env,
		video.muxPlaybackId,
		seconds.map((timeSeconds) => ({ timeSeconds, width: query.width })),
	);
	c.header("Cache-Control", "private, no-store");
	return c.json({ frames });
});

// GET /api/videos/:videoId/storyboard -> StoryboardResponse
agentMediaRoutes.get("/videos/:videoId/storyboard", async (c) => {
	const video = await readyVideo(c);
	let storyboard: StoryboardResponse;
	try {
		storyboard = await videoProvider(c.env).signStoryboardUrls(video.muxPlaybackId);
	} catch (error) {
		console.error("storyboard token signing failed", error);
		apiError(500, "playback_unavailable", "Couldn't sign the storyboard URLs.");
	}
	c.header("Cache-Control", "private, no-store");
	return c.json(storyboard);
});

// ---------------------------------------------------------------------------
// Transcript

const TRANSCRIPT_PREFIX = "transcripts/";
const RETRY_AFTER_SECONDS = 30;

type CachedTranscript = {
	version: 1;
	assetId: string;
	/** Absent: ready. "unavailable": this asset will never have one (no audio, or Mux couldn't make one). */
	status?: "unavailable";
	trackId: string;
	language: string | null;
	cues: TranscriptCue[];
};
type Transcript = Omit<TranscriptResponse, "text">;

/** `transcripts/<videoId>/<assetId>.json`: a new asset (reprocess) misses the old entry. */
export function transcriptCacheKey(videoId: string, assetId: string): string {
	return `${TRANSCRIPT_PREFIX}${videoId}/${assetId}.json`;
}

async function listTranscriptKeys(env: Env, videoId: string): Promise<string[]> {
	const keys: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await env.BUCKET.list({ prefix: `${TRANSCRIPT_PREFIX}${videoId}/`, cursor });
		keys.push(...page.objects.map((o) => o.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return keys;
}

/** Deletes every cached transcript of a video. Called from video deletion cleanup (rows go with the video). */
export async function deleteTranscriptCache(env: Env, videoId: string): Promise<void> {
	const keys = await listTranscriptKeys(env, videoId);
	if (keys.length) await env.BUCKET.delete(keys);
}

async function readCachedTranscript(
	env: Env,
	key: string,
	assetId: string,
): Promise<CachedTranscript | null> {
	try {
		const object = await env.BUCKET.get(key);
		if (!object) return null;
		const cached = (await object.json()) as Partial<CachedTranscript>;
		if (cached.version !== 1 || cached.assetId !== assetId || !Array.isArray(cached.cues)) return null;
		return cached as CachedTranscript;
	} catch (error) {
		console.warn("transcript cache read failed", key, error);
		return null;
	}
}

/** Writes the cache and drops entries for the video's older assets. Never throws. */
async function writeCachedTranscript(env: Env, videoId: string, value: CachedTranscript): Promise<void> {
	const key = transcriptCacheKey(videoId, value.assetId);
	try {
		await env.BUCKET.put(key, JSON.stringify(value), { httpMetadata: { contentType: "application/json" } });
		const stale = (await listTranscriptKeys(env, videoId)).filter((k) => k !== key);
		if (stale.length) await env.BUCKET.delete(stale);
	} catch (error) {
		console.warn("transcript cache write failed", key, error);
	}
}

// A delayed provider response must never replace a team's corrections.
export async function indexTranscript(
	db: Db,
	videoId: string,
	assetId: string,
	cues: readonly TranscriptCue[],
) {
	const client = db.$client;
	const current =
		"exists(select 1 from videos where id=? and mux_asset_id=?) and not exists(select 1 from transcript_edits where video_id=?)";
	await client.batch([
		client
			.prepare(`delete from transcript_segments where video_id=? and asset_id<>? and ${current}`)
			.bind(videoId, assetId, videoId, assetId, videoId),
		client
			.prepare(`insert or ignore into transcript_segments(video_id,asset_id,idx,start_seconds,end_seconds,text)
 select ?,?,key,value->>'start',value->>'end',value->>'text' from json_each(?) where ${current}`)
			.bind(videoId, assetId, JSON.stringify(cues), videoId, assetId, videoId),
	]);
}

agentMediaRoutes.put("/videos/:videoId/transcript", async (c) => {
	requireWrite(c.var.user);
	const video = await readyVideo(c);
	const { revision: previous, language, cues } = await parseBody(c, transcriptEditBody);
	let last = 0;
	for (const cue of cues) {
		if (
			cue.start < last ||
			cue.end <= cue.start ||
			(video.durationSeconds && cue.end > video.durationSeconds + 1)
		)
			apiError(
				400,
				"invalid_body",
				"Keep cues in order, with each end after its start and within the video.",
			);
		last = cue.start;
	}
	const payload = JSON.stringify(cues);
	if (new TextEncoder().encode(payload).length > 700000)
		apiError(413, "payload_too_large", "Transcript exceeds 700 KB.");
	const revision = newId();
	const db = c.env.DB;
	const [saved] = await db.batch([
		db
			.prepare(`insert into transcript_edits(video_id,revision,language,cues)
 select id,?,?,? from videos where id=? and mux_asset_id=? and
 (select revision from transcript_edits where video_id=videos.id) is ?
 on conflict(video_id) do update set revision=excluded.revision,language=excluded.language,cues=excluded.cues
 returning revision`)
			.bind(revision, language, payload, video.id, video.muxAssetId, previous),
		db
			.prepare(
				"delete from transcript_segments where video_id=? and exists(select 1 from transcript_edits where video_id=? and revision=?)",
			)
			.bind(video.id, video.id, revision),
		db
			.prepare(`insert into transcript_segments(video_id,asset_id,idx,start_seconds,end_seconds,text)
 select video_id,?,key,value->>'start',value->>'end',coalesce((value->>'speaker')||': ','')||(value->>'text')
 from transcript_edits,json_each(cues) where video_id=? and revision=?`)
			.bind(video.muxAssetId, video.id, revision),
	]);
	if (!saved?.results.length)
		apiError(409, "conflict", "The transcript changed. Copy your edits and reload before saving.");
	await emitVideoEvent(c, video, "video.updated", { transcriptRevision: revision });
	afterResponse(c, signalVideoChanged(c.env, c.var.db, video));
	afterResponse(c, enqueueIndex(c.env, video.id, "reindex", { force: true }));
	return c.json({
		status: "ready",
		revision,
		language,
		cues,
		text: cuesToText(cues),
	} satisfies TranscriptResponse);
});

function trackLanguage(track: VideoTrack | undefined): string | null {
	const code = track?.languageCode;
	return code && code !== "auto" ? code : null;
}

/** Prefers English among candidate tracks. */
function pickTrack(tracks: readonly VideoTrack[]): VideoTrack | undefined {
	return tracks.find((t) => trackLanguage(t)?.startsWith("en")) ?? tracks[0];
}

const UNAVAILABLE: Transcript = { status: "unavailable", language: null, cues: [] };

/**
 * The video's transcript, from Mux's auto-generated captions:
 * - cached in R2 per asset, so a reprocessed video gets a fresh one;
 * - a ready generated text track is fetched, parsed and cached;
 * - one still generating, or one just requested for an older asset that never
 *   had one, is `preparing`;
 * - no audio (Mux marks the track `skipped`) or a failed generation is `unavailable`.
 * Also used by the media index (apps/worker/media/index) to embed spoken words.
 */
export async function loadTranscript(env: Env, video: ReadyVideo): Promise<Transcript> {
	return (await loadTranscriptFrom(env, video)).transcript;
}

/**
 * loadTranscript, and whether it came from Mux this time (`fetched`) rather
 * than the R2 cache. Ready and unavailable transcripts are cached per asset,
 * so Mux is asked once per asset; only `preparing` asks again (a track.ready
 * webhook ends it, and the media index pipeline must see that at once).
 */
async function loadTranscriptFrom(
	env: Env,
	video: ReadyVideo,
	editedOnly = false,
): Promise<{ transcript: Transcript; fetched: boolean }> {
	const edit = await env.DB.prepare("select revision,language,cues from transcript_edits where video_id=?")
		.bind(video.id)
		.first<{ revision: string; language: string | null; cues: string }>();
	if (edit)
		return {
			transcript: {
				status: "ready",
				revision: edit.revision,
				language: edit.language,
				cues: JSON.parse(edit.cues),
			},
			fetched: false,
		};
	if (editedOnly) return { transcript: UNAVAILABLE, fetched: false };
	const key = transcriptCacheKey(video.id, video.muxAssetId);
	const cached = await readCachedTranscript(env, key, video.muxAssetId);
	if (cached?.status === "unavailable") return { transcript: UNAVAILABLE, fetched: false };
	if (cached) {
		return { transcript: { status: "ready", language: cached.language, cues: cached.cues }, fetched: false };
	}
	const transcript = await transcriptFromMux(env, video);
	if (transcript === UNAVAILABLE) {
		await writeCachedTranscript(env, video.id, {
			version: 1,
			assetId: video.muxAssetId,
			status: "unavailable",
			trackId: "",
			language: null,
			cues: [],
		});
	}
	return { transcript, fetched: true };
}

async function transcriptFromMux(env: Env, video: ReadyVideo): Promise<Transcript> {
	const provider = videoProvider(env);
	const asset = await provider.getAsset(video.muxAssetId);
	const tracks = asset.tracks ?? [];
	const generated = tracks.filter((t) => t.type === "text" && t.generated && t.status !== "deleted");
	const ready = pickTrack(generated.filter((t) => t.status === "ready"));
	if (ready) {
		const cues = await provider.fetchTranscript(video.muxPlaybackId, ready.id);
		const language = trackLanguage(ready);
		await writeCachedTranscript(env, video.id, {
			version: 1,
			assetId: video.muxAssetId,
			trackId: ready.id,
			language,
			cues,
		});
		return { status: "ready", language, cues };
	}
	const preparing = pickTrack(generated.filter((t) => t.status === "preparing"));
	if (preparing) return { status: "preparing", language: trackLanguage(preparing), cues: [] };

	const audio = tracks.filter((t) => t.type === "audio" && t.status !== "deleted");
	// A skipped or errored generated track: retrying on every read won't help.
	if (audio.length === 0 || generated.length > 0) return UNAVAILABLE;

	// An asset from before subtitles were requested at ingest: ask for them now.
	const primary = audio.find((t) => t.primary) ?? audio[0];
	if (!primary) return UNAVAILABLE;
	try {
		await provider.generateCaptions(video.muxAssetId, primary.id);
	} catch (error) {
		if (
			error instanceof VideoProviderError &&
			error.status >= 400 &&
			error.status < 500 &&
			error.status !== 429
		) {
			// e.g. an asset Mux won't backfill.
			console.warn("mux generate-subtitles rejected", video.muxAssetId, error);
			return UNAVAILABLE;
		}
		throw error;
	}
	return { status: "preparing", language: "en", cues: [] };
}

// GET /api/videos/:videoId/transcript?format=json|vtt|srt|text&from=&to= -> TranscriptResponse
// vtt, srt and text return the document itself once ready; until then every
// format answers with the JSON status (plus Retry-After while preparing).
agentMediaRoutes.get("/videos/:videoId/transcript", async (c) => {
	const query = parseQuery(c, operationQuery("media.transcript")) as {
		format: "json" | "vtt" | "srt" | "text";
		from?: number;
		to?: number;
	};
	if (query.from !== undefined && query.to !== undefined && query.from > query.to) {
		apiError(400, "invalid_query", "from must not be after to.");
	}
	const video = await readyVideo(c);
	let loaded: { transcript: Transcript; fetched: boolean };
	try {
		loaded = await loadTranscriptFrom(c.env, video, c.req.query("edited") === "1");
	} catch (error) {
		console.error("transcript load failed", video.id, error);
		apiError(502, "mux_error", "Couldn't load the transcript from Mux. Try again.");
	}
	const { transcript } = loaded;
	// The media index pipeline indexes transcripts for search when Mux says
	// they're ready; a first fetch from Mux also indexes it (videos the pipeline
	// hasn't reached). Cached reads skip indexing.
	if (transcript.status === "ready" && loaded.fetched) {
		afterResponse(c, indexTranscript(c.get("db"), video.id, video.muxAssetId, transcript.cues));
	}
	c.header("Cache-Control", "private, no-store");
	if (transcript.status === "preparing") c.header("Retry-After", String(RETRY_AFTER_SECONDS));

	const cues = cuesBetween(transcript.cues, query.from, query.to);
	if (transcript.status === "ready") {
		if (query.format === "vtt") {
			return c.body(formatVtt(cues), 200, { "Content-Type": "text/vtt; charset=utf-8" });
		}
		if (query.format === "srt") {
			return c.body(formatSrt(cues), 200, { "Content-Type": "application/x-subrip; charset=utf-8" });
		}
		if (query.format === "text") return c.text(cuesToText(cues));
	}
	return c.json({ ...transcript, cues, text: cuesToText(cues) } satisfies TranscriptResponse);
});

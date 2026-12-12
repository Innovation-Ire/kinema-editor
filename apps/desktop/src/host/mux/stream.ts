// stream.mux.com for the Mux emulator (emulator.ts): the HLS playlist, its
// segments, the source file and generated caption tracks, plus the desktop
// window's direct playback. A file Chromium can't play gets an HLS review
// copy made by ffmpeg into cache/hls. The emulator owns the state; these
// functions get it through StreamContext.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileRangeStream, parseByteRange, unsatisfiableContentRange } from "../../shared/byte-range.ts";
import type { LocalPlayback, ToolPaths } from "../types.ts";
import { type Log, muxError } from "./common.ts";
import type { PlaybackAudience, PlaybackClaims } from "./jwt.ts";
import { hlsArgs, type ProbeInfo, runTool } from "./media.ts";
import type { AssetRecord } from "./store.ts";

export type HlsJob = {
	dir: string;
	children: Set<ChildProcess>;
	exited: boolean;
	cancelled: boolean;
	error: Error | null;
};

export type StreamContext = {
	tools: ToolPaths;
	cache: { hls: string; transcripts: string };
	/** HLS copies being made, by asset id; deleting an asset or close() cancels them. */
	hlsJobs: Map<string, HlsJob>;
	closed(): boolean;
	log: Log;
	verify(url: URL, aud: PlaybackAudience, playbackId: string): PlaybackClaims | Response;
	readyAsset(playbackId: string): (AssetRecord & { probe: ProbeInfo; inputPath: string }) | Response;
};

const HLS_MIME = "application/vnd.apple.mpegurl";
const FIRST_SEGMENT_TIMEOUT_MS = 60_000;
/**
 * Segments a still-growing playlist needs before the window gets it. Chromium's
 * native HLS (the desktop <video>) plays a live playlist from three segments
 * back; with fewer it fails with DEMUXER_ERROR_COULD_NOT_PARSE, so any review
 * copy still being written when playback started (a ProRes or long FX3 clip)
 * never played. Transcodes start with 0.5 s segments, so this is 1.5 s of video.
 */
const MIN_LIVE_SEGMENTS = 3;

/** Serves a file with Range support (206/416, Accept-Ranges). */
async function serveFile(
	request: Request,
	path: string,
	contentType: string,
	cacheControl = "private, max-age=86400",
): Promise<Response> {
	let size: number;
	try {
		size = (await stat(path)).size;
	} catch {
		return muxError(404, "not_found", "File not found.");
	}
	const headers: Record<string, string> = {
		"Content-Type": contentType,
		"Accept-Ranges": "bytes",
		"Cache-Control": cacheControl,
	};
	const range = parseByteRange(request.headers.get("range"), size);
	if (range === "unsatisfiable") {
		return new Response(null, {
			status: 416,
			headers: { ...headers, "Content-Range": unsatisfiableContentRange(size) },
		});
	}
	const start = range?.start ?? 0;
	const end = range?.end ?? size - 1;
	const status = range ? 206 : 200;
	if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
	headers["Content-Length"] = String(Math.max(0, end - start + 1));
	if (request.method === "HEAD" || size === 0) return new Response(null, { status, headers });
	return new Response(fileRangeStream(path, start, end - start + 1), { status, headers });
}

/** The URL prefix in front of `path` (e.g. "/_mux/stream" behind the local host, "" on stream.mux.com). */
function baseUrl(url: URL, path: string): string {
	const prefix = url.pathname.endsWith(path) ? url.pathname.slice(0, url.pathname.length - path.length) : "";
	return `${url.origin}${prefix}`;
}

/** "/<pid>.m3u8", "/<pid>/hls/<segment>", "/<pid>/source", "/<pid>/text/<trackId>.vtt|.txt"; token aud v. */
export async function handleStream(ctx: StreamContext, request: Request, path: string): Promise<Response> {
	const url = new URL(request.url);
	const playlist = /^\/([^/]+)\.m3u8$/.exec(path);
	const segment = /^\/([^/]+)\/hls\/(init\.mp4|seg_\d{5,}\.m4s)$/.exec(path);
	const source = /^\/([^/]+)\/source$/.exec(path);
	const text = /^\/([^/]+)\/text\/([^/]+)\.(vtt|txt)$/.exec(path);
	const playbackId = (playlist ?? segment ?? source ?? text)?.[1];
	if (!playbackId) return muxError(404, "not_found", "Not found.");
	const claims = ctx.verify(url, "v", playbackId);
	if (claims instanceof Response) return claims;
	const asset = ctx.readyAsset(playbackId);
	if (asset instanceof Response) return asset;
	const token = url.searchParams.get("token") ?? "";
	const base = `${baseUrl(url, path)}/${encodeURIComponent(playbackId)}`;

	try {
		if (text) {
			const [, , trackId = "", ext] = text;
			const track = asset.tracks.find((t) => t.id === trackId && t.type === "text");
			if (!track) return muxError(404, "not_found", "Track not found.");
			if (track.status !== "ready") return muxError(412, "not_ready", "The track isn't ready.");
			const body = await readFile(join(ctx.cache.transcripts, asset.id, `${trackId}.${ext}`), "utf8");
			const type = ext === "vtt" ? "text/vtt; charset=utf-8" : "text/plain; charset=utf-8";
			return new Response(body, {
				headers: { "Content-Type": type, "Cache-Control": "private, max-age=3600" },
			});
		}
		if (source) return await serveFile(request, asset.inputPath, sourceMime(asset));
		if (segment) {
			const file = segment[2] ?? "";
			const type = file.endsWith(".mp4") ? "video/mp4" : "video/iso.segment";
			return await serveFile(request, join(ctx.cache.hls, asset.id, file), type);
		}
		// The playlist. hls.js (Mux Player) can't play a bare MP4, so a direct-play
		// file gets a quick stream-copy HLS; only VP8 (no fMP4 mapping) redirects.
		if (asset.playback?.mode === "direct" && asset.probe.video?.codec === "vp8") {
			return new Response(null, {
				status: 302,
				headers: {
					Location: `${base}/source?token=${encodeURIComponent(token)}`,
					"Cache-Control": "no-store",
				},
			});
		}
		const dir = await ensureHls(ctx, asset);
		const raw = await readFile(join(dir, "index.m3u8"), "utf8");
		const abs = (name: string) => `${base}/hls/${name}?token=${encodeURIComponent(token)}`;
		const rewritten = raw
			.split("\n")
			.map((line) => {
				if (line.startsWith("#EXT-X-MAP:"))
					return line.replace(/URI="([^"]+)"/, (_, uri: string) => `URI="${abs(uri)}"`);
				return line && !line.startsWith("#") ? abs(line.trim()) : line;
			})
			.join("\n");
		return new Response(request.method === "HEAD" ? null : rewritten, {
			headers: { "Content-Type": HLS_MIME, "Cache-Control": "no-store" },
		});
	} catch (error) {
		ctx.log("error", "mux emulator stream failed", { path, error });
		return muxError(500, "internal_error", "Couldn't serve the stream.");
	}
}

function sourceMime(asset: AssetRecord): string {
	return asset.playback?.mode === "direct" ? asset.playback.mimeType : "application/octet-stream";
}

// -------------------------------------------------------------------------
// HLS review copy

/** Starts (or reuses) the asset's HLS copy; resolves with its directory once it can be played. */
async function ensureHls(
	ctx: StreamContext,
	asset: AssetRecord & { probe: ProbeInfo; inputPath: string },
): Promise<string> {
	const dir = join(ctx.cache.hls, asset.id);
	const playlist = join(dir, "index.m3u8");
	let job = ctx.hlsJobs.get(asset.id);
	if (!job) {
		const existing = await readFile(playlist, "utf8").catch(() => "");
		if (existing.includes("#EXT-X-ENDLIST")) return dir;
		job = startHls(ctx, asset, dir);
	}
	const started = Date.now();
	while (Date.now() - started < FIRST_SEGMENT_TIMEOUT_MS) {
		const text = await readFile(playlist, "utf8").catch(() => "");
		const segments = text.split("#EXTINF").length - 1;
		if (segments >= MIN_LIVE_SEGMENTS || (segments > 0 && text.includes("#EXT-X-ENDLIST"))) return dir;
		if (job.exited) {
			if (segments > 0 && !job.error) return dir;
			throw job.error ?? new Error("ffmpeg made no HLS segments.");
		}
		if (ctx.closed()) throw new Error("The Mux emulator is closed.");
		await delay(50);
	}
	throw new Error("Timed out waiting for the first HLS segment.");
}

function startHls(
	ctx: StreamContext,
	asset: AssetRecord & { probe: ProbeInfo; inputPath: string },
	dir: string,
): HlsJob {
	const ffmpeg = ctx.tools.ffmpeg;
	const job: HlsJob = { dir, children: new Set(), exited: false, cancelled: false, error: null };
	ctx.hlsJobs.set(asset.id, job);
	const mode =
		asset.playback?.mode === "hls"
			? asset.playback.video
			: asset.playback?.mode === "direct"
				? "copy"
				: "transcode";
	const run = async (encoder: "videotoolbox" | "x264") => {
		if (!ffmpeg) throw new Error("ffmpeg isn't installed.");
		rmSync(dir, { recursive: true, force: true });
		mkdirSync(dir, { recursive: true });
		const args = hlsArgs({ input: asset.inputPath, dir, probe: asset.probe, video: mode, encoder });
		return await runTool(ffmpeg, args, { children: job.children });
	};
	const started = Date.now();
	void (async () => {
		try {
			let result = await run(process.platform === "darwin" ? "videotoolbox" : "x264");
			const madeSegments = existsSync(join(dir, "seg_00000.m4s"));
			if (result.code !== 0 && !job.cancelled && !ctx.closed() && mode === "transcode" && !madeSegments) {
				ctx.log("warn", "mux emulator VideoToolbox HLS failed; retrying with libx264", {
					id: asset.id,
					stderr: result.stderr.trim(),
				});
				result = await run("x264");
			}
			if (result.code !== 0 && !job.cancelled) {
				job.error = new Error(`ffmpeg HLS failed: ${result.stderr.trim() || `exit ${result.code}`}`);
				ctx.log("error", "mux emulator HLS failed", { id: asset.id, error: job.error });
			} else if (!job.cancelled) {
				ctx.log("info", "mux emulator HLS finished", { id: asset.id, mode, ms: Date.now() - started });
			}
		} catch (error) {
			job.error = error instanceof Error ? error : new Error(String(error));
		} finally {
			job.exited = true;
			if (ctx.hlsJobs.get(asset.id) === job) ctx.hlsJobs.delete(asset.id);
		}
	})();
	return job;
}

/** For the desktop window: the file itself when Chromium plays it, else the local HLS review copy. */
export async function playback(ctx: StreamContext, playbackId: string): Promise<LocalPlayback | null> {
	const asset = ctx.readyAsset(playbackId);
	if (asset instanceof Response || !asset.playback || !existsSync(asset.inputPath)) return null;
	if (asset.playback.mode === "direct") {
		return { mode: "direct", path: asset.inputPath, mimeType: asset.playback.mimeType };
	}
	try {
		const dir = await ensureHls(ctx, asset);
		return { mode: "hls", dir, playlist: join(dir, "index.m3u8"), mimeType: HLS_MIME };
	} catch (error) {
		ctx.log("error", "mux emulator playback failed", { playbackId, error });
		return null;
	}
}

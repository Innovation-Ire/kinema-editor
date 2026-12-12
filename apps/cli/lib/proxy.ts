// The review copy: a 1080p H.264 file inside Mux's standard-input spec, made
// on the Mac with VideoToolbox so review can start long before the original
// finishes uploading.
//
// Mux standard input for max_resolution_tier 1080p (mux.com/docs/guides/
// minimize-processing-time): H.264, 8-bit 4:2:0, closed GOPs, keyframes at
// most 20 s apart, average bitrate at most 8 Mbps and no single GOP above
// 16 Mbps, AAC audio. The settings below aim at 6.5 Mbps with a 7.8 Mbps
// one-second cap, 2-second GOPs and no B-frames (every GOP starts with an IDR
// frame and nothing references across it).

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { proxyCacheDir } from "./state.ts";

/** Bump when the ffmpeg settings change, so cached copies are rebuilt. */
const PROXY_SETTINGS_VERSION = 3; // 3: the camera's start timecode as a tmcd track

export const PROXY_SETTINGS = {
	maxHeight: 1080,
	videoBitrate: 6_500_000,
	videoMaxrate: 7_800_000,
	audioBitrate: 192_000,
	gopSeconds: 2,
} as const;

// ---------------------------------------------------------------------------
// ffprobe

export type ProbeInfo = {
	durationSeconds: number;
	width: number;
	height: number;
	fps: number;
	/** ffprobe codec_name of the video stream (h264, hevc, prores…). */
	codec: string | null;
	pixFmt: string | null;
	colorRange: string | null;
	colorSpace: string | null;
	colorTransfer: string | null;
	hasAudio: boolean;
	/** Display rotation in degrees (0, 90, 180 or 270); `width`/`height` are before it. */
	rotation: number;
};

export type FfprobeJson = {
	streams?: {
		codec_type?: string;
		width?: number;
		height?: number;
		avg_frame_rate?: string;
		r_frame_rate?: string;
		codec_name?: string;
		pix_fmt?: string;
		color_range?: string;
		color_space?: string;
		color_transfer?: string;
		duration?: string;
		/** ffmpeg 5+: a phone clip's orientation is a Display Matrix rotation (e.g. -90). */
		side_data_list?: { side_data_type?: string; rotation?: number }[];
		/** Older ffmpeg reports it as a `rotate` tag. */
		tags?: { rotate?: string };
	}[];
	format?: { duration?: string };
};

function parseRate(rate: string | undefined): number {
	if (!rate) return 0;
	const [num, den] = rate.split("/").map(Number);
	if (!num || !Number.isFinite(num)) return 0;
	return den ? num / den : num;
}

const UNKNOWN = new Set(["unknown", "unspecified", "reserved", ""]);
const known = (value: string | undefined): string | null => (value && !UNKNOWN.has(value) ? value : null);

/** Degrees in 0..359, rounded to a quarter turn; 0 when absent or unreadable. */
function parseRotation(matrix: number | undefined, tag: string | undefined): number {
	const raw = typeof matrix === "number" ? matrix : Number(tag ?? 0);
	if (!Number.isFinite(raw)) return 0;
	return (((Math.round(raw / 90) * 90) % 360) + 360) % 360;
}

/** The size the clip is shown at: width and height swapped for a quarter-turn rotation. */
export function displaySize(info: Pick<ProbeInfo, "width" | "height" | "rotation">): {
	width: number;
	height: number;
} {
	return info.rotation === 90 || info.rotation === 270
		? { width: info.height, height: info.width }
		: { width: info.width, height: info.height };
}

export function parseProbe(json: FfprobeJson): ProbeInfo {
	const video = json.streams?.find((s) => s.codec_type === "video");
	if (!video?.width || !video.height) throw new Error("no video stream found");
	const durationSeconds = Number(json.format?.duration ?? video.duration ?? 0);
	return {
		durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
		width: video.width,
		height: video.height,
		fps: parseRate(video.avg_frame_rate) || parseRate(video.r_frame_rate),
		codec: video.codec_name ?? null,
		pixFmt: video.pix_fmt ?? null,
		colorRange: known(video.color_range),
		colorSpace: known(video.color_space),
		colorTransfer: known(video.color_transfer),
		hasAudio: json.streams?.some((s) => s.codec_type === "audio") ?? false,
		rotation: parseRotation(
			video.side_data_list?.find((d) => d.side_data_type === "Display Matrix")?.rotation,
			video.tags?.rotate,
		),
	};
}

export async function probe(path: string): Promise<ProbeInfo> {
	return parseProbe((await probeJson(path)) as FfprobeJson);
}

/** ffprobe's whole JSON (format and streams, with their tags), for parseProbe and apps/cli/lib/camera.ts. */
export async function probeJson(path: string): Promise<unknown> {
	const proc = Bun.spawn(
		["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) throw new Error(`ffprobe failed on ${path}: ${stderr.trim()}`);
	return JSON.parse(stdout) as unknown;
}

// ---------------------------------------------------------------------------
// Log-gamma detection (best effort)

export type LogDetection = {
	isLog: boolean;
	reason: string | null;
	suggestedLut: string | null;
	/** The sidecar's CaptureColorPrimaries, e.g. `s-gamut3-cine` or `s-gamut3`. */
	gamut: string | null;
};

/** Sony writes `C0040M01.XML` next to `C0040.MP4`. */
export function sonySidecarPath(path: string): string {
	const stem = basename(path, extname(path));
	return join(dirname(path), `${stem}M01.XML`);
}

export function parseSonySidecar(xml: string): {
	gamma: string | null;
	gamut: string | null;
	lut: string | null;
} {
	const gamma = /name="CaptureGammaEquation"\s+value="([^"]*)"/.exec(xml)?.[1] ?? null;
	const gamut = /name="CaptureColorPrimaries"\s+value="([^"]*)"/.exec(xml)?.[1] ?? null;
	const lut = /<RelatedTo\s+file="([^"]+)"\s+rel="LUT"/.exec(xml)?.[1] ?? null;
	return { gamma, gamut, lut };
}

/** S-Log2/3 (Sony), and ffmpeg's generic `log100`/`log316` transfer names. */
export function isLogGamma(value: string | null): boolean {
	return value !== null && /log/i.test(value);
}

export function detectLog(path: string, info: ProbeInfo): LogDetection {
	if (isLogGamma(info.colorTransfer)) {
		return { isLog: true, reason: `color_transfer ${info.colorTransfer}`, suggestedLut: null, gamut: null };
	}
	const sidecar = sonySidecarPath(path);
	if (existsSync(sidecar)) {
		const { gamma, gamut, lut } = parseSonySidecar(readFileSync(sidecar, "utf8"));
		if (isLogGamma(gamma))
			return { isLog: true, reason: `${basename(sidecar)}: ${gamma}`, suggestedLut: lut, gamut };
	}
	return { isLog: false, reason: null, suggestedLut: null, gamut: null };
}

// ---------------------------------------------------------------------------
// Which LUT the review copy gets

/** Sony's S-Log3/S-Gamut3 (not .Cine) to Rec.709 LUT, preferred for S-Gamut3 clips. */
export const S_GAMUT3_LUT = "SL3SG3tos709.cube";

export type LutChoice = { lut: string | null; origin: "flag" | "gamut" | "default" | null };

export type ChooseLutInput = {
	log: LogDetection;
	/** --lut, resolved. */
	flag: string | null;
	/** --no-lut. */
	noLut: boolean;
	/** The default LUT from ~/.kinema/config.json. */
	defaultLut: string | null;
	/** ~/.kinema/luts/ */
	lutsDir: string;
	exists?: (path: string) => boolean;
};

/**
 * Log footage gets --lut if given, else (for an S-Gamut3 clip) Sony's
 * S-Gamut3 LUT if it is installed, else the default LUT. --no-lut and
 * non-log footage get none.
 */
export function chooseLut({
	log,
	flag,
	noLut,
	defaultLut,
	lutsDir,
	exists = existsSync,
}: ChooseLutInput): LutChoice {
	if (!log.isLog || noLut) return { lut: null, origin: null };
	if (flag) return { lut: flag, origin: "flag" };
	if (log.gamut?.toLowerCase() === "s-gamut3") {
		const match = join(lutsDir, S_GAMUT3_LUT);
		if (exists(match)) return { lut: match, origin: "gamut" };
	}
	if (defaultLut && exists(defaultLut)) return { lut: defaultLut, origin: "default" };
	return { lut: null, origin: null };
}

// ---------------------------------------------------------------------------
// ffmpeg arguments

/** Characters that need no escaping inside an ffmpeg filtergraph option value. */
const FILTER_SAFE_PATH = /^[\w./-]+$/;

export type ProxyArgsInput = {
	input: string;
	output: string;
	info: ProbeInfo;
	/** A .cube LUT to apply, at a filtergraph-safe path. */
	lut: string | null;
	/**
	 * The camera's start timecode (HH:MM:SS:FF, `;` for drop frame), written as
	 * the copy's timecode track so an NLE relinks it to the original by
	 * timecode. Sony XAVC keeps it on a data stream the copy doesn't map.
	 */
	timecode?: string | null;
};

/**
 * VideoToolbox can't decode 4:2:2 H.264 (the FX3's XAVC S-I): ffmpeg falls
 * back to software decode and loses frame threading, ~2.2x slower than plain
 * software decode (bench transfer.encode, 2026-12-10). Ask for it only where
 * it can actually help.
 */
export function wantsHardwareDecode(info: Pick<ProbeInfo, "codec" | "pixFmt">): boolean {
	return !(info.codec === "h264" && (info.pixFmt ?? "").startsWith("yuv422"));
}

export function buildFfmpegArgs({ input, output, info, lut, timecode }: ProxyArgsInput): string[] {
	const s = PROXY_SETTINGS;
	// Never upscale; keep the long edge's aspect and even dimensions.
	// ffmpeg auto-rotates frames before the filter graph, so size from the displayed shape.
	const shown = displaySize(info);
	const landscape = shown.width >= shown.height;
	const size = landscape
		? `w=-2:h=${Math.min(s.maxHeight, shown.height - (shown.height % 2))}`
		: `w=${Math.min(s.maxHeight, shown.width - (shown.width % 2))}:h=-2`;
	// Untagged sources (the FX3's XAVC S-I) are Rec.709 per Sony's
	// CodingEquations; without a tag swscale would assume BT.601.
	const inMatrix = info.colorSpace ? "" : ":in_color_matrix=bt709";
	// Tag the frames themselves: the encoder takes its VUI colour tags from
	// the frames, so -color_trc/-color_primaries alone come out "unknown".
	const tags = "setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709";
	let filter: string;
	if (lut) {
		if (!FILTER_SAFE_PATH.test(lut)) throw new Error(`LUT path must be filter-safe: ${lut}`);
		// Area averaging for the 4K->1080 resize into 16-bit RGB: ~20% faster
		// than swscale's default bicubic there (SSIM 0.9992 against it).
		filter =
			`scale=${size}:flags=area${inMatrix},format=gbrp16le,lut3d=file=${lut}:interp=tetrahedral,` +
			`scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,${tags}`;
	} else {
		filter = `scale=${size}${inMatrix}:out_color_matrix=bt709:out_range=tv,format=yuv420p,${tags}`;
	}
	const gop = Math.max(1, Math.round((info.fps || 30) * s.gopSeconds));
	const kbps = (bps: number) => `${Math.round(bps / 1000)}k`;
	const args = [
		"-hide_banner",
		"-nostdin",
		"-y",
		"-loglevel",
		"error",
		"-nostats",
		"-progress",
		"pipe:1",
		...(wantsHardwareDecode(info) ? ["-hwaccel", "videotoolbox"] : []),
		"-i",
		input,
		"-map",
		"0:v:0",
		"-map",
		"0:a:0?",
		"-vf",
		filter,
		"-c:v",
		"h264_videotoolbox",
		"-profile:v",
		"high",
		"-b:v",
		kbps(s.videoBitrate),
		"-maxrate",
		kbps(s.videoMaxrate),
		"-bufsize",
		kbps(s.videoMaxrate),
		"-g",
		String(gop),
		"-bf",
		"0",
		"-color_range",
		"tv",
		"-colorspace",
		"bt709",
		"-color_primaries",
		"bt709",
		"-color_trc",
		"bt709",
	];
	if (info.hasAudio) args.push("-c:a", "aac", "-b:a", kbps(s.audioBitrate), "-ac", "2", "-ar", "48000");
	if (timecode && /^\d{2}:\d{2}:\d{2}[:;]\d{2}$/.test(timecode)) args.push("-timecode", timecode);
	args.push("-movflags", "+faststart", "-f", "mp4", output);
	return args;
}

// ---------------------------------------------------------------------------
// `-progress pipe:1` parsing

export type ProgressUpdate = { outTimeSeconds: number; speed: number | null; done: boolean };

/** Parses ffmpeg's key=value progress blocks; each block ends with `progress=`. */
export class ProgressParser {
	private buffer = "";
	private block: Record<string, string> = {};

	push(chunk: string): ProgressUpdate[] {
		this.buffer += chunk;
		const lines = this.buffer.split("\n");
		this.buffer = lines.pop() ?? "";
		const updates: ProgressUpdate[] = [];
		for (const raw of lines) {
			const line = raw.trim();
			const eq = line.indexOf("=");
			if (eq <= 0) continue;
			const key = line.slice(0, eq);
			const value = line.slice(eq + 1).trim();
			this.block[key] = value;
			if (key !== "progress") continue;
			// out_time_us and out_time_ms are both microseconds in ffmpeg.
			const us = Number(this.block.out_time_us ?? this.block.out_time_ms);
			const speed = Number.parseFloat(this.block.speed ?? "");
			updates.push({
				outTimeSeconds: Number.isFinite(us) && us > 0 ? us / 1e6 : 0,
				speed: Number.isFinite(speed) ? speed : null,
				done: value === "end",
			});
			this.block = {};
		}
		return updates;
	}
}

// ---------------------------------------------------------------------------
// Cache and run

type FileId = { path: string; sizeBytes: number; mtimeMs: number };

function fileId(path: string): FileId {
	const st = statSync(path);
	return { path: resolve(path), sizeBytes: st.size, mtimeMs: st.mtimeMs };
}

export function proxyCacheKey(source: FileId, lut: FileId | null): string {
	return createHash("sha256")
		.update(JSON.stringify({ v: PROXY_SETTINGS_VERSION, source, lut }))
		.digest("hex")
		.slice(0, 24);
}

/** Copies the LUT into the cache under a name ffmpeg's filtergraph accepts unescaped. */
function stageLut(lutPath: string, lut: FileId, cacheDir: string): string {
	const staged = join(cacheDir, `lut-${proxyCacheKey(lut, null)}.cube`);
	if (!existsSync(staged)) copyFileSync(lutPath, staged);
	return staged;
}

export type ProxyResult = { path: string; sizeBytes: number; mtimeMs: number; cached: boolean };

export type MakeProxyOptions = {
	source: string;
	info: ProbeInfo;
	/** Applied only when set; the caller decides (chooseLut). */
	lut: string | null;
	/** Written as the copy's timecode track (ProxyArgsInput.timecode). */
	timecode?: string | null;
	onProgress?: (fraction: number, speed: number | null) => void;
};

export function cachedProxyPath(source: string, lut: string | null): string {
	return join(proxyCacheDir(), `${proxyCacheKey(fileId(source), lut ? fileId(lut) : null)}.mp4`);
}

export async function makeProxy({
	source,
	info,
	lut,
	timecode,
	onProgress,
}: MakeProxyOptions): Promise<ProxyResult> {
	const cacheDir = proxyCacheDir();
	mkdirSync(cacheDir, { recursive: true });
	const output = cachedProxyPath(source, lut);
	if (existsSync(output)) {
		const st = statSync(output);
		return { path: output, sizeBytes: st.size, mtimeMs: st.mtimeMs, cached: true };
	}
	const stagedLut = lut ? stageLut(lut, fileId(lut), cacheDir) : null;
	const partial = output.replace(/\.mp4$/, ".partial.mp4");
	const args = buildFfmpegArgs({ input: source, output: partial, info, lut: stagedLut, timecode });
	const proc = Bun.spawn(["ffmpeg", ...args], { stdout: "pipe", stderr: "pipe" });
	const stderrText = new Response(proc.stderr).text();
	const parser = new ProgressParser();
	const decoder = new TextDecoder();
	for await (const chunk of proc.stdout) {
		for (const update of parser.push(decoder.decode(chunk, { stream: true }))) {
			const fraction = update.done
				? 1
				: info.durationSeconds > 0
					? update.outTimeSeconds / info.durationSeconds
					: 0;
			onProgress?.(Math.min(1, fraction), update.speed);
		}
	}
	const code = await proc.exited;
	if (code !== 0) {
		if (existsSync(partial)) unlinkSync(partial);
		throw new Error(`ffmpeg exited with ${code}: ${(await stderrText).trim().slice(-2000)}`);
	}
	renameSync(partial, output);
	const st = statSync(output);
	return { path: output, sizeBytes: st.size, mtimeMs: st.mtimeMs, cached: false };
}

export function deleteCachedProxy(path: string): void {
	if (path.startsWith(proxyCacheDir()) && existsSync(path)) unlinkSync(path);
}

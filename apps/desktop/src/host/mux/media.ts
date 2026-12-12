// ffprobe parsing, the playability decision and the ffmpeg arguments the Mux
// emulator uses. Everything except `probeFile` and `runTool` is a pure function
// of its input, so the decisions are unit-tested without ffmpeg.
//
// Playability comes from the desktop spike: Electron's
// Chromium plays H.264/HEVC/VP8/VP9/AV1 in MP4/MOV and VP8/VP9/AV1 in WebM, but
// not ProRes, DNxHD and friends. Those get a local HLS review copy made with
// VideoToolbox at the CLI's review-copy settings (apps/cli/lib/proxy.ts).
import { type ChildProcess, spawn } from "node:child_process";

// ---------------------------------------------------------------------------
// ffprobe

export type VideoStreamInfo = {
	codec: string;
	profile: string | null;
	/** Coded size, before rotation. */
	width: number;
	height: number;
	frameRate: number | null;
	pixFmt: string | null;
	colorSpace: string | null;
	/** Display rotation in degrees (0, 90, 180 or 270). */
	rotation: number;
};

export type AudioStreamInfo = { codec: string; channels: number | null; sampleRate: number | null };

export type ProbeInfo = {
	/** ffprobe's format_name, e.g. "mov,mp4,m4a,3gp,3g2,mj2" or "matroska,webm" (what Mux reports too). */
	containerFormat: string;
	durationSeconds: number | null;
	sizeBytes: number | null;
	video: VideoStreamInfo | null;
	audio: AudioStreamInfo[];
};

export type FfprobeJson = {
	streams?: {
		codec_type?: string;
		codec_name?: string;
		profile?: string;
		width?: number;
		height?: number;
		avg_frame_rate?: string;
		r_frame_rate?: string;
		pix_fmt?: string;
		color_space?: string;
		channels?: number;
		sample_rate?: string;
		duration?: string;
		disposition?: { attached_pic?: number };
		side_data_list?: { side_data_type?: string; rotation?: number }[];
		tags?: { rotate?: string };
	}[];
	format?: { format_name?: string; duration?: string; size?: string };
};

function parseRate(rate: string | undefined): number | null {
	if (!rate) return null;
	const [num, den] = rate.split("/").map(Number);
	if (!num || !Number.isFinite(num)) return null;
	const value = den ? num / den : num;
	return Number.isFinite(value) && value > 0 ? Math.round(value * 1000) / 1000 : null;
}

function positive(raw: string | number | undefined): number | null {
	const n = typeof raw === "number" ? raw : Number(raw);
	return raw !== undefined && Number.isFinite(n) && n > 0 ? n : null;
}

const UNKNOWN = new Set(["unknown", "unspecified", "reserved", ""]);

function parseRotation(matrix: number | undefined, tag: string | undefined): number {
	const raw = typeof matrix === "number" ? matrix : Number(tag ?? 0);
	if (!Number.isFinite(raw)) return 0;
	return (((Math.round(raw / 90) * 90) % 360) + 360) % 360;
}

export function parseProbe(json: FfprobeJson): ProbeInfo {
	const streams = json.streams ?? [];
	const v = streams.find(
		(s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1 && s.width && s.height,
	);
	const video: VideoStreamInfo | null =
		v?.width && v.height
			? {
					codec: v.codec_name ?? "unknown",
					profile: v.profile ?? null,
					width: v.width,
					height: v.height,
					frameRate: parseRate(v.avg_frame_rate) ?? parseRate(v.r_frame_rate),
					pixFmt: v.pix_fmt ?? null,
					colorSpace: v.color_space && !UNKNOWN.has(v.color_space) ? v.color_space : null,
					rotation: parseRotation(
						v.side_data_list?.find((d) => d.side_data_type === "Display Matrix")?.rotation,
						v.tags?.rotate,
					),
				}
			: null;
	const audio = streams
		.filter((s) => s.codec_type === "audio")
		.map((s) => ({
			codec: s.codec_name ?? "unknown",
			channels: positive(s.channels),
			sampleRate: positive(s.sample_rate),
		}));
	return {
		containerFormat: json.format?.format_name ?? "unknown",
		durationSeconds: positive(json.format?.duration) ?? positive(v?.duration),
		sizeBytes: positive(json.format?.size),
		video,
		audio,
	};
}

/** The size the clip is shown at: width and height swapped for a quarter-turn rotation. */
export function displaySize(video: Pick<VideoStreamInfo, "width" | "height" | "rotation">): {
	width: number;
	height: number;
} {
	return video.rotation === 90 || video.rotation === 270
		? { width: video.height, height: video.width }
		: { width: video.width, height: video.height };
}

// ---------------------------------------------------------------------------
// Playability

export type PlaybackPlan =
	| { mode: "direct"; mimeType: string }
	/** `copy` keeps the video stream (only the container or the audio is the problem). */
	| { mode: "hls"; video: "copy" | "transcode"; reason: string };

const PLAYABLE_VIDEO = new Set(["h264", "hevc", "vp8", "vp9", "av1"]);
const PLAYABLE_AUDIO = new Set(["aac", "mp3", "opus", "vorbis", "flac"]);
const WEBM_VIDEO = new Set(["vp8", "vp9", "av1"]);
const WEBM_AUDIO = new Set(["opus", "vorbis"]);

function containerFamily(format: string): "mp4" | "matroska" | null {
	const names = format.split(",");
	if (names.includes("mov") || names.includes("mp4")) return "mp4";
	if (names.includes("matroska") || names.includes("webm")) return "matroska";
	return null;
}

/**
 * How the desktop window plays this file. Direct when Chromium can play it as
 * is; otherwise an HLS review copy, keeping the video stream when only the
 * container or the audio is the problem.
 *
 * Matroska is direct only with WebM codecs (served as video/webm): Chromium's
 * WebM path refuses H.264/HEVC, so those are remuxed instead (a cheap copy).
 */
export function decidePlayback(probe: ProbeInfo): PlaybackPlan {
	const video = probe.video;
	if (!video) return { mode: "hls", video: "transcode", reason: "no video stream" };
	const videoOk = PLAYABLE_VIDEO.has(video.codec);
	const audio = probe.audio[0];
	const audioOk = !audio || PLAYABLE_AUDIO.has(audio.codec);
	const family = containerFamily(probe.containerFormat);
	if (!videoOk) return { mode: "hls", video: "transcode", reason: `video codec ${video.codec}` };
	if (family === "mp4" && audioOk) return { mode: "direct", mimeType: "video/mp4" };
	if (family === "matroska" && WEBM_VIDEO.has(video.codec) && (!audio || WEBM_AUDIO.has(audio.codec))) {
		return { mode: "direct", mimeType: "video/webm" };
	}
	if (!audioOk) return { mode: "hls", video: "copy", reason: `audio codec ${audio?.codec}` };
	return { mode: "hls", video: "copy", reason: `container ${probe.containerFormat}` };
}

// ---------------------------------------------------------------------------
// ffmpeg arguments

export const REVIEW_COPY = {
	maxHeight: 1080,
	videoBitrate: "6500k",
	videoMaxrate: "7800k",
	audioBitrate: "192k",
	segmentSeconds: 2,
	/**
	 * Shorter first segments, so the three segments the window waits for
	 * (MIN_LIVE_SEGMENTS) are 1.5 s of video, not 6 s.
	 */
	initSegmentSeconds: 0.5,
} as const;

const COMMON = ["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-nostats"];
const BT709_TAGS = "setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709";

export type HlsArgsInput = {
	input: string;
	/** Directory that receives index.m3u8, init.mp4 and seg_NNNNN.m4s. */
	dir: string;
	probe: ProbeInfo;
	video: "copy" | "transcode";
	/** VideoToolbox on macOS; libx264 elsewhere or when VideoToolbox fails. */
	encoder: "videotoolbox" | "x264";
};

/** fMP4 HLS event playlist with 2 s segments (the spike's `proxyArgs`, sized like the CLI's review copy). */
export function hlsArgs({ input, dir, probe, video, encoder }: HlsArgsInput): string[] {
	const v = probe.video;
	const args = [...COMMON];
	if (video === "transcode" && encoder === "videotoolbox") args.push("-hwaccel", "videotoolbox");
	args.push("-i", input, "-map", "0:v:0", "-map", "0:a:0?");
	if (video === "copy") {
		args.push("-c:v", "copy");
		if (v?.codec === "hevc") args.push("-tag:v", "hvc1");
	} else {
		const fps = v?.frameRate ?? 30;
		const gop = String(Math.max(1, Math.round(fps * REVIEW_COPY.segmentSeconds)));
		const initKeyframes = Math.round(REVIEW_COPY.segmentSeconds / REVIEW_COPY.initSegmentSeconds);
		const shown = v ? displaySize(v) : { width: 1920, height: 1080 };
		// Never upscale; even dimensions; the short edge capped at 1080.
		const size =
			shown.width >= shown.height
				? `w=-2:h=${Math.min(REVIEW_COPY.maxHeight, shown.height - (shown.height % 2))}`
				: `w=${Math.min(REVIEW_COPY.maxHeight, shown.width - (shown.width % 2))}:h=-2`;
		const inMatrix = v?.colorSpace ? "" : ":in_color_matrix=bt709";
		args.push(
			"-vf",
			`scale=${size}${inMatrix}:out_color_matrix=bt709:out_range=tv,format=yuv420p,${BT709_TAGS}`,
		);
		if (encoder === "videotoolbox") {
			args.push("-c:v", "h264_videotoolbox", "-profile:v", "high");
		} else {
			args.push("-c:v", "libx264", "-preset", "veryfast", "-profile:v", "high");
		}
		args.push(
			"-b:v",
			REVIEW_COPY.videoBitrate,
			"-maxrate",
			REVIEW_COPY.videoMaxrate,
			"-bufsize",
			REVIEW_COPY.videoMaxrate,
			"-g",
			gop,
			"-bf",
			"0",
			// Keyframes every initSegmentSeconds until the first full segment, so
			// -hls_init_time can cut there; then one per segment, as -g does.
			"-force_key_frames",
			`expr:if(lt(t,${REVIEW_COPY.segmentSeconds}),gte(t,n_forced*${REVIEW_COPY.initSegmentSeconds}),` +
				`gte(t,${REVIEW_COPY.segmentSeconds}*(n_forced-${initKeyframes}+1)))`,
		);
	}
	if (probe.audio.length > 0) {
		args.push("-c:a", "aac", "-b:a", REVIEW_COPY.audioBitrate, "-ac", "2", "-ar", "48000");
	} else {
		args.push("-an");
	}
	args.push(
		"-sn",
		"-dn",
		"-f",
		"hls",
		// A transcode's forced keyframes limit the short cuts to the first 2 s. A
		// copy cuts at the source's keyframes: an event playlist never "fills",
		// so an intra-only source (the FX3) keeps 0.5 s segments throughout.
		"-hls_init_time",
		String(REVIEW_COPY.initSegmentSeconds),
		"-hls_time",
		String(REVIEW_COPY.segmentSeconds),
		"-hls_playlist_type",
		"event",
		"-hls_segment_type",
		"fmp4",
		"-hls_fmp4_init_filename",
		"init.mp4",
		"-hls_flags",
		"independent_segments+temp_file",
		"-hls_segment_filename",
		`${dir}/seg_%05d.m4s`,
		`${dir}/index.m3u8`,
	);
	return args;
}

export type ImageFormat = "jpg" | "png";

export type FrameArgsInput = {
	input: string;
	output: string;
	timeSeconds: number;
	/** Box to fit in, keeping the aspect ratio; null = no limit on that side. */
	width: number | null;
	height: number | null;
	/** With both width and height: pad to exactly that size (storyboard tiles). */
	pad?: boolean;
	format: ImageFormat;
	probe: ProbeInfo;
};

/** One frame by input seek, scaled into the box, as JPEG or PNG. */
export function frameArgs({
	input,
	output,
	timeSeconds,
	width,
	height,
	pad,
	format,
	probe,
}: FrameArgsInput): string[] {
	const inMatrix = probe.video?.colorSpace ? "" : ":in_color_matrix=bt709";
	let scale: string;
	if (width && height) scale = `scale=w=${width}:h=${height}:force_original_aspect_ratio=decrease`;
	else if (width) scale = `scale=w=${width}:h=-2`;
	else if (height) scale = `scale=w=-2:h=${height}`;
	else scale = "scale=w=iw:h=ih";
	const padding = pad && width && height ? `,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2` : "";
	const filter =
		format === "jpg"
			? `${scale}${inMatrix}:out_range=pc${padding},format=yuvj420p`
			: `${scale}${inMatrix}${padding},format=rgb24`;
	return [
		...COMMON,
		"-ss",
		timeSeconds.toFixed(3),
		"-i",
		input,
		"-map",
		"0:v:0",
		"-frames:v",
		"1",
		"-an",
		"-sn",
		"-vf",
		filter,
		...(format === "jpg" ? ["-q:v", "3"] : []),
		"-f",
		"image2",
		"-update",
		"1",
		output,
	];
}

/** Tiles `pattern` (an image2 sequence like dir/t_%03d.jpg) into one sprite of `columns` x `rows`. */
export function tileArgs(
	pattern: string,
	columns: number,
	rows: number,
	output: string,
	format: ImageFormat,
): string[] {
	return [
		...COMMON,
		"-framerate",
		"1",
		"-i",
		pattern,
		"-vf",
		`tile=${columns}x${rows}`,
		"-frames:v",
		"1",
		...(format === "jpg" ? ["-q:v", "4"] : []),
		"-f",
		"image2",
		"-update",
		"1",
		output,
	];
}

export type StoryboardLayout = {
	count: number;
	columns: number;
	rows: number;
	tileWidth: number;
	tileHeight: number;
	/** Seconds each tile stands for; tile i covers [i * interval, (i + 1) * interval). */
	interval: number;
};

export const STORYBOARD = { maxTiles: 100, maxColumns: 10, tileWidth: 256 } as const;

/** About one tile per second, at most 100, 10 per row, 256 px wide (aspect from the display size). */
export function storyboardLayout(probe: ProbeInfo): StoryboardLayout {
	const duration = probe.durationSeconds ?? 0;
	const count = Math.min(STORYBOARD.maxTiles, Math.max(1, Math.floor(duration)));
	const columns = Math.min(STORYBOARD.maxColumns, count);
	const shown = probe.video ? displaySize(probe.video) : { width: 16, height: 9 };
	const tileHeight = Math.max(2, Math.round((STORYBOARD.tileWidth * shown.height) / shown.width / 2) * 2);
	return {
		count,
		columns,
		rows: Math.ceil(count / columns),
		tileWidth: STORYBOARD.tileWidth,
		tileHeight,
		interval: duration > 0 ? duration / count : 1,
	};
}

/** `[hh:]mm:ss.mmm` as WebVTT wants it (always with hours). */
export function vttTimestamp(seconds: number): string {
	const ms = Math.max(0, Math.round(seconds * 1000));
	const pad = (n: number, width = 2) => String(n).padStart(width, "0");
	return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor((ms % 3_600_000) / 60_000))}:${pad(
		Math.floor((ms % 60_000) / 1000),
	)}.${pad(ms % 1000, 3)}`;
}

/** The storyboard's WebVTT: each tile's time range -> `<imageUrl>#xywh=x,y,w,h`. */
export function storyboardVtt(layout: StoryboardLayout, durationSeconds: number, imageUrl: string): string {
	const cues: string[] = [];
	for (let i = 0; i < layout.count; i++) {
		const start = i * layout.interval;
		const end = i === layout.count - 1 ? Math.max(durationSeconds, start) : (i + 1) * layout.interval;
		const x = (i % layout.columns) * layout.tileWidth;
		const y = Math.floor(i / layout.columns) * layout.tileHeight;
		cues.push(
			`${vttTimestamp(start)} --> ${vttTimestamp(end)}\n${imageUrl}#xywh=${x},${y},${layout.tileWidth},${layout.tileHeight}`,
		);
	}
	return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

// ---------------------------------------------------------------------------
// Child processes

export type ToolResult = { code: number | null; stdout: string; stderr: string };

const MAX_CAPTURE = 1 << 20;

/** Runs a file-to-file tool; never inherits stdio, never plays anything. */
export function runTool(
	command: string,
	args: readonly string[],
	opts: {
		timeoutMs?: number;
		env?: NodeJS.ProcessEnv;
		captureStdout?: boolean;
		/** Live children are added here while they run, so the owner can kill them on close. */
		children?: Set<ChildProcess>;
	} = {},
): Promise<ToolResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			stdio: ["ignore", opts.captureStdout === false ? "ignore" : "pipe", "pipe"],
			env: opts.env ?? process.env,
		});
		const children = opts.children;
		children?.add(child);
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			if (stdout.length < MAX_CAPTURE) stdout += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString("utf8")).slice(-8192);
		});
		const timer = opts.timeoutMs ? setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs) : null;
		child.on("error", (error) => {
			if (timer) clearTimeout(timer);
			children?.delete(child);
			reject(error);
		});
		child.on("close", (code) => {
			if (timer) clearTimeout(timer);
			children?.delete(child);
			resolve({ code, stdout, stderr });
		});
	});
}

export async function probeFile(
	ffprobe: string,
	path: string,
	children?: Set<ChildProcess>,
): Promise<ProbeInfo> {
	const result = await runTool(
		ffprobe,
		["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
		{ timeoutMs: 60_000, children },
	);
	if (result.code !== 0) throw new Error(result.stderr.trim() || `ffprobe exited with ${result.code}`);
	return parseProbe(JSON.parse(result.stdout) as FfprobeJson);
}

/** At most `max` tasks at once; the rest wait in order. */
export class Limiter {
	private active = 0;
	private readonly waiting: (() => void)[] = [];
	private readonly max: number;

	constructor(max: number) {
		this.max = max;
	}

	async run<T>(task: () => Promise<T>): Promise<T> {
		// A finishing task hands its slot straight to the next waiter.
		if (this.active >= this.max) await new Promise<void>((resolve) => this.waiting.push(resolve));
		else this.active++;
		try {
			return await task();
		} finally {
			const next = this.waiting.shift();
			if (next) next();
			else this.active--;
		}
	}
}

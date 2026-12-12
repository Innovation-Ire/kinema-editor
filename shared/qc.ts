// Automatic quality checks (QC): one definition of every check, shared by the
// three places that run or read them, so they measure and judge identically:
// - apps/qc-runner/ (the Cloudflare Container): probes and analyses a file with
//   ffprobe + ffmpeg and posts the raw measurements back to the Worker;
// - apps/worker/qc/ (the Worker): judges those measurements against the team's QC
//   profile and stores the report;
// - apps/cli/lib/qc.ts (the CLI): runs the same ffmpeg commands locally as an
//   advisory pre-flight before a large upload.
//
// No dependencies on purpose (no zod, no node:*): the container image copies
// this file alone and runs it with Bun. Validation of what crosses the wire
// lives in apps/worker/qc/ and shared/operations/qc.ts.
//
// Measuring is one ffprobe call (streams, colour tags, fps, channels) and one
// ffmpeg pass over the whole file with every filter in a single graph:
//   video: scale (small) -> blackdetect (d=0) -> freezedetect -> signalstats
//          -> metadata=print (per-frame YAVG, for the flash heuristic)
//   audio: ebur128=peak=true (integrated loudness, LRA, true peak)
// The parsers read ffmpeg's log lines; the fixtures in apps/worker/qc/fixtures/
// are real ffmpeg 9.1 output.

// ---------------------------------------------------------------------------
// Ids and statuses

export const QC_CHECK_IDS = ["loudness", "colour", "black", "freeze", "flash", "format", "duration"] as const;
export type QcCheckId = (typeof QC_CHECK_IDS)[number];

/** pass/warn/fail are verdicts; info is measured but not judged (report-only); skipped was not measured. */
export const QC_CHECK_STATUSES = ["pass", "warn", "fail", "info", "skipped"] as const;
export type QcCheckStatus = (typeof QC_CHECK_STATUSES)[number];

/** The badge: the worst verdict of a report. */
export const QC_SUMMARIES = ["pass", "warn", "fail"] as const;
export type QcSummary = (typeof QC_SUMMARIES)[number];

/** Checks that need the ffmpeg pass; the rest come from ffprobe (and the database). */
export const QC_ANALYSIS_CHECKS = [
	"loudness",
	"black",
	"freeze",
	"flash",
] as const satisfies readonly QcCheckId[];
export type QcAnalysisCheck = (typeof QC_ANALYSIS_CHECKS)[number];

export const QC_CHECK_LABELS: Record<QcCheckId, string> = {
	loudness: "Loudness and true peak",
	colour: "Colour tags",
	black: "Black frames",
	freeze: "Frozen frames",
	flash: "Flash frames (heuristic)",
	format: "Resolution, frame rate and audio",
	duration: "Duration",
};

/** Events per check kept in a report; eventCount has the full count. */
export const QC_MAX_EVENTS = 100;

/** Intervals or flashes a measurement keeps (bounds the callback body; the Worker refuses more). */
export const QC_MAX_MEASURED_EVENTS = 5000;

// ---------------------------------------------------------------------------
// Profiles: the thresholds, stored per team (apps/worker/qc), defaults below.

export const QC_LOUDNESS_PRESETS = {
	/** Streaming and social: -14 LUFS integrated, true peak at most -1 dBTP. */
	web: { integratedLufs: -14, toleranceLu: 1, failToleranceLu: 2, truePeakMaxDbtp: -1, truePeakOver: "warn" },
	/** EBU R128: -23 LUFS ±0.5 LU, true peak at most -1 dBTP (a hard limit). */
	broadcast: {
		integratedLufs: -23,
		toleranceLu: 0.5,
		failToleranceLu: 1,
		truePeakMaxDbtp: -1,
		truePeakOver: "fail",
	},
} as const satisfies Record<string, Omit<QcLoudnessProfile, "preset">>;
export type QcLoudnessPreset = keyof typeof QC_LOUDNESS_PRESETS;
export const QC_LOUDNESS_PRESET_NAMES = ["web", "broadcast", "custom"] as const;

export type QcVerdict = "warn" | "fail";

export type QcLoudnessProfile = {
	/** Which preset the numbers came from; "custom" once edited by hand. */
	preset: (typeof QC_LOUDNESS_PRESET_NAMES)[number];
	integratedLufs: number;
	/** Within ±toleranceLu of the target: pass. */
	toleranceLu: number;
	/** Within ±failToleranceLu: warn; beyond: fail. */
	failToleranceLu: number;
	truePeakMaxDbtp: number;
	/** What a true peak above the maximum is. */
	truePeakOver: QcVerdict;
};

export type QcProfile = {
	loudness: QcLoudnessProfile;
	colour: {
		/** ffprobe names: primaries bt709, transfer bt709, matrix bt709, range tv (limited). */
		primaries: string;
		transfer: string;
		matrix: string;
		range: string;
		/** A file with no tag for a field. */
		untagged: QcVerdict;
		/** A tag that differs from the expected one (e.g. bt2020/PQ). */
		mismatch: QcVerdict;
	};
	black: {
		/** blackdetect pix_th: a pixel is black below this luma (0-1). */
		pixelThreshold: number;
		/** blackdetect pic_th: a frame is black when this share of its pixels is (0-1). */
		pictureThreshold: number;
		/** Black within this many seconds of the start or end is expected (fades); reported only. */
		ignoreEdgesSeconds: number;
		/** Any black run in the programme warns; one this long or longer fails. */
		failSeconds: number;
	};
	freeze: {
		/** freezedetect n, in dB: frames closer than this are "the same". */
		noiseDb: number;
		/** freezedetect d: the shortest hold reported. */
		minSeconds: number;
		ignoreEdgesSeconds: number;
		/** A hold this long or longer fails; shorter ones warn. */
		failSeconds: number;
	};
	flash: {
		enabled: boolean;
		/**
		 * A single frame whose average luma jumps from both neighbours by at
		 * least this share of the 8-bit range (0-1), while the neighbours agree.
		 * A heuristic for stray flash frames, not a photosensitive-epilepsy test.
		 */
		lumaJump: number;
	};
	format: {
		/** Allowed "WIDTHxHEIGHT" sizes; null accepts any. */
		resolutions: string[] | null;
		/** Allowed frame rates (matched within 0.01); null accepts any. */
		frameRates: number[] | null;
		/** Allowed channel counts of the first audio stream; null accepts any. */
		audioChannels: number[] | null;
		/** Allowed ffprobe layouts (stereo, 5.1, …); null accepts any. */
		audioLayouts: string[] | null;
		/** Cuts without an audio stream warn (raw clips never do). */
		requireAudio: boolean;
		/** Interlaced video warns. */
		warnInterlaced: boolean;
	};
	duration: {
		/** Warn when a new version's length differs from the previous version's by more; null reports only. */
		versionDeltaWarnSeconds: number | null;
		/** Variants of one version must be this close (in frames, at the file's rate). */
		variantToleranceFrames: number;
		variantMismatch: QcVerdict;
	};
	/**
	 * Raw clips get a lighter profile: per check, "judge" as for cuts,
	 * "warn_only" (a fail becomes a warn) or "report" (measured, never judged).
	 */
	raw: Record<QcCheckId, QcRawMode>;
};

export const QC_RAW_MODES = ["judge", "warn_only", "report"] as const;
export type QcRawMode = (typeof QC_RAW_MODES)[number];

export const DEFAULT_QC_PROFILE: QcProfile = {
	loudness: { preset: "web", ...QC_LOUDNESS_PRESETS.web },
	colour: {
		primaries: "bt709",
		transfer: "bt709",
		matrix: "bt709",
		range: "tv",
		untagged: "warn",
		mismatch: "warn",
	},
	black: { pixelThreshold: 0.1, pictureThreshold: 0.98, ignoreEdgesSeconds: 1, failSeconds: 2 },
	freeze: { noiseDb: -60, minSeconds: 2, ignoreEdgesSeconds: 1, failSeconds: 5 },
	flash: { enabled: true, lumaJump: 0.2 },
	format: {
		resolutions: null,
		frameRates: [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60],
		audioChannels: [1, 2, 6],
		audioLayouts: null,
		requireAudio: true,
		warnInterlaced: true,
	},
	duration: { versionDeltaWarnSeconds: null, variantToleranceFrames: 1, variantMismatch: "warn" },
	raw: {
		loudness: "report",
		colour: "report",
		black: "report",
		freeze: "warn_only",
		flash: "report",
		format: "warn_only",
		duration: "report",
	},
};

/** What the ffmpeg pass needs from a profile. */
export type QcDetectParams = {
	blackPixelThreshold: number;
	blackPictureThreshold: number;
	freezeNoiseDb: number;
	freezeMinSeconds: number;
	flashLumaJump: number;
	/** Frames are scaled to this width before the video filters (detection doesn't need 4K). */
	analysisWidth: number;
};

export const QC_ANALYSIS_WIDTH = 480;

export function detectParams(profile: QcProfile): QcDetectParams {
	return {
		blackPixelThreshold: profile.black.pixelThreshold,
		blackPictureThreshold: profile.black.pictureThreshold,
		freezeNoiseDb: profile.freeze.noiseDb,
		freezeMinSeconds: profile.freeze.minSeconds,
		flashLumaJump: profile.flash.lumaJump,
		analysisWidth: QC_ANALYSIS_WIDTH,
	};
}

// ---------------------------------------------------------------------------
// Measurements: what the runner reports (and the CLI computes).

export type QcColourTags = {
	primaries: string | null;
	transfer: string | null;
	matrix: string | null;
	range: string | null;
};

export type QcVideoStream = {
	index: number;
	codec: string | null;
	width: number | null;
	height: number | null;
	/** Frames per second (3 decimals), from avg_frame_rate, else r_frame_rate. */
	fps: number | null;
	/** The rational it came from, e.g. "30000/1001". */
	frameRate: string | null;
	pixelFormat: string | null;
	/** progressive, tt, bb, tb, bt; null when the file doesn't say. */
	fieldOrder: string | null;
	colour: QcColourTags;
};

export type QcAudioStream = {
	index: number;
	codec: string | null;
	channels: number | null;
	layout: string | null;
	sampleRate: number | null;
};

export type QcProbe = {
	durationSeconds: number | null;
	container: string | null;
	video: QcVideoStream | null;
	audio: QcAudioStream[];
};

export type QcInterval = { startSeconds: number; endSeconds: number; durationSeconds: number };
export type QcFlash = { timeSeconds: number; frame: number; luma: number; before: number; after: number };

export type QcLoudness = {
	integratedLufs: number | null;
	loudnessRangeLu: number | null;
	truePeakDbtp: number | null;
	/** The stream measured (the first audio stream). */
	streamIndex: number;
};

/** null for a measure that wasn't run (not requested, or no stream to run it on). */
export type QcAnalysis = {
	loudness: QcLoudness | null;
	black: QcInterval[] | null;
	freeze: QcInterval[] | null;
	flashes: QcFlash[] | null;
	framesAnalysed: number | null;
};

export type QcMeasurements = {
	probe: QcProbe;
	analysis: QcAnalysis;
	/** First line of `ffmpeg -version`. */
	ffmpegVersion: string | null;
};

// ---------------------------------------------------------------------------
// ffprobe

/** ffprobe input options for an http(s) source: survive network blips on a long read. */
function inputOptions(input: string): string[] {
	if (!/^https?:\/\//i.test(input)) return [];
	return [
		"-reconnect",
		"1",
		"-reconnect_on_network_error",
		"1",
		"-reconnect_delay_max",
		"30",
		"-rw_timeout",
		"120000000",
	];
}

export function buildProbeArgs(input: string): string[] {
	return [
		"-v",
		"error",
		...inputOptions(input),
		"-print_format",
		"json",
		"-show_format",
		"-show_streams",
		input,
	];
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
function num(v: unknown): number | null {
	const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
	return Number.isFinite(n) ? n : null;
}

/** "unknown"/"unspecified"/"reserved" are no tag at all. */
function tag(v: unknown): string | null {
	const s = str(v);
	return s && !["unknown", "unspecified", "reserved", "unspec"].includes(s) ? s : null;
}

/** "30000/1001" -> 29.97; null for 0/0 or junk. */
export function parseRational(value: unknown): number | null {
	const s = str(value);
	if (!s) return null;
	const [a, b = "1"] = s.split("/");
	const n = Number(a);
	const d = Number(b);
	if (!Number.isFinite(n) || !Number.isFinite(d) || n <= 0 || d <= 0) return null;
	return Math.round((n / d) * 1000) / 1000;
}

/** Normalises `ffprobe -print_format json -show_format -show_streams` output. */
export function parseProbe(json: unknown): QcProbe {
	const root = obj(json);
	const streams = Array.isArray(root.streams) ? root.streams.map(obj) : [];
	const format = obj(root.format);
	const videoRaw = streams.find((s) => s.codec_type === "video" && obj(s.disposition).attached_pic !== 1);
	let video: QcVideoStream | null = null;
	if (videoRaw) {
		const avg = parseRational(videoRaw.avg_frame_rate);
		const real = parseRational(videoRaw.r_frame_rate);
		video = {
			index: num(videoRaw.index) ?? 0,
			codec: str(videoRaw.codec_name),
			width: num(videoRaw.width),
			height: num(videoRaw.height),
			fps: avg ?? real,
			frameRate: avg ? str(videoRaw.avg_frame_rate) : real ? str(videoRaw.r_frame_rate) : null,
			pixelFormat: str(videoRaw.pix_fmt),
			fieldOrder: tag(videoRaw.field_order),
			colour: {
				primaries: tag(videoRaw.color_primaries),
				transfer: tag(videoRaw.color_transfer),
				matrix: tag(videoRaw.color_space),
				range: tag(videoRaw.color_range),
			},
		};
	}
	const audio = streams
		.filter((s) => s.codec_type === "audio")
		.map((s) => ({
			index: num(s.index) ?? 0,
			codec: str(s.codec_name),
			channels: num(s.channels),
			layout: str(s.channel_layout),
			sampleRate: num(s.sample_rate),
		}));
	const durationSeconds = num(format.duration) ?? (videoRaw ? num(videoRaw.duration) : null);
	return { durationSeconds, container: str(format.format_name), video, audio };
}

// ---------------------------------------------------------------------------
// The ffmpeg pass

/** ffmpeg arguments for one pass of every requested analysis; null when there's nothing to run. */
export function buildAnalysisArgs(
	input: string,
	probe: QcProbe,
	checks: readonly QcCheckId[],
	params: QcDetectParams,
): string[] | null {
	const wants = (id: QcAnalysisCheck) => checks.includes(id);
	const chains: string[] = [];
	const maps: string[] = [];
	if (probe.video && (wants("black") || wants("freeze") || wants("flash"))) {
		const filters = [`scale=w=${params.analysisWidth}:h=-2:flags=fast_bilinear`, "format=yuv420p"];
		if (wants("black")) {
			filters.push(
				`blackdetect=d=0:pic_th=${params.blackPictureThreshold}:pix_th=${params.blackPixelThreshold}`,
			);
		}
		if (wants("freeze"))
			filters.push(`freezedetect=n=${params.freezeNoiseDb}dB:d=${params.freezeMinSeconds}`);
		if (wants("flash")) filters.push("signalstats", "metadata=mode=print:key=lavfi.signalstats.YAVG");
		chains.push(`[0:${probe.video.index}]${filters.join(",")}[qcv]`);
		maps.push("-map", "[qcv]");
	}
	const firstAudio = probe.audio[0];
	if (firstAudio && wants("loudness")) {
		chains.push(`[0:${firstAudio.index}]ebur128=peak=true:framelog=quiet[qca]`);
		maps.push("-map", "[qca]");
	}
	if (chains.length === 0) return null;
	return [
		"-hide_banner",
		"-nostdin",
		"-nostats",
		"-v",
		"info",
		...inputOptions(input),
		"-i",
		input,
		"-filter_complex",
		chains.join(";"),
		...maps,
		"-f",
		"null",
		"-",
	];
}

/** Which analyses a pass over this probe actually runs (a file without audio has no loudness). */
export function plannedAnalyses(probe: QcProbe, checks: readonly QcCheckId[]): Set<QcAnalysisCheck> {
	const out = new Set<QcAnalysisCheck>();
	for (const id of QC_ANALYSIS_CHECKS) {
		if (!checks.includes(id)) continue;
		if (id === "loudness" ? probe.audio.length > 0 : probe.video !== null) out.add(id);
	}
	return out;
}

export type QcAnalysisParser = {
	/** One line of ffmpeg's stderr, without the newline. */
	push(line: string): void;
	/** After ffmpeg exits. `durationSeconds` closes a hold still open at the end. */
	finish(durationSeconds: number | null): QcAnalysis;
};

const BLACK_RE = /black_start:\s*([\d.]+)\s+black_end:\s*([\d.]+)\s+black_duration:\s*([\d.]+)/;
const FREEZE_RE = /lavfi\.freezedetect\.freeze_(start|end|duration):\s*([\d.]+)/;
const FRAME_RE = /\bframe:\s*(\d+)\s+pts:\s*\S+\s+pts_time:\s*([\d.]+)/;
const YAVG_RE = /lavfi\.signalstats\.YAVG=([\d.]+)/;
const SUMMARY_VALUE_RE = /^\s*(I|LRA|Peak):\s*(-?inf|-?[\d.]+)\s/;

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Streaming parser for the analysis pass: holds a few numbers per line, never
 * the whole log (an hour at 24 fps is ~170k lines of per-frame luma).
 */
export function createAnalysisParser(
	planned: ReadonlySet<QcAnalysisCheck>,
	params: Pick<QcDetectParams, "flashLumaJump">,
): QcAnalysisParser {
	const black: QcInterval[] = [];
	const freeze: QcInterval[] = [];
	const flashes: QcFlash[] = [];
	let openFreeze: number | null = null;
	let frames = 0;
	let pendingFrame: { frame: number; time: number } | null = null;
	// The last three frames' luma, oldest first, for the single-frame test.
	const window: { frame: number; time: number; luma: number }[] = [];
	const jump = params.flashLumaJump * 255;
	let inSummary = false;
	let inTruePeak = false;
	const loudness = {
		integratedLufs: null as number | null,
		loudnessRangeLu: null as number | null,
		truePeakDbtp: null as number | null,
	};

	const summaryNumber = (raw: string): number | null => (raw.endsWith("inf") ? null : Number(raw));

	function pushLuma(frame: number, time: number, luma: number): void {
		window.push({ frame, time, luma });
		if (window.length > 3) window.shift();
		if (window.length < 3) return;
		const [a, b, c] = window as [(typeof window)[0], (typeof window)[0], (typeof window)[0]];
		const up = b.luma - a.luma >= jump && b.luma - c.luma >= jump;
		const down = a.luma - b.luma >= jump && c.luma - b.luma >= jump;
		if ((up || down) && Math.abs(a.luma - c.luma) < jump / 2) {
			if (flashes.length < QC_MAX_MEASURED_EVENTS) {
				flashes.push({
					timeSeconds: round3(b.time),
					frame: b.frame,
					luma: b.luma,
					before: a.luma,
					after: c.luma,
				});
			}
		}
	}

	return {
		push(line) {
			if (planned.has("flash")) {
				const f = FRAME_RE.exec(line);
				if (f) {
					pendingFrame = { frame: Number(f[1]), time: Number(f[2]) };
					return;
				}
				const y = YAVG_RE.exec(line);
				if (y && pendingFrame) {
					frames++;
					pushLuma(pendingFrame.frame, pendingFrame.time, Number(y[1]));
					pendingFrame = null;
					return;
				}
			}
			if (planned.has("black")) {
				const b = BLACK_RE.exec(line);
				if (b) {
					if (black.length >= QC_MAX_MEASURED_EVENTS) return;
					black.push({
						startSeconds: round3(Number(b[1])),
						endSeconds: round3(Number(b[2])),
						durationSeconds: round3(Number(b[3])),
					});
					return;
				}
			}
			if (planned.has("freeze")) {
				const z = FREEZE_RE.exec(line);
				if (z) {
					const value = Number(z[2]);
					if (z[1] === "start") openFreeze = value;
					else if (z[1] === "end" && openFreeze !== null) {
						if (freeze.length < QC_MAX_MEASURED_EVENTS)
							freeze.push({
								startSeconds: round3(openFreeze),
								endSeconds: round3(value),
								durationSeconds: round3(value - openFreeze),
							});
						openFreeze = null;
					}
					return;
				}
			}
			if (planned.has("loudness")) {
				if (line.includes("Summary:") && line.includes("ebur128")) {
					inSummary = true;
					return;
				}
				if (!inSummary) return;
				if (/^\s*True peak:/.test(line)) inTruePeak = true;
				const m = SUMMARY_VALUE_RE.exec(line);
				if (!m) return;
				const value = summaryNumber(m[2] ?? "");
				if (m[1] === "I" && loudness.integratedLufs === null) loudness.integratedLufs = value;
				else if (m[1] === "LRA" && loudness.loudnessRangeLu === null) loudness.loudnessRangeLu = value;
				else if (m[1] === "Peak" && inTruePeak) loudness.truePeakDbtp = value;
			}
		},
		finish(durationSeconds) {
			if (openFreeze !== null && durationSeconds !== null && durationSeconds > openFreeze) {
				freeze.push({
					startSeconds: round3(openFreeze),
					endSeconds: round3(durationSeconds),
					durationSeconds: round3(durationSeconds - openFreeze),
				});
			}
			return {
				loudness: planned.has("loudness") ? { ...loudness, streamIndex: -1 } : null,
				black: planned.has("black") ? black : null,
				freeze: planned.has("freeze") ? freeze : null,
				flashes: planned.has("flash") ? flashes : null,
				framesAnalysed: planned.has("flash") ? frames : null,
			};
		},
	};
}

/** Parses a whole captured stderr (tests, small files). */
export function parseAnalysis(
	stderr: string,
	probe: QcProbe,
	checks: readonly QcCheckId[],
	params: Pick<QcDetectParams, "flashLumaJump">,
): QcAnalysis {
	const planned = plannedAnalyses(probe, checks);
	const parser = createAnalysisParser(planned, params);
	for (const line of stderr.split(/\r?\n/)) parser.push(line);
	return withStreamIndex(parser.finish(probe.durationSeconds), probe);
}

/** Fills in which audio stream the loudness came from. */
export function withStreamIndex(analysis: QcAnalysis, probe: QcProbe): QcAnalysis {
	if (!analysis.loudness) return analysis;
	return { ...analysis, loudness: { ...analysis.loudness, streamIndex: probe.audio[0]?.index ?? -1 } };
}

// ---------------------------------------------------------------------------
// Judging

export type QcEvent = {
	startSeconds: number;
	endSeconds: number | null;
	durationSeconds: number | null;
	status: "warn" | "fail" | "info";
	note: string;
};

export type QcValue = number | string | boolean | null;

export type QcCheckResult = {
	id: QcCheckId;
	label: string;
	status: QcCheckStatus;
	/** One sentence for people. */
	summary: string;
	/** true for checks that are heuristics (flash frames). */
	heuristic: boolean;
	measured: Record<string, QcValue>;
	expected: Record<string, QcValue | QcValue[]>;
	/** Moments to seek to, capped at QC_MAX_EVENTS (eventCount has them all). */
	events: QcEvent[];
	eventCount: number;
};

export type QcJudgement = {
	summary: QcSummary;
	counts: Record<QcSummary, number>;
	checks: QcCheckResult[];
};

export type QcVideoKind = "cut" | "raw";

/** What the judge needs beyond the file: its kind, and neighbours for the duration check. */
export type QcContext = {
	kind: QcVideoKind;
	previousVersion: { videoId: string; versionNumber: number; durationSeconds: number } | null;
	variants: { videoId: string; variant: string | null; durationSeconds: number }[];
};

const RANK: Record<QcCheckStatus, number> = { skipped: -1, info: 0, pass: 1, warn: 2, fail: 3 };
const worst = (a: QcCheckStatus, b: QcCheckStatus): QcCheckStatus => (RANK[b] > RANK[a] ? b : a);
const fmt = (n: number, digits = 1) => n.toFixed(digits);

type Draft = Omit<QcCheckResult, "label" | "eventCount" | "heuristic"> & { heuristic?: boolean };

function finalise(draft: Draft): QcCheckResult {
	return {
		...draft,
		label: QC_CHECK_LABELS[draft.id],
		heuristic: draft.heuristic ?? false,
		events: draft.events.slice(0, QC_MAX_EVENTS),
		eventCount: draft.events.length,
	};
}

function skipped(id: QcCheckId, summary: string): Draft {
	return { id, status: "skipped", summary, measured: {}, expected: {}, events: [] };
}

function judgeLoudness(m: QcMeasurements, p: QcProfile): Draft {
	const l = m.analysis.loudness;
	const target = p.loudness;
	const expected = {
		integratedLufs: target.integratedLufs,
		toleranceLu: target.toleranceLu,
		truePeakMaxDbtp: target.truePeakMaxDbtp,
		preset: target.preset,
	};
	if (!l) {
		return m.probe.audio.length === 0
			? { ...skipped("loudness", "No audio stream."), expected }
			: { ...skipped("loudness", "Loudness wasn't measured."), expected };
	}
	const measured = {
		integratedLufs: l.integratedLufs,
		truePeakDbtp: l.truePeakDbtp,
		loudnessRangeLu: l.loudnessRangeLu,
		audioStreamIndex: l.streamIndex,
		audioStreams: m.probe.audio.length,
	};
	if (l.integratedLufs === null) {
		return {
			id: "loudness",
			status: "warn",
			summary: "The audio is silent.",
			measured,
			expected,
			events: [],
		};
	}
	const delta = l.integratedLufs - target.integratedLufs;
	let status: QcCheckStatus =
		Math.abs(delta) <= target.toleranceLu
			? "pass"
			: Math.abs(delta) <= target.failToleranceLu
				? "warn"
				: "fail";
	const parts = [
		`${fmt(l.integratedLufs)} LUFS integrated (target ${fmt(target.integratedLufs)}, ${delta >= 0 ? "+" : ""}${fmt(delta)} LU)`,
	];
	if (l.truePeakDbtp !== null) {
		const over = l.truePeakDbtp > target.truePeakMaxDbtp;
		if (over) status = worst(status, target.truePeakOver);
		parts.push(
			`true peak ${fmt(l.truePeakDbtp)} dBTP${over ? ` (over ${fmt(target.truePeakMaxDbtp)})` : ""}`,
		);
	}
	if (m.probe.audio.length > 1) parts.push(`first of ${m.probe.audio.length} audio streams`);
	return { id: "loudness", status, summary: `${parts.join(", ")}.`, measured, expected, events: [] };
}

function judgeColour(m: QcMeasurements, p: QcProfile): Draft {
	const want = p.colour;
	const expected = {
		primaries: want.primaries,
		transfer: want.transfer,
		matrix: want.matrix,
		range: want.range,
	};
	const video = m.probe.video;
	if (!video) return { ...skipped("colour", "No video stream."), expected };
	const tags = video.colour;
	const fields = ["primaries", "transfer", "matrix", "range"] as const;
	const untagged = fields.filter((f) => tags[f] === null);
	const mismatched = fields.filter((f) => tags[f] !== null && tags[f] !== expected[f]);
	let status: QcCheckStatus = "pass";
	if (untagged.length > 0) status = worst(status, want.untagged);
	if (mismatched.length > 0) status = worst(status, want.mismatch);
	const bits: string[] = [];
	if (mismatched.length > 0)
		bits.push(mismatched.map((f) => `${f} ${tags[f]} (expected ${expected[f]})`).join(", "));
	if (untagged.length > 0) bits.push(`untagged ${untagged.join(", ")}`);
	const summary =
		bits.length === 0
			? `Tagged ${want.primaries}/${want.transfer}/${want.matrix}, ${want.range} range.`
			: `${bits.join("; ")}.`;
	return {
		id: "colour",
		status,
		summary: summary.charAt(0).toUpperCase() + summary.slice(1),
		measured: { ...tags, untagged: untagged.length === fields.length },
		expected,
		events: [],
	};
}

/** Intervals in the programme (not within `edge` seconds of either end). */
function atEdge(interval: QcInterval, edge: number, duration: number | null): boolean {
	if (interval.startSeconds <= edge) return true;
	return duration !== null && interval.endSeconds >= duration - edge;
}

function judgeBlack(m: QcMeasurements, p: QcProfile): Draft {
	const rule = p.black;
	const expected = { ignoreEdgesSeconds: rule.ignoreEdgesSeconds, failSeconds: rule.failSeconds };
	const runs = m.analysis.black;
	if (!runs)
		return {
			...skipped("black", m.probe.video ? "Black frames weren't measured." : "No video stream."),
			expected,
		};
	const duration = m.probe.durationSeconds;
	let status: QcCheckStatus = "pass";
	let programme = 0;
	let longest = 0;
	const events: QcEvent[] = runs.map((run) => {
		if (atEdge(run, rule.ignoreEdgesSeconds, duration)) {
			return { ...run, status: "info", note: "Black at the head or tail." };
		}
		programme++;
		longest = Math.max(longest, run.durationSeconds);
		const verdict: QcVerdict = run.durationSeconds >= rule.failSeconds ? "fail" : "warn";
		status = worst(status, verdict);
		return {
			...run,
			status: verdict,
			note: run.durationSeconds < 0.1 ? "Single black frame." : `Black for ${fmt(run.durationSeconds, 2)} s.`,
		};
	});
	const summary =
		programme === 0
			? runs.length === 0
				? "No black frames."
				: "Black only at the head or tail."
			: `${programme} black ${programme === 1 ? "run" : "runs"} in the programme, longest ${fmt(longest, 2)} s.`;
	return {
		id: "black",
		status,
		summary,
		measured: { runs: runs.length, programmeRuns: programme, longestSeconds: round3(longest) },
		expected,
		events,
	};
}

function judgeFreeze(m: QcMeasurements, p: QcProfile): Draft {
	const rule = p.freeze;
	const expected = {
		minSeconds: rule.minSeconds,
		ignoreEdgesSeconds: rule.ignoreEdgesSeconds,
		failSeconds: rule.failSeconds,
	};
	const holds = m.analysis.freeze;
	if (!holds) {
		return {
			...skipped("freeze", m.probe.video ? "Frozen frames weren't measured." : "No video stream."),
			expected,
		};
	}
	const duration = m.probe.durationSeconds;
	const black = m.analysis.black ?? [];
	let status: QcCheckStatus = "pass";
	let programme = 0;
	let longest = 0;
	const events: QcEvent[] = [];
	for (const hold of holds) {
		// A black run is also a still picture; the black check already has it.
		const covered = black.some(
			(b) => b.startSeconds <= hold.startSeconds + 0.05 && b.endSeconds >= hold.endSeconds - 0.05,
		);
		if (covered) continue;
		if (atEdge(hold, rule.ignoreEdgesSeconds, duration)) {
			events.push({ ...hold, status: "info", note: "Held frame at the head or tail." });
			continue;
		}
		programme++;
		longest = Math.max(longest, hold.durationSeconds);
		const verdict: QcVerdict = hold.durationSeconds >= rule.failSeconds ? "fail" : "warn";
		status = worst(status, verdict);
		events.push({ ...hold, status: verdict, note: `Picture frozen for ${fmt(hold.durationSeconds, 2)} s.` });
	}
	const summary =
		programme === 0
			? "No frozen frames in the programme."
			: `${programme} frozen ${programme === 1 ? "hold" : "holds"}, longest ${fmt(longest, 2)} s.`;
	return {
		id: "freeze",
		status,
		summary,
		measured: { holds: programme, longestSeconds: round3(longest) },
		expected,
		events,
	};
}

function judgeFlash(m: QcMeasurements, p: QcProfile): Draft {
	const expected = { lumaJump: p.flash.lumaJump };
	if (!p.flash.enabled)
		return { ...skipped("flash", "Switched off in the QC profile."), expected, heuristic: true };
	const measured = m.analysis.flashes;
	if (!measured) {
		return {
			...skipped("flash", m.probe.video ? "Flash frames weren't measured." : "No video stream."),
			expected,
			heuristic: true,
		};
	}
	// A single black frame is a "flash" too; the black check already reports it.
	const black = m.analysis.black ?? [];
	const flashes = measured.filter(
		(f) => !black.some((b) => b.startSeconds <= f.timeSeconds + 0.001 && b.endSeconds > f.timeSeconds),
	);
	const events: QcEvent[] = flashes.map((f) => ({
		startSeconds: f.timeSeconds,
		endSeconds: null,
		durationSeconds: null,
		status: "warn",
		note: `Frame ${f.frame}: average luma ${fmt(f.luma, 0)} between ${fmt(f.before, 0)} and ${fmt(f.after, 0)}.`,
	}));
	return {
		id: "flash",
		status: flashes.length > 0 ? "warn" : "pass",
		heuristic: true,
		summary:
			flashes.length > 0
				? `${flashes.length} possible flash ${flashes.length === 1 ? "frame" : "frames"} (a luma heuristic, not a photosensitivity test).`
				: "No single-frame luma jumps (a heuristic, not a photosensitivity test).",
		measured: { candidates: flashes.length, framesAnalysed: m.analysis.framesAnalysed },
		expected,
		events,
	};
}

function judgeFormat(m: QcMeasurements, p: QcProfile, ctx: QcContext): Draft {
	const rule = p.format;
	const expected = {
		resolutions: rule.resolutions,
		frameRates: rule.frameRates,
		audioChannels: rule.audioChannels,
		audioLayouts: rule.audioLayouts,
		requireAudio: rule.requireAudio,
	};
	const video = m.probe.video;
	const audio = m.probe.audio[0] ?? null;
	const measured: Record<string, QcValue> = {
		width: video?.width ?? null,
		height: video?.height ?? null,
		fps: video?.fps ?? null,
		frameRate: video?.frameRate ?? null,
		codec: video?.codec ?? null,
		pixelFormat: video?.pixelFormat ?? null,
		fieldOrder: video?.fieldOrder ?? null,
		audioStreams: m.probe.audio.length,
		audioChannels: audio?.channels ?? null,
		audioLayout: audio?.layout ?? null,
		audioSampleRate: audio?.sampleRate ?? null,
		container: m.probe.container,
	};
	const problems: string[] = [];
	if (video) {
		const size = video.width && video.height ? `${video.width}x${video.height}` : null;
		if (rule.resolutions && size && !rule.resolutions.includes(size)) problems.push(`resolution ${size}`);
		const fps = video.fps;
		if (rule.frameRates && fps !== null && !rule.frameRates.some((r) => Math.abs(r - fps) < 0.01)) {
			problems.push(`frame rate ${fps}${video.frameRate ? ` (${video.frameRate})` : ""}`);
		}
		if (rule.warnInterlaced && video.fieldOrder && video.fieldOrder !== "progressive") {
			problems.push(`interlaced (${video.fieldOrder})`);
		}
	} else {
		problems.push("no video stream");
	}
	if (!audio) {
		if (rule.requireAudio && ctx.kind === "cut") problems.push("no audio stream");
	} else {
		if (rule.audioChannels && audio.channels !== null && !rule.audioChannels.includes(audio.channels)) {
			problems.push(`${audio.channels} audio channels`);
		}
		if (rule.audioLayouts && audio.layout && !rule.audioLayouts.includes(audio.layout)) {
			problems.push(`audio layout ${audio.layout}`);
		}
	}
	const described = [
		video?.width && video.height ? `${video.width}x${video.height}` : null,
		video?.fps ? `${video.fps} fps` : null,
		audio ? `${audio.layout ?? `${audio.channels ?? "?"} ch`} audio` : "no audio",
	]
		.filter(Boolean)
		.join(", ");
	return {
		id: "format",
		status: problems.length > 0 ? "warn" : "pass",
		summary: problems.length > 0 ? `Unexpected ${problems.join(", ")}.` : `${described}.`,
		measured,
		expected,
		events: [],
	};
}

function judgeDuration(m: QcMeasurements, p: QcProfile, ctx: QcContext): Draft {
	const rule = p.duration;
	const own = m.probe.durationSeconds;
	const expected = {
		versionDeltaWarnSeconds: rule.versionDeltaWarnSeconds,
		variantToleranceFrames: rule.variantToleranceFrames,
	};
	if (own === null) return { ...skipped("duration", "The file doesn't state its duration."), expected };
	const measured: Record<string, QcValue> = { durationSeconds: round3(own) };
	const parts = [`${fmt(own, 2)} s`];
	let status: QcCheckStatus = "info";
	const prev = ctx.previousVersion;
	if (prev) {
		const delta = round3(own - prev.durationSeconds);
		measured.previousVersionNumber = prev.versionNumber;
		measured.previousDurationSeconds = round3(prev.durationSeconds);
		measured.versionDeltaSeconds = delta;
		parts.push(`${delta >= 0 ? "+" : ""}${fmt(delta, 2)} s vs v${prev.versionNumber}`);
		if (rule.versionDeltaWarnSeconds !== null) {
			status = Math.abs(delta) > rule.versionDeltaWarnSeconds ? "warn" : "pass";
		}
	}
	const others = ctx.variants;
	if (others.length > 0) {
		const fps = m.probe.video?.fps ?? 24;
		const tolerance = rule.variantToleranceFrames / fps + 1e-3;
		const off = others.filter((v) => Math.abs(v.durationSeconds - own) > tolerance);
		measured.variantsCompared = others.length;
		measured.variantsMismatched = off.length;
		if (off.length > 0) {
			status = worst(status, rule.variantMismatch);
			parts.push(
				`differs from ${off.map((v) => `${v.variant ?? "unlabelled"} (${fmt(v.durationSeconds, 2)} s)`).join(", ")}`,
			);
		} else {
			status = worst(status, "pass");
			parts.push(`matches ${others.length} other ${others.length === 1 ? "variant" : "variants"}`);
		}
	}
	return { id: "duration", status, summary: `${parts.join("; ")}.`, measured, expected, events: [] };
}

/** Applies the raw-clip profile: "warn_only" caps at warn, "report" turns verdicts into info. */
function applyRawMode(draft: Draft, mode: QcRawMode): Draft {
	if (mode === "judge" || draft.status === "skipped") return draft;
	const cap = (s: QcCheckStatus): QcCheckStatus =>
		mode === "report" ? (s === "skipped" ? s : "info") : s === "fail" ? "warn" : s;
	return {
		...draft,
		status: cap(draft.status),
		events: draft.events.map((e) => ({
			...e,
			status: mode === "report" ? "info" : e.status === "fail" ? "warn" : e.status,
		})),
	};
}

/** Every check, judged. Pure: same measurements, profile and context give the same report. */
export function judgeQc(m: QcMeasurements, profile: QcProfile, ctx: QcContext): QcJudgement {
	const drafts: Draft[] = [
		judgeLoudness(m, profile),
		judgeColour(m, profile),
		judgeBlack(m, profile),
		judgeFreeze(m, profile),
		judgeFlash(m, profile),
		judgeFormat(m, profile, ctx),
		judgeDuration(m, profile, ctx),
	];
	const checks = drafts.map((d) => finalise(ctx.kind === "raw" ? applyRawMode(d, profile.raw[d.id]) : d));
	const counts: Record<QcSummary, number> = { pass: 0, warn: 0, fail: 0 };
	let summary: QcSummary = "pass";
	for (const check of checks) {
		if (check.status === "pass" || check.status === "warn" || check.status === "fail") {
			counts[check.status]++;
			if (RANK[check.status] > RANK[summary]) summary = check.status;
		}
	}
	return { summary, counts, checks };
}

// ---------------------------------------------------------------------------
// Runner protocol: the Worker -> container request, and the signed callback.

export type QcRunnerRequest = {
	runId: string;
	/** Presigned GET of the file. Never logged or echoed back. */
	url: string;
	/** Where to POST the QcCallbackPayload. */
	callbackUrl: string;
	/** Per-run secret: the HMAC key for the callback signature. */
	token: string;
	checks: QcCheckId[];
	params: QcDetectParams;
};

export type QcCallbackPayload =
	| { runId: string; ok: true; measurements: QcMeasurements; elapsedMs: number }
	| { runId: string; ok: false; error: string; elapsedMs: number };

export const QC_SIGNATURE_HEADER = "kinema-qc-signature";
/** A callback signed longer ago than this is refused (replays). */
export const QC_SIGNATURE_TOLERANCE_SECONDS = 300;

async function hmacHex(key: string, message: string): Promise<string> {
	const enc = new TextEncoder();
	const cryptoKey = await crypto.subtle.importKey(
		"raw",
		enc.encode(key),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(message)));
	return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** `t=<unix seconds>,v1=<hex HMAC-SHA256(token, "<t>.<body>")>`. */
export async function signQcCallback(token: string, body: string, nowSeconds: number): Promise<string> {
	const t = Math.floor(nowSeconds);
	return `t=${t},v1=${await hmacHex(token, `${t}.${body}`)}`;
}

/** Constant-time check of a signature header against the run's token. */
export async function verifyQcCallback(
	token: string,
	header: string | null | undefined,
	body: string,
	nowSeconds: number,
	toleranceSeconds = QC_SIGNATURE_TOLERANCE_SECONDS,
): Promise<boolean> {
	if (!header) return false;
	const parts = Object.fromEntries(
		header.split(",").map((kv) => {
			const i = kv.indexOf("=");
			return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
		}),
	);
	const t = Number(parts.t);
	const given = parts.v1 ?? "";
	if (!Number.isInteger(t) || Math.abs(nowSeconds - t) > toleranceSeconds) return false;
	const expected = await hmacHex(token, `${t}.${body}`);
	if (given.length !== expected.length) return false;
	let diff = 0;
	for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
	return diff === 0;
}

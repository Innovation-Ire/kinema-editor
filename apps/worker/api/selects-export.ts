// Stringout exports: the stringout as a timeline for the OTIO and EDL writers
// and as CSV rows (apps/worker/timeline/ serialises all three). Pure functions (no
// I/O) so they can be unit-tested against the formats; the route in
// apps/worker/api/stringouts.ts gathers the clips and picks the timeline rate.
//
// Frames: a select's start and end are seconds from the start of the file.
// Each is snapped to the nearest frame at the rate in use (frame index =
// round(seconds * rate)); a clip is at least one frame long. Timecodes are
// counted at the nominal rate (round(rate): 24 for 23.976), non-drop-frame
// unless the record start is given in drop-frame notation (recordStart).
import type { SelectColor } from "#shared/schemas/selects.ts";
import {
	framesToTimecode,
	isSmpteTimecode,
	parseTimecode,
	type TimecodeRate,
	timecodeToFrames,
} from "#shared/timecode.ts";
import type { Timeline } from "../timeline/model.ts";

export type ExportClip = {
	selectId: string;
	videoId: string;
	videoTitle: string;
	/** The original file's name, else the review copy's; null when the video has neither. */
	filename: string | null;
	/** The video's frame rate; null when unknown (the timeline rate is used and flagged). */
	frameRate: number | null;
	/** The video's duration in seconds, when known (OTIO available_range). */
	videoDurationSeconds: number | null;
	start: number;
	end: number;
	name: string;
	note: string | null;
	itemNote: string | null;
	tags: readonly string[];
	color: SelectColor | null;
};

export type ExportTimeline = {
	stringoutId: string;
	name: string;
	/** Frames per second for the record side (and for clips without a known rate). */
	rate: number;
	/** Record start of the first clip, in frames at `rate`. */
	startFrame: number;
	/** Drop-frame timecode (recordStart): FCM and every EDL and CSV timecode. */
	dropFrame: boolean;
	clips: readonly ExportClip[];
	hiddenItemCount: number;
	missingItemCount: number;
};

// ---------------------------------------------------------------------------
// Frames and timecode

/** Nearest frame index for a time in seconds. */
export function toFrames(seconds: number, rate: number): number {
	return Math.round(seconds * rate + 1e-9);
}

/** The nominal (timecode) rate: 24 for 23.976, 30 for 29.97. */
export function nominalRate(rate: number): number {
	return Math.max(1, Math.round(rate));
}

/** How the export counts timecode: at the nominal rate, drop frame only when asked for. */
function tcRate(timeline: ExportTimeline): TimecodeRate {
	return { timecodeRate: nominalRate(timeline.rate), dropFrame: timeline.dropFrame };
}

/**
 * The record start (`startTimecode`) as frames at `rate`, and whether the
 * export counts drop frame. HH:MM:SS;FF (";" before the frames) at a rate
 * that has drop frame (29.97, 59.94) means drop-frame timecode throughout;
 * any other time in the timecode grammar counts non-drop frames at the
 * nominal rate. null when it isn't a timecode at that rate.
 */
export function recordStart(text: string, rate: number): { startFrame: number; dropFrame: boolean } | null {
	const nominal = nominalRate(rate);
	if (isSmpteTimecode(text)) {
		const dropFrame = text.includes(";") && nominal % 30 === 0;
		const startFrame = timecodeToFrames(text, { timecodeRate: nominal, dropFrame });
		return startFrame === null ? null : { startFrame, dropFrame };
	}
	const parsed = parseTimecode(text, nominal);
	return parsed.ok ? { startFrame: Math.round(parsed.seconds * nominal), dropFrame: false } : null;
}

/** A clip's frame rate, and whether it fell back to the timeline's. */
function clipRate(clip: ExportClip, timelineRate: number): { rate: number; assumed: boolean } {
	return clip.frameRate && clip.frameRate > 0
		? { rate: clip.frameRate, assumed: false }
		: { rate: timelineRate, assumed: true };
}

/** In and out frames for a clip at a rate; at least one frame long. */
function clipFrames(clip: ExportClip, rate: number): { inFrame: number; duration: number } {
	const inFrame = toFrames(clip.start, rate);
	return { inFrame, duration: Math.max(1, toFrames(clip.end, rate) - inFrame) };
}

/** The most common known frame rate among the clips, else `fallback`. Ties go to the first seen. */
export function dominantRate(rates: readonly (number | null)[], fallback: number): number {
	const counts = new Map<number, number>();
	for (const rate of rates) if (rate && rate > 0) counts.set(rate, (counts.get(rate) ?? 0) + 1);
	let best: number | null = null;
	for (const [rate, count] of counts) if (best === null || count > (counts.get(best) ?? 0)) best = rate;
	return best ?? fallback;
}

// ---------------------------------------------------------------------------
// The timeline (apps/worker/timeline/model.ts) that the OTIO and EDL writers
// serialise: a clip per item, back to back from the record start. Each
// clip's source range is at its video's own frame rate (OTIO); its EDL edit
// is at the timeline rate. A marker on each clip carries the select's name,
// note and colour (OTIO); an EDL carries them in the event's COMMENT line.

const OTIO_COLORS: Record<SelectColor, string> = {
	red: "RED",
	orange: "ORANGE",
	yellow: "YELLOW",
	green: "GREEN",
	cyan: "CYAN",
	blue: "BLUE",
	purple: "PURPLE",
	pink: "PINK",
};
/** Marker colour for a select without one. */
const OTIO_DEFAULT_COLOR = "GREEN";

/** Longest reel name written; strict CMX3600 allows 8, which would merge camera file names. */
export const MAX_REEL_LENGTH = 32;

/** "A001_C014 take 2.mov" -> "A001_C014_take_2": the stem, [A-Za-z0-9_-] only, at most 32 characters. */
export function reelName(filename: string): string {
	const base = filename.split(/[\\/]/).pop() ?? filename;
	const dot = base.lastIndexOf(".");
	const stem = dot > 0 ? base.slice(0, dot) : base;
	const reel = stem.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, MAX_REEL_LENGTH);
	return reel || "AX";
}

/** The file's name, else the video's title. */
const nameOf = (clip: ExportClip) => clip.filename ?? clip.videoTitle;

type Edit = { sourceIn: number; recordIn: number; duration: number };

/** Each clip with its edit on the record timeline, at the timeline rate: back to back from the record start. */
function placed(timeline: ExportTimeline): { clip: ExportClip; edit: Edit }[] {
	let record = timeline.startFrame;
	return timeline.clips.map((clip) => {
		const { inFrame, duration } = clipFrames(clip, timeline.rate);
		const edit = { sourceIn: inFrame, recordIn: record, duration };
		record += duration;
		return { clip, edit };
	});
}

export function stringoutTimeline(timeline: ExportTimeline): Timeline {
	return {
		name: timeline.name,
		rate: timeline.rate,
		tc: tcRate(timeline),
		startFrame: timeline.startFrame,
		metadata: {
			kinema: {
				stringoutId: timeline.stringoutId,
				rate: timeline.rate,
				hiddenItemCount: timeline.hiddenItemCount,
				missingItemCount: timeline.missingItemCount,
			},
		},
		clips: placed(timeline).map(({ clip, edit }) => {
			const { rate, assumed } = clipRate(clip, timeline.rate);
			const { inFrame, duration } = clipFrames(clip, rate);
			const source = { start: inFrame, duration };
			return {
				name: clip.name,
				sourceName: nameOf(clip),
				reel: reelName(nameOf(clip)),
				audio: true,
				rate,
				source,
				edit,
				media: {
					file: clip.filename,
					name: nameOf(clip),
					available:
						clip.videoDurationSeconds !== null && clip.videoDurationSeconds > 0
							? { start: 0, duration: toFrames(clip.videoDurationSeconds, rate) }
							: null,
				},
				markers: [
					{
						name: clip.name,
						color: clip.color ? OTIO_COLORS[clip.color] : OTIO_DEFAULT_COLOR,
						comment: [clip.note, clip.itemNote].filter((t): t is string => !!t).join("\n"),
						range: source,
						author: null,
						id: null,
						metadata: {},
					},
				],
				note: [clip.name, clip.note, clip.itemNote].filter((t): t is string => !!t).join(" | "),
				metadata: {
					kinema: {
						selectId: clip.selectId,
						videoId: clip.videoId,
						videoTitle: clip.videoTitle,
						start: clip.start,
						end: clip.end,
						tags: [...clip.tags],
						note: clip.note,
						itemNote: clip.itemNote,
						color: clip.color,
						frameRateAssumed: assumed,
					},
				},
			};
		}),
	};
}

// ---------------------------------------------------------------------------
// CSV rows (apps/worker/timeline/csv.ts writes them): one per item, timecodes at
// the timeline rate.

export const CSV_COLUMNS = [
	"position",
	"select_id",
	"name",
	"note",
	"item_note",
	"tags",
	"color",
	"video_id",
	"video_title",
	"file_name",
	"reel",
	"start_seconds",
	"end_seconds",
	"duration_seconds",
	"frame_rate",
	"source_in",
	"source_out",
	"record_in",
	"record_out",
] as const;

export function stringoutCsvRows(timeline: ExportTimeline): string[][] {
	const tc = (frames: number) => framesToTimecode(frames, tcRate(timeline));
	return placed(timeline).map(({ clip, edit: { sourceIn, recordIn, duration } }, index) => {
		return [
			String(index + 1),
			clip.selectId,
			clip.name,
			clip.note ?? "",
			clip.itemNote ?? "",
			clip.tags.join(";"),
			clip.color ?? "",
			clip.videoId,
			clip.videoTitle,
			nameOf(clip),
			reelName(nameOf(clip)),
			String(clip.start),
			String(clip.end),
			String(Math.round((clip.end - clip.start) * 1000) / 1000),
			clip.frameRate === null ? "" : String(clip.frameRate),
			tc(sourceIn),
			tc(sourceIn + duration),
			tc(recordIn),
			tc(recordIn + duration),
		];
	});
}

// Shared types for timeline interchange: review notes exported as NLE
// markers (OTIO, CMX3600 EDL, FCPXML, FCP7 XML, CSV) and edit timelines
// imported to find the raw camera clips a cut uses.

import type { CameraMetadataFull } from "#shared/camera.ts";

export type TimelineFormat = "otio" | "edl" | "fcpxml" | "xmeml" | "csv";

export type TimelineMarker = {
	/** Comment id. */
	id: string;
	/** Short label (first line / first ~60 characters of the note). */
	name: string;
	/** Full comment text. */
	note: string;
	/** Author display name. */
	author: string;
	resolved: boolean;
	/** Seconds from the start of the video file. */
	startSeconds: number;
	/** 0 for a moment, > 0 for a range comment. */
	durationSeconds: number;
	/** Deep link back to the comment. */
	url: string | null;
	replies: { author: string; text: string }[];
};

export type TimelineExportInput = {
	/** Video title, used as the timeline / sequence name. */
	title: string;
	videoId: string;
	/** Original file name, e.g. "Launch_v3.mov". */
	filename: string | null;
	/** Playback rate, e.g. 23.976023976 or 25 (always > 0; the caller defaults to 24). */
	frameRate: number;
	durationSeconds: number | null;
	/** Start timecode, reel / clip name, timecode rate and drop frame when known. */
	camera: CameraMetadataFull | null;
};

export type ParsedClip = {
	name: string | null;
	/** EDL reel, or OTIO metadata reel (e.g. metadata.cmx_3600.reel). */
	reel: string | null;
	/** Basename from target_url / "* FROM CLIP:" / "* SOURCE FILE:". */
	filename: string | null;
	umid: string | null;
	/** Frames at timecodeRate (absolute source timecode frames when the format carries timecode). */
	sourceIn: number;
	/** Exclusive. */
	sourceOut: number;
	recordIn: number | null;
	recordOut: number | null;
	timecodeRate: number;
	dropFrame: boolean;
	/** e.g. "V1", "A2". */
	track: string | null;
};

export type ParsedTimeline = {
	name: string | null;
	timecodeRate: number;
	dropFrame: boolean;
	clips: ParsedClip[];
	warnings: string[];
};

/** Most events (EDL) or clips (OTIO) a parser will read. */
export const MAX_TIMELINE_ITEMS = 20_000;

/** Malformed timeline input. `line` is 1-based (EDL only). */
export class TimelineParseError extends Error {
	readonly line: number | null;

	constructor(message: string, line: number | null = null) {
		super(line === null ? message : `Line ${line}: ${message}`);
		this.name = "TimelineParseError";
		this.line = line;
	}
}

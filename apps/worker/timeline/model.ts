// The neutral timeline that the OTIO and EDL writers serialise: one video
// track of clips back to back, each a source range of a media file placed on
// the record timeline, with markers in the clip's media time. The writers know
// nothing about comments or selects; the review-notes export (notes.ts) and the
// stringout export (apps/worker/api/selects-export.ts) each build one of these.
//
// Two clocks. OTIO counts frames at each clip's own `rate` (source, available
// and marker ranges). An EDL event counts every timecode at the timeline's
// rate, so each clip also says where its edit sits in timeline frames
// (`edit`); for a clip at the timeline's rate both are the same frames.

import { framesToTimecode, type TimecodeRate } from "#shared/timecode.ts";

/** A run of frames: `start` and `duration` count frames at some rate. */
export type FrameRange = { start: number; duration: number };

export type ClipMarker = {
	/** Short label. */
	name: string;
	/** OTIO marker colour name (RED, GREEN, …); EDL locators and Resolve markers use it too. */
	color: string;
	/** The full text (OTIO comment). */
	comment: string;
	/** Frames at the clip's rate, in its media time (like `source`). */
	range: FrameRange;
	/** Who made it and its id, carried in EDL marker text so a reader can find it again. */
	author: string | null;
	id: string | null;
	metadata: Record<string, unknown>;
};

export type MediaReference = {
	/** The file's name (OTIO target_url, EDL SOURCE FILE); null when unknown (OTIO MissingReference). */
	file: string | null;
	/** The reference's name: the file name, else a title. */
	name: string;
	/** The whole media at the clip's rate, when its length is known. */
	available: FrameRange | null;
};

export type TimelineClip = {
	/** The clip's name (OTIO Clip.name). */
	name: string;
	/** What an NLE's bin calls the source (EDL FROM CLIP NAME). */
	sourceName: string;
	/** EDL reel, already in the form the export wants. */
	reel: string;
	/** Whether the event carries audio too (EDL AA/V rather than V). */
	audio: boolean;
	/** Frame rate of `source`, `media.available` and marker ranges. */
	rate: number;
	source: FrameRange;
	/** The edit at the timeline's rate: source in, record in and length (EDL events, CSV timecodes). */
	edit: { sourceIn: number; recordIn: number; duration: number };
	media: MediaReference;
	markers: ClipMarker[];
	/** A note about the clip (EDL COMMENT); null for none. */
	note: string | null;
	metadata: Record<string, unknown>;
};

export type Timeline = {
	name: string;
	/** Record frames per second (OTIO global_start_time; EDL frames). */
	rate: number;
	/** How timecode strings count: the timecode rate and drop frame. */
	tc: TimecodeRate;
	/** Record start in frames at `rate` (OTIO global_start_time). */
	startFrame: number;
	clips: TimelineClip[];
	metadata: Record<string, unknown>;
};

/** Frames at the timeline's rate -> timecode in its counting (half-step timecode counts one per two frames). */
export function timecodeAt(timeline: Timeline, frames: number): string {
	const nominal = Math.max(1, Math.round(timeline.rate));
	return framesToTimecode(Math.floor((frames * timeline.tc.timecodeRate) / nominal), timeline.tc);
}

/** A point in a clip's media time -> frames past its edit's in point, at the timeline's rate. */
export function editOffset(timeline: Timeline, clip: TimelineClip, mediaFrame: number): number {
	const frames = mediaFrame - clip.source.start;
	return clip.rate === timeline.rate ? frames : Math.round((frames * timeline.rate) / clip.rate);
}

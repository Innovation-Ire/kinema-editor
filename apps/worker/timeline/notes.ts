// Review notes on one video as a timeline (model.ts) for the OTIO and EDL
// writers, and as CSV rows.
//
// One clip: the whole file, named by its camera clip name (else the file
// name's stem, else the title), with an ExternalReference to the file name.
// Its source range and the reference's available range start at the file's
// start timecode, and the record side starts there too, so record time reads
// as source time. Rates are the exact playback rate (23.976023976023978) and
// values are frames, which is what the official OTIO library writes
// (`from_timecode` at 24000/1001 counts 24 fps non-drop frames). Timecode
// strings use the camera's own counting (clock.ts).
//
// Each top-level comment is a marker on the clip: the frame showing at its
// time, and for a range every frame it touches. Colour: unresolved RED,
// resolved GREEN (OTIO schema.MarkerColor names, which Avid locators and
// Resolve markers carry too). The comment id, author, resolved state, note,
// link and replies round-trip in the marker's metadata.kinema.

import { timecodeToFrames } from "#shared/timecode.ts";
import { markerFrames, type SourceClock, sourceClock, timecodeOf } from "./clock.ts";
import type { Timeline } from "./model.ts";
import { basename, clipNameOf, markerLabel, markerNoteText } from "./text.ts";
import type { TimelineExportInput, TimelineMarker } from "./types.ts";

export const NOTE_MARKER_COLOR = { unresolved: "RED", resolved: "GREEN" } as const;

/** A CMX3600 reel (at most 8 characters, letters, digits and underscore), else AX. */
export function edlReel(input: TimelineExportInput): string {
	const raw = input.camera?.reel ?? input.camera?.clipName ?? null;
	const reel = raw ? raw.replace(/[^A-Za-z0-9_]/g, "") : "";
	return reel && reel.length <= 8 ? reel : "AX";
}

function recordStartFrames(clock: SourceClock, timecode: string | undefined): number {
	if (timecode === undefined) return clock.startFrames;
	const tcFrames = timecodeToFrames(timecode, clock.tc);
	if (tcFrames === null) {
		throw new RangeError(
			`recordStartTimecode "${timecode}" is not a valid timecode at ${clock.tc.timecodeRate} fps.`,
		);
	}
	return Math.round((tcFrames * clock.nominal) / clock.tc.timecodeRate);
}

export type NotesTimelineOptions = {
	/** Record timecode of the file's first frame. Default: the file's start timecode (record == source). */
	recordStartTimecode?: string;
};

export function notesTimeline(
	input: TimelineExportInput,
	markers: readonly TimelineMarker[],
	options: NotesTimelineOptions = {},
): Timeline {
	const clock = sourceClock(input, markers);
	const rate = clock.video.num / clock.video.den;
	const recordStart = recordStartFrames(clock, options.recordStartTimecode);
	const range = { start: clock.startFrames, duration: clock.durationFrames };
	const reel = input.camera?.reel ?? input.camera?.clipName ?? null;
	const kinema: Record<string, unknown> = { videoId: input.videoId };
	if (input.camera?.umid) kinema.umid = input.camera.umid;
	const clipMetadata: Record<string, unknown> = { kinema };
	if (reel) clipMetadata.cmx_3600 = { reel };
	const file = input.filename ? basename(input.filename) : null;
	return {
		name: input.title,
		rate,
		tc: clock.tc,
		startFrame: recordStart,
		metadata: {
			kinema: {
				videoId: input.videoId,
				title: input.title,
				filename: input.filename,
				startTimecode: input.camera?.startTimecode ?? null,
				timecodeRate: clock.tc.timecodeRate,
				dropFrame: clock.tc.dropFrame,
				frameRate: rate,
			},
		},
		clips: [
			{
				name: clipNameOf(input),
				sourceName: clipNameOf(input),
				reel: edlReel(input),
				audio: false,
				rate,
				source: range,
				edit: { sourceIn: clock.startFrames, recordIn: recordStart, duration: clock.durationFrames },
				media: { file, name: file ?? input.title, available: range },
				markers: markers.map((marker) => {
					const frames = markerFrames(clock, marker);
					return {
						name: markerLabel(marker),
						color: marker.resolved ? NOTE_MARKER_COLOR.resolved : NOTE_MARKER_COLOR.unresolved,
						comment: markerNoteText(marker),
						range: { start: clock.startFrames + frames.in, duration: frames.out - frames.in },
						author: marker.author,
						id: marker.id,
						metadata: {
							kinema: {
								id: marker.id,
								author: marker.author,
								resolved: marker.resolved,
								note: marker.note,
								url: marker.url,
								replies: marker.replies.map((reply) => ({ author: reply.author, text: reply.text })),
							},
						},
					};
				}),
				note: null,
				metadata: clipMetadata,
			},
		],
	};
}

// ---------------------------------------------------------------------------
// CSV: one row per note. Timecodes are source timecode (file start timecode +
// offset, in the camera's counting); seconds are from the start of the file.

export const NOTES_CSV_HEADER = [
	"timecode_in",
	"timecode_out",
	"seconds_in",
	"seconds_out",
	"author",
	"resolved",
	"note",
	"comment_id",
	"url",
] as const;

/** Seconds with at most millisecond precision, no exponent. */
const secondsText = (value: number) => String(Math.round(value * 1000) / 1000);

export function notesCsvRows(input: TimelineExportInput, markers: readonly TimelineMarker[]): string[][] {
	const clock = sourceClock(input, markers);
	return markers.map((marker) => {
		const frames = markerFrames(clock, marker);
		return [
			timecodeOf(clock, clock.startFrames + frames.in),
			timecodeOf(clock, clock.startFrames + frames.out),
			secondsText(marker.startSeconds),
			secondsText(marker.startSeconds + Math.max(0, marker.durationSeconds)),
			marker.author,
			marker.resolved ? "true" : "false",
			marker.note,
			marker.id,
			marker.url ?? "",
		];
	});
}

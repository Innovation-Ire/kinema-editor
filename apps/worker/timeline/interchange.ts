// One entry point per direction for the routes: write a format (file body,
// content type, extension) and parse an imported timeline.

import { toCsv } from "./csv.ts";
import { type EdlOptions, type EdlParseOptions, parseEdl, toEdl } from "./edl.ts";
import { toFcpxml } from "./fcpxml.ts";
import { NOTES_CSV_HEADER, type NotesTimelineOptions, notesCsvRows, notesTimeline } from "./notes.ts";
import { parseOtio, toOtio } from "./otio.ts";
import {
	type ParsedTimeline,
	type TimelineExportInput,
	type TimelineFormat,
	type TimelineMarker,
	TimelineParseError,
} from "./types.ts";
import { toXmeml } from "./xmeml.ts";

export type WrittenTimeline = {
	/** Text, or the OTIO document as an object (serialise it as JSON). */
	body: string | Record<string, unknown>;
	contentType: string;
	extension: string;
};

export const TIMELINE_FORMATS: readonly TimelineFormat[] = ["otio", "edl", "fcpxml", "xmeml", "csv"];

/** Formats a timeline can be imported from. */
export type TimelineImportFormat = "otio" | "edl";

/** Review notes on one video in a format. */
export function writeTimeline(
	format: TimelineFormat,
	input: TimelineExportInput,
	markers: readonly TimelineMarker[],
	edl: EdlOptions & NotesTimelineOptions = {},
): WrittenTimeline {
	switch (format) {
		case "otio":
			return {
				body: toOtio(notesTimeline(input, markers)),
				contentType: "application/json",
				extension: "otio",
			};
		case "edl":
			return {
				body: toEdl(notesTimeline(input, markers, edl), edl),
				contentType: "text/plain; charset=utf-8",
				extension: "edl",
			};
		case "fcpxml":
			return {
				body: toFcpxml(input, markers),
				contentType: "application/xml; charset=utf-8",
				extension: "fcpxml",
			};
		case "xmeml":
			return {
				body: toXmeml(input, markers),
				contentType: "application/xml; charset=utf-8",
				extension: "xml",
			};
		case "csv":
			return {
				body: toCsv(NOTES_CSV_HEADER, notesCsvRows(input, markers)),
				contentType: "text/csv; charset=utf-8",
				extension: "csv",
			};
	}
}

/**
 * Parses an imported timeline: OTIO as an object or JSON text, EDL as text
 * (`frameRate` is the EDL's rate; OTIO carries its own). Throws
 * TimelineParseError when malformed.
 */
export function parseTimeline(
	format: TimelineImportFormat,
	content: unknown,
	opts: EdlParseOptions = {},
): ParsedTimeline {
	if (format === "otio") return parseOtio(content);
	if (typeof content !== "string") throw new TimelineParseError("An EDL must be text.");
	return parseEdl(content, opts);
}

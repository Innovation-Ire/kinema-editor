// FCPXML 1.10 (Final Cut Pro 10.6+, DaVinci Resolve 18+): review notes as
// to-do markers on the clip.
//
// Structure (checked against Apple's FCPXMLv1_10.dtd): resources hold a
// <format> (frameDuration = one video frame, e.g. 1001/24000s) and an <asset>
// whose start is the file's start timecode as rational seconds, with a
// <media-rep> pointing at the file name (offline until relinked: Kinema only
// knows the name). library > event > project > sequence (tcStart = the same
// start, so record reads as source timecode) > spine > one <asset-clip>
// whose offset and start are that start. Times are exact multiples of the
// frame duration.
//
// Markers sit on the asset-clip in its local time (the asset's media time),
// as `<marker start duration value note completed>`: FCPXML markers carry no
// colour, but a marker with `completed` is a to-do (DTD: "0=not completed,
// 1=completed"), which Final Cut shows red while open and green when done:
// unresolved notes are completed="0", resolved ones completed="1" (the same
// mapping the OTIO fcpx_xml adapter uses for RED / GREEN markers). A moment
// gets a one-frame duration (what Final Cut gives a marker it adds). The
// label is `value`; `note` holds the full comment, author, replies, link and
// "kinema:<id>".

import { markerFrames, rationalSeconds, sourceClock } from "./clock.ts";
import { basename, clipNameOf, markerLabel, markerNoteText, xmlAttr } from "./text.ts";
import type { TimelineExportInput, TimelineMarker } from "./types.ts";

export const FCPXML_VERSION = "1.10";

export function toFcpxml(input: TimelineExportInput, markers: readonly TimelineMarker[]): string {
	const clock = sourceClock(input, markers);
	const t = (frames: number) => rationalSeconds(clock, frames);
	const tcFormat = clock.tc.dropFrame ? "DF" : "NDF";
	const start = t(clock.startFrames);
	const duration = t(clock.durationFrames);
	const width = input.camera?.width ?? 1920;
	const height = input.camera?.height ?? 1080;
	const name = clipNameOf(input);
	const src = input.filename
		? `file:///${encodeURIComponent(basename(input.filename))}`
		: `file:///${encodeURIComponent(name)}`;

	const markerLines = markers.map((marker) => {
		const frames = markerFrames(clock, marker);
		const attrs = [
			`start="${t(clock.startFrames + frames.in)}"`,
			`duration="${t(Math.max(1, frames.out - frames.in))}"`,
			`value="${xmlAttr(markerLabel(marker))}"`,
			`completed="${marker.resolved ? 1 : 0}"`,
			`note="${xmlAttr(markerNoteText(marker))}"`,
		];
		return `\t\t\t\t\t\t\t<marker ${attrs.join(" ")}/>`;
	});

	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		"<!DOCTYPE fcpxml>",
		`<fcpxml version="${FCPXML_VERSION}">`,
		"\t<resources>",
		`\t\t<format id="r1" frameDuration="${t(1)}" width="${width}" height="${height}"/>`,
		`\t\t<asset id="r2" name="${xmlAttr(name)}" start="${start}" duration="${duration}" hasVideo="1" format="r1" videoSources="1">`,
		`\t\t\t<media-rep kind="original-media" src="${xmlAttr(src)}"/>`,
		"\t\t</asset>",
		"\t</resources>",
		"\t<library>",
		'\t\t<event name="Kinema">',
		`\t\t\t<project name="${xmlAttr(input.title)}">`,
		`\t\t\t\t<sequence format="r1" duration="${duration}" tcStart="${start}" tcFormat="${tcFormat}">`,
		"\t\t\t\t\t<spine>",
		`\t\t\t\t\t\t<asset-clip ref="r2" name="${xmlAttr(name)}" offset="${start}" start="${start}" duration="${duration}" tcFormat="${tcFormat}">`,
		...markerLines,
		"\t\t\t\t\t\t</asset-clip>",
		"\t\t\t\t\t</spine>",
		"\t\t\t\t</sequence>",
		"\t\t\t</project>",
		"\t\t</event>",
		"\t</library>",
		"</fcpxml>",
		"",
	].join("\n");
}

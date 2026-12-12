// Final Cut Pro 7 XML (xmeml version 5): the XML that Premiere Pro imports
// with markers (File > Import, "Final Cut Pro XML").
//
// Structure (Apple, "Final Cut Pro XML Interchange Format", Elements
// catalog): a <sequence> whose <timecode> starts at the file's start
// timecode (so the ruler reads source timecode), one video <track> with one
// <clipitem> (start 0, in 0, out = length) referencing a <file> named after
// the original (offline until relinked; its <timecode> carries the camera
// start timecode and reel). Frame counts use <rate><timebase> = the nominal
// video rate with <ntsc>TRUE</ntsc> for 1001-based rates; the <timecode>
// elements use the camera's timecode rate and display format (DF / NDF).
//
// Markers are SEQUENCE markers (<sequence><marker>): they are what Premiere
// lists in its Markers panel for the sequence and what the OTIO fcp_xml
// adapter reads as timeline markers. Each has <name> (label), <comment>
// (comment, author, replies, link, "kinema:<id>"), <in> (frames from the
// sequence start, which is the file's first frame) and <out> (-1 for a
// moment: "no out point", per the in/out element notes; else in + length),
// and <color> (FCP7 named colours: red 255,0,0 for open notes, green
// 48,191,72 for resolved; alpha 0 as FCP7 stores it, per the OTIO "Editorial
// File Format Notes"). Premiere's own <pproColor> integer is not written:
// its palette values are undocumented, so Premiere shows its default colour.

import { markerFrames, sourceClock, timecodeFramesOf, timecodeOf } from "./clock.ts";
import { basename, clipNameOf, markerLabel, markerNoteText, xmlText } from "./text.ts";
import type { TimelineExportInput, TimelineMarker } from "./types.ts";

export const XMEML_MARKER_COLOR = {
	unresolved: { red: 255, green: 0, blue: 0 },
	resolved: { red: 48, green: 191, blue: 72 },
} as const;

export function toXmeml(input: TimelineExportInput, markers: readonly TimelineMarker[]): string {
	const clock = sourceClock(input, markers);
	const ntsc = clock.video.den === 1001 ? "TRUE" : "FALSE";
	const rate = (indent: string, timebase: number) => [
		`${indent}<rate>`,
		`${indent}\t<timebase>${timebase}</timebase>`,
		`${indent}\t<ntsc>${ntsc}</ntsc>`,
		`${indent}</rate>`,
	];
	const timecode = (indent: string, reel: string | null) => [
		`${indent}<timecode>`,
		...rate(`${indent}\t`, clock.tc.timecodeRate),
		`${indent}\t<string>${timecodeOf(clock, clock.startFrames)}</string>`,
		`${indent}\t<frame>${timecodeFramesOf(clock, clock.startFrames)}</frame>`,
		`${indent}\t<displayformat>${clock.tc.dropFrame ? "DF" : "NDF"}</displayformat>`,
		...(reel
			? [`${indent}\t<reel>`, `${indent}\t\t<name>${xmlText(reel)}</name>`, `${indent}\t</reel>`]
			: []),
		`${indent}</timecode>`,
	];
	const length = clock.durationFrames;
	const name = clipNameOf(input);
	const fileName = input.filename ? basename(input.filename) : name;
	const reel = input.camera?.reel ?? input.camera?.clipName ?? null;
	const width = input.camera?.width ?? null;
	const height = input.camera?.height ?? null;
	const sample = (indent: string) => [
		`${indent}<samplecharacteristics>`,
		...rate(`${indent}\t`, clock.nominal),
		...(width && height
			? [`${indent}\t<width>${width}</width>`, `${indent}\t<height>${height}</height>`]
			: []),
		`${indent}</samplecharacteristics>`,
	];

	const markerLines = markers.flatMap((marker) => {
		const frames = markerFrames(clock, marker);
		const colour = marker.resolved ? XMEML_MARKER_COLOR.resolved : XMEML_MARKER_COLOR.unresolved;
		return [
			"\t\t<marker>",
			`\t\t\t<name>${xmlText(markerLabel(marker))}</name>`,
			`\t\t\t<comment>${xmlText(markerNoteText(marker))}</comment>`,
			`\t\t\t<in>${frames.in}</in>`,
			`\t\t\t<out>${frames.out > frames.in ? frames.out : -1}</out>`,
			"\t\t\t<color>",
			"\t\t\t\t<alpha>0</alpha>",
			`\t\t\t\t<red>${colour.red}</red>`,
			`\t\t\t\t<green>${colour.green}</green>`,
			`\t\t\t\t<blue>${colour.blue}</blue>`,
			"\t\t\t</color>",
			"\t\t</marker>",
		];
	});

	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		"<!DOCTYPE xmeml>",
		'<xmeml version="5">',
		'\t<sequence id="sequence-1">',
		`\t\t<name>${xmlText(input.title)}</name>`,
		`\t\t<duration>${length}</duration>`,
		...rate("\t\t", clock.nominal),
		...timecode("\t\t", null),
		"\t\t<in>-1</in>",
		"\t\t<out>-1</out>",
		"\t\t<media>",
		"\t\t\t<video>",
		"\t\t\t\t<format>",
		...sample("\t\t\t\t\t"),
		"\t\t\t\t</format>",
		"\t\t\t\t<track>",
		'\t\t\t\t\t<clipitem id="clipitem-1">',
		`\t\t\t\t\t\t<name>${xmlText(name)}</name>`,
		"\t\t\t\t\t\t<enabled>TRUE</enabled>",
		`\t\t\t\t\t\t<duration>${length}</duration>`,
		...rate("\t\t\t\t\t\t", clock.nominal),
		"\t\t\t\t\t\t<start>0</start>",
		`\t\t\t\t\t\t<end>${length}</end>`,
		"\t\t\t\t\t\t<in>0</in>",
		`\t\t\t\t\t\t<out>${length}</out>`,
		'\t\t\t\t\t\t<file id="file-1">',
		`\t\t\t\t\t\t\t<name>${xmlText(fileName)}</name>`,
		`\t\t\t\t\t\t\t<pathurl>file://localhost/${xmlText(encodeURIComponent(fileName))}</pathurl>`,
		...rate("\t\t\t\t\t\t\t", clock.nominal),
		`\t\t\t\t\t\t\t<duration>${length}</duration>`,
		...timecode("\t\t\t\t\t\t\t", reel),
		"\t\t\t\t\t\t\t<media>",
		"\t\t\t\t\t\t\t\t<video>",
		...sample("\t\t\t\t\t\t\t\t\t"),
		"\t\t\t\t\t\t\t\t</video>",
		"\t\t\t\t\t\t\t</media>",
		"\t\t\t\t\t\t</file>",
		"\t\t\t\t\t</clipitem>",
		"\t\t\t\t</track>",
		"\t\t\t</video>",
		"\t\t</media>",
		...markerLines,
		"\t</sequence>",
		"</xmeml>",
		"",
	].join("\n");
}

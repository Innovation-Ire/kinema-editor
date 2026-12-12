// Stringout exports checked against their formats: the OTIO JSON object
// model (schema names and the fields each serialized schema carries, per the
// OpenTimelineIO serialized-schema reference), CMX3600 event lines and
// timecode arithmetic, and RFC 4180 CSV.
import { describe, expect, it } from "vitest";
import { timecodeToFrames } from "#shared/timecode.ts";
import {
	CSV_COLUMNS,
	dominantRate,
	type ExportClip,
	type ExportTimeline,
	recordStart,
	reelName,
	stringoutCsvRows,
	stringoutTimeline,
	toFrames,
} from "../api/selects-export.ts";
import { toCsv } from "../timeline/csv.ts";
import { toEdl } from "../timeline/edl.ts";
import { toOtio } from "../timeline/otio.ts";

// The stringout through the neutral timeline and each writer, as the route does.
const otio = (t: ExportTimeline) => toOtio(stringoutTimeline(t));
const edl = (t: ExportTimeline) => toEdl(stringoutTimeline(t), { locators: false });
const csv = (t: ExportTimeline) => toCsv(CSV_COLUMNS, stringoutCsvRows(t));

const clip = (over: Partial<ExportClip> = {}): ExportClip => ({
	selectId: "s_1",
	videoId: "v_1",
	videoTitle: "A001_C014",
	filename: "A001_C014.mov",
	frameRate: 24,
	videoDurationSeconds: 60,
	start: 12.5,
	end: 18.25,
	name: "Hero line",
	note: "Best read",
	itemNote: null,
	tags: ["hero"],
	color: "green",
	...over,
});

const timeline = (clips: ExportClip[], over: Partial<ExportTimeline> = {}): ExportTimeline => ({
	stringoutId: "so_1",
	name: "Pulls",
	rate: 24,
	startFrame: 86_400,
	dropFrame: false,
	clips,
	hiddenItemCount: 0,
	missingItemCount: 0,
	...over,
});

/** Fields each serialized OTIO schema carries (OpenTimelineIO serialized-schema reference). */
const OTIO_FIELDS: Record<string, string[]> = {
	"Timeline.1": ["name", "metadata", "global_start_time", "tracks"],
	"Stack.1": ["name", "metadata", "source_range", "effects", "markers", "enabled", "children"],
	"Track.1": ["name", "metadata", "source_range", "effects", "markers", "enabled", "kind", "children"],
	"Clip.2": [
		"name",
		"metadata",
		"source_range",
		"effects",
		"markers",
		"enabled",
		"media_references",
		"active_media_reference_key",
	],
	"ExternalReference.1": ["name", "metadata", "available_range", "available_image_bounds", "target_url"],
	"MissingReference.1": ["name", "metadata", "available_range", "available_image_bounds"],
	"Marker.2": ["name", "metadata", "marked_range", "color", "comment"],
	"TimeRange.1": ["start_time", "duration"],
	"RationalTime.1": ["rate", "value"],
};

/** Walks the document: every OTIO object is a known schema with its fields; returns the schemas seen. */
function checkOtio(value: unknown, seen = new Set<string>()): Set<string> {
	if (Array.isArray(value)) {
		for (const item of value) checkOtio(item, seen);
	} else if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const schema = record.OTIO_SCHEMA;
		if (typeof schema === "string") {
			const fields = OTIO_FIELDS[schema];
			expect(fields, `unknown schema ${schema}`).toBeDefined();
			for (const field of fields ?? []) expect(record, `${schema}.${field}`).toHaveProperty(field);
			if (schema === "RationalTime.1") {
				expect(typeof record.rate).toBe("number");
				expect(Number.isInteger(record.value), "frame-aligned value").toBe(true);
			}
			seen.add(schema);
		}
		for (const [key, child] of Object.entries(record)) if (key !== "metadata") checkOtio(child, seen);
	}
	return seen;
}

describe("frames and timecode", () => {
	it("reads the record start as non-drop frames at the nominal rate", () => {
		expect(recordStart("01:00:00:00", 24)).toEqual({ startFrame: 86_400, dropFrame: false });
		expect(recordStart("00:00:01:12", 24)).toEqual({ startFrame: 36, dropFrame: false });
		expect(recordStart("00:00:01:24", 24)).toBeNull();
		expect(recordStart("00:00:01.500", 24)).toEqual({ startFrame: 36, dropFrame: false });
		expect(recordStart("00:01:00:00", 23.976)).toEqual({ startFrame: 1440, dropFrame: false });
		// Three parts are mm:ss:ff, as everywhere else.
		expect(recordStart("01:00:12", 24)).toEqual({ startFrame: 1452, dropFrame: false });
		expect(recordStart("nope", 24)).toBeNull();
	});

	it("counts drop frame when the record start is written with a semicolon at 29.97", () => {
		expect(recordStart("01:00:00;00", 29.97)).toEqual({ startFrame: 107_892, dropFrame: true });
		expect(recordStart("00:01:00;00", 29.97)).toBeNull(); // dropped label
		expect(recordStart("01:00:00;00", 24)).toEqual({ startFrame: 86_400, dropFrame: false });
	});

	it("snaps seconds to the nearest frame", () => {
		expect(toFrames(12.5, 24)).toBe(300);
		expect(toFrames(1 / 3, 24)).toBe(8);
		expect(toFrames(10, 23.976)).toBe(240);
	});

	it("picks the most common known frame rate, else the fallback", () => {
		expect(dominantRate([25, 24, 25, null], 24)).toBe(25);
		expect(dominantRate([null, null], 24)).toBe(24);
		expect(dominantRate([], 30)).toBe(30);
	});
});

describe("OTIO", () => {
	it("is a Timeline.1 of Clip.2s with external references and source ranges", () => {
		const doc = otio(
			timeline([
				clip(),
				clip({
					selectId: "s_2",
					filename: "B.mxf",
					frameRate: 25,
					start: 1,
					end: 2,
					color: null,
					itemNote: "open",
				}),
				clip({ selectId: "s_3", frameRate: null, videoDurationSeconds: null, start: 0, end: 0.01 }),
			]),
		);
		expect(checkOtio(doc)).toEqual(
			new Set([
				"Timeline.1",
				"Stack.1",
				"Track.1",
				"Clip.2",
				"ExternalReference.1",
				"Marker.2",
				"TimeRange.1",
				"RationalTime.1",
			]),
		);
		expect(doc.global_start_time).toEqual({ OTIO_SCHEMA: "RationalTime.1", rate: 24, value: 86_400 });
		const tracks = doc.tracks as { children: { kind: string; children: Record<string, unknown>[] }[] };
		expect(tracks.children).toHaveLength(1);
		expect(tracks.children[0]?.kind).toBe("Video");
		const [first, second, third] = tracks.children[0]?.children ?? [];

		expect(first?.active_media_reference_key).toBe("DEFAULT_MEDIA");
		expect(first?.source_range).toEqual({
			OTIO_SCHEMA: "TimeRange.1",
			start_time: { OTIO_SCHEMA: "RationalTime.1", rate: 24, value: 300 },
			duration: { OTIO_SCHEMA: "RationalTime.1", rate: 24, value: 138 },
		});
		const ref = (first?.media_references as Record<string, Record<string, unknown>>).DEFAULT_MEDIA;
		expect(ref).toMatchObject({ OTIO_SCHEMA: "ExternalReference.1", target_url: "A001_C014.mov" });
		expect((ref?.available_range as { duration: { value: number } }).duration.value).toBe(1440);
		const marker = (first?.markers as Record<string, unknown>[])[0];
		expect(marker).toMatchObject({
			OTIO_SCHEMA: "Marker.2",
			name: "Hero line",
			color: "GREEN",
			comment: "Best read",
		});
		expect(marker?.marked_range).toEqual(first?.source_range);

		// Each clip keeps its own video's rate.
		expect((second?.source_range as { start_time: unknown }).start_time).toEqual({
			OTIO_SCHEMA: "RationalTime.1",
			rate: 25,
			value: 25,
		});
		expect((second?.markers as { comment: string }[])[0]?.comment).toBe("Best read\nopen");
		// Unknown rate: the timeline's, flagged; at least one frame; no available_range.
		expect((third?.metadata as { kinema: { frameRateAssumed: boolean } }).kinema.frameRateAssumed).toBe(true);
		expect((third?.source_range as { duration: { value: number; rate: number } }).duration).toMatchObject({
			value: 1,
			rate: 24,
		});
		const thirdRef = (third?.media_references as Record<string, Record<string, unknown>>).DEFAULT_MEDIA;
		expect(thirdRef?.available_range).toBeNull();
		expect(JSON.parse(JSON.stringify(doc))).toEqual(doc);
	});

	it("writes the library's keys, in its order, and a MissingReference without a file", () => {
		const doc = otio(timeline([clip({ filename: null })]));
		const track = (doc.tracks as { children: Record<string, unknown>[] }).children[0];
		const first = (track?.children as Record<string, unknown>[])[0] ?? {};
		expect(Object.keys(doc)).toEqual(["OTIO_SCHEMA", "metadata", "name", "global_start_time", "tracks"]);
		expect(Object.keys(first)).toEqual([
			"OTIO_SCHEMA",
			"metadata",
			"name",
			"source_range",
			"effects",
			"markers",
			"enabled",
			"color",
			"media_references",
			"active_media_reference_key",
		]);
		expect(first.color).toBeNull();
		expect((first.media_references as Record<string, unknown>).DEFAULT_MEDIA).toEqual({
			OTIO_SCHEMA: "MissingReference.1",
			metadata: {},
			name: "A001_C014",
			available_range: {
				OTIO_SCHEMA: "TimeRange.1",
				duration: { OTIO_SCHEMA: "RationalTime.1", rate: 24, value: 1440 },
				start_time: { OTIO_SCHEMA: "RationalTime.1", rate: 24, value: 0 },
			},
			available_image_bounds: null,
		});
	});
});

describe("CMX3600 EDL", () => {
	const NDF24 = { timecodeRate: 24, dropFrame: false };
	const EVENT =
		/^(\d{3}) {2}(\S+) +(AA\/V) +C +(\d{2}:\d{2}:\d{2}:\d{2}) (\d{2}:\d{2}:\d{2}:\d{2}) (\d{2}:\d{2}:\d{2}:\d{2}) (\d{2}:\d{2}:\d{2}:\d{2})$/;

	it("writes a title, FCM and back-to-back cut events with reels from file names", () => {
		const text = edl(
			timeline([
				clip(),
				clip({
					filename: "A002 C003 (take 2).mov",
					start: 41,
					end: 45.5,
					note: "multi\nline",
					itemNote: "open",
				}),
				clip({ filename: "very_long_camera_file_name_from_a_red_camera_A001.R3D", start: 0, end: 1 }),
			]),
		);
		expect(text.includes("\r\n")).toBe(true);
		const lines = text.split("\r\n");
		expect(lines[0]).toBe("TITLE: Pulls");
		expect(lines[1]).toBe("FCM: NON-DROP FRAME");
		const events = lines.filter((l) => /^\d{3} /.test(l)).map((l) => EVENT.exec(l));
		expect(events.every(Boolean)).toBe(true);
		expect(events.map((e) => e?.[1])).toEqual(["001", "002", "003"]);
		expect(events.map((e) => e?.[2])).toEqual([
			"A001_C014",
			"A002_C003__take_2_",
			"very_long_camera_file_name_from_",
		]);
		expect(events[0]?.slice(4)).toEqual(["00:00:12:12", "00:00:18:06", "01:00:00:00", "01:00:05:18"]);
		// Record continues where the last event ended; source and record durations match.
		for (let i = 1; i < events.length; i++) expect(events[i]?.[6]).toBe(events[i - 1]?.[7]);
		for (const e of events) {
			const len = (a?: string, b?: string) =>
				(timecodeToFrames(b ?? "", NDF24) ?? 0) - (timecodeToFrames(a ?? "", NDF24) ?? 0);
			expect(len(e?.[4], e?.[5])).toBe(len(e?.[6], e?.[7]));
		}
		expect(lines).toContain("* FROM CLIP NAME: A002 C003 (take 2).mov");
		expect(lines).toContain("* SOURCE FILE: A002 C003 (take 2).mov");
		expect(lines).toContain("* COMMENT: Hero line | multi line | open");
		// The select rides in COMMENT, not as a locator too.
		expect(lines.some((line) => line.startsWith("* LOC:"))).toBe(false);
	});

	it("folds text to ASCII and names a video without a file by its title", () => {
		const text = edl(
			timeline([clip({ filename: null, videoTitle: "Café take", name: "Zoë’s line" })], { name: "Rücklauf" }),
		);
		const lines = text.split("\r\n");
		expect(lines[0]).toBe("TITLE: Rucklauf");
		expect(lines).toContain("* FROM CLIP NAME: Cafe take");
		expect(lines.some((line) => line.startsWith("* SOURCE FILE:"))).toBe(false);
		expect(lines).toContain("* COMMENT: Zoe's line | Best read");
	});

	it("uses the timeline rate for every timecode", () => {
		const text = edl(
			timeline([clip({ frameRate: 25, start: 1, end: 2 })], { rate: 30, startFrame: 108_000 }),
		);
		expect(text).toContain("00:00:01:00 00:00:02:00 01:00:00:00 01:00:01:00");
	});

	it("writes drop-frame timecode when the record start is drop frame", () => {
		const start = recordStart("01:00:00;00", 29.97);
		const text = edl(timeline([clip({ frameRate: 29.97, start: 60, end: 61 })], { rate: 29.97, ...start }));
		const lines = text.split("\r\n");
		expect(lines[1]).toBe("FCM: DROP FRAME");
		// Source frames 1798 to 1828: labels 00:01:00;00 and ;01 don't exist, so 30 frames end at 00:01:01;00.
		expect(lines[3]).toMatch(/ 00:00:59;28 00:01:01;00 01:00:00;00 01:00:01;00$/);
	});

	it("names reels from the stem", () => {
		expect(reelName("dir/A001_C014.mov")).toBe("A001_C014");
		expect(reelName(".hidden")).toBe("_hidden");
		expect(reelName("")).toBe("AX");
	});
});

describe("CSV", () => {
	it("is RFC 4180 with a header, quoting and formula guarding", () => {
		const text = csv(
			timeline([
				clip({ name: 'Say "hi", then go', note: "=HYPERLINK(1)", tags: ["a", "b"], itemNote: "two\nlines" }),
			]),
		);
		expect(text.endsWith("\r\n")).toBe(true);
		const [header, row] = text.split("\r\n");
		// Every field quoted, like every other Kinema CSV (apps/worker/timeline/csv.ts).
		expect(header).toBe(CSV_COLUMNS.map((c) => `"${c}"`).join(","));
		expect(row).toContain('"Say ""hi"", then go"');
		expect(row).toContain(`"'=HYPERLINK(1)"`);
		expect(row).toContain('"a;b"');
		expect(row).toContain(
			'"12.5","18.25","5.75","24","00:00:12:12","00:00:18:06","01:00:00:00","01:00:05:18"',
		);
		expect(text).toContain('"two\nlines"');
	});
});

// Timeline interchange (apps/worker/timeline/*): review notes exported as NLE
// markers, edit timelines imported and matched to raw camera clips.
//
// Fixtures are embedded (workerd has no fs). Where marked "official", they
// were generated or read back with OpenTimelineIO 0.18.1 + otio-cmx3600-adapter
// / otio-fcp-adapter / otio-fcpx-xml-adapter; "sample" fixtures are copied from
// the OpenTimelineIO and otio-cmx3600-adapter repositories' tests/sample_data.

import { describe, expect, it } from "vitest";
import { type CameraMetadata, normalizeCamera } from "#shared/camera.ts";
import { csvField, toCsv } from "#worker/timeline/csv.ts";
import { type EdlOptions, edlMarkerText, parseEdl, toEdl } from "#worker/timeline/edl.ts";
import { toFcpxml } from "#worker/timeline/fcpxml.ts";
import { parseTimeline, writeTimeline } from "#worker/timeline/interchange.ts";
import { matchClips, type RawCandidate } from "#worker/timeline/match.ts";
import {
	NOTES_CSV_HEADER,
	type NotesTimelineOptions,
	notesCsvRows,
	notesTimeline,
} from "#worker/timeline/notes.ts";
import { parseOtio, toOtio } from "#worker/timeline/otio.ts";
import {
	MAX_TIMELINE_ITEMS,
	type ParsedClip,
	type TimelineExportInput,
	type TimelineMarker,
	TimelineParseError,
} from "#worker/timeline/types.ts";
import { toXmeml } from "#worker/timeline/xmeml.ts";

// Review notes through the neutral timeline (notes.ts) and each writer.
const notesOtio = (input: TimelineExportInput, markers: TimelineMarker[]) =>
	toOtio(notesTimeline(input, markers));
const notesEdl = (
	input: TimelineExportInput,
	markers: TimelineMarker[],
	options: EdlOptions & NotesTimelineOptions = {},
) => toEdl(notesTimeline(input, markers, options), options);
const notesCsv = (input: TimelineExportInput, markers: TimelineMarker[]) =>
	toCsv(NOTES_CSV_HEADER, notesCsvRows(input, markers));

// ---------------------------------------------------------------------------
// Inputs

const NTSC_24 = 24000 / 1001;
const NTSC_30 = 30000 / 1001;

/** Sony FX3, XAVC S-I 23.976p, 24 fps non-drop timecode starting 00:03:41:12, 2400 frames. */
const fx3: TimelineExportInput = {
	title: `Launch & <Review> "v3" it's`,
	videoId: "vid_1",
	filename: "C0013.MP4",
	frameRate: 23.976023976,
	durationSeconds: 100.1,
	camera: normalizeCamera({
		source: "sony_xml",
		clipName: "C0013",
		reel: "C0013",
		startTimecode: "00:03:41:12",
		timecodeRate: 24,
		dropFrame: false,
		frameRate: NTSC_24,
		durationFrames: 2400,
		width: 3840,
		height: 2160,
	}),
};

const marker = (overrides: Partial<TimelineMarker> & Pick<TimelineMarker, "id">): TimelineMarker => ({
	name: "Note",
	note: "Note",
	author: "Jane Doe",
	resolved: false,
	startSeconds: 0,
	durationSeconds: 0,
	url: null,
	replies: [],
	...overrides,
});

const fx3Markers: TimelineMarker[] = [
	marker({
		id: "c_1",
		name: "Fix the colour",
		note: "Fix the colour here\nit's too green & <warm>",
		url: "https://kinema.test/v/vid_1?c=c_1",
		replies: [{ author: "Bob", text: "On it" }],
	}),
	// 10.01 s = exactly 240 frames at 24000/1001; 2.5 s ends inside frame 299, so the range covers 60 frames.
	marker({
		id: "c_2",
		name: "Logo flash",
		note: "Logo flash",
		author: "Bob",
		resolved: true,
		startSeconds: 10.01,
		durationSeconds: 2.5,
	}),
	// 99.5 s -> frame 2385 (99.5 * 23.976 = 2385.6).
	marker({ id: "c_3", name: "End", note: "=cmd|' /C calc'!A0", author: "Zoë", startSeconds: 99.5 }),
];

/** 29.97 drop-frame, starting just before the hour so markers cross dropped labels. */
const dropFrame: TimelineExportInput = {
	title: "DF test",
	videoId: "vid_2",
	filename: "A001.mov",
	frameRate: 29.97,
	durationSeconds: 700,
	camera: normalizeCamera({
		clipName: "A001",
		startTimecode: "00:59:59;28",
		timecodeRate: 30,
		dropFrame: true,
		frameRate: NTSC_30,
	}),
};
const dropFrameMarkers: TimelineMarker[] = [
	// 60.06 s = 1800 frames: 00:59:59;28 + 1800 frames = 01:00:59;28 (minute 1:01 drops ;00 and ;01).
	marker({ id: "d_1", name: "one minute", startSeconds: 60.06 }),
	// 600.6 s = 18000 frames -> 01:10:00;16.
	marker({ id: "d_2", name: "ten minutes", resolved: true, startSeconds: 600.6, durationSeconds: 1 }),
];

/** No camera metadata: 25 fps, starts at 00:00:00:00. */
const plain: TimelineExportInput = {
	title: "Plain",
	videoId: "vid_3",
	filename: null,
	frameRate: 25,
	durationSeconds: null,
	camera: null,
};

// ---------------------------------------------------------------------------
// Fixtures

/**
 * Official: written by opentimelineio 0.18.1 (`otio.adapters.write_to_string(tl, "otio_json", indent=-1)`).
 * V1: Clip.2 C0013 (ExternalReference file:///Volumes/x/C0013.MP4, available from 00:03:41:12,
 * metadata.cmx_3600.reel), a Gap, Clip.2 C0014 with a RED Marker.2; V2: a Gap then a nested
 * Stack holding C0020; A1: a copy of C0013 (audio duplicate). global_start_time 01:00:00:00.
 */
const OFFICIAL_OTIO = `{"OTIO_SCHEMA":"Timeline.1","metadata":{},"name":"Launch Cut","global_start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":86400.0},"tracks":{"OTIO_SCHEMA":"Stack.1","metadata":{},"name":"tracks","source_range":null,"effects":[],"markers":[],"enabled":true,"color":null,"children":[{"OTIO_SCHEMA":"Track.1","metadata":{},"name":"V1","source_range":null,"effects":[],"markers":[],"enabled":true,"color":null,"children":[{"OTIO_SCHEMA":"Clip.2","metadata":{"cmx_3600":{"reel":"C0013"}},"name":"C0013","source_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":96.0},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":5364.0}},"effects":[],"markers":[],"enabled":true,"color":null,"media_references":{"DEFAULT_MEDIA":{"OTIO_SCHEMA":"ExternalReference.1","metadata":{},"name":"","available_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":2000.0},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":5316.0}},"available_image_bounds":null,"target_url":"file:///Volumes/x/C0013.MP4"}},"active_media_reference_key":"DEFAULT_MEDIA"},{"OTIO_SCHEMA":"Gap.1","metadata":{},"name":"","source_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":24.0},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":0.0}},"effects":[],"markers":[],"enabled":true,"color":null},{"OTIO_SCHEMA":"Clip.2","metadata":{},"name":"C0014","source_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":72.0},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":7224.0}},"effects":[],"markers":[{"OTIO_SCHEMA":"Marker.2","metadata":{},"name":"note","color":"RED","marked_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":0.0},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":7234.0}},"comment":""}],"enabled":true,"color":null,"media_references":{"DEFAULT_MEDIA":{"OTIO_SCHEMA":"ExternalReference.1","metadata":{},"name":"","available_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":1000.0},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":7200.0}},"available_image_bounds":null,"target_url":"file:///Volumes/x/C0014.MP4"}},"active_media_reference_key":"DEFAULT_MEDIA"}],"kind":"Video"},{"OTIO_SCHEMA":"Track.1","metadata":{},"name":"V2","source_range":null,"effects":[],"markers":[],"enabled":true,"color":null,"children":[{"OTIO_SCHEMA":"Gap.1","metadata":{},"name":"","source_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":48.0},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":0.0}},"effects":[],"markers":[],"enabled":true,"color":null},{"OTIO_SCHEMA":"Stack.1","metadata":{},"name":"compound","source_range":null,"effects":[],"markers":[],"enabled":true,"color":null,"children":[{"OTIO_SCHEMA":"Track.1","metadata":{},"name":"inner","source_range":null,"effects":[],"markers":[],"enabled":true,"color":null,"children":[{"OTIO_SCHEMA":"Clip.2","metadata":{},"name":"C0020","source_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":24.0},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":89304.0}},"effects":[],"markers":[],"enabled":true,"color":null,"media_references":{"DEFAULT_MEDIA":{"OTIO_SCHEMA":"ExternalReference.1","metadata":{},"name":"","available_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":500.0},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":89280.0}},"available_image_bounds":null,"target_url":"file:///Volumes/x/C0020.MP4"}},"active_media_reference_key":"DEFAULT_MEDIA"}],"kind":"Video"}]}],"kind":"Video"},{"OTIO_SCHEMA":"Track.1","metadata":{},"name":"A1","source_range":null,"effects":[],"markers":[],"enabled":true,"color":null,"children":[{"OTIO_SCHEMA":"Clip.2","metadata":{"cmx_3600":{"reel":"C0013"}},"name":"C0013","source_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":96.0},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":5364.0}},"effects":[],"markers":[],"enabled":true,"color":null,"media_references":{"DEFAULT_MEDIA":{"OTIO_SCHEMA":"ExternalReference.1","metadata":{},"name":"","available_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":2000.0},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":23.976023976023978,"value":5316.0}},"available_image_bounds":null,"target_url":"file:///Volumes/x/C0013.MP4"}},"active_media_reference_key":"DEFAULT_MEDIA"}],"kind":"Audio"}]}}`;

/** Official: the V1 track above written by otio-cmx3600-adapter (`write_to_string(tl, "cmx_3600", rate=24000/1001)`). */
const OFFICIAL_EDL = `TITLE: Launch Cut

001  C0013    V     C        00:03:43:12 00:03:47:12 00:00:00:00 00:00:04:00
* FROM CLIP NAME:  C0013
* FROM CLIP: file:///Volumes/x/C0013.MP4
002  C0014MP4 V     C        00:05:01:00 00:05:04:00 00:00:05:00 00:00:08:00
* FROM CLIP NAME:  C0014
* FROM CLIP: file:///Volumes/x/C0014.MP4
* OTIO TRUNCATED REEL NAME FROM: C0014.MP4
* LOC: 00:05:01:10 RED     NOTE
`;

/** Official: Kinema's own CMX3600 output after a read + write through otio-cmx3600-adapter (it upper-cases locators). */
const ADAPTER_ROUNDTRIP_EDL = `TITLE: Launch & <Review> "v3" it's

001  C0013    V     C        00:03:41:12 00:05:21:12 00:03:41:12 00:05:21:12
* FROM CLIP NAME:  C0013
* LOC: 00:03:41:12 RED     FIX THE COLOUR (JANE DOE) [KINEMA:C_1]
* LOC: 00:03:51:12 GREEN   LOGO FLASH (BOB) [KINEMA:C_2]
* LOC: 00:05:20:21 RED     END (ZOE) [KINEMA:C_3]
* SOURCE FILE: C0013.MP4
`;

/** Sample: OpenTimelineIO tests/sample_data/simple_cut.otio (Clip.1 + media_reference), compacted. */
const SIMPLE_CUT_OTIO = `{"OTIO_SCHEMA":"Timeline.1","metadata":{},"name":"Figure 1 - Simple Cut List","tracks":{"OTIO_SCHEMA":"Stack.1","children":[{"OTIO_SCHEMA":"Track.1","children":[{"OTIO_SCHEMA":"Clip.1","effects":[],"markers":[],"enabled":true,"media_reference":{"OTIO_SCHEMA":"ExternalReference.1","available_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":24,"value":8},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":24,"value":0}},"metadata":{},"target_url":"file:///folder/titles.mov","name":"Media-001"},"metadata":{},"name":"Clip-001","source_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":24,"value":3},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":24,"value":3}}},{"OTIO_SCHEMA":"Clip.1","effects":[],"markers":[],"enabled":true,"media_reference":{"OTIO_SCHEMA":"ExternalReference.1","available_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":24,"value":8},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":24,"value":0}},"metadata":{},"target_url":"file:///folder/wind-up.mov","name":"Media-002"},"metadata":{},"name":"Clip-002","source_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":24,"value":6},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":24,"value":2}}},{"OTIO_SCHEMA":"Clip.1","effects":[],"markers":[],"enabled":true,"media_reference":{"OTIO_SCHEMA":"ExternalReference.1","available_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":24,"value":8},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":24,"value":0}},"metadata":{},"target_url":"file:///folder/punchline.mov","name":"Media-003"},"metadata":{},"name":"Clip-003","source_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":24,"value":4},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":24,"value":0}}},{"OTIO_SCHEMA":"Clip.1","effects":[],"markers":[],"enabled":true,"media_reference":{"OTIO_SCHEMA":"ExternalReference.1","available_range":{"OTIO_SCHEMA":"TimeRange.1","duration":{"OTIO_SCHEMA":"RationalTime.1","rate":24,"value":6},"start_time":{"OTIO_SCHEMA":"RationalTime.1","rate":24,"value":100}},"metadata":{},"target_url":"file:///folder/credits.mov","name":"Media-004"},"metadata":{},"name":"Clip-004","source_range":null}],"effects":[],"kind":"Video","markers":[],"enabled":true,"metadata":{},"name":"Track-001","source_range":null}],"effects":[],"markers":[],"enabled":true,"metadata":{},"name":"tracks","source_range":null}}`;

/** Sample: otio-cmx3600-adapter tests/sample_data/dissolve_test.edl. */
const DISSOLVE_EDL = `TITLE:   dissolve test
FCM: NON-DROP FRAME
001  TST V     C        01:00:04:05 01:00:04:14 01:00:00:00 01:00:00:09 
* FROM CLIP NAME:  clip_A
002  TST V     C        01:00:04:14 01:00:04:14 01:00:00:09 01:00:00:09 
002  TST V     D    010 01:00:08:08 01:00:08:18 01:00:00:09 01:00:00:19 
* BLEND, DISSOLVE 
* FROM CLIP NAME:  clip_A
* TO CLIP NAME:  clip_B
003  TST V     C        01:00:08:18 01:00:08:19 01:00:00:19 01:00:00:20 
* FROM CLIP NAME:  clip_B
`;

/** Sample: otio-cmx3600-adapter tests/sample_data/dissolve_test_4.edl (CRLF; the tail line carries the incoming reel). */
const DISSOLVE_4_EDL = [
	"TITLE:   TRANSITION_TEST_2",
	"FCM: NON-DROP FRAME",
	"001  ABC0000. V     C        01:00:06:18 01:00:08:00 01:04:11:17 01:04:12:23",
	"002  ABC0010. V     C        01:00:06:15 01:00:08:18 01:04:12:23 01:04:15:02",
	"003  ABC0020. V     C        01:00:08:18 01:00:08:18 01:04:15:02 01:04:15:02",
	"003  ABC0020. V     D    035 01:00:06:22 01:00:10:07 01:04:15:02 01:04:18:11",
	"* BLEND, DISSOLVE",
	"004  ABC0030. V     C        01:00:10:07 01:00:10:07 01:04:18:11 01:04:18:11",
	"004  ABC0030. V     D    064 01:00:06:10 01:00:09:22 01:04:18:11 01:04:21:23",
	"* BLEND, DISSOLVE",
	"005  ABC0040. V     C        01:00:08:14 01:00:12:14 01:04:21:23 01:04:25:23",
	"060  ABC0050. V     C        01:00:12:06 01:00:17:21 01:04:25:23 01:04:31:14",
	"",
].join("\r\n");

/** Sample: otio-cmx3600-adapter tests/sample_data/screening_example.edl (first events: SOURCE FILE + LOC). */
const SCREENING_EDL = `TITLE:   Example_Screening.01 
FCM: NON-DROP FRAME

001  ZZ100_50 V     C        01:00:04:05 01:00:05:12 00:59:53:11 00:59:54:18 

* FROM CLIP NAME:  ZZ100_501 (LAY3) 

* SOURCE FILE: ZZ100_501.LAY3.01
002  ZZ100_50 V     C        01:00:06:13 01:00:08:15 00:59:54:18 00:59:56:20 
* FROM CLIP NAME:  ZZ100_502A (LAY3) 
* SOURCE FILE: ZZ100_502A.LAY3.02
004  ZZ100_50 V     C        01:00:10:01 01:00:14:20 00:59:58:00 01:00:02:19 
* FROM CLIP NAME:  ZZ100_504C (LAY1) 
* LOC: 01:00:01:14 RED     ANIM FIX NEEDED
* LOC: 01:00:02:14 PINK     ANIM FIX NEEDED
* SOURCE FILE: ZZ100_504C.LAY1.02
`;

/** Samples: otio-cmx3600-adapter avid_example.edl, premiere_example.edl (AX reel) and multi_audio.edl. */
const AVID_EDL = String.raw`TITLE:   Avid_Example.01
001  ZZ100_50 V     C        01:00:04:05 01:00:05:12 00:59:53:11 00:59:54:18
* FROM CLIP NAME:  take_1
* FROM CLIP: S:\path\to\ZZ100_501.take_1.0001.exr
`;
const PREMIERE_EDL = `TITLE:   Premiere_Example.01
001  AX V     C        01:00:04:05 01:00:05:12 00:59:53:11 00:59:54:18
* FROM CLIP NAME:  ZZ100_501.take_1.0001.exr
`;
const MULTI_AUDIO_EDL =
	"TITLE: MultiAudio\r\nFCM: NON-DROP FRAME\r\n\r\n001  AX       AA    C        00:00:00:00 00:56:55:22 00:00:00:00 00:56:55:22\r\n* FROM CLIP NAME: AX\r\nAUD  3    \r\n";

/** Sample: DaVinci Resolve "Timeline Markers to EDL" output (github.com/shellshape/chapterize README). */
const RESOLVE_MARKERS_EDL = `TITLE: Timeline 1
FCM: NON-DROP FRAME

001  001      V     C        00:00:00:00 00:00:00:01 00:00:00:00 00:00:00:01  
 |C:ResolveColorBlue |M:Intro |D:1

002  001      V     C        00:02:10:15 00:02:10:16 00:02:10:15 00:02:10:16  
 |C:ResolveColorBlue |M:Stuff |D:1
`;

// ---------------------------------------------------------------------------
// Writers

type Obj = Record<string, unknown>;
const at = (value: unknown, ...path: (string | number)[]): unknown =>
	path.reduce<unknown>((node, key) => (node as Obj)?.[key as string], value);

describe("toOtio", () => {
	it("writes Timeline.1 > Stack.1 > Track.1 > Clip.2 starting at the file's start timecode", () => {
		const otio = notesOtio(fx3, fx3Markers);
		expect(otio.OTIO_SCHEMA).toBe("Timeline.1");
		expect(otio.name).toBe(fx3.title);
		// 00:03:41:12 at 24 fps NDF = 221 * 24 + 12 = 5316 frames, at rate 24000/1001 (what from_timecode gives).
		expect(otio.global_start_time).toEqual({ OTIO_SCHEMA: "RationalTime.1", rate: NTSC_24, value: 5316 });
		const track = at(otio, "tracks", "children", 0) as Obj;
		expect(at(otio, "tracks", "OTIO_SCHEMA")).toBe("Stack.1");
		expect(at(otio, "tracks", "markers")).toEqual([]);
		expect(track).toMatchObject({ OTIO_SCHEMA: "Track.1", kind: "Video", name: "V1" });
		const clip = at(track, "children", 0) as Obj;
		expect(clip).toMatchObject({
			OTIO_SCHEMA: "Clip.2",
			name: "C0013",
			active_media_reference_key: "DEFAULT_MEDIA",
			metadata: { cmx_3600: { reel: "C0013" }, kinema: { videoId: "vid_1" } },
		});
		const range = {
			OTIO_SCHEMA: "TimeRange.1",
			duration: { OTIO_SCHEMA: "RationalTime.1", rate: NTSC_24, value: 2400 },
			start_time: { OTIO_SCHEMA: "RationalTime.1", rate: NTSC_24, value: 5316 },
		};
		expect(clip.source_range).toEqual(range);
		expect(at(clip, "media_references", "DEFAULT_MEDIA")).toEqual({
			OTIO_SCHEMA: "ExternalReference.1",
			metadata: {},
			name: "C0013.MP4",
			available_range: range,
			available_image_bounds: null,
			target_url: "C0013.MP4",
		});
	});

	it("puts Marker.2 on the clip in media time with colour and kinema metadata", () => {
		const markers = at(
			notesOtio(fx3, fx3Markers),
			"tracks",
			"children",
			0,
			"children",
			0,
			"markers",
		) as Obj[];
		expect(
			markers.map((m) => [
				m.name,
				m.color,
				at(m, "marked_range", "start_time", "value"),
				at(m, "marked_range", "duration", "value"),
			]),
		).toEqual([
			["Fix the colour", "RED", 5316, 0],
			["Logo flash", "GREEN", 5556, 60],
			["End", "RED", 7701, 0],
		]);
		expect(markers[0]).toMatchObject({
			OTIO_SCHEMA: "Marker.2",
			metadata: {
				kinema: {
					id: "c_1",
					author: "Jane Doe",
					resolved: false,
					note: "Fix the colour here\nit's too green & <warm>",
					url: "https://kinema.test/v/vid_1?c=c_1",
					replies: [{ author: "Bob", text: "On it" }],
				},
			},
		});
		expect(markers[0]?.comment).toBe(
			"Fix the colour here\nit's too green & <warm>\n\n— Jane Doe\n↳ Bob: On it\nhttps://kinema.test/v/vid_1?c=c_1\nkinema:c_1",
		);
		expect(at(markers[1], "metadata", "kinema", "resolved")).toBe(true);
	});

	it("counts drop-frame 29.97 media in real frames (OTIO reads 01:00:59;28 and 01:10:00;16)", () => {
		const otio = notesOtio(dropFrame, dropFrameMarkers);
		// 00:59:59;28 DF = (59 * 60 + 59) * 30 + 28 - 2 * (59 - 5) = 107890.
		expect(otio.global_start_time).toEqual({ OTIO_SCHEMA: "RationalTime.1", rate: NTSC_30, value: 107890 });
		const markers = at(otio, "tracks", "children", 0, "children", 0, "markers") as Obj[];
		expect(markers.map((m) => at(m, "marked_range", "start_time", "value"))).toEqual([
			107890 + 1800,
			107890 + 18000,
		]);
		expect(at(otio, "metadata", "kinema")).toMatchObject({
			timecodeRate: 30,
			dropFrame: true,
			startTimecode: "00:59:59;28",
		});
	});

	it("starts at zero without camera metadata and covers every marker", () => {
		const otio = notesOtio(plain, [marker({ id: "p", startSeconds: 4, durationSeconds: 1 })]);
		const clip = at(otio, "tracks", "children", 0, "children", 0) as Obj;
		expect(at(clip, "source_range", "start_time", "value")).toBe(0);
		expect(at(clip, "source_range", "duration", "value")).toBe(125); // the range covers frames 100-124
		expect(at(clip, "media_references", "DEFAULT_MEDIA", "OTIO_SCHEMA")).toBe("MissingReference.1");
		expect(clip.name).toBe("Plain");
	});
});

describe("toEdl", () => {
	it("writes one cut event and Avid locators in source timecode (record == source)", () => {
		expect(notesEdl(fx3, fx3Markers)).toBe(
			[
				`TITLE: Launch & <Review> "v3" it's`,
				"FCM: NON-DROP FRAME",
				"",
				"001  C0013    V     C        00:03:41:12 00:05:21:12 00:03:41:12 00:05:21:12",
				"* FROM CLIP NAME: C0013",
				"* SOURCE FILE: C0013.MP4",
				"* LOC: 00:03:41:12 RED     Fix the colour (Jane Doe) [kinema:c_1]",
				"* LOC: 00:03:51:12 GREEN   Logo flash (Bob) [kinema:c_2]",
				"* LOC: 00:05:20:21 RED     End (Zoe) [kinema:c_3]",
				"",
			].join("\r\n"),
		);
	});

	it("writes drop-frame timecode with FCM: DROP FRAME", () => {
		const lines = notesEdl(dropFrame, dropFrameMarkers).split("\r\n");
		expect(lines[1]).toBe("FCM: DROP FRAME");
		// 700 s at 30000/1001 = 20979 frames -> out 01:11:39;27.
		expect(lines[3]).toBe("001  A001     V     C        00:59:59;28 01:11:39;27 00:59:59;28 01:11:39;27");
		expect(lines.filter((line) => line.startsWith("* LOC:"))).toEqual([
			"* LOC: 01:00:59;28 RED     one minute (Jane Doe) [kinema:d_1]",
			"* LOC: 01:10:00;16 GREEN   ten minutes (Jane Doe) [kinema:d_2]",
		]);
	});

	it("moves the record side with recordStartTimecode", () => {
		const lines = notesEdl(fx3, fx3Markers.slice(1, 2), { recordStartTimecode: "01:00:00:00" }).split("\r\n");
		expect(lines[3]).toBe("001  C0013    V     C        00:03:41:12 00:05:21:12 01:00:00:00 01:01:40:00");
		expect(lines[6]).toBe("* LOC: 01:00:10:00 GREEN   Logo flash (Bob) [kinema:c_2]");
		expect(() => notesEdl(fx3, [], { recordStartTimecode: "nope" })).toThrow(RangeError);
	});

	it("writes DaVinci Resolve's timeline-markers EDL form", () => {
		expect(notesEdl(fx3, fx3Markers, { style: "resolve_markers" })).toBe(
			[
				`TITLE: Launch & <Review> "v3" it's`,
				"FCM: NON-DROP FRAME",
				"",
				"001  001      V     C        00:03:41:12 00:03:41:13 00:03:41:12 00:03:41:13  ",
				" |C:ResolveColorRed |M:Fix the colour (Jane Doe) [kinema:c_1] |D:1",
				"",
				"002  001      V     C        00:03:51:12 00:03:51:13 00:03:51:12 00:03:51:13  ",
				" |C:ResolveColorGreen |M:Logo flash (Bob) [kinema:c_2] |D:60",
				"",
				"003  001      V     C        00:05:20:21 00:05:20:22 00:05:20:21 00:05:20:22  ",
				" |C:ResolveColorRed |M:End (Zoe) [kinema:c_3] |D:1",
				"",
			].join("\r\n"),
		);
	});

	it("keeps marker text to one ASCII line without the Resolve separator", () => {
		const timeline = notesTimeline(fx3, [
			marker({ id: "x/1", name: "Café | “quoted”\nsecond line", author: "Ana [ed]" }),
		]);
		const text = edlMarkerText(timeline.clips[0]?.markers[0] ?? { name: "", author: null, id: null });
		expect(text).toBe('Cafe  "quoted" (Ana ed) [kinema:x1]'.replace("  ", " "));
	});

	it("falls back to AX for reels longer than 8 characters", () => {
		const long = {
			...fx3,
			camera: normalizeCamera({
				...(fx3.camera as CameraMetadata),
				reel: "A001C0013_220101",
				clipName: "A001C0013_220101",
			}),
		};
		expect(notesEdl(long, []).split("\r\n")[3]?.slice(0, 13)).toBe("001  AX      ");
	});
});

describe("toFcpxml", () => {
	it("writes FCPXML 1.10 with frame-accurate rational times and to-do markers", () => {
		const xml = toFcpxml(fx3, fx3Markers);
		expect(xml).toContain('<fcpxml version="1.10">');
		expect(xml).toContain('<format id="r1" frameDuration="1001/24000s" width="3840" height="2160"/>');
		// 5316 frames * 1001/24000 s = 443443/2000 s; 2400 frames = 100.1 s.
		expect(xml).toContain(
			'<asset id="r2" name="C0013" start="443443/2000s" duration="1001/10s" hasVideo="1" format="r1" videoSources="1">',
		);
		expect(xml).toContain('<media-rep kind="original-media" src="file:///C0013.MP4"/>');
		expect(xml).toContain('<project name="Launch &amp; &lt;Review&gt; &quot;v3&quot; it&apos;s">');
		expect(xml).toContain('<sequence format="r1" duration="1001/10s" tcStart="443443/2000s" tcFormat="NDF">');
		expect(xml).toContain(
			'<asset-clip ref="r2" name="C0013" offset="443443/2000s" start="443443/2000s" duration="1001/10s" tcFormat="NDF">',
		);
		const markers = xml.split("\n").filter((line) => line.includes("<marker "));
		expect(markers.map((line) => line.trim())).toEqual([
			'<marker start="443443/2000s" duration="1001/24000s" value="Fix the colour" completed="0" note="Fix the colour here&#10;it&apos;s too green &amp; &lt;warm&gt;&#10;&#10;— Jane Doe&#10;↳ Bob: On it&#10;https://kinema.test/v/vid_1?c=c_1&#10;kinema:c_1"/>',
			// 5556 frames = 463463/2000 s; 60 frames = 1001/400 s.
			'<marker start="463463/2000s" duration="1001/400s" value="Logo flash" completed="1" note="Logo flash&#10;&#10;— Bob (resolved)&#10;kinema:c_2"/>',
			'<marker start="2569567/8000s" duration="1001/24000s" value="End" completed="0" note="=cmd|&apos; /C calc&apos;!A0&#10;&#10;— Zoë&#10;kinema:c_3"/>',
		]);
	});

	it("writes drop-frame timing as 1001/30000 frames with tcFormat DF", () => {
		const xml = toFcpxml(dropFrame, dropFrameMarkers);
		expect(xml).toContain('frameDuration="1001/30000s"');
		// 107890 * 1001/30000 = 10799789/3000 s.
		expect(xml).toContain('tcStart="10799789/3000s" tcFormat="DF"');
		expect(xml).toContain(
			'<marker start="10979969/3000s" duration="1001/30000s" value="one minute" completed="0"',
		);
	});

	it("uses whole seconds at integer rates", () => {
		const pal = {
			...plain,
			filename: "C0100.MP4",
			camera: normalizeCamera({ startTimecode: "10:00:00:00", timecodeRate: 25, frameRate: 25 }),
		};
		const xml = toFcpxml(pal, [marker({ id: "p", startSeconds: 10 })]);
		expect(xml).toContain('tcStart="36000s"');
		expect(xml).toContain('<marker start="36010s" duration="1/25s"');
	});
});

describe("toXmeml", () => {
	it("writes an FCP7 sequence starting at source timecode with sequence markers", () => {
		const xml = toXmeml(fx3, fx3Markers);
		expect(
			xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n<xmeml version="5">'),
		).toBe(true);
		expect(xml).toContain("<name>Launch &amp; &lt;Review&gt; &quot;v3&quot; it&apos;s</name>");
		expect(xml).toMatch(/<timebase>24<\/timebase>\s*<ntsc>TRUE<\/ntsc>/);
		expect(xml).toMatch(
			/<timecode>\s*<rate>\s*<timebase>24<\/timebase>\s*<ntsc>TRUE<\/ntsc>\s*<\/rate>\s*<string>00:03:41:12<\/string>\s*<frame>5316<\/frame>\s*<displayformat>NDF<\/displayformat>/,
		);
		expect(xml).toContain("<pathurl>file://localhost/C0013.MP4</pathurl>");
		expect(xml).toMatch(/<reel>\s*<name>C0013<\/name>\s*<\/reel>/);
		const markers = [...xml.matchAll(/<marker>([\s\S]*?)<\/marker>/g)].map((m) => m[1] ?? "");
		expect(markers).toHaveLength(3);
		const field = (body: string, tag: string) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(body)?.[1];
		expect(
			markers.map((body) => [
				field(body, "name"),
				field(body, "in"),
				field(body, "out"),
				field(body, "red"),
				field(body, "green"),
			]),
		).toEqual([
			["Fix the colour", "0", "-1", "255", "0"],
			["Logo flash", "240", "300", "48", "191"],
			["End", "2385", "-1", "255", "0"],
		]);
		expect(field(markers[0] ?? "", "comment")).toBe(
			"Fix the colour here\nit&apos;s too green &amp; &lt;warm&gt;\n\n— Jane Doe\n↳ Bob: On it\nhttps://kinema.test/v/vid_1?c=c_1\nkinema:c_1",
		);
	});

	it("writes drop-frame timecode elements", () => {
		const xml = toXmeml(dropFrame, dropFrameMarkers);
		expect(xml).toMatch(
			/<string>00:59:59;28<\/string>\s*<frame>107890<\/frame>\s*<displayformat>DF<\/displayformat>/,
		);
		expect(xml).toMatch(/<name>one minute<\/name>[\s\S]*?<in>1800<\/in>/);
	});
});

describe("toCsv", () => {
	it("writes RFC 4180 rows with source timecode and neutralised formulas", () => {
		expect(notesCsv(fx3, fx3Markers)).toBe(
			[
				'"timecode_in","timecode_out","seconds_in","seconds_out","author","resolved","note","comment_id","url"',
				'"00:03:41:12","00:03:41:12","0","0","Jane Doe","false","Fix the colour here\nit\'s too green & <warm>","c_1","https://kinema.test/v/vid_1?c=c_1"',
				'"00:03:51:12","00:03:54:00","10.01","12.51","Bob","true","Logo flash","c_2",""',
				'"00:05:20:21","00:05:20:21","99.5","99.5","Zoë","false","\'=cmd|\' /C calc\'!A0","c_3",""',
				"",
			].join("\r\n"),
		);
	});

	it("quotes and escapes every field", () => {
		expect(csvField('say "hi", ok')).toBe('"say ""hi"", ok"');
		for (const lead of ["=", "+", "-", "@", "\t", "\r"]) expect(csvField(`${lead}1`)).toBe(`"'${lead}1"`);
		expect(csvField("1-2")).toBe('"1-2"');
	});

	it("writes drop-frame timecodes", () => {
		const rows = notesCsv(dropFrame, dropFrameMarkers).split("\r\n");
		expect(rows[1]?.startsWith('"01:00:59;28","01:00:59;28","60.06","60.06"')).toBe(true);
		expect(rows[2]?.startsWith('"01:10:00;16","01:10:01;16","600.6","601.6"')).toBe(true);
	});
});

describe("writeTimeline / parseTimeline", () => {
	it("names the file type for each format and parses imports", () => {
		const otio = writeTimeline("otio", fx3, fx3Markers);
		expect(otio).toMatchObject({ contentType: "application/json", extension: "otio" });
		expect(parseTimeline("otio", JSON.stringify(otio.body)).clips[0]?.sourceIn).toBe(5316);
		const edl = writeTimeline("edl", fx3, fx3Markers);
		expect(edl.extension).toBe("edl");
		expect(parseTimeline("edl", edl.body, { frameRate: 23.976 }).clips[0]?.sourceIn).toBe(5316);
		expect(() => parseTimeline("edl", {})).toThrow(TimelineParseError);
		expect(writeTimeline("fcpxml", fx3, []).contentType).toBe("application/xml; charset=utf-8");
		expect(writeTimeline("xmeml", fx3, []).extension).toBe("xml");
		expect(writeTimeline("csv", fx3, []).contentType).toBe("text/csv; charset=utf-8");
	});
});

// ---------------------------------------------------------------------------
// Parsers

const clipSummary = (clip: ParsedClip) => [
	clip.name,
	clip.reel,
	clip.filename,
	clip.sourceIn,
	clip.sourceOut,
	clip.recordIn,
	clip.recordOut,
	clip.track,
];

describe("parseOtio", () => {
	it("reads the official library's Clip.2 timeline, nested stacks and audio duplicates", () => {
		const parsed = parseOtio(OFFICIAL_OTIO);
		expect(parsed).toMatchObject({ name: "Launch Cut", timecodeRate: 24, dropFrame: false, warnings: [] });
		// Record ranges match OTIO's own transformed_time_range(..., tl.tracks) + global_start_time.
		expect(parsed.clips.map(clipSummary)).toEqual([
			["C0013", "C0013", "C0013.MP4", 5364, 5460, 86400, 86496, "V1"],
			["C0014", null, "C0014.MP4", 7224, 7296, 86520, 86592, "V1"],
			["C0020", null, "C0020.MP4", 89304, 89328, 86448, 86472, "V2"],
		]);
		expect(parsed.clips[0]).toMatchObject({ timecodeRate: 24, dropFrame: false, umid: null });
	});

	it("reads Clip.1 media_reference (simple_cut.otio)", () => {
		const parsed = parseOtio(JSON.parse(SIMPLE_CUT_OTIO));
		expect(parsed.name).toBe("Figure 1 - Simple Cut List");
		expect(parsed.clips.map(clipSummary)).toEqual([
			["Clip-001", null, "titles.mov", 3, 6, 0, 3, "Track-001"],
			["Clip-002", null, "wind-up.mov", 2, 8, 3, 9, "Track-001"],
			["Clip-003", null, "punchline.mov", 0, 4, 9, 13, "Track-001"],
			["Clip-004", null, "credits.mov", 100, 106, 13, 19, "Track-001"],
		]);
	});

	it("skips gaps, transitions, generators and disabled clips; reads UMIDs and Resolve-style reels", () => {
		const rt = (value: number) => ({ OTIO_SCHEMA: "RationalTime.1", rate: 25, value });
		const range = (start: number, duration: number) => ({
			OTIO_SCHEMA: "TimeRange.1",
			start_time: rt(start),
			duration: rt(duration),
		});
		const umid = "060A2B340101010501010D4313000000AABBCCDDEEFF00112233445566778899";
		const parsed = parseOtio({
			OTIO_SCHEMA: "Timeline.1",
			name: "mixed",
			tracks: {
				OTIO_SCHEMA: "Stack.1",
				children: [
					{
						OTIO_SCHEMA: "Track.1",
						kind: "Video",
						name: "",
						children: [
							{ OTIO_SCHEMA: "Gap.1", source_range: range(0, 10) },
							{
								OTIO_SCHEMA: "Clip.1",
								name: "slate",
								source_range: range(0, 25),
								media_reference: { OTIO_SCHEMA: "GeneratorReference.1", generator_kind: "SMPTEBars" },
							},
							{ OTIO_SCHEMA: "Transition.1", in_offset: rt(5), out_offset: rt(5) },
							{
								OTIO_SCHEMA: "Clip.2",
								name: "C0050",
								metadata: { Resolve_OTIO: { "Reel Name": "C0050", UMID: umid } },
								source_range: range(1000, 50),
								active_media_reference_key: "DEFAULT_MEDIA",
								media_references: { DEFAULT_MEDIA: { OTIO_SCHEMA: "MissingReference.1", name: "C0050.MP4" } },
							},
							{
								OTIO_SCHEMA: "Clip.2",
								name: "off",
								enabled: false,
								source_range: range(0, 5),
								media_references: {},
							},
						],
					},
				],
			},
		});
		expect(parsed.clips.map(clipSummary)).toEqual([["C0050", "C0050", null, 1000, 1050, 35, 85, "V1"]]);
		expect(parsed.clips[0]?.umid).toBe(umid);
		expect(parsed.warnings).toEqual(["tracks.children[0].children[4]: skipped a disabled clip."]);
	});

	it("round-trips Kinema's own OTIO", () => {
		const parsed = parseOtio(JSON.parse(JSON.stringify(notesOtio(dropFrame, dropFrameMarkers))));
		expect(parsed).toMatchObject({ name: "DF test", timecodeRate: 30, dropFrame: true });
		expect(parsed.clips.map(clipSummary)).toEqual([
			["A001", "A001", "A001.mov", 107890, 128869, 107890, 128869, "V1"],
		]);
		const fx = parseOtio(notesOtio(fx3, fx3Markers));
		expect(fx.clips[0]).toMatchObject({
			name: "C0013",
			sourceIn: 5316,
			sourceOut: 7716,
			timecodeRate: 24,
			dropFrame: false,
		});
	});

	it("rejects malformed input with a precise message", () => {
		const fails = (value: unknown, message: RegExp) => {
			expect(() => parseOtio(value)).toThrow(TimelineParseError);
			expect(() => parseOtio(value)).toThrow(message);
		};
		fails("{nope", /^Not JSON/);
		fails(42, /Expected an OTIO object/);
		fails(
			{ OTIO_SCHEMA: "Clip.2" },
			/Expected a Timeline\.1, Stack\.1, Track\.1 or SerializableCollection\.1, got Clip\.2/,
		);
		fails(
			{ OTIO_SCHEMA: "Timeline.1", tracks: { OTIO_SCHEMA: "Track.1" } },
			/Timeline\.tracks must be a Stack/,
		);
		fails(
			{
				OTIO_SCHEMA: "Timeline.1",
				tracks: {
					OTIO_SCHEMA: "Stack.1",
					children: [
						{
							OTIO_SCHEMA: "Track.1",
							children: [
								{
									OTIO_SCHEMA: "Clip.2",
									source_range: { start_time: { value: 1, rate: 0 }, duration: { value: 1, rate: 24 } },
								},
							],
						},
					],
				},
			},
			/tracks\.children\[0\]\.children\[0\]\.source_range\.start_time: RationalTime needs a finite value and a positive rate/,
		);
	});

	it(`rejects more than ${MAX_TIMELINE_ITEMS} clips`, () => {
		const rt = (value: number) => ({ OTIO_SCHEMA: "RationalTime.1", rate: 24, value });
		const clip = {
			OTIO_SCHEMA: "Clip.2",
			name: "c",
			source_range: { start_time: rt(0), duration: rt(1) },
			media_references: {},
		};
		const children = Array.from({ length: MAX_TIMELINE_ITEMS + 1 }, () => clip);
		expect(() =>
			parseOtio({
				OTIO_SCHEMA: "Timeline.1",
				tracks: { OTIO_SCHEMA: "Stack.1", children: [{ OTIO_SCHEMA: "Track.1", children }] },
			}),
		).toThrow(/More than 20000 clips/);
	});
});

describe("parseEdl", () => {
	it("reads the official adapter's EDL (FROM CLIP NAME + FROM CLIP)", () => {
		const parsed = parseEdl(OFFICIAL_EDL, { frameRate: 23.976 });
		expect(parsed).toMatchObject({ name: "Launch Cut", timecodeRate: 24, dropFrame: false, warnings: [] });
		expect(parsed.clips.map(clipSummary)).toEqual([
			["C0013", "C0013", "C0013.MP4", 5364, 5460, 0, 96, "V"],
			["C0014", "C0014MP4", "C0014.MP4", 7224, 7296, 120, 192, "V"],
		]);
	});

	it("extends a dissolve's outgoing clip by the transition and merges it (dissolve_test.edl)", () => {
		const parsed = parseEdl(DISSOLVE_EDL, { frameRate: 24 });
		// clip_A 01:00:04:05-01:00:04:14 plus 10 dissolve frames; clip_B 01:00:08:08-01:00:08:19.
		expect(parsed.clips.map(clipSummary)).toEqual([
			["clip_A", "TST", null, 86501, 86520, 86400, 86419, "V"],
			["clip_B", "TST", null, 86600, 86611, 86409, 86420, "V"],
		]);
	});

	it("credits a dissolve tail to the contiguous outgoing event even when the tail line names the incoming reel", () => {
		const parsed = parseEdl(DISSOLVE_4_EDL, { frameRate: 24 });
		expect(parsed.clips.map((clip) => [clip.reel, clip.sourceIn, clip.sourceOut])).toEqual([
			["ABC0000.", 86562, 86592],
			["ABC0010.", 86559, 86645], // + 35 dissolve frames
			["ABC0020.", 86566, 86711], // + 64 dissolve frames
			["ABC0030.", 86554, 86638],
			["ABC0040.", 86606, 86702],
			["ABC0050.", 86694, 86829],
		]);
	});

	it("reads SOURCE FILE, FROM CLIP paths and AX reels", () => {
		expect(
			parseEdl(SCREENING_EDL, { frameRate: 24 }).clips.map((clip) => [clip.name, clip.reel, clip.filename]),
		).toEqual([
			["ZZ100_501 (LAY3)", "ZZ100_50", "ZZ100_501.LAY3.01"],
			["ZZ100_502A (LAY3)", "ZZ100_50", "ZZ100_502A.LAY3.02"],
			["ZZ100_504C (LAY1)", "ZZ100_50", "ZZ100_504C.LAY1.02"],
		]);
		expect(parseEdl(AVID_EDL, { frameRate: 24 }).clips[0]).toMatchObject({
			name: "take_1",
			filename: "ZZ100_501.take_1.0001.exr",
		});
		expect(parseEdl(PREMIERE_EDL, { frameRate: 24 }).clips[0]).toMatchObject({
			name: "ZZ100_501.take_1.0001.exr",
			reel: null,
			recordIn: 86243,
		});
	});

	it("keeps audio-only events unless they repeat a video event's source", () => {
		expect(parseEdl(MULTI_AUDIO_EDL, { frameRate: 24 }).clips.map(clipSummary)).toEqual([
			["AX", null, null, 0, 81982, 0, 81982, "A1"],
		]);
		const edl = [
			"TITLE: av",
			"FCM: NON-DROP FRAME",
			"001  C0013    V     C        00:03:41:12 00:03:42:12 01:00:00:00 01:00:01:00",
			"001  C0013    A     C        00:03:41:12 00:03:42:12 01:00:00:00 01:00:01:00",
			"001  C0013    A2    C        00:03:41:12 00:03:42:12 01:00:00:00 01:00:01:00",
			"002  BL       V     C        00:00:00:00 00:00:01:00 01:00:01:00 01:00:02:00",
			"003  C0014    B     C        00:05:00:00 00:05:01:00 01:00:02:00 01:00:03:00",
			"004  MUSIC    AA    C        00:00:10:00 00:00:20:00 01:00:00:00 01:00:10:00",
		].join("\n");
		expect(parseEdl(edl, { frameRate: 23.976 }).clips.map((clip) => [clip.reel, clip.track])).toEqual([
			["C0013", "V"],
			["C0014", "V"],
			["MUSIC", "A1"],
		]);
	});

	it("reads drop frame from FCM and semicolons", () => {
		const parsed = parseEdl(notesEdl(dropFrame, dropFrameMarkers));
		expect(parsed).toMatchObject({ timecodeRate: 30, dropFrame: true });
		expect(parsed.warnings).toEqual(["No frame rate given; read the timecodes as 30 fps."]);
		expect(parsed.clips.map(clipSummary)).toEqual([
			["A001", "A001", "A001.mov", 107890, 128869, 107890, 128869, "V"],
		]);
	});

	it("round-trips Kinema's EDL, directly and through the official adapter", () => {
		for (const text of [notesEdl(fx3, fx3Markers), ADAPTER_ROUNDTRIP_EDL]) {
			const parsed = parseEdl(text, { frameRate: fx3.frameRate });
			expect(parsed.clips.map(clipSummary)).toEqual([
				["C0013", "C0013", "C0013.MP4", 5316, 7716, 5316, 7716, "V"],
			]);
		}
	});

	it("infers the rate from the frames fields and skips Resolve marker lines", () => {
		const parsed = parseEdl(RESOLVE_MARKERS_EDL);
		expect(parsed.timecodeRate).toBe(24);
		expect(parsed.warnings).toEqual(["No frame rate given; read the timecodes as 24 fps."]);
		expect(parsed.clips.map((clip) => [clip.reel, clip.sourceIn, clip.sourceOut])).toEqual([
			["001", 0, 1],
			["001", 3135, 3136],
		]);
		const at25 = parseEdl(
			RESOLVE_MARKERS_EDL.replaceAll("00:02:10:15", "00:02:10:24").replaceAll("00:02:10:16", "00:02:11:00"),
		);
		expect(at25.timecodeRate).toBe(25);
		expect(at25.clips[1]).toMatchObject({ sourceIn: 130 * 25 + 24, sourceOut: 131 * 25 });
	});

	it("rejects malformed input with the line number", () => {
		const fails = (text: string, message: RegExp) => {
			expect(() => parseEdl(text, { frameRate: 24 })).toThrow(TimelineParseError);
			expect(() => parseEdl(text, { frameRate: 24 })).toThrow(message);
		};
		fails(
			"TITLE: x\n001  C0013 V C 00:00:00:00 00:00:01:00 00:00:00:00\n",
			/^Line 2: Expected an event with 8 fields/,
		);
		fails(
			"TITLE: x\n\n001  C0013 V C 00:00:00:00 00:00:01:30 00:00:00:00 00:00:01:00\n",
			/^Line 3: "00:00:01:30" is not a valid timecode at 24 fps/,
		);
		fails(
			"TITLE: x\n001  C0013 V X 00:00:00:00 00:00:01:00 00:00:00:00 00:00:01:00\n",
			/^Line 2: Unknown edit type "X"/,
		);
		fails(
			"TITLE: x\n001  C0013 Q C 00:00:00:00 00:00:01:00 00:00:00:00 00:00:01:00\n",
			/^Line 2: Unknown channel "Q"/,
		);
		fails(
			"TITLE: x\n001  C0013 V C 00:00:02:00 00:00:01:00 00:00:00:00 00:00:01:00\n",
			/^Line 2: An event's out timecode is before its in/,
		);
		fails("TITLE: x\nFCM: SOMETIMES\n", /^Line 2: Unknown FCM "SOMETIMES"/);
		fails("TITLE: nothing here\n", /No CMX3600 events found/);
		// 00:01:00;00 doesn't exist in drop frame (minute 1 starts at ;02).
		const dropText =
			"TITLE: x\nFCM: DROP FRAME\n001  C0013 V C 00:01:00;00 00:01:00;05 00:00:00;00 00:00:00;05\n";
		expect(() => parseEdl(dropText, { frameRate: 29.97 })).toThrow(
			/^Line 3: "00:01:00;00" is not a valid drop-frame timecode at 30 fps/,
		);
	});

	it(`rejects more than ${MAX_TIMELINE_ITEMS} events`, () => {
		const line = "001  C0013    V     C        00:00:00:00 00:00:00:01 00:00:00:00 00:00:00:01";
		const text = ["TITLE: big", ...Array.from({ length: MAX_TIMELINE_ITEMS + 1 }, () => line)].join("\n");
		expect(() => parseEdl(text, { frameRate: 24 })).toThrow(/^Line 20002: More than 20000 events/);
	});
});

// ---------------------------------------------------------------------------
// Matching

const candidate = (
	videoId: string,
	camera: CameraMetadata | null,
	extra: Partial<RawCandidate> = {},
): RawCandidate => ({
	videoId,
	title: `${videoId} title`,
	filename: camera?.clipName ? `${camera.clipName}.MP4` : null,
	camera: camera ? normalizeCamera(camera) : null,
	durationSeconds: null,
	frameRate: NTSC_24,
	folderId: "f_1",
	...extra,
});
const fx3Camera = (
	clipName: string,
	startTimecode: string,
	durationFrames: number,
	umid: string | null = null,
): CameraMetadata => ({
	clipName,
	reel: clipName,
	startTimecode,
	timecodeRate: 24,
	dropFrame: false,
	frameRate: NTSC_24,
	durationFrames,
	umid,
});
const parsedClip = (overrides: Partial<ParsedClip>): ParsedClip => ({
	name: null,
	reel: null,
	filename: null,
	umid: null,
	sourceIn: 0,
	sourceOut: 24,
	recordIn: null,
	recordOut: null,
	timecodeRate: 24,
	dropFrame: false,
	track: "V1",
	...overrides,
});

// Card 1 and card 2 both have a C0013 (Sony restarts clip numbers per card).
const day1 = candidate("raw_day1", fx3Camera("C0013", "00:03:41:12", 2400));
const day2 = candidate("raw_day2", fx3Camera("C0013", "02:10:00:00", 1000));
const other = candidate("raw_other", fx3Camera("C0014", "00:05:00:00", 1000));

describe("matchClips", () => {
	it("matches by clip name and timecode, returning seconds into the raw file", () => {
		const clip = parseOtio(OFFICIAL_OTIO).clips[0] as ParsedClip; // C0013 00:03:43:12 + 96 frames
		const { matched, unmatched } = matchClips([clip], [day1, day2, other]);
		expect(unmatched).toEqual([]);
		expect(matched).toEqual([
			// 48 frames after the file's start = 48 * 1001/24000 = 2.002 s; 96 frames = 4.004 s.
			{
				clip,
				videoId: "raw_day1",
				matchedBy: "clip_name_timecode",
				sourceInSeconds: 2.002,
				sourceOutSeconds: 6.006,
			},
		]);
	});

	it("matches EDL clips by file name and timecode, ignoring case and extension", () => {
		const clip = parsedClip({
			name: "Shot 4",
			reel: "AX",
			filename: "c0014.mp4",
			sourceIn: 7224,
			sourceOut: 7296,
		});
		const raw = candidate("raw_file", fx3Camera("X", "00:05:00:00", 1000), { filename: "C0014.MP4" });
		raw.camera = normalizeCamera({ ...fx3Camera("X", "00:05:00:00", 1000), clipName: null, reel: null });
		const { matched } = matchClips([clip], [raw]);
		expect(matched[0]).toMatchObject({
			videoId: "raw_file",
			matchedBy: "filename_timecode",
			sourceInSeconds: 1.001,
		});
	});

	it("does not treat a decorated name as the same clip", () => {
		const clip = parsedClip({ name: "C0013.MP4 (proxy)", sourceIn: 5364, sourceOut: 5460 });
		expect(matchClips([clip], [day1]).unmatched).toEqual([{ clip, reason: "no_candidate", candidates: [] }]);
	});

	it("reads a range as relative to the file start when the timecode doesn't fit (OTIO without timecode)", () => {
		const clip = parsedClip({ name: "C0014", filename: "C0014.MP4", sourceIn: 48, sourceOut: 96 });
		const { matched } = matchClips([clip], [other]);
		expect(matched).toEqual([
			{ clip, videoId: "raw_other", matchedBy: "clip_name", sourceInSeconds: 2.002, sourceOutSeconds: 4.004 },
		]);
		// Matching by title alone (no camera, no file name) is relative too.
		const titled = candidate("raw_titled", null, { title: "Interview A", durationSeconds: 60 });
		const byTitle = parsedClip({ name: "interview a", sourceIn: 240, sourceOut: 480 });
		expect(matchClips([byTitle], [titled]).matched[0]).toMatchObject({
			matchedBy: "title",
			sourceInSeconds: 10.01,
			sourceOutSeconds: 20.02,
		});
	});

	it("leaves a clip that fits neither range unmatched", () => {
		const clip = parsedClip({ name: "C0014", sourceIn: 900_000, sourceOut: 900_024 });
		expect(matchClips([clip], [other]).unmatched).toEqual([
			{ clip, reason: "outside_source_range", candidates: ["raw_other"] },
		]);
	});

	it("picks the same-named clip whose timecode contains the range, else reports ambiguity", () => {
		const onDay2 = parsedClip({ name: "C0013", sourceIn: 187_200 + 10, sourceOut: 187_200 + 34 }); // 02:10:00:10
		expect(matchClips([onDay2], [day1, day2]).matched[0]).toMatchObject({
			videoId: "raw_day2",
			matchedBy: "clip_name_timecode",
		});

		const relative = parsedClip({ name: "C0013", sourceIn: 0, sourceOut: 24 });
		expect(matchClips([relative], [day1, day2]).unmatched).toEqual([
			{ clip: relative, reason: "ambiguous", candidates: ["raw_day1", "raw_day2"] },
		]);

		const twin = candidate("raw_day1_copy", fx3Camera("C0013", "00:03:41:12", 2400));
		const inBoth = parsedClip({ name: "C0013", sourceIn: 5400, sourceOut: 5424 });
		expect(matchClips([inBoth], [day1, twin, day2]).unmatched).toEqual([
			{ clip: inBoth, reason: "ambiguous", candidates: ["raw_day1", "raw_day1_copy"] },
		]);
	});

	it("prefers a UMID over names", () => {
		const umid = "060A2B340101010501010D4313000000AABBCCDDEEFF00112233445566778899";
		const tagged = candidate("raw_umid", fx3Camera("C0099", "00:03:41:12", 2400, umid));
		const clip = parsedClip({ name: "C0013", umid: umid.toLowerCase(), sourceIn: 5364, sourceOut: 5460 });
		expect(matchClips([clip], [day1, day2, tagged]).matched[0]).toMatchObject({
			videoId: "raw_umid",
			matchedBy: "umid",
			sourceInSeconds: 2.002,
		});
	});

	it("matches every clip of an imported cut", () => {
		const { matched, unmatched } = matchClips(parseEdl(OFFICIAL_EDL, { frameRate: 23.976 }).clips, [
			day1,
			day2,
			other,
		]);
		expect(matched.map((m) => [m.videoId, m.matchedBy, m.sourceInSeconds, m.sourceOutSeconds])).toEqual([
			["raw_day1", "clip_name_timecode", 2.002, 6.006],
			// 00:05:01:00 is 24 frames into C0014 (starts 00:05:00:00): 1.001 s, 72 frames long.
			["raw_other", "clip_name_timecode", 1.001, 4.004],
		]);
		expect(unmatched).toEqual([]);
	});
});

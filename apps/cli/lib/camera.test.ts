// Camera metadata from ffprobe tags and Sony sidecars. The fixtures use
// synthetic identifiers and recording dates for an FX3 XAVC clip (rtmd),
// a Blackmagic Camera iPhone clip (tmcd) and a re-muxed copy.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cameraFromProbe,
	describeCamera,
	type FfprobeTagsJson,
	probeTimecode,
	readCamera,
} from "./camera.ts";
import { buildFfmpegArgs } from "./proxy.ts";

const FX3_C0040: FfprobeTagsJson = {
	streams: [
		{
			codec_type: "video",
			codec_tag_string: "avc1",
			width: 3840,
			height: 2160,
			r_frame_rate: "24000/1001",
			avg_frame_rate: "24000/1001",
			nb_frames: "5112",
			tags: { creation_time: "2024-01-03T01:00:00.000000Z", handler_name: "Video Media Handler" },
		},
		{ codec_type: "audio", codec_tag_string: "twos", tags: {} },
		{
			codec_type: "data",
			codec_tag_string: "rtmd",
			tags: { handler_name: "Timed Metadata Media Handler", timecode: "00:18:40:00" },
		},
	],
	format: { tags: { major_brand: "XAVC", creation_time: "2024-01-03T01:00:00.000000Z" } },
};

const IPHONE_A001: FfprobeTagsJson = {
	streams: [
		{
			codec_type: "video",
			codec_tag_string: "apcs",
			width: 3840,
			height: 2160,
			r_frame_rate: "24000/1001",
			avg_frame_rate: "24000/1001",
			nb_frames: "1143",
			tags: { timecode: "10:30:00:00" },
		},
		{ codec_type: "data", codec_tag_string: "tmcd", tags: { timecode: "10:30:00:00" } },
	],
	format: {
		tags: {
			major_brand: "qt  ",
			"com.apple.proapps.manufacturer": "Apple Inc.",
			"com.apple.proapps.clipID": "A001_01041030_C001",
			"com.apple.proapps.reel": "1",
			"com.apple.quicktime.model": "Apple iPhone 17 Pro 24mm",
			"com.apple.quicktime.creationdate": "2024-01-04T10:30:00-0800",
		},
	},
};

const REMUXED: FfprobeTagsJson = {
	streams: [{ codec_type: "video", width: 3840, height: 2160, r_frame_rate: "24000/1001" }],
	format: { tags: { major_brand: "mp42", creation_time: "2024-01-03T02:00:00.000000Z" } },
};

const C0040_XML = `<?xml version="1.0" encoding="UTF-8"?>
<NonRealTimeMeta xmlns="urn:schemas-professionalDisc:nonRealTimeMeta:ver.2.20">
	<TargetMaterial umidRef="060A2B340101010501010D431300000000000000000000000000000000000040"/>
	<Duration value="5112"/>
	<LtcChangeTable tcFps="24" halfStep="false">
		<LtcChange frameCount="0" value="00401800" status="increment"/>
		<LtcChange frameCount="5111" value="23122200" status="end"/>
	</LtcChangeTable>
	<CreationDate value="2024-01-02T17:00:00-08:00"/>
	<VideoFormat>
		<VideoFrame videoCodec="AVC_3840_2160_H422IP@L51" captureFps="23.98p" formatFps="23.98p"/>
		<VideoLayout pixel="3840" numOfVerticalLine="2160" aspectRatio="16:9"/>
	</VideoFormat>
	<Device manufacturer="Sony" modelName="ILME-FX3A" serialNo="00000001"/>
	<Lens modelName="28-105mm F2.8 DG DN | Art 024"/>
	<AcquisitionRecord>
		<Group name="CameraUnitMetadataSet">
			<Item name="CaptureGammaEquation" value="s-log3-cine"/>
			<Item name="CaptureColorPrimaries" value="s-gamut3-cine"/>
			<Item name="CodingEquations" value="rec709"/>
		</Group>
	</AcquisitionRecord>
	<RelevantFiles>
		<RelatedTo file="SL3SG3Ctos709.cube" rel="LUT"/>
	</RelevantFiles>
</NonRealTimeMeta>`;

describe("timecode from ffprobe", () => {
	test("Sony keeps it on the rtmd data stream; QuickTime on a tmcd track", () => {
		expect(probeTimecode(FX3_C0040)).toBe("00:18:40:00");
		expect(probeTimecode(IPHONE_A001)).toBe("10:30:00:00");
		expect(probeTimecode(REMUXED)).toBeNull();
	});

	test("a drop-frame timecode keeps its semicolon and sets dropFrame", () => {
		const json: FfprobeTagsJson = {
			streams: [
				{ codec_type: "video", r_frame_rate: "30000/1001" },
				{ codec_type: "data", codec_tag_string: "tmcd", tags: { timecode: "01:00:00;02" } },
			],
		};
		expect(cameraFromProbe(json, "A.mov")).toMatchObject({
			startTimecode: "01:00:00;02",
			dropFrame: true,
			timecodeRate: 30,
		});
	});
});

describe("cameraFromProbe", () => {
	test("an FX3 clip without its sidecar: timecode, rate, Sony from the XAVC brand", () => {
		expect(cameraFromProbe(FX3_C0040, "C0040.MP4")).toMatchObject({
			source: "probe",
			clipName: "C0040",
			reel: "C0040",
			startTimecode: "00:18:40:00",
			timecodeRate: 24,
			dropFrame: false,
			frameRate: 24000 / 1001,
			durationFrames: 5112,
			cameraManufacturer: "Sony",
			cameraModel: null,
			width: 3840,
			height: 2160,
		});
	});

	test("Blackmagic Camera on an iPhone: clip id, make and model", () => {
		expect(cameraFromProbe(IPHONE_A001, "A001_01041030_C001.mov")).toMatchObject({
			clipName: "A001_01041030_C001",
			reel: "A001_01041030_C001",
			startTimecode: "10:30:00:00",
			cameraManufacturer: "Apple Inc.",
			cameraModel: "Apple iPhone 17 Pro 24mm",
			recordedAt: Date.parse("2024-01-04T10:30:00-0800"),
		});
	});

	test("an MXF material package UMID", () => {
		const umid = "060A2B340101010501010D431300000000000000000000000000000000000040";
		const json: FfprobeTagsJson = { ...REMUXED, format: { tags: { material_package_umid: `0x${umid}` } } };
		expect(cameraFromProbe(json, "A.mxf").umid).toBe(umid);
	});
});

describe("readCamera", () => {
	const dir = mkdtempSync(join(tmpdir(), "kinema-camera-"));

	test("the sidecar wins, the probe fills its gaps", () => {
		writeFileSync(join(dir, "C0040M01.XML"), C0040_XML);
		const read = readCamera(join(dir, "C0040.MP4"), FX3_C0040);
		expect(read.from).toEqual(["C0040M01.XML", "ffprobe"]);
		expect(read.notes).toEqual([]);
		expect(read.camera).toMatchObject({
			source: "sony_xml",
			clipName: "C0040",
			reel: "C0040",
			startTimecode: "00:18:40:00",
			timecodeRate: 24,
			cameraManufacturer: "Sony",
			cameraModel: "ILME-FX3A",
			cameraSerial: "00000001",
			umid: "060A2B340101010501010D431300000000000000000000000000000000000040",
			durationFrames: 5112,
		});
		expect(describeCamera(read)).toBe(
			"TC 00:18:40:00 @ 24, Sony ILME-FX3A, #00000001, reel C0040, UMID (C0040M01.XML + ffprobe)",
		);
	});

	test("a sidecar that disagrees with the file's timecode is noted; the sidecar's is used", () => {
		writeFileSync(join(dir, "C0041M01.XML"), C0040_XML);
		const read = readCamera(join(dir, "C0041.MP4"), {
			...FX3_C0040,
			streams: [{ codec_type: "data", codec_tag_string: "rtmd", tags: { timecode: "00:00:00:00" } }],
		});
		expect(read.camera?.startTimecode).toBe("00:18:40:00");
		expect(read.notes[0]).toContain("differs");
	});

	test("nothing useful: null, so no camera is sent", () => {
		expect(readCamera(join(dir, "C0032 copy.MP4"), REMUXED)).toEqual({ camera: null, from: [], notes: [] });
		expect(readCamera(join(dir, "missing.mp4"), null).camera).toBeNull();
	});
});

describe("review copy timecode", () => {
	const info = {
		durationSeconds: 10,
		width: 3840,
		height: 2160,
		fps: 24000 / 1001,
		codec: "h264",
		pixFmt: "yuv422p10le",
		colorRange: null,
		colorSpace: null,
		colorTransfer: null,
		hasAudio: true,
		rotation: 0,
	};

	test("the camera's start timecode becomes the copy's timecode track", () => {
		const args = buildFfmpegArgs({
			input: "in.MP4",
			output: "out.mp4",
			info,
			lut: null,
			timecode: "00:18:40:00",
		});
		expect(args.slice(args.indexOf("-timecode"), args.indexOf("-timecode") + 2)).toEqual([
			"-timecode",
			"00:18:40:00",
		]);
		expect(buildFfmpegArgs({ input: "in.MP4", output: "out.mp4", info, lut: null })).not.toContain(
			"-timecode",
		);
		expect(
			buildFfmpegArgs({ input: "in.MP4", output: "out.mp4", info, lut: null, timecode: "garbage" }),
		).not.toContain("-timecode");
	});
});

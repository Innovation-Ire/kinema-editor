import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildFfmpegArgs,
	cachedProxyPath,
	chooseLut,
	detectLog,
	displaySize,
	isLogGamma,
	type LogDetection,
	type ProbeInfo,
	ProgressParser,
	parseProbe,
	parseSonySidecar,
	sonySidecarPath,
} from "./proxy.ts";

// The FX3 clip C0040.MP4, as ffprobe reports it.
const fx3: ProbeInfo = {
	durationSeconds: 213.213,
	width: 3840,
	height: 2160,
	fps: 24000 / 1001,
	codec: "h264",
	pixFmt: "yuv422p10le",
	colorRange: "pc",
	colorSpace: null,
	colorTransfer: null,
	hasAudio: true,
	rotation: 0,
};

const arg = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe("parseProbe", () => {
	test("reads the video stream, frame rate, colour tags and audio", () => {
		const info = parseProbe({
			streams: [
				{
					codec_type: "video",
					codec_name: "h264",
					width: 3840,
					height: 2160,
					avg_frame_rate: "24000/1001",
					pix_fmt: "yuv422p10le",
					color_range: "pc",
					color_space: "unknown",
				},
				{ codec_type: "audio" },
				{ codec_type: "data" },
			],
			format: { duration: "213.213000" },
		});
		expect(info).toEqual(fx3);
	});

	test("falls back to r_frame_rate and reports no audio", () => {
		const info = parseProbe({
			streams: [
				{ codec_type: "video", width: 1920, height: 1080, avg_frame_rate: "0/0", r_frame_rate: "25/1" },
			],
		});
		expect(info.fps).toBe(25);
		expect(info.hasAudio).toBe(false);
		expect(info.durationSeconds).toBe(0);
	});

	test("reads rotation from the display matrix or the rotate tag, and swaps the displayed size", () => {
		const phone = (extra: object) =>
			parseProbe({ streams: [{ codec_type: "video", width: 3840, height: 2160, ...extra }] });
		const matrix = phone({ side_data_list: [{ side_data_type: "Display Matrix", rotation: -90 }] });
		expect(matrix.rotation).toBe(270);
		expect(displaySize(matrix)).toEqual({ width: 2160, height: 3840 });
		const tagged = phone({ tags: { rotate: "90" } });
		expect(tagged.rotation).toBe(90);
		expect(displaySize(tagged)).toEqual({ width: 2160, height: 3840 });
		const flipped = phone({ side_data_list: [{ side_data_type: "Display Matrix", rotation: 180 }] });
		expect(displaySize(flipped)).toEqual({ width: 3840, height: 2160 });
		expect(displaySize(phone({}))).toEqual({ width: 3840, height: 2160 });
	});

	test("rejects files without video", () => {
		expect(() => parseProbe({ streams: [{ codec_type: "audio" }] })).toThrow("no video stream");
	});
});

describe("buildFfmpegArgs", () => {
	test("software-decodes 4:2:2 H.264, which VideoToolbox can't decode", () => {
		const args = buildFfmpegArgs({ input: "/in/C0040.MP4", output: "/out/x.mp4", info: fx3, lut: null });
		expect(args).not.toContain("-hwaccel");
	});

	test("hardware-decodes formats VideoToolbox handles", () => {
		for (const info of [
			{ ...fx3, codec: "hevc", pixFmt: "yuv422p10le" },
			{ ...fx3, codec: "prores", pixFmt: "yuv422p10le" },
			{ ...fx3, codec: "h264", pixFmt: "yuv420p" },
		]) {
			const args = buildFfmpegArgs({ input: "/in/x.mov", output: "/out/x.mp4", info, lut: null });
			expect(arg(args, "-hwaccel")).toBe("videotoolbox");
		}
	});

	test("1080p H.264 VideoToolbox copy inside Mux standard input", () => {
		const args = buildFfmpegArgs({ input: "/in/C0040.MP4", output: "/out/x.mp4", info: fx3, lut: null });
		expect(args).not.toContain("-hwaccel");
		expect(arg(args, "-i")).toBe("/in/C0040.MP4");
		expect(arg(args, "-c:v")).toBe("h264_videotoolbox");
		expect(arg(args, "-profile:v")).toBe("high");
		expect(arg(args, "-vf")).toBe(
			"scale=w=-2:h=1080:in_color_matrix=bt709:out_color_matrix=bt709:out_range=tv,format=yuv420p," +
				"setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709",
		);
		// <= 8 Mbps average, 2-second closed GOPs (no B-frames).
		expect(Number.parseInt(arg(args, "-b:v") ?? "", 10)).toBeLessThanOrEqual(8000);
		expect(Number.parseInt(arg(args, "-maxrate") ?? "", 10)).toBeLessThanOrEqual(8000);
		expect(arg(args, "-g")).toBe("48");
		expect(arg(args, "-bf")).toBe("0");
		expect(arg(args, "-color_range")).toBe("tv");
		expect(arg(args, "-c:a")).toBe("aac");
		expect(arg(args, "-b:a")).toBe("192k");
		expect(arg(args, "-ac")).toBe("2");
		expect(arg(args, "-movflags")).toBe("+faststart");
		expect(arg(args, "-progress")).toBe("pipe:1");
		// Only the first video and (optional) audio stream; drops Sony's data track.
		expect(args.filter((_a, i) => args[i - 1] === "-map")).toEqual(["0:v:0", "0:a:0?"]);
		expect(args.at(-1)).toBe("/out/x.mp4");
	});

	test("applies a LUT in RGB between the resize and the 4:2:0 conversion", () => {
		const args = buildFfmpegArgs({ input: "in", output: "out", info: fx3, lut: "/cache/lut-abc.cube" });
		expect(arg(args, "-vf")).toBe(
			"scale=w=-2:h=1080:flags=area:in_color_matrix=bt709,format=gbrp16le," +
				"lut3d=file=/cache/lut-abc.cube:interp=tetrahedral," +
				"scale=out_color_matrix=bt709:out_range=tv,format=yuv420p," +
				"setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709",
		);
	});

	test("refuses a LUT path the filtergraph would misparse", () => {
		expect(() =>
			buildFfmpegArgs({ input: "in", output: "out", info: fx3, lut: "/Volumes/My Drive/a:b.cube" }),
		).toThrow("filter-safe");
	});

	test("keeps a tagged source's matrix, never upscales, and handles portrait and silent clips", () => {
		const small: ProbeInfo = {
			...fx3,
			width: 1280,
			height: 720,
			colorSpace: "bt709",
			hasAudio: false,
			fps: 30,
		};
		const args = buildFfmpegArgs({ input: "in", output: "out", info: small, lut: null });
		expect(arg(args, "-vf")).toStartWith("scale=w=-2:h=720:out_color_matrix=bt709");
		expect(arg(args, "-g")).toBe("60");
		expect(args).not.toContain("-c:a");

		const portrait: ProbeInfo = { ...fx3, width: 2160, height: 3840 };
		expect(
			arg(buildFfmpegArgs({ input: "in", output: "out", info: portrait, lut: null }), "-vf"),
		).toStartWith("scale=w=1080:h=-2");

		// A phone clip stored landscape with a 90° display matrix is shown portrait.
		const rotated: ProbeInfo = { ...fx3, width: 3840, height: 2160, rotation: 90 };
		expect(arg(buildFfmpegArgs({ input: "in", output: "out", info: rotated, lut: null }), "-vf")).toStartWith(
			"scale=w=1080:h=-2",
		);
	});
});

describe("ProgressParser", () => {
	test("parses blocks split across chunks", () => {
		const parser = new ProgressParser();
		expect(parser.push("frame=100\nout_time_us=4170")).toEqual([]);
		expect(parser.push("000\nspeed=3.41x\nprogress=continue\nframe=200\n")).toEqual([
			{ outTimeSeconds: 4.17, speed: 3.41, done: false },
		]);
		expect(parser.push("out_time_us=N/A\nspeed=N/A\nprogress=continue\n")).toEqual([
			{ outTimeSeconds: 0, speed: null, done: false },
		]);
		expect(parser.push("out_time_ms=213213000\nspeed= 3.5x\nprogress=end\n")).toEqual([
			{ outTimeSeconds: 213.213, speed: 3.5, done: true },
		]);
	});
});

describe("log detection", () => {
	const sidecar = `<?xml version="1.0"?>
<NonRealTimeMeta>
	<AcquisitionRecord>
		<Group name="CameraUnitMetadataSet">
			<Item name="CaptureGammaEquation" value="s-log3-cine"/>
			<Item name="CaptureColorPrimaries" value="s-gamut3-cine"/>
		</Group>
	</AcquisitionRecord>
	<RelevantFiles>
		<RelatedTo file="SL3SG3Ctos709.cube" rel="LUT"/>
	</RelevantFiles>
</NonRealTimeMeta>`;

	test("reads the gamma and suggested LUT from a Sony sidecar", () => {
		expect(parseSonySidecar(sidecar)).toEqual({
			gamma: "s-log3-cine",
			gamut: "s-gamut3-cine",
			lut: "SL3SG3Ctos709.cube",
		});
		expect(parseSonySidecar("<x/>")).toEqual({ gamma: null, gamut: null, lut: null });
	});

	test("classifies gammas", () => {
		for (const g of ["s-log3-cine", "s-log3", "S-Log2", "log100"]) expect(isLogGamma(g)).toBe(true);
		for (const g of ["rec709", "hlg", "bt709", null]) expect(isLogGamma(g)).toBe(false);
	});

	test("finds C0040M01.XML next to C0040.MP4", () => {
		expect(sonySidecarPath("/Videos/C0040.MP4")).toBe("/Videos/C0040M01.XML");
		const dir = mkdtempSync(join(tmpdir(), "kinema-proxy-"));
		writeFileSync(join(dir, "C0040M01.XML"), sidecar);
		expect(detectLog(join(dir, "C0040.MP4"), fx3)).toEqual({
			isLog: true,
			reason: "C0040M01.XML: s-log3-cine",
			suggestedLut: "SL3SG3Ctos709.cube",
			gamut: "s-gamut3-cine",
		});
		expect(detectLog(join(dir, "C0041.MP4"), fx3).isLog).toBe(false);
		expect(detectLog(join(dir, "C0041.MP4"), { ...fx3, colorTransfer: "log316" }).isLog).toBe(true);
	});
});

describe("chooseLut", () => {
	const cine: LogDetection = {
		isLog: true,
		reason: "C0040M01.XML: s-log3-cine",
		suggestedLut: "SL3SG3Ctos709.cube",
		gamut: "s-gamut3-cine",
	};
	const gamut3: LogDetection = { ...cine, reason: "C0041M01.XML: s-log3", gamut: "s-gamut3" };
	const notLog: LogDetection = { isLog: false, reason: null, suggestedLut: null, gamut: null };
	const luts = "/home/.kinema/luts";
	const defaultLut = `${luts}/SL3SG3Ctos709.cube`;
	const installed = new Set([defaultLut, `${luts}/SL3SG3tos709.cube`]);
	const base = {
		flag: null,
		noLut: false,
		defaultLut,
		lutsDir: luts,
		exists: (p: string) => installed.has(p),
	};

	test("log footage without --lut gets the default LUT", () => {
		expect(chooseLut({ ...base, log: cine })).toEqual({ lut: defaultLut, origin: "default" });
	});

	test("--lut wins over the default and the gamut match", () => {
		expect(chooseLut({ ...base, log: gamut3, flag: "/x/creative.cube" })).toEqual({
			lut: "/x/creative.cube",
			origin: "flag",
		});
	});

	test("--no-lut applies nothing, even with a default and a --lut", () => {
		expect(chooseLut({ ...base, log: cine, noLut: true })).toEqual({ lut: null, origin: null });
		expect(chooseLut({ ...base, log: cine, noLut: true, flag: "/x/creative.cube" }).lut).toBeNull();
	});

	test("non-log footage gets no LUT", () => {
		expect(chooseLut({ ...base, log: notLog })).toEqual({ lut: null, origin: null });
		expect(chooseLut({ ...base, log: notLog, flag: "/x/creative.cube" }).lut).toBeNull();
	});

	test("an S-Gamut3 clip prefers an installed SL3SG3tos709.cube", () => {
		expect(chooseLut({ ...base, log: gamut3 })).toEqual({
			lut: `${luts}/SL3SG3tos709.cube`,
			origin: "gamut",
		});
		expect(chooseLut({ ...base, log: { ...gamut3, gamut: "S-Gamut3" } }).origin).toBe("gamut");
		// Not installed: falls back to the default.
		expect(chooseLut({ ...base, log: gamut3, exists: (p) => p === defaultLut })).toEqual({
			lut: defaultLut,
			origin: "default",
		});
	});

	test("no default, or a default that has gone missing, means no LUT", () => {
		expect(chooseLut({ ...base, log: cine, defaultLut: null })).toEqual({ lut: null, origin: null });
		expect(chooseLut({ ...base, log: cine, exists: () => false })).toEqual({ lut: null, origin: null });
	});
});

describe("proxy cache key", () => {
	test("includes the LUT, so a default, another or no LUT each get their own copy", () => {
		const dir = mkdtempSync(join(tmpdir(), "kinema-cache-"));
		const previous = process.env.KINEMA_CACHE;
		process.env.KINEMA_CACHE = join(dir, "cache");
		const source = join(dir, "C0040.MP4");
		const lutA = join(dir, "SL3SG3Ctos709.cube");
		const lutB = join(dir, "SL3SG3tos709.cube");
		writeFileSync(source, "video");
		writeFileSync(lutA, "LUT_3D_SIZE 2\n");
		writeFileSync(lutB, "LUT_3D_SIZE 2\n");
		const none = cachedProxyPath(source, null);
		const a = cachedProxyPath(source, lutA);
		expect(cachedProxyPath(source, lutA)).toBe(a);
		expect(new Set([none, a, cachedProxyPath(source, lutB)]).size).toBe(3);
		expect(a.startsWith(join(dir, "cache"))).toBe(true);
		if (previous === undefined) delete process.env.KINEMA_CACHE;
		else process.env.KINEMA_CACHE = previous;
	});
});

// Camera metadata for a file (video_files.camera), frame rates and source
// timecode (the SMPTE frame counting itself is in timecode.ts).
//
// The CLI reads a Sony XAVC sidecar (e.g. C0040M01.XML, NonRealTimeMeta) with
// parseSonyNonRealTimeMeta and sends the result as `camera` when it starts or
// completes an upload; the API stores it on the file and uses it for source
// timecode (comments, timeline exports) and for matching an imported
// timeline's clips to raw footage (reel/clip name + timecode).
//
// Pure functions only: this file runs in the Worker, the browser and Bun.

import { z } from "zod";
import { lazySchema } from "./lazy.ts";
import { framesToTimecode, type TimecodeRate, timecodeToFrames } from "./timecode.ts";

// ---------------------------------------------------------------------------
// Schema

export const smpteTimecode = lazySchema(() =>
	z.string().regex(/^\d{2}:\d{2}:\d{2}[:;]\d{2}$/, "Use HH:MM:SS:FF (or HH:MM:SS;FF for drop frame)."),
);

const text = (max: number) => z.string().trim().min(1).max(max);

export const cameraMetadataSchema = lazySchema(() =>
	z
		.object({
			source: z
				.enum(["sony_xml", "manual", "probe"])
				.nullable()
				.optional()
				.describe("Where it came from: a Sony XML sidecar, typed in, or a media probe."),
			clipName: text(200)
				.nullable()
				.optional()
				.describe("The camera's clip name, e.g. C0040 (the file name without extension)."),
			reel: text(200)
				.nullable()
				.optional()
				.describe("Reel or tape name for EDLs; defaults to clipName where a reel is needed."),
			startTimecode: smpteTimecode
				.nullable()
				.optional()
				.describe("Timecode of the first frame, HH:MM:SS:FF."),
			timecodeRate: z
				.number()
				.int()
				.min(1)
				.max(120)
				.nullable()
				.optional()
				.describe("Timecode frames per second (24 for 23.976p, 30 for 29.97p, 25 for 50p in half-step)."),
			dropFrame: z.boolean().nullable().optional().describe("Drop-frame timecode (29.97/59.94 only)."),
			frameRate: z
				.number()
				.positive()
				.max(1000)
				.nullable()
				.optional()
				.describe("Playback frame rate, e.g. 23.976 (24000/1001)."),
			captureFrameRate: z
				.number()
				.positive()
				.max(1000)
				.nullable()
				.optional()
				.describe("Capture rate; differs from frameRate for slow and quick motion (e.g. 119.88)."),
			durationFrames: z.number().int().min(0).nullable().optional().describe("Length in frames."),
			captureGamma: text(100).nullable().optional().describe("Transfer at capture, e.g. s-log3-cine."),
			captureGamut: text(100)
				.nullable()
				.optional()
				.describe("Colour primaries at capture, e.g. s-gamut3-cine."),
			codingEquations: text(100).nullable().optional().describe("Matrix coefficients, e.g. rec709."),
			cameraManufacturer: text(100).nullable().optional(),
			cameraModel: text(100).nullable().optional().describe("e.g. ILME-FX3A."),
			cameraSerial: text(100).nullable().optional(),
			lens: text(200).nullable().optional().describe("Lens model as the camera reported it."),
			videoCodec: text(100).nullable().optional().describe("e.g. AVC_3840_2160_H422IP@L51 (XAVC S-I 4K)."),
			width: z.number().int().positive().max(16_384).nullable().optional(),
			height: z.number().int().positive().max(16_384).nullable().optional(),
			recordedAt: z.number().int().nullable().optional().describe("Start of recording, epoch milliseconds."),
			umid: z
				.string()
				.regex(/^[0-9A-Fa-f]{64}$/)
				.nullable()
				.optional()
				.describe("SMPTE UMID of the clip (Sony TargetMaterial)."),
			lut: text(200).nullable().optional().describe("A monitoring LUT the camera recorded alongside."),
		})
		.meta({ id: "CameraMetadata" }),
);
export type CameraMetadata = z.infer<typeof cameraMetadataSchema>;

/** Every field present (null when unknown): what the API stores and returns. */
export type CameraMetadataFull = { [K in keyof CameraMetadata]-?: Exclude<CameraMetadata[K], undefined> };

/** Read on first use, so loading this module doesn't build the schema. */
let cameraKeys: (keyof CameraMetadata)[] | undefined;

/** Fills absent fields with null so stored and returned objects always have every key. */
export function normalizeCamera(input: CameraMetadata): CameraMetadataFull {
	cameraKeys ??= Object.keys(cameraMetadataSchema.shape) as (keyof CameraMetadata)[];
	const out = {} as Record<string, unknown>;
	for (const key of cameraKeys) out[key] = input[key] ?? null;
	return out as CameraMetadataFull;
}

// ---------------------------------------------------------------------------
// Frame rates

/** 23.976 -> { num: 24000, den: 1001 }; 25 -> { num: 25, den: 1 }. */
export function rationalRate(rate: number): { num: number; den: number } {
	const nominal = Math.round(rate);
	if (Math.abs(rate - nominal) < 0.001) return { num: nominal, den: 1 };
	const ntsc = Math.round((rate * 1001) / 1000);
	if (Math.abs(rate - (ntsc * 1000) / 1001) < 0.01) return { num: ntsc * 1000, den: 1001 };
	return { num: Math.round(rate * 1000), den: 1000 };
}

/** The exact rate a nominal one stands for: 23.98 or 23.976 -> 24000/1001. */
export function exactRate(rate: number): number {
	const { num, den } = rationalRate(rate);
	return num / den;
}

/** "23.98p" / "59.94i" / "25p" / "119.88" -> frames per second (exact NTSC rates). null if unreadable. */
export function parseSonyFps(value: string | null | undefined): number | null {
	if (!value) return null;
	const match = /^(\d+(?:\.\d+)?)\s*[pPiI]?$/.exec(value.trim());
	if (!match?.[1]) return null;
	const rate = Number(match[1]);
	return Number.isFinite(rate) && rate > 0 ? exactRate(rate) : null;
}

// ---------------------------------------------------------------------------
// Source timecode

/** Timecode frames elapsed `seconds` into a clip (half-step rates count one TC frame per two video frames). */
export function timecodeFramesAt(seconds: number, frameRate: number, timecodeRate: number): number {
	const exact = exactRate(frameRate);
	const perVideoFrame = timecodeRate / Math.round(exact);
	return Math.floor(Math.max(0, seconds) * exact * perVideoFrame + 1e-6);
}

/** The timecode rate to use for a camera record (or a plain frame rate when there is none). */
export function timecodeRateOf(
	camera: Pick<CameraMetadata, "timecodeRate" | "dropFrame" | "frameRate">,
	fallbackFps: number | null,
): TimecodeRate | null {
	const fps =
		camera.timecodeRate ??
		(camera.frameRate ? Math.round(camera.frameRate) : null) ??
		(fallbackFps ? Math.round(fallbackFps) : null);
	if (!fps) return null;
	return { timecodeRate: fps, dropFrame: camera.dropFrame ?? false };
}

/**
 * Source timecode `seconds` into a file: its start timecode plus the elapsed
 * frames at the file's rate. null without a start timecode or a rate.
 */
export function sourceTimecodeAt(
	camera:
		| Pick<CameraMetadata, "startTimecode" | "timecodeRate" | "dropFrame" | "frameRate">
		| null
		| undefined,
	seconds: number,
	fallbackFrameRate: number | null = null,
): string | null {
	if (!camera?.startTimecode) return null;
	const rate = timecodeRateOf(camera, fallbackFrameRate);
	// Drop-frame timecode only exists for the NTSC rates (29.97, 59.94).
	const frameRate =
		camera.frameRate ??
		fallbackFrameRate ??
		(rate ? (rate.dropFrame ? (rate.timecodeRate * 1000) / 1001 : rate.timecodeRate) : null);
	if (!rate || !frameRate) return null;
	const start = timecodeToFrames(camera.startTimecode, rate);
	if (start === null) return null;
	return framesToTimecode(start + timecodeFramesAt(seconds, frameRate, rate.timecodeRate), rate);
}

// ---------------------------------------------------------------------------
// Sony NonRealTimeMeta (XAVC sidecar, e.g. C0040M01.XML)
//
// <LtcChange frameCount="0" value="12410300" status="increment"/>: the value is
// the SMPTE 12M time address as four BCD bytes, frames first:
// FF SS MM HH = 12 41 03 00 -> 00:03:41:12. Flag bits ride in the tens digits
// (drop frame 0x40 and colour frame 0x80 in the frames byte; field/binary
// group bits in the others) and are masked off.

function attr(xml: string, element: string, name: string): string | null {
	const tag = new RegExp(`<(?:\\w+:)?${element}\\b([^>]*)>`).exec(xml)?.[1];
	if (!tag) return null;
	const value = new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
	return value === undefined ? null : decodeEntities(value);
}

function item(xml: string, name: string): string | null {
	const re = new RegExp(`<(?:\\w+:)?Item\\b[^>]*\\bname="${name}"[^>]*>`);
	const tag = re.exec(xml)?.[0];
	if (!tag) return null;
	const value = /\bvalue="([^"]*)"/.exec(tag)?.[1];
	return value ? decodeEntities(value) : null;
}

function decodeEntities(value: string): string {
	return value
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
		.replace(/&amp;/g, "&");
}

const bcd = (byte: number, tensMask: number) => ((byte >> 4) & tensMask) * 10 + (byte & 0x0f);

/** Sony LtcChange value ("12410300") -> { timecode: "00:03:41:12", dropFrame }. null if malformed. */
export function decodeSonyLtc(
	value: string,
	timecodeRate: number,
): { timecode: string; dropFrame: boolean } | null {
	if (!/^[0-9A-Fa-f]{8}$/.test(value)) return null;
	const bytes = [0, 2, 4, 6].map((i) => Number.parseInt(value.slice(i, i + 2), 16)) as [
		number,
		number,
		number,
		number,
	];
	const frames = bcd(bytes[0], 0x3);
	const seconds = bcd(bytes[1], 0x7);
	const minutes = bcd(bytes[2], 0x7);
	const hours = bcd(bytes[3], 0x3);
	if (frames >= timecodeRate || seconds > 59 || minutes > 59 || hours > 23) return null;
	const dropFrame = (bytes[0] & 0x40) !== 0 && timecodeRate % 30 === 0;
	const pad = (v: number) => String(v).padStart(2, "0");
	return {
		timecode: `${pad(hours)}:${pad(minutes)}:${pad(seconds)}${dropFrame ? ";" : ":"}${pad(frames)}`,
		dropFrame,
	};
}

/** "C0040M01.XML" -> "C0040". null when the name isn't a Sony sidecar name. */
export function sonyClipNameFromSidecar(filename: string): string | null {
	const base = filename.split(/[\\/]/).pop() ?? filename;
	return /^(.+?)M\d{2}\.XML$/i.exec(base)?.[1] ?? null;
}

/**
 * Parses a Sony NonRealTimeMeta XML sidecar. `filename` (the sidecar's name,
 * e.g. C0040M01.XML) gives the clip name. Throws if it isn't NonRealTimeMeta.
 */
export function parseSonyNonRealTimeMeta(xml: string, filename?: string): CameraMetadataFull {
	if (!/<(?:\w+:)?NonRealTimeMeta\b/.test(xml)) {
		throw new Error("Not a Sony NonRealTimeMeta XML file.");
	}
	const captureFps = parseSonyFps(attr(xml, "VideoFrame", "captureFps"));
	const formatFps = parseSonyFps(attr(xml, "VideoFrame", "formatFps")) ?? captureFps;
	const tcFpsAttr = Number(attr(xml, "LtcChangeTable", "tcFps"));
	const halfStep = attr(xml, "LtcChangeTable", "halfStep") === "true";
	const timecodeRate =
		Number.isInteger(tcFpsAttr) && tcFpsAttr > 0
			? tcFpsAttr
			: formatFps
				? Math.round(formatFps) / (halfStep ? 2 : 1)
				: null;

	// The first LtcChange (frameCount 0) is the start timecode.
	let startTimecode: string | null = null;
	let dropFrame: boolean | null = null;
	const firstLtc = /<(?:\w+:)?LtcChange\b[^>]*>/.exec(xml)?.[0];
	const ltcValue = firstLtc ? /\bvalue="([^"]*)"/.exec(firstLtc)?.[1] : undefined;
	if (ltcValue && timecodeRate) {
		const decoded = decodeSonyLtc(ltcValue, timecodeRate);
		if (decoded) {
			startTimecode = decoded.timecode;
			dropFrame = decoded.dropFrame;
		}
	}

	const durationAttr = Number(attr(xml, "Duration", "value"));
	const created = attr(xml, "CreationDate", "value");
	const recordedAt = created ? Date.parse(created) : Number.NaN;
	const width = Number(attr(xml, "VideoLayout", "pixel"));
	const height = Number(attr(xml, "VideoLayout", "numOfVerticalLine"));
	const umid = attr(xml, "TargetMaterial", "umidRef");
	const lut = /<(?:\w+:)?RelatedTo\b[^>]*\brel="LUT"[^>]*>/.exec(xml)?.[0];
	const clipName = filename ? sonyClipNameFromSidecar(filename) : null;

	return normalizeCamera({
		source: "sony_xml",
		clipName,
		reel: clipName,
		startTimecode,
		timecodeRate,
		dropFrame,
		frameRate: formatFps,
		captureFrameRate: captureFps,
		durationFrames: Number.isInteger(durationAttr) && durationAttr >= 0 ? durationAttr : null,
		captureGamma: item(xml, "CaptureGammaEquation"),
		captureGamut: item(xml, "CaptureColorPrimaries"),
		codingEquations: item(xml, "CodingEquations"),
		cameraManufacturer: attr(xml, "Device", "manufacturer"),
		cameraModel: attr(xml, "Device", "modelName"),
		cameraSerial: attr(xml, "Device", "serialNo"),
		lens: attr(xml, "Lens", "modelName"),
		videoCodec: attr(xml, "VideoFrame", "videoCodec"),
		width: Number.isInteger(width) && width > 0 ? width : null,
		height: Number.isInteger(height) && height > 0 ? height : null,
		recordedAt: Number.isFinite(recordedAt) ? recordedAt : null,
		umid: umid && /^[0-9A-Fa-f]{64}$/.test(umid) ? umid.toUpperCase() : null,
		lut: lut ? decodeEntities(/\bfile="([^"]*)"/.exec(lut)?.[1] ?? "") || null : null,
	});
}

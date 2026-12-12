// Camera metadata for an upload (sent as `camera` when the upload starts, and
// again when it completes): source timecode, rate, camera, clip/reel name and
// UMID, so a conform map can relink proxies to the originals by reel + source
// timecode.
//
// Two sources, merged field by field:
// - a Sony XAVC sidecar next to the clip (C0040.MP4 -> C0040M01.XML), parsed
//   by shared/camera.ts: start timecode from LtcChangeTable, rates, camera
//   make/model/serial, lens, UMID, gamma/gamut. It wins where it has a value;
// - ffprobe's container and stream tags: the `timecode` tag of a `tmcd`
//   track (QuickTime, ProRes, Blackmagic Camera) or of Sony's `rtmd` stream,
//   the frame rate, `com.apple.quicktime.make`/`model` (Sony for an XAVC
//   brand), `reel_name`, an MXF `material_package_umid`, the creation date.
//
// Pure apart from reading the sidecar; the caller runs ffprobe.

import { existsSync, readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import {
	type CameraMetadata,
	type CameraMetadataFull,
	cameraMetadataSchema,
	exactRate,
	normalizeCamera,
	parseSonyNonRealTimeMeta,
} from "#shared/camera.ts";
import { sonySidecarPath } from "./proxy.ts";

/** The parts of `ffprobe -show_format -show_streams` JSON this reads. */
export type FfprobeTagsJson = {
	streams?: {
		codec_type?: string;
		codec_tag_string?: string;
		width?: number;
		height?: number;
		avg_frame_rate?: string;
		r_frame_rate?: string;
		nb_frames?: string;
		tags?: Record<string, string | undefined>;
	}[];
	format?: { tags?: Record<string, string | undefined> };
};

const TIMECODE = /^\d{2}:\d{2}:\d{2}[:;]\d{2}$/;

function rate(text: string | undefined): number | null {
	if (!text) return null;
	const [num, den] = text.split("/").map(Number);
	if (!num || !Number.isFinite(num)) return null;
	const value = den ? num / den : num;
	return Number.isFinite(value) && value > 0 ? value : null;
}

function tag(tags: Record<string, string | undefined> | undefined, ...names: string[]): string | null {
	if (!tags) return null;
	const lower = new Map(Object.entries(tags).map(([k, v]) => [k.toLowerCase(), v]));
	for (const name of names) {
		const value = lower.get(name.toLowerCase())?.trim();
		if (value) return value;
	}
	return null;
}

/**
 * The start timecode a container carries: a `tmcd` track's, then any other
 * data stream's (Sony's `rtmd`), then the video stream's, then the file's.
 */
export function probeTimecode(json: FfprobeTagsJson): string | null {
	const streams = json.streams ?? [];
	const ordered = [
		...streams.filter((s) => s.codec_tag_string === "tmcd"),
		...streams.filter((s) => s.codec_type === "data" && s.codec_tag_string !== "tmcd"),
		...streams.filter((s) => s.codec_type === "video"),
	];
	for (const stream of ordered) {
		const tc = tag(stream.tags, "timecode");
		if (tc && TIMECODE.test(tc)) return tc;
	}
	const tc = tag(json.format?.tags, "timecode");
	return tc && TIMECODE.test(tc) ? tc : null;
}

/** Camera metadata from ffprobe tags alone (`source: "probe"`); null fields when unknown. */
export function cameraFromProbe(json: FfprobeTagsJson, filename: string): CameraMetadataFull {
	const video = json.streams?.find((s) => s.codec_type === "video");
	const fmt = json.format?.tags;
	const fps = rate(video?.avg_frame_rate) ?? rate(video?.r_frame_rate);
	const frameRate = fps ? exactRate(fps) : null;
	const startTimecode = probeTimecode(json);
	const reelTag = (json.streams ?? []).map((s) => tag(s.tags, "reel_name")).find(Boolean) ?? null;
	const clipName = tag(fmt, "com.apple.proapps.clipID") ?? basename(filename, extname(filename));
	const umidRaw = tag(fmt, "material_package_umid", "umid")?.replace(/^0x/i, "") ?? null;
	const created = tag(fmt, "com.apple.quicktime.creationdate", "creation_time");
	const recordedAt = created ? Date.parse(created) : Number.NaN;
	const frames = Number(video?.nb_frames);
	const serial = fmt
		? (Object.entries(fmt)
				.find(([k, v]) => /serial(no|number)?$/i.test(k) && v?.trim())?.[1]
				?.trim() ?? null)
		: null;
	return normalizeCamera({
		source: "probe",
		clipName,
		reel: reelTag ?? clipName,
		startTimecode,
		timecodeRate: frameRate ? Math.round(frameRate) : null,
		dropFrame: startTimecode ? startTimecode.includes(";") : null,
		frameRate,
		durationFrames: Number.isInteger(frames) && frames > 0 ? frames : null,
		cameraManufacturer:
			tag(fmt, "com.apple.quicktime.make", "make", "com.apple.proapps.manufacturer") ??
			// XAVC is Sony's own brand (FX3, FX6, A7S III…); the model is only in the sidecar.
			(tag(fmt, "major_brand") === "XAVC" ? "Sony" : null),
		cameraModel: tag(fmt, "com.apple.quicktime.model", "model"),
		cameraSerial: serial,
		width: video?.width ?? null,
		height: video?.height ?? null,
		recordedAt: Number.isFinite(recordedAt) ? recordedAt : null,
		umid: umidRaw && /^[0-9A-Fa-f]{64}$/.test(umidRaw) ? umidRaw.toUpperCase() : null,
	});
}

/** The sidecar's values, with the probe filling what it lacks. */
export function mergeCamera(
	sidecar: CameraMetadataFull | null,
	probed: CameraMetadataFull,
): CameraMetadataFull {
	if (!sidecar) return probed;
	const merged = { ...sidecar } as Record<string, unknown>;
	for (const [key, value] of Object.entries(probed)) {
		if (merged[key] === null || merged[key] === undefined) merged[key] = value;
	}
	merged.source = "sony_xml";
	// A sidecar's rates go with its timecode; don't mix in the probe's.
	if (sidecar.startTimecode) {
		merged.timecodeRate = sidecar.timecodeRate ?? probed.timecodeRate;
		merged.dropFrame = sidecar.dropFrame ?? probed.dropFrame;
	}
	return merged as CameraMetadataFull;
}

/** Worth sending: something a conform or a timeline match can use beyond the file name. */
export function hasCameraInfo(camera: CameraMetadata): boolean {
	return Boolean(camera.startTimecode || camera.cameraModel || camera.cameraManufacturer || camera.umid);
}

export type CameraRead = {
	camera: CameraMetadataFull | null;
	/** Where the values came from, e.g. ["C0040M01.XML", "ffprobe"]. */
	from: string[];
	/** Things worth telling the user (a sidecar that didn't parse, a timecode disagreement). */
	notes: string[];
};

/**
 * Camera metadata for `path`, from its Sony sidecar (if any) and the given
 * ffprobe JSON. Reads only the sidecar; never writes. `camera` is null when
 * neither source says anything useful. Fields the API would reject are
 * dropped rather than failing the upload.
 */
export function readCamera(path: string, probeJson: FfprobeTagsJson | null): CameraRead {
	const notes: string[] = [];
	const from: string[] = [];
	let sidecar: CameraMetadataFull | null = null;
	const sidecarPath = sonySidecarPath(path);
	if (existsSync(sidecarPath)) {
		try {
			sidecar = parseSonyNonRealTimeMeta(readFileSync(sidecarPath, "utf8"), basename(sidecarPath));
			from.push(basename(sidecarPath));
		} catch (error) {
			notes.push(`${basename(sidecarPath)} unreadable (${error instanceof Error ? error.message : error})`);
		}
	}
	const probed = probeJson ? cameraFromProbe(probeJson, basename(path)) : null;
	if (probed && hasCameraInfo(probed)) from.push("ffprobe");
	if (sidecar?.startTimecode && probed?.startTimecode && sidecar.startTimecode !== probed.startTimecode) {
		notes.push(
			`sidecar timecode ${sidecar.startTimecode} differs from the file's ${probed.startTimecode}; using the sidecar's`,
		);
	}
	const merged = probed ? mergeCamera(sidecar, probed) : sidecar;
	if (!merged || !hasCameraInfo(merged)) return { camera: null, from: [], notes };
	return { camera: sanitize(merged, notes), from, notes };
}

/** Drops (to null) any field the API's schema would refuse. */
function sanitize(camera: CameraMetadataFull, notes: string[]): CameraMetadataFull {
	if (cameraMetadataSchema.safeParse(camera).success) return camera;
	const out = { ...camera } as Record<string, unknown>;
	for (const key of Object.keys(out)) {
		const one = cameraMetadataSchema.pick({ [key]: true } as never).safeParse({ [key]: out[key] });
		if (!one.success) {
			notes.push(`dropped camera.${key} (${JSON.stringify(out[key])}): not a value the API accepts`);
			out[key] = null;
		}
	}
	return out as CameraMetadataFull;
}

/** One line for the upload log: "00:18:40:00 @ 24, Sony ILME-FX3A #00000001 (C0040M01.XML)". */
export function describeCamera(read: CameraRead): string {
	const c = read.camera;
	if (!c) return "no camera metadata";
	const parts = [
		c.startTimecode ? `TC ${c.startTimecode}${c.timecodeRate ? ` @ ${c.timecodeRate}` : ""}` : "no timecode",
		[c.cameraManufacturer, c.cameraModel].filter(Boolean).join(" ") || null,
		c.cameraSerial ? `#${c.cameraSerial}` : null,
		c.reel ? `reel ${c.reel}` : null,
		c.umid ? "UMID" : null,
	].filter(Boolean);
	return `${parts.join(", ")} (${read.from.join(" + ")})`;
}

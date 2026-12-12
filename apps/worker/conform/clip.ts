// One clip of a conform map, from its rows (pure; no I/O): the camera names,
// source timecode, technical metadata and checksums an NLE relinks by, plus
// where its proxy comes from. URLs are signed by the caller (apps/worker/api/conform.ts).

import { type CameraMetadata, exactRate, timecodeRateOf } from "#shared/camera.ts";
import type { ConformClip, ConformProxy } from "#shared/operations/conform.ts";
import { framesToTimecode, type TimecodeRate, timecodeToFrames } from "#shared/timecode.ts";
import { parseCamera } from "../api/mappers.ts";
import type { VideoFileRow, VideoRow } from "../db/client.ts";
import type { proxyRenditions } from "../db/schema/conform.ts";

export type RenditionRow = typeof proxyRenditions.$inferSelect;

/** Where a ready proxy's bytes are: an R2 object or a Mux static rendition. */
export type ProxyLocation =
	| { kind: "file"; key: string; filename: string }
	| { kind: "rendition"; playbackId: string; renditionName: string; filename: string }
	| null;

export type ClipRows = {
	video: VideoRow;
	source: VideoFileRow | undefined;
	proxyFile: VideoFileRow | undefined;
	rendition: RenditionRow | undefined;
	folderPath: string;
};

const stemOf = (name: string) => name.replace(/\.[^./\\]+$/, "") || name;
const extOf = (name: string | null | undefined) => {
	const match = /\.([A-Za-z0-9]{1,8})$/.exec(name ?? "");
	return match?.[1] ? match[1].toLowerCase() : null;
};

/** Normalised start frames, or null without a usable start timecode. */
function startFrames(camera: CameraMetadata | null, rate: TimecodeRate | null): number | null {
	if (!camera?.startTimecode || !rate) return null;
	return timecodeToFrames(camera.startTimecode, rate);
}

/** Video frames -> timecode frames (half-step rates count one TC frame per two video frames). */
function toTimecodeFrames(videoFrames: number, frameRate: number, rate: TimecodeRate): number {
	return Math.round((videoFrames * rate.timecodeRate) / Math.round(exactRate(frameRate)));
}

const MISSING: ConformProxy = {
	status: "missing",
	source: null,
	filename: null,
	sizeBytes: null,
	width: null,
	height: null,
	url: null,
	expiresAt: null,
	detail: "No proxy file. POST /conform/proxies makes an MP4 of the review encode.",
};

/** The proxy's state (url unsigned) and, when ready, where to sign it from. */
export function proxyOf(
	rows: ClipRows,
	originalStem: string,
): { proxy: ConformProxy; location: ProxyLocation } {
	const { video, proxyFile, rendition } = rows;
	const base = { ...MISSING, detail: null };
	if (proxyFile?.status === "ready" && proxyFile.key) {
		const filename = `${originalStem}.${extOf(proxyFile.filename) ?? extOf(proxyFile.key) ?? "mp4"}`;
		return {
			proxy: {
				...base,
				status: "ready",
				source: "file",
				filename,
				sizeBytes: proxyFile.sizeBytes,
				width: proxyFile.width,
				height: proxyFile.height,
			},
			location: { kind: "file", key: proxyFile.key, filename },
		};
	}
	if (proxyFile?.status === "uploading") {
		return {
			proxy: { ...base, status: "preparing", source: "file", detail: "The proxy file is still uploading." },
			location: null,
		};
	}
	// A rendition of an older asset (before a reprocess) is gone with it.
	const current = rendition && rendition.muxAssetId === video.muxAssetId ? rendition : undefined;
	if (current) {
		const filename = `${originalStem}.mp4`;
		if (current.status === "ready" && current.renditionName && video.muxPlaybackId) {
			return {
				proxy: {
					...base,
					status: "ready",
					source: "rendition",
					filename,
					sizeBytes: current.sizeBytes,
					width: current.width,
					height: current.height,
				},
				location: {
					kind: "rendition",
					playbackId: video.muxPlaybackId,
					renditionName: current.renditionName,
					filename,
				},
			};
		}
		if (current.status === "preparing") {
			return { proxy: { ...base, status: "preparing", source: "rendition", filename }, location: null };
		}
		return {
			proxy: {
				...base,
				status: "unavailable",
				source: "rendition",
				detail: current.error ?? "Mux couldn't make the MP4 rendition.",
			},
			location: null,
		};
	}
	if (video.status !== "ready" || !video.muxAssetId || !video.muxPlaybackId) {
		return {
			proxy: {
				...MISSING,
				status: "unavailable",
				detail:
					video.status === "failed"
						? "The review encode failed, so there is nothing to make a proxy from."
						: "No proxy file, and the review encode isn't ready yet.",
			},
			location: null,
		};
	}
	return { proxy: MISSING, location: null };
}

/** The clip without signed URLs (the caller fills proxy.url and original.url). */
export function buildClip(rows: ClipRows): { clip: ConformClip; location: ProxyLocation } {
	const { video, source, proxyFile } = rows;
	const camera = parseCamera(source?.camera) ?? parseCamera(proxyFile?.camera);
	const originalName = source?.filename ?? null;
	const stem = stemOf(originalName ?? camera?.clipName ?? video.title);
	const frameRate = camera?.frameRate ?? video.frameRate ?? null;
	const rate = camera ? timecodeRateOf(camera, frameRate) : frameRate ? timecodeRateOf({}, frameRate) : null;
	const durationFrames =
		camera?.durationFrames ??
		(video.durationSeconds !== null && frameRate
			? Math.round(video.durationSeconds * exactRate(frameRate))
			: null);
	const durationSeconds =
		video.durationSeconds ??
		(durationFrames !== null && frameRate ? durationFrames / exactRate(frameRate) : null);
	const start = startFrames(camera, rate);
	const startTimecode = start !== null && rate ? framesToTimecode(start, rate) : null;
	const endTimecode =
		start !== null && rate && durationFrames !== null && frameRate
			? framesToTimecode(start + toTimecodeFrames(durationFrames, frameRate, rate), rate)
			: null;
	const { proxy, location } = proxyOf(rows, stem);
	const clip: ConformClip = {
		videoId: video.id,
		title: video.title,
		kind: video.kind,
		folderId: video.projectId,
		folderPath: rows.folderPath,
		reel: camera?.reel ?? camera?.clipName ?? stem,
		clipName: camera?.clipName ?? stem,
		startTimecode,
		endTimecode,
		timecodeRate: rate?.timecodeRate ?? null,
		dropFrame: rate?.dropFrame ?? false,
		frameRate: frameRate === null ? null : Math.round(frameRate * 1000) / 1000,
		durationSeconds: durationSeconds === null ? null : Math.round(durationSeconds * 1000) / 1000,
		durationFrames,
		width: camera?.width ?? source?.width ?? video.width ?? null,
		height: camera?.height ?? source?.height ?? video.height ?? null,
		codec: camera?.videoCodec ?? video.codec ?? null,
		camera: camera?.cameraModel ?? null,
		umid: camera?.umid ?? null,
		original: {
			status: source?.status ?? "missing",
			filename: originalName,
			sizeBytes: source?.sizeBytes ?? null,
			sha256: source?.sha256 ?? null,
			verification: source?.sha256VerifyResult ?? null,
			verifiedAt: source?.sha256VerifiedAt ?? null,
			storageClass: source?.status === "ready" ? source.storageClass : null,
			url: null,
			expiresAt: null,
		},
		proxy,
	};
	return { clip, location };
}

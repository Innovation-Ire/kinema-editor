// Conform map files: CSV (every field, one row per clip) and Avid ALE.
//
// ALE (Avid Log Exchange): plain text in three sections. "Heading" holds
// FIELD_DELIM TABS, VIDEO_FORMAT and FPS (one rate per file); "Column" is one
// tab-separated line of column names; "Data" is one tab-separated line per
// clip. Avid needs Name, Tracks, Start, End and Tape; Source File lets Avid
// and Resolve relink by file name, and the rest rides along as clip
// metadata. Start/End are source timecode with End exclusive. Values never
// contain tabs or line breaks (they'd shift the columns), so those become
// spaces. Resolve (File → Import → ALE) and Premiere (bins) read the same file.

import { exactRate, rationalRate } from "#shared/camera.ts";
import type { ConformClip } from "#shared/operations/conform.ts";
import { framesToTimecode } from "#shared/timecode.ts";
import { toCsv } from "../timeline/csv.ts";

export const CONFORM_CSV_HEADER = [
	"video_id",
	"title",
	"kind",
	"folder_path",
	"reel",
	"clip_name",
	"original_filename",
	"start_timecode",
	"end_timecode",
	"timecode_rate",
	"drop_frame",
	"fps",
	"duration_seconds",
	"duration_frames",
	"width",
	"height",
	"codec",
	"camera",
	"umid",
	"original_status",
	"original_size_bytes",
	"sha256",
	"verification",
	"proxy_status",
	"proxy_source",
	"proxy_filename",
	"proxy_size_bytes",
	"proxy_url",
	"original_url",
	"urls_expire_at",
] as const;

const text = (value: string | number | boolean | null | undefined) =>
	value === null || value === undefined ? "" : String(value);

export function conformCsv(clips: readonly ConformClip[]): string {
	const rows = clips.map((c) => {
		const expires = c.proxy.expiresAt ?? c.original.expiresAt;
		return [
			c.videoId,
			c.title,
			c.kind,
			c.folderPath,
			c.reel,
			c.clipName,
			c.original.filename,
			c.startTimecode,
			c.endTimecode,
			c.timecodeRate,
			c.dropFrame,
			c.frameRate,
			c.durationSeconds,
			c.durationFrames,
			c.width,
			c.height,
			c.codec,
			c.camera,
			c.umid,
			c.original.status,
			c.original.sizeBytes,
			c.original.sha256,
			c.original.verification,
			c.proxy.status,
			c.proxy.source,
			c.proxy.filename,
			c.proxy.sizeBytes,
			c.proxy.url,
			c.original.url,
			expires === null ? null : new Date(expires).toISOString(),
		].map(text);
	});
	return toCsv(CONFORM_CSV_HEADER, rows);
}

// ---------------------------------------------------------------------------
// ALE

/** 23.976 -> "23.976", 29.97 -> "29.97", 25 -> "25". */
export function aleFps(frameRate: number): string {
	const { num, den } = rationalRate(frameRate);
	if (den === 1) return String(num);
	return String(Math.round((num / den) * 1000) / 1000);
}

/** Avid's VIDEO_FORMAT: 1080 and 720 for HD rasters, else CUSTOM (UHD, DCI, vertical). */
export function aleVideoFormat(height: number | null): string {
	if (height === 1080) return "1080";
	if (height === 720) return "720";
	return "CUSTOM";
}

/** The most common value, ignoring nulls (ties: first seen). */
function mostCommon<T>(values: readonly (T | null)[]): T | null {
	const counts = new Map<T, number>();
	for (const v of values) if (v !== null) counts.set(v, (counts.get(v) ?? 0) + 1);
	let best: T | null = null;
	let bestCount = 0;
	for (const [v, n] of counts) {
		if (n > bestCount) {
			best = v;
			bestCount = n;
		}
	}
	return best;
}

const cell = (value: string | number | null | undefined) =>
	value === null || value === undefined ? "" : String(value).replace(/[\t\r\n]+/g, " ");

export const ALE_COLUMNS = [
	"Name",
	"Tracks",
	"Start",
	"End",
	"Tape",
	"Source File",
	"Clip Name",
	"Frames",
	"FPS",
	"Resolution",
	"Codec",
	"Camera",
	"UMID",
	"Proxy File",
	"SHA256",
	"Kinema Video ID",
] as const;

/**
 * An ALE for the clips. The heading's FPS is the most common rate; clips at
 * another rate keep their own in the FPS column. A clip without a start
 * timecode starts at 00:00:00:00 (Avid requires Start). Tracks is VA1A2:
 * camera files carry picture and (at least) two audio channels.
 */
export function conformAle(clips: readonly ConformClip[]): string {
	const rate = mostCommon(clips.map((c) => c.frameRate)) ?? 24;
	const height = mostCommon(clips.map((c) => c.height));
	const lines = [
		"Heading",
		"FIELD_DELIM\tTABS",
		`VIDEO_FORMAT\t${aleVideoFormat(height)}`,
		"AUDIO_FORMAT\t48khz",
		`FPS\t${aleFps(rate)}`,
		"",
		"Column",
		ALE_COLUMNS.join("\t"),
		"",
		"Data",
	];
	for (const c of clips) {
		const zero = c.dropFrame ? "00:00:00;00" : "00:00:00:00";
		// No camera timecode: the clip runs from 00:00:00:00 for its length.
		const end =
			c.endTimecode ??
			(c.timecodeRate && c.frameRate && c.durationFrames !== null
				? framesToTimecode(
						Math.round((c.durationFrames * c.timecodeRate) / Math.round(exactRate(c.frameRate))),
						{ timecodeRate: c.timecodeRate, dropFrame: c.dropFrame },
					)
				: null);
		lines.push(
			[
				c.clipName,
				"VA1A2",
				c.startTimecode ?? zero,
				end,
				c.reel,
				c.original.filename,
				c.clipName,
				c.durationFrames,
				c.frameRate === null ? null : aleFps(c.frameRate),
				c.width && c.height ? `${c.width}x${c.height}` : null,
				c.codec,
				c.camera,
				c.umid,
				c.proxy.filename,
				c.original.sha256,
				c.videoId,
			]
				.map(cell)
				.join("\t"),
		);
	}
	return `${lines.join("\n")}\n`;
}

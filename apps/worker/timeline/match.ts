// Matching an imported timeline's clips to raw camera files.
//
// Order of evidence: UMID; then name + timecode containment (the clip's
// source range lies inside the candidate's [start TC, start TC + length]);
// then name alone, reading the range as relative to the file's start (an
// OTIO written without timecode) when it fits inside [0, length]. Names
// compare case-insensitively with a trailing extension ignored ("C0013",
// "c0013.mp4"); anything else must match exactly ("C0013.MP4 (proxy)" is not
// "C0013"). Camera clip numbers repeat across cards and days, so when several
// candidates share a name the one whose timecode contains the range wins;
// otherwise the clip is left unmatched as "ambiguous" with the candidates.

import type { CameraMetadataFull } from "#shared/camera.ts";
import { exactRate } from "#shared/camera.ts";
import { timecodeToFrames } from "#shared/timecode.ts";
import { stripExtension } from "./text.ts";
import type { ParsedClip } from "./types.ts";

export type RawCandidate = {
	videoId: string;
	title: string;
	filename: string | null;
	camera: CameraMetadataFull | null;
	durationSeconds: number | null;
	frameRate: number | null;
	folderId: string;
};

export type ClipMatch = {
	clip: ParsedClip;
	videoId: string;
	matchedBy: "umid" | "clip_name_timecode" | "filename_timecode" | "clip_name" | "filename" | "title";
	sourceInSeconds: number;
	sourceOutSeconds: number;
};

export type UnmatchedClip = { clip: ParsedClip; reason: string; candidates: string[] };

/** Reasons a clip is left unmatched. */
export const UNMATCHED_REASON = {
	noCandidate: "no_candidate",
	ambiguous: "ambiguous",
	outsideSource: "outside_source_range",
} as const;

type NameKind = "clip_name" | "filename" | "title";
const KIND_RANK: Record<NameKind, number> = { clip_name: 0, filename: 1, title: 2 };

/** Frames of slack when testing containment (rounding in NLE exports). */
const SLACK_FRAMES = 1;

const normalise = (name: string) => stripExtension(name.trim()).toLowerCase();

type Prepared = {
	candidate: RawCandidate;
	names: Map<string, NameKind>;
	/** Timecode frames per second as counted (24 for 23.976). */
	timecodeRate: number;
	/** Real timecode frames per second (24000/1001 for 23.976). */
	realRate: number;
	/** Start timecode in frames, when known. */
	start: number | null;
	/** Length in timecode frames, when known. */
	length: number | null;
	umid: string | null;
};

function prepare(candidate: RawCandidate): Prepared {
	const camera = candidate.camera;
	const names = new Map<string, NameKind>();
	const add = (value: string | null | undefined, kind: NameKind) => {
		if (!value?.trim()) return;
		const key = normalise(value);
		const existing = names.get(key);
		if (!existing || KIND_RANK[kind] < KIND_RANK[existing]) names.set(key, kind);
	};
	add(camera?.clipName, "clip_name");
	add(camera?.reel, "clip_name");
	add(candidate.filename, "filename");
	add(candidate.title, "title");

	const playback = camera?.frameRate ?? candidate.frameRate ?? null;
	const nominalVideo = playback ? Math.round(exactRate(playback)) : null;
	const timecodeRate = camera?.timecodeRate ?? nominalVideo ?? 24;
	// Timecode frames tick at timecodeRate / nominal of the real video rate.
	const realRate =
		playback && nominalVideo ? (timecodeRate * exactRate(playback)) / nominalVideo : timecodeRate;
	const start = camera?.startTimecode
		? timecodeToFrames(camera.startTimecode, { timecodeRate, dropFrame: camera.dropFrame ?? false })
		: null;
	let length: number | null = null;
	if (camera?.durationFrames != null && nominalVideo)
		length = (camera.durationFrames * timecodeRate) / nominalVideo;
	else if (camera?.durationFrames != null) length = camera.durationFrames;
	else if (candidate.durationSeconds != null) length = candidate.durationSeconds * realRate;
	return {
		candidate,
		names,
		timecodeRate,
		realRate,
		start,
		length,
		umid: camera?.umid ? camera.umid.toUpperCase() : null,
	};
}

/** The clip's range in the candidate's timecode frames. */
function rangeIn(clip: ParsedClip, prepared: Prepared): { in: number; out: number } {
	const scale = prepared.timecodeRate / clip.timecodeRate;
	return { in: clip.sourceIn * scale, out: clip.sourceOut * scale };
}

function containsByTimecode(clip: ParsedClip, prepared: Prepared): boolean {
	if (prepared.start === null) return false;
	const range = rangeIn(clip, prepared);
	const end = prepared.length === null ? Number.POSITIVE_INFINITY : prepared.start + prepared.length;
	return range.in >= prepared.start - SLACK_FRAMES && range.out <= end + SLACK_FRAMES;
}

function fitsRelative(clip: ParsedClip, prepared: Prepared): boolean {
	const range = rangeIn(clip, prepared);
	return range.in >= 0 && (prepared.length === null || range.out <= prepared.length + SLACK_FRAMES);
}

function secondsFor(clip: ParsedClip, prepared: Prepared, byTimecode: boolean): { in: number; out: number } {
	const range = rangeIn(clip, prepared);
	const origin = byTimecode && prepared.start !== null ? prepared.start : 0;
	let start = Math.max(0, (range.in - origin) / prepared.realRate);
	let end = Math.max(start, (range.out - origin) / prepared.realRate);
	if (prepared.length !== null) {
		const max = prepared.length / prepared.realRate;
		start = Math.min(start, max);
		end = Math.min(end, max);
	}
	const round = (value: number) => Math.round(value * 1e6) / 1e6;
	return { in: round(start), out: round(end) };
}

function clipNames(clip: ParsedClip): string[] {
	return [clip.name, clip.reel, clip.filename].filter((v): v is string => !!v?.trim()).map(normalise);
}

/** The strongest way a candidate's names match the clip's, or null. */
function nameKind(clip: ParsedClip, prepared: Prepared): NameKind | null {
	let best: NameKind | null = null;
	for (const name of clipNames(clip)) {
		const kind = prepared.names.get(name);
		if (kind && (!best || KIND_RANK[kind] < KIND_RANK[best])) best = kind;
	}
	return best;
}

function matchOne(clip: ParsedClip, prepared: readonly Prepared[]): ClipMatch | UnmatchedClip {
	const made = (p: Prepared, matchedBy: ClipMatch["matchedBy"], byTimecode: boolean): ClipMatch => {
		const seconds = secondsFor(clip, p, byTimecode);
		return {
			clip,
			videoId: p.candidate.videoId,
			matchedBy,
			sourceInSeconds: seconds.in,
			sourceOutSeconds: seconds.out,
		};
	};

	// 1. UMID (a 64-digit basic UMID also matches the start of a 128-digit extended one).
	const umid = clip.umid?.toUpperCase().replace(/[^0-9A-F]/g, "") ?? "";
	if (umid.length >= 64) {
		const byUmid = prepared.filter(
			(p) => p.umid && (umid === p.umid || umid.startsWith(p.umid) || p.umid.startsWith(umid)),
		);
		if (byUmid.length === 1 && byUmid[0]) {
			const p = byUmid[0];
			return made(p, "umid", containsByTimecode(clip, p));
		}
		if (byUmid.length > 1) {
			const timed = byUmid.filter((p) => containsByTimecode(clip, p));
			if (timed.length === 1 && timed[0]) return made(timed[0], "umid", true);
		}
	}

	// 2. Names.
	const named = prepared
		.map((p) => ({ p, kind: nameKind(clip, p) }))
		.filter((entry): entry is { p: Prepared; kind: NameKind } => entry.kind !== null);
	if (named.length === 0) return { clip, reason: UNMATCHED_REASON.noCandidate, candidates: [] };
	const ids = named.map((entry) => entry.p.candidate.videoId);

	const timed = named.filter((entry) => containsByTimecode(clip, entry.p));
	if (timed.length > 0) {
		const bestRank = Math.min(...timed.map((entry) => KIND_RANK[entry.kind]));
		const best = timed.filter((entry) => KIND_RANK[entry.kind] === bestRank);
		if (best.length === 1 && best[0]) {
			const { p, kind } = best[0];
			return made(p, kind === "title" ? "title" : `${kind}_timecode`, true);
		}
		return {
			clip,
			reason: UNMATCHED_REASON.ambiguous,
			candidates: best.map((entry) => entry.p.candidate.videoId),
		};
	}

	if (named.length > 1) return { clip, reason: UNMATCHED_REASON.ambiguous, candidates: ids };
	const only = named[0];
	if (!only) return { clip, reason: UNMATCHED_REASON.noCandidate, candidates: [] };
	// Name only: the range is read as relative to the start of the file (no usable timecode).
	if (fitsRelative(clip, only.p)) return made(only.p, only.kind, false);
	return { clip, reason: UNMATCHED_REASON.outsideSource, candidates: ids };
}

export function matchClips(
	clips: ParsedClip[],
	candidates: RawCandidate[],
): { matched: ClipMatch[]; unmatched: UnmatchedClip[] } {
	const prepared = candidates.map(prepare);
	const matched: ClipMatch[] = [];
	const unmatched: UnmatchedClip[] = [];
	for (const clip of clips) {
		const result = matchOne(clip, prepared);
		if ("videoId" in result) matched.push(result);
		else unmatched.push(result);
	}
	return { matched, unmatched };
}

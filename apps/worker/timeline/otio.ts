// OpenTimelineIO JSON ("otio_json"): writer for a timeline (model.ts: review
// notes, stringouts) and reader for edit timelines.
//
// Writer: Timeline.1 > Stack.1 > Track.1 (Video, "V1") > a Clip.2 per clip
// whose DEFAULT_MEDIA is an ExternalReference.1 to the file name (a
// MissingReference.1 when it isn't known). Keys and fields are the ones the
// official library writes (OpenTimelineIO 0.17+: Item.color, and
// available_image_bounds on references). Values are frames at each clip's
// rate; global_start_time is the record start at the timeline's rate.
//
// Markers are Marker.2 on the CLIP only, with marked_range in the clip's media
// time. Markers on a clip travel with the source into any later cut and are
// what Premiere's OTIO support carries ("clip markers: start time, duration,
// comments, name, color", Adobe's OTIO beta notes). Markers on the top-level
// Stack are the timeline's own markers (the OTIO fcp_xml adapter maps FCP7
// sequence markers there); writing both would show every note twice in
// Resolve and Premiere, so they are not duplicated.
//
// Reader: Timeline.1 (or a SerializableCollection.1 holding one), Stack.1 and
// Track.1 at any depth, Clip.1 (media_reference) and Clip.2
// (media_references + active_media_reference_key). Gaps, transitions,
// generators and disabled clips are skipped; audio clips that repeat a video
// clip's source range are dropped.

import type { ClipMarker, FrameRange, Timeline, TimelineClip } from "./model.ts";
import { AUDIO_TRACK_PREFIX, dedupeAudio } from "./parsed.ts";
import { basename } from "./text.ts";
import { MAX_TIMELINE_ITEMS, type ParsedClip, type ParsedTimeline, TimelineParseError } from "./types.ts";

// ---------------------------------------------------------------------------
// Writer

type OtioObject = Record<string, unknown>;

const rationalTime = (value: number, rate: number): OtioObject => ({
	OTIO_SCHEMA: "RationalTime.1",
	rate,
	value,
});
const timeRange = (range: FrameRange, rate: number): OtioObject => ({
	OTIO_SCHEMA: "TimeRange.1",
	duration: rationalTime(range.duration, rate),
	start_time: rationalTime(range.start, rate),
});
const ITEM_DEFAULTS = { effects: [], markers: [], enabled: true, color: null };

function otioMarker(marker: ClipMarker, rate: number): OtioObject {
	return {
		OTIO_SCHEMA: "Marker.2",
		metadata: marker.metadata,
		name: marker.name,
		color: marker.color,
		marked_range: timeRange(marker.range, rate),
		comment: marker.comment,
	};
}

function otioClip(clip: TimelineClip): OtioObject {
	const media = clip.media;
	const available = media.available ? timeRange(media.available, clip.rate) : null;
	const reference: OtioObject = media.file
		? {
				OTIO_SCHEMA: "ExternalReference.1",
				metadata: {},
				name: media.name,
				available_range: available,
				available_image_bounds: null,
				target_url: media.file,
			}
		: {
				OTIO_SCHEMA: "MissingReference.1",
				metadata: {},
				name: media.name,
				available_range: available,
				available_image_bounds: null,
			};
	return {
		OTIO_SCHEMA: "Clip.2",
		metadata: clip.metadata,
		name: clip.name,
		source_range: timeRange(clip.source, clip.rate),
		...ITEM_DEFAULTS,
		markers: clip.markers.map((marker) => otioMarker(marker, clip.rate)),
		media_references: { DEFAULT_MEDIA: reference },
		active_media_reference_key: "DEFAULT_MEDIA",
	};
}

/** OTIO JSON for a timeline. Serialise with JSON.stringify. */
export function toOtio(timeline: Timeline): Record<string, unknown> {
	return {
		OTIO_SCHEMA: "Timeline.1",
		metadata: timeline.metadata,
		name: timeline.name,
		global_start_time: rationalTime(timeline.startFrame, timeline.rate),
		tracks: {
			OTIO_SCHEMA: "Stack.1",
			metadata: {},
			name: "tracks",
			source_range: null,
			...ITEM_DEFAULTS,
			children: [
				{
					OTIO_SCHEMA: "Track.1",
					metadata: {},
					name: "V1",
					source_range: null,
					...ITEM_DEFAULTS,
					children: timeline.clips.map(otioClip),
					kind: "Video",
				},
			],
		},
	};
}

// ---------------------------------------------------------------------------
// Reader

/** Deepest Stack/Track nesting read. */
const MAX_DEPTH = 64;

type Node = Record<string, unknown>;
type Time = { value: number; rate: number };
type Range = { start: Time; duration: Time };

const isNode = (value: unknown): value is Node =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const schemaOf = (node: Node): string => (typeof node.OTIO_SCHEMA === "string" ? node.OTIO_SCHEMA : "");
const schemaName = (node: Node): string => schemaOf(node).split(".")[0] ?? "";
const seconds = (time: Time): number => time.value / time.rate;

function readTime(value: unknown, where: string): Time {
	if (!isNode(value) || typeof value.value !== "number" || typeof value.rate !== "number") {
		throw new TimelineParseError(`${where}: expected a RationalTime with numeric value and rate.`);
	}
	if (!Number.isFinite(value.value) || !Number.isFinite(value.rate) || value.rate <= 0) {
		throw new TimelineParseError(`${where}: RationalTime needs a finite value and a positive rate.`);
	}
	return { value: value.value, rate: value.rate };
}

function readRange(value: unknown, where: string): Range | null {
	if (value === null || value === undefined) return null;
	if (!isNode(value)) throw new TimelineParseError(`${where}: expected a TimeRange or null.`);
	return {
		start: readTime(value.start_time, `${where}.start_time`),
		duration: readTime(value.duration, `${where}.duration`),
	};
}

const NTSC_DROP_RATES = [30000 / 1001, 60000 / 1001];
const isDropRate = (rate: number) => NTSC_DROP_RATES.some((r) => Math.abs(rate - r) < 0.001);

function stringIn(node: Node, key: string): string | null {
	const value = node[key];
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** A reel name from adapter metadata (cmx_3600.reel, fcp_xml reel, or a plain reel key). */
function reelFrom(metadata: unknown): string | null {
	if (!isNode(metadata)) return null;
	const cmx = metadata.cmx_3600;
	if (isNode(cmx)) {
		const reel = stringIn(cmx, "reel");
		if (reel) return reel;
	}
	for (const key of ["reel", "Reel", "reel_name", "Reel Name", "tape", "Tape"]) {
		const value = stringIn(metadata, key);
		if (value) return value;
	}
	for (const nested of Object.values(metadata)) {
		if (!isNode(nested)) continue;
		for (const key of ["reel", "Reel", "reel_name", "Reel Name", "tape", "Tape"]) {
			const value = stringIn(nested, key);
			if (value) return value;
		}
	}
	return null;
}

/** A SMPTE UMID (64 or 128 hex digits) anywhere in metadata, up to a few levels deep. */
function umidFrom(metadata: unknown, depth = 0): string | null {
	if (!isNode(metadata) || depth > 4) return null;
	for (const [key, value] of Object.entries(metadata)) {
		if (/umid/i.test(key) && typeof value === "string") {
			const hex = value.replace(/^urn:smpte:umid:/i, "").replace(/[.\s-]/g, "");
			if (/^(?:[0-9A-Fa-f]{64}|[0-9A-Fa-f]{128})$/.test(hex)) return hex.toUpperCase();
		}
	}
	for (const value of Object.values(metadata)) {
		const found = umidFrom(value, depth + 1);
		if (found) return found;
	}
	return null;
}

type Walk = {
	clips: ParsedClip[];
	warnings: string[];
	items: number;
	dropFrame: boolean | null;
};

/** The active media reference of a Clip.1 or Clip.2. */
function mediaReferenceOf(clip: Node): Node | null {
	if (isNode(clip.media_references)) {
		const key =
			typeof clip.active_media_reference_key === "string" ? clip.active_media_reference_key : "DEFAULT_MEDIA";
		const ref = clip.media_references[key];
		return isNode(ref) ? ref : null;
	}
	return isNode(clip.media_reference) ? clip.media_reference : null;
}

/** The length of an item in seconds (its trimmed range, else what its children add up to). */
function durationOf(item: Node, where: string, depth: number): number {
	const range = readRange(item.source_range, `${where}.source_range`);
	if (range) return seconds(range.duration);
	const kind = schemaName(item);
	if (kind === "Clip") {
		const ref = mediaReferenceOf(item);
		const available = ref ? readRange(ref.available_range, `${where}.media_reference.available_range`) : null;
		return available ? seconds(available.duration) : 0;
	}
	if (kind !== "Stack" && kind !== "Track") return 0;
	if (depth > MAX_DEPTH) throw new TimelineParseError(`${where}: nested deeper than ${MAX_DEPTH} levels.`);
	const children = Array.isArray(item.children) ? item.children : [];
	let total = 0;
	for (const [index, child] of children.entries()) {
		if (!isNode(child) || schemaName(child) === "Transition") continue;
		const length = durationOf(child, `${where}.children[${index}]`, depth + 1);
		total = kind === "Stack" ? Math.max(total, length) : total + length;
	}
	return total;
}

function readClip(
	walk: Walk,
	clip: Node,
	where: string,
	recordStart: number,
	track: string,
	kind: "video" | "audio",
): void {
	if (clip.enabled === false) {
		walk.warnings.push(`${where}: skipped a disabled clip.`);
		return;
	}
	const ref = mediaReferenceOf(clip);
	const refKind = ref ? schemaName(ref) : "MissingReference";
	if (refKind === "GeneratorReference") return;
	const available = ref ? readRange(ref.available_range, `${where}.media_reference.available_range`) : null;
	const range = readRange(clip.source_range, `${where}.source_range`) ?? available;
	if (!range) {
		walk.warnings.push(`${where}: skipped a clip with neither a source_range nor an available_range.`);
		return;
	}
	const rate = range.start.rate;
	const sourceIn = Math.round(range.start.value);
	const length = Math.round(seconds(range.duration) * rate);
	if (length <= 0) return;

	let filename: string | null = null;
	if (ref && typeof ref.target_url === "string" && ref.target_url) filename = basename(ref.target_url);
	else if (ref && typeof ref.target_url_base === "string") {
		const prefix = typeof ref.name_prefix === "string" ? ref.name_prefix : "";
		const suffix = typeof ref.name_suffix === "string" ? ref.name_suffix : "";
		filename = prefix || suffix ? `${prefix}${suffix}` : null;
	}
	const recordIn = Math.round(recordStart * rate);
	walk.clips.push({
		name: stringIn(clip, "name") ?? (ref ? stringIn(ref, "name") : null),
		reel: reelFrom(clip.metadata) ?? (ref ? reelFrom(ref.metadata) : null),
		filename,
		umid: umidFrom(clip.metadata) ?? (ref ? umidFrom(ref.metadata) : null),
		sourceIn,
		sourceOut: sourceIn + length,
		recordIn,
		recordOut: recordIn + length,
		timecodeRate: Math.max(1, Math.round(rate)),
		dropFrame: walk.dropFrame ?? isDropRate(rate),
		track: kind === "audio" ? `${AUDIO_TRACK_PREFIX}${track}` : track,
	});
	if (walk.clips.length > MAX_TIMELINE_ITEMS) {
		throw new TimelineParseError(`More than ${MAX_TIMELINE_ITEMS} clips; split the timeline.`);
	}
}

/**
 * Reads a composition's children. `placement` is where the composition's
 * first visible instant sits on the record timeline (seconds).
 */
function walkComposition(
	walk: Walk,
	comp: Node,
	where: string,
	placement: number,
	depth: number,
	track: string | null,
	kind: "video" | "audio",
): void {
	if (depth > MAX_DEPTH) throw new TimelineParseError(`${where}: nested deeper than ${MAX_DEPTH} levels.`);
	const isStack = schemaName(comp) === "Stack";
	const trim = readRange(comp.source_range, `${where}.source_range`);
	const origin = placement - (trim ? seconds(trim.start) : 0);
	const children = comp.children;
	if (!Array.isArray(children)) throw new TimelineParseError(`${where}: expected a children array.`);
	let cursor = 0;
	let videoTracks = 0;
	let audioTracks = 0;
	for (const [index, child] of children.entries()) {
		const path = `${where}.children[${index}]`;
		if (!isNode(child)) throw new TimelineParseError(`${path}: expected an object.`);
		walk.items += 1;
		if (walk.items > MAX_TIMELINE_ITEMS * 4) {
			throw new TimelineParseError(`More than ${MAX_TIMELINE_ITEMS * 4} items; split the timeline.`);
		}
		const name = schemaName(child);
		if (name === "Transition") continue;
		const start = isStack ? 0 : cursor;
		const length = durationOf(child, path, depth + 1);
		if (name === "Clip") {
			readClip(walk, child, path, origin + start, track ?? "V1", kind);
		} else if (name === "Track") {
			const childKind = child.kind === "Audio" ? "audio" : child.kind === "Video" ? "video" : kind;
			let label = track;
			if (label === null) {
				const count = childKind === "audio" ? ++audioTracks : ++videoTracks;
				label = stringIn(child, "name") ?? `${childKind === "audio" ? "A" : "V"}${count}`;
			}
			walkComposition(walk, child, path, origin + start, depth + 1, label, childKind);
		} else if (name === "Stack") {
			walkComposition(walk, child, path, origin + start, depth + 1, track, kind);
		} else if (name !== "Gap") {
			walk.warnings.push(`${path}: skipped an unsupported ${schemaOf(child) || "item"}.`);
		}
		if (!isStack) cursor += length;
	}
}

/** Reads OTIO JSON (a parsed object or the JSON text). Throws TimelineParseError when malformed. */
export function parseOtio(value: unknown): ParsedTimeline {
	let root = value;
	if (typeof root === "string") {
		try {
			root = JSON.parse(root);
		} catch (error) {
			throw new TimelineParseError(`Not JSON: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (!isNode(root)) throw new TimelineParseError("Expected an OTIO object.");
	const warnings: string[] = [];
	if (schemaName(root) === "SerializableCollection") {
		const children = Array.isArray(root.children) ? root.children.filter(isNode) : [];
		const timelines = children.filter((child) => schemaName(child) === "Timeline");
		const first = timelines[0];
		if (!first) throw new TimelineParseError("The SerializableCollection holds no Timeline.");
		if (timelines.length > 1)
			warnings.push(`Read the first of ${timelines.length} timelines in the collection.`);
		root = first;
	}
	const top = root as Node;
	const kind = schemaName(top);
	let stack: Node;
	let name: string | null = null;
	let globalStart: Time | null = null;
	let dropFrame: boolean | null = null;
	if (kind === "Timeline") {
		if (!isNode(top.tracks) || schemaName(top.tracks) !== "Stack") {
			throw new TimelineParseError("Timeline.tracks must be a Stack.");
		}
		stack = top.tracks;
		name = stringIn(top, "name");
		globalStart = top.global_start_time == null ? null : readTime(top.global_start_time, "global_start_time");
		const meta = isNode(top.metadata) && isNode(top.metadata.kinema) ? top.metadata.kinema : null;
		if (meta && typeof meta.dropFrame === "boolean") dropFrame = meta.dropFrame;
	} else if (kind === "Stack" || kind === "Track") {
		stack = kind === "Stack" ? top : { OTIO_SCHEMA: "Stack.1", children: [top] };
		name = stringIn(top, "name");
	} else {
		throw new TimelineParseError(
			`Expected a Timeline.1, Stack.1, Track.1 or SerializableCollection.1, got ${schemaOf(top) || "an object without OTIO_SCHEMA"}.`,
		);
	}
	const walk: Walk = { clips: [], warnings, items: 0, dropFrame };
	walkComposition(walk, stack, "tracks", globalStart ? seconds(globalStart) : 0, 0, null, "video");
	const clips = dedupeAudio(walk.clips);
	const rate = globalStart?.rate ?? null;
	const first = clips[0];
	return {
		name,
		timecodeRate: rate ? Math.max(1, Math.round(rate)) : (first?.timecodeRate ?? 24),
		dropFrame: dropFrame ?? (rate ? isDropRate(rate) : (first?.dropFrame ?? false)),
		clips,
		warnings,
	};
}

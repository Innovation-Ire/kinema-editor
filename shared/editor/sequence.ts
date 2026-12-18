import { z } from "zod";
import {
	type ClipPlacement,
	ClipPlacementSchema,
	type EditOperation,
	EditOperationSchema,
	type MediaCollection,
	MediaDescriptorSchema,
	type SequenceDocument,
	SequenceDocumentSchema,
} from "./schema.ts";
import { convertFrames, rangeDuration, timecodeFrames } from "./time.ts";

export class SequenceValidationError extends Error {
	readonly issues: readonly string[];
	constructor(issues: readonly string[]) {
		super(issues.join("; "));
		this.issues = issues;
		this.name = "SequenceValidationError";
	}
}
function freeze<T>(value: T): T {
	if (value && typeof value === "object") {
		for (const item of Object.values(value)) freeze(item);
		Object.freeze(value);
	}
	return value;
}
/** Parse, validate and return a deeply frozen copy; never freeze caller-owned data. */
export function validateSequence(document: unknown, media: MediaCollection): SequenceDocument {
	const doc = SequenceDocumentSchema.parse(document);
	const assets = z.array(MediaDescriptorSchema).parse(media);
	const issues: string[] = [];
	const fail = (message: string) => issues.push(message);
	const mediaById = new Map(assets.map((m) => [m.id, m]));
	if (mediaById.size !== assets.length) fail("Duplicate media IDs are ambiguous");
	const tracks = new Map(doc.tracks.map((t) => [t.id, t]));
	if (tracks.size !== doc.tracks.length) fail("Duplicate track IDs");
	if (doc.tracks.filter((t) => t.role === "picture").length !== 1)
		fail("Exactly one primary picture track is required");
	for (const role of ["linked", "independent"])
		if (doc.tracks.filter((t) => t.role === role).length > 1) fail(`Only one ${role} track is supported`);
	for (const track of doc.tracks)
		if ((track.kind === "video") !== (track.role === "picture")) fail(`Invalid track role: ${track.id}`);
	try {
		timecodeFrames(doc.startTimecode, doc.frameRate, doc.dropFrame);
	} catch (error) {
		fail(String(error));
	}
	if (doc.graphics?.length) {
		const end = Math.max(0, ...doc.clips.map((c) => c.timelineStart + c.duration));
		for (const layer of doc.graphics) {
			if (layer.endFrame <= layer.startFrame || layer.endFrame > end)
				fail("Graphics must fit within the timeline");
			for (const element of layer.elements)
				if (
					(element.kind === "rect" || element.kind === "ellipse") &&
					(element.x + element.width > 1.000001 || element.y + element.height > 1.000001)
				)
					fail("Graphic exceeds the frame");
		}
	}
	const ids = new Set<string>();
	const groups = new Map<string, ClipPlacement[]>();
	for (const clip of doc.clips) {
		if (ids.has(clip.id)) fail(`Duplicate occurrence ID: ${clip.id}`);
		ids.add(clip.id);
		const asset = mediaById.get(clip.mediaId);
		const track = tracks.get(clip.trackId);
		if (!asset) {
			fail(`Missing media: ${clip.mediaId}`);
			continue;
		}
		if (!track) {
			fail(`Unknown track: ${clip.trackId}`);
			continue;
		}
		if (asset.fingerprint !== clip.fingerprint) fail(`Changed original: ${clip.id}`);
		if (clip.sourceOut <= clip.sourceIn || clip.sourceOut > asset.durationFrames)
			fail(`Source range out of bounds: ${clip.id}`);
		if (!Number.isSafeInteger(clip.timelineStart + clip.duration)) fail(`Timeline overflow: ${clip.id}`);
		if (rangeDuration(clip.sourceIn, clip.sourceOut, asset.frameRate, doc.frameRate) !== clip.duration)
			fail(`Duration disagrees with source boundaries: ${clip.id}`);
		if (track.kind === "video" ? !asset.hasVideo : !asset.hasAudio)
			fail(`Missing ${track.kind} stream: ${clip.id}`);
		if (track.kind === "video" && clip.gainDb !== 0) fail(`Gain belongs on an audio placement: ${clip.id}`);
		if (track.role === "independent" && clip.linkedGroupId !== null)
			fail(`Independent audio cannot be linked: ${clip.id}`);
		if (asset.sourceTimecode) {
			try {
				timecodeFrames(asset.sourceTimecode, asset.frameRate);
			} catch (error) {
				fail(String(error));
			}
		}
		if (clip.linkedGroupId) {
			const group = groups.get(clip.linkedGroupId) ?? [];
			group.push(clip);
			groups.set(clip.linkedGroupId, group);
		}
	}
	for (const [id, group] of groups) {
		const first = group[0];
		if (
			!first ||
			group.length !== 2 ||
			new Set(group.map((c) => tracks.get(c.trackId)?.role)).size !== 2 ||
			!group.some((c) => tracks.get(c.trackId)?.role === "linked")
		) {
			fail(`Linked group must contain picture and source audio: ${id}`);
			continue;
		}
		if (
			group.some(
				(c) =>
					c.mediaId !== first.mediaId ||
					c.sourceIn !== first.sourceIn ||
					c.sourceOut !== first.sourceOut ||
					c.timelineStart !== first.timelineStart ||
					c.duration !== first.duration,
			)
		)
			fail(`Linked audio is out of sync: ${id}`);
	}
	for (const track of doc.tracks) {
		const clips = doc.clips
			.filter((c) => c.trackId === track.id)
			.sort((a, b) => a.timelineStart - b.timelineStart);
		for (let i = 1; i < clips.length; i++) {
			const previous = clips[i - 1];
			const current = clips[i];
			if (previous && current && previous.timelineStart + previous.duration > current.timelineStart)
				fail(`Overlapping occurrences: ${previous.id}, ${current.id}`);
		}
	}
	if (issues.length) throw new SequenceValidationError(issues);
	return freeze(doc);
}

function groupFor(doc: SequenceDocument, id: string): ClipPlacement[] {
	const clip = doc.clips.find((c) => c.id === id);
	if (!clip) throw new SequenceValidationError([`Unknown occurrence: ${id}`]);
	return doc.clips.filter(
		(c) => c.id === id || (clip.linkedGroupId !== null && c.linkedGroupId === clip.linkedGroupId),
	);
}
/** Ripple affects the edited track and linked picture/audio, not independent music. */
function ripple(
	doc: SequenceDocument,
	affected: ClipPlacement[],
	boundary: number,
	delta: number,
	excluded: Set<string>,
): void {
	const track = doc.tracks.find((t) => t.id === affected[0]?.trackId);
	const tracks = new Set(
		doc.tracks
			.filter((t) => (track?.role === "independent" ? t.id === track.id : t.role !== "independent"))
			.map((t) => t.id),
	);
	for (const clip of doc.clips) {
		if (excluded.has(clip.id) || !tracks.has(clip.trackId)) continue;
		if (clip.timelineStart < boundary && clip.timelineStart + clip.duration > boundary)
			throw new SequenceValidationError([`Ripple crosses occurrence ${clip.id}; split it explicitly`]);
		if (clip.timelineStart >= boundary) clip.timelineStart += delta;
	}
}
/** Each operation is atomic and must leave a valid sequence. Caller supplies stable IDs for inserts/splits. */
export function applyEdits(
	document: SequenceDocument,
	operations: readonly EditOperation[],
	media: MediaCollection,
): SequenceDocument {
	let snapshot = validateSequence(document, media);
	const usedIds = new Set(snapshot.clips.map((c) => c.id));
	const parsed = z.array(EditOperationSchema).max(1000).parse(operations);
	for (const operation of parsed) {
		if (operation.type === "restore") {
			snapshot = validateSequence(operation.document, media);
			for (const clip of snapshot.clips) usedIds.add(clip.id);
			continue;
		}
		const doc = structuredClone(snapshot);
		if (operation.type === "graphics") doc.graphics = operation.layers;
		else if (operation.type === "insert") {
			const clips = operation.clips.map((c) => ClipPlacementSchema.parse(c));
			for (const clip of clips) {
				if (usedIds.has(clip.id))
					throw new SequenceValidationError([`Occurrence ID cannot be reused: ${clip.id}`]);
				usedIds.add(clip.id);
			}
			if (operation.mode === "ripple") {
				const first = clips[0];
				if (
					!first ||
					clips.some((c) => c.timelineStart !== first.timelineStart || c.duration !== first.duration)
				)
					throw new SequenceValidationError(["A ripple insert must be one occurrence or synchronized group"]);
				ripple(doc, clips, first.timelineStart, first.duration, new Set());
			}
			doc.clips.push(...clips);
		} else {
			const group = groupFor(doc, operation.clipId);
			const first = group.find((c) => c.id === operation.clipId);
			if (!first) throw new SequenceValidationError(["Missing occurrence"]);
			const ids = new Set(group.map((c) => c.id));
			const asset = media.find((m) => m.id === first.mediaId);
			if (!asset) throw new SequenceValidationError(["Missing original"]);
			const end = first.timelineStart + first.duration;
			switch (operation.type) {
				case "gain": {
					const audio = group.filter((c) => doc.tracks.find((t) => t.id === c.trackId)?.kind === "audio");
					if (!audio.length) throw new SequenceValidationError(["Occurrence has no audio gain"]);
					for (const clip of audio) clip.gainDb = operation.gainDb;
					break;
				}
				case "remove":
					doc.clips = doc.clips.filter((c) => !ids.has(c.id));
					if (operation.mode === "ripple") ripple(doc, group, end, -first.duration, ids);
					break;
				case "move":
					if (operation.mode === "ripple") {
						ripple(doc, group, end, -first.duration, ids);
						ripple(doc, group, operation.timelineStart, first.duration, ids);
					}
					for (const clip of group) clip.timelineStart = operation.timelineStart;
					break;
				case "trim": {
					const duration = rangeDuration(
						operation.sourceIn,
						operation.sourceOut,
						asset.frameRate,
						doc.frameRate,
					);
					const startDelta =
						operation.mode === "preserve"
							? convertFrames(operation.sourceIn, asset.frameRate, doc.frameRate) -
								convertFrames(first.sourceIn, asset.frameRate, doc.frameRate)
							: 0;
					if (operation.mode === "ripple") ripple(doc, group, end, duration - first.duration, ids);
					for (const clip of group) {
						clip.timelineStart += startDelta;
						clip.sourceIn = operation.sourceIn;
						clip.sourceOut = operation.sourceOut;
						clip.duration = duration;
					}
					break;
				}
				case "split": {
					if (operation.at <= first.timelineStart || operation.at >= end)
						throw new SequenceValidationError(["Split must be inside the occurrence"]);
					const source = convertFrames(
						convertFrames(first.sourceIn, asset.frameRate, doc.frameRate) +
							operation.at -
							first.timelineStart,
						doc.frameRate,
						asset.frameRate,
					);
					if (
						rangeDuration(first.sourceIn, source, asset.frameRate, doc.frameRate) !==
						operation.at - first.timelineStart
					)
						throw new SequenceValidationError(["Split is not representable at the source rate"]);
					if (
						(first.linkedGroupId !== null) !== (operation.rightLinkedGroupId !== null) ||
						(operation.rightLinkedGroupId === first.linkedGroupId && first.linkedGroupId !== null)
					)
						throw new SequenceValidationError(["Split needs a new linked group ID"]);
					for (const clip of group) {
						const rightId = operation.rightIds[clip.id];
						if (!rightId) throw new SequenceValidationError([`Missing right occurrence ID for ${clip.id}`]);
						if (usedIds.has(rightId))
							throw new SequenceValidationError([`Occurrence ID cannot be reused: ${rightId}`]);
						usedIds.add(rightId);
						doc.clips.push({
							...clip,
							id: rightId,
							linkedGroupId: operation.rightLinkedGroupId,
							sourceIn: source,
							timelineStart: operation.at,
							duration: end - operation.at,
						});
						clip.sourceOut = source;
						clip.duration = operation.at - clip.timelineStart;
					}
					break;
				}
			}
		}
		snapshot = validateSequence(doc, media);
	}
	return snapshot;
}

export type StaleRange = { occurrenceId: string; sourceIn: number; sourceOut: number };
export type MappedRange =
	| { status: "mapped"; occurrenceId: string; timelineStart: number; duration: number }
	| { status: "conflict"; reason: string };
/** Never infer identity from a filename or another use of the same media. */
export function mapStaleRange(
	original: SequenceDocument,
	current: SequenceDocument,
	range: StaleRange,
	media: MediaCollection,
): MappedRange {
	validateSequence(original, media);
	validateSequence(current, media);
	const before = original.clips.find((c) => c.id === range.occurrenceId);
	const after = current.clips.find((c) => c.id === range.occurrenceId);
	if (
		!Number.isSafeInteger(range.sourceIn) ||
		!Number.isSafeInteger(range.sourceOut) ||
		!before ||
		range.sourceIn < before.sourceIn ||
		range.sourceOut > before.sourceOut ||
		range.sourceOut <= range.sourceIn
	)
		return { status: "conflict", reason: "Range does not belong to the original occurrence" };
	if (
		!after ||
		before.mediaId !== after.mediaId ||
		before.fingerprint !== after.fingerprint ||
		before.streamIndex !== after.streamIndex ||
		before.trackId !== after.trackId ||
		before.linkedGroupId !== after.linkedGroupId ||
		after.sourceIn > range.sourceIn ||
		after.sourceOut < range.sourceOut
	)
		return {
			status: "conflict",
			reason: "Occurrence was removed, replaced, split or trimmed across the requested range",
		};
	const asset = media.find((m) => m.id === after.mediaId);
	if (!asset) return { status: "conflict", reason: "Original is unavailable" };
	return {
		status: "mapped",
		occurrenceId: after.id,
		timelineStart:
			after.timelineStart + rangeDuration(after.sourceIn, range.sourceIn, asset.frameRate, current.frameRate),
		duration: rangeDuration(range.sourceIn, range.sourceOut, asset.frameRate, current.frameRate),
	};
}

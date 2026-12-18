import { describe, expect, it } from "vitest";
import type { MediaDescriptor, SequenceDocument } from "./schema.ts";
import { applyEdits, mapStaleRange, validateSequence } from "./sequence.ts";
import { fixture, media, placement, rate } from "./test-fixtures.ts";
import { convertFrames, framesToSamples, rangeDuration, timecodeFrames } from "./time.ts";

const find = (doc: SequenceDocument, id: string) => {
	const clip = doc.clips.find((c) => c.id === id);
	if (!clip) throw new Error(id);
	return clip;
};

describe("immutable sequence", () => {
	it("edits timed overlays independently of picture and rejects invalid graphics", () => {
		const original = fixture();
		const layer = {
			startFrame: 12,
			endFrame: 24,
			motion: "fade" as const,
			elements: [{ kind: "rect" as const, x: 0.1, y: 0.5, width: 0.3, height: 0.1, color: "#441122" }],
		};
		const changed = applyEdits(original, [{ type: "graphics", layers: [layer] }], media);
		expect(changed.clips).toEqual(original.clips);
		expect(changed.graphics).toEqual([layer]);
		expect(original.graphics).toBeUndefined();
		expect(applyEdits(changed, [{ type: "graphics", layers: [] }], media).graphics).toEqual([]);
		for (const invalid of [
			{ endFrame: 12 },
			{ endFrame: 99999 },
			{ elements: [{ ...layer.elements[0], x: 0.9 }] },
			{ elements: [{ ...layer.elements[0], color: "url(file:///test)" }] },
			{ elements: [{ ...layer.elements[0], script: "external" }] },
		]) {
			expect(() => validateSequence({ ...original, graphics: [{ ...layer, ...invalid }] }, media)).toThrow();
		}
	});
	it("reopens A–B–A, preserves gap/music, shortens only second A and restores as a fresh snapshot", () => {
		const original = fixture();
		const saved = validateSequence(JSON.parse(JSON.stringify(original)), media);
		const changed = applyEdits(
			saved,
			[{ type: "trim", clipId: "a2", sourceIn: 120, sourceOut: 144, mode: "preserve" }],
			media,
		);
		expect(find(changed, "a2").duration).toBe(24);
		expect(find(changed, "a2-audio").duration).toBe(24);
		expect(find(changed, "a1")).toEqual(find(saved, "a1"));
		expect(find(changed, "music")).toEqual(find(saved, "music"));
		expect(find(saved, "a2").sourceOut).toBe(168);
		expect(media[0]?.durationFrames).toBe(2400);
		const restored = applyEdits(changed, [{ type: "restore", document: saved }], media);
		expect(restored).toEqual(saved);
		expect(restored).not.toBe(saved);
		expect(Object.isFrozen(restored.clips[0])).toBe(true);
		expect(Object.isFrozen(original)).toBe(false);
	});
	it("preserve trim-in leaves a leading gap; ripple trim-in closes it", () => {
		const preserved = applyEdits(
			fixture(),
			[{ type: "trim", clipId: "a1", sourceIn: 48, sourceOut: 72, mode: "preserve" }],
			media,
		);
		expect(find(preserved, "a1")).toMatchObject({ timelineStart: 24, duration: 24 });
		expect(find(preserved, "a1-audio").timelineStart).toBe(24);
		expect(find(preserved, "b").timelineStart).toBe(48);
		const rippled = applyEdits(
			fixture(),
			[{ type: "trim", clipId: "a1", sourceIn: 48, sourceOut: 72, mode: "ripple" }],
			media,
		);
		expect(find(rippled, "a1").timelineStart).toBe(0);
		expect(find(rippled, "b").timelineStart).toBe(24);
	});

	it("replaces picture while preserving continuous detached dialogue and music", () => {
		const original = fixture();
		const changed = applyEdits(
			original,
			[
				{ type: "remove", clipId: "a1", mode: "preserve" },
				{
					type: "insert",
					mode: "preserve",
					clips: [placement("cutaway", "B", 0, 60, 0), placement("dialogue", "A", 24, 72, 0, "A1")],
				},
			],
			media,
		);
		expect(find(changed, "dialogue")).toMatchObject({
			sourceIn: 24,
			sourceOut: 72,
			timelineStart: 0,
			duration: 48,
		});
		expect(find(changed, "music")).toEqual(find(original, "music"));
		expect(() =>
			applyEdits(
				original,
				[
					{ type: "remove", clipId: "b", mode: "preserve" },
					{ type: "insert", mode: "preserve", clips: [placement("b", "A", 0, 48, 48)] },
				],
				media,
			),
		).toThrow(/cannot be reused/);
	});

	it("splits linked occurrences into distinct stable IDs and groups", () => {
		const split = applyEdits(
			fixture(),
			[
				{
					type: "split",
					clipId: "a1",
					at: 24,
					rightIds: { a1: "a1-right", "a1-audio": "audio-right" },
					rightLinkedGroupId: "sync-right",
				},
			],
			media,
		);
		expect(find(split, "a1").sourceOut).toBe(48);
		expect(find(split, "a1-right")).toMatchObject({
			sourceIn: 48,
			sourceOut: 72,
			timelineStart: 24,
			duration: 24,
		});
		expect(find(split, "audio-right").linkedGroupId).toBe("sync-right");
		expect(() =>
			applyEdits(
				fixture(),
				[{ type: "split", clipId: "a1", at: 24, rightIds: { a1: "a1" }, rightLinkedGroupId: "sync-a1" }],
				media,
			),
		).toThrow();
	});
	it("ripple remove closes picture and linked tracks without moving independent music", () => {
		const changed = applyEdits(fixture(), [{ type: "remove", clipId: "b", mode: "ripple" }], media);
		expect(find(changed, "a2").timelineStart).toBe(72);
		expect(find(changed, "a2-audio").timelineStart).toBe(72);
		expect(find(changed, "music").timelineStart).toBe(0);
		const preserved = applyEdits(fixture(), [{ type: "remove", clipId: "b", mode: "preserve" }], media);
		expect(find(preserved, "a2").timelineStart).toBe(120);
	});
	it("ripple trims shift downstream linked tracks by the boundary delta", () => {
		const changed = applyEdits(
			fixture(),
			[{ type: "trim", clipId: "a1", sourceIn: 24, sourceOut: 48, mode: "ripple" }],
			media,
		);
		expect(find(changed, "b").timelineStart).toBe(24);
		expect(find(changed, "a2").timelineStart).toBe(96);
		expect(find(changed, "a2-audio").timelineStart).toBe(96);
	});
	it("inserts and moves explicitly, rejects overlap, and sets audio gain only", () => {
		const original = fixture();
		const insert = applyEdits(
			original,
			[{ type: "insert", clips: [placement("new", "B", 0, 30, 96)], mode: "preserve" }],
			media,
		);
		expect(find(insert, "new").duration).toBe(24);
		const moved = applyEdits(
			original,
			[
				{ type: "move", clipId: "a2", timelineStart: 144, mode: "preserve" },
				{ type: "gain", clipId: "a2", gainDb: -6 },
			],
			media,
		);
		expect(find(moved, "a2-audio")).toMatchObject({ timelineStart: 144, gainDb: -6 });
		expect(find(moved, "a2").gainDb).toBe(0);
		expect(() =>
			applyEdits(original, [{ type: "move", clipId: "a2", timelineStart: 24, mode: "preserve" }], media),
		).toThrow(/Overlapping/);
		expect(() => applyEdits(original, [{ type: "gain", clipId: "b", gainDb: -6 }], media)).toThrow(
			/no audio/,
		);
		expect(fixture()).toEqual(original);
	});
	it("ripple inserts and moves keep destination coordinates in the resulting timeline", () => {
		const inserted = applyEdits(
			fixture(),
			[{ type: "insert", clips: [placement("new", "B", 0, 30, 48)], mode: "ripple" }],
			media,
		);
		expect(find(inserted, "b").timelineStart).toBe(72);
		expect(find(inserted, "a2-audio").timelineStart).toBe(144);
		const moved = applyEdits(
			fixture(),
			[{ type: "move", clipId: "b", timelineStart: 0, mode: "ripple" }],
			media,
		);
		expect(find(moved, "a1").timelineStart).toBe(48);
		expect(find(moved, "a1-audio").timelineStart).toBe(48);
		expect(find(moved, "b").timelineStart).toBe(0);
	});
	it("fails atomic batches, invalid IDs, source limits, fingerprints, unsupported effects and overlaps", () => {
		const original = fixture();
		expect(() =>
			applyEdits(
				original,
				[
					{ type: "remove", clipId: "b", mode: "preserve" },
					{ type: "remove", clipId: "absent", mode: "preserve" },
				],
				media,
			),
		).toThrow(/Unknown occurrence/);
		expect(find(original, "b")).toBeDefined();
		expect(() =>
			applyEdits(
				original,
				[{ type: "trim", clipId: "a2", sourceIn: 0, sourceOut: 5000, mode: "preserve" }],
				media,
			),
		).toThrow(/bounds/);
		expect(() => validateSequence({ ...original, effects: ["dissolve"] }, media)).toThrow();
		const bad = fixture();
		find(bad, "a1").fingerprint = "wrong";
		expect(() => validateSequence(bad, media)).toThrow(/Changed original/);
		expect(() => validateSequence(original, [...media, media[0] as MediaDescriptor])).toThrow(
			/Duplicate media/,
		);
	});
	it("rejects orphaned or unsynchronized linked groups", () => {
		const doc = fixture();
		find(doc, "a1-audio").timelineStart = 1;
		expect(() => validateSequence(doc, media)).toThrow(/out of sync/);
		const orphan = fixture();
		orphan.clips = orphan.clips.filter((c) => c.id !== "a1");
		expect(() => validateSequence(orphan, media)).toThrow(/picture and source audio/);
	});
});

describe("rational boundaries and timecode", () => {
	it("does not accumulate mixed-rate rounding", () => {
		const source = { numerator: 30000, denominator: 1001 };
		const sequence = { numerator: 24000, denominator: 1001 };
		let total = 0;
		for (let i = 0; i < 30000; i++) total += rangeDuration(i, i + 1, source, sequence);
		expect(total).toBe(24000);
		expect(convertFrames(30000, source, sequence)).toBe(total);
		expect(framesToSamples(24000, sequence, 48000)).toBe(48048000);
	});
	it("validates nonzero and drop-frame metadata independently of elapsed time", () => {
		expect(timecodeFrames("01:00:00:00", rate)).toBe(86400);
		expect(timecodeFrames("01:00:00;00", { numerator: 30000, denominator: 1001 })).toBe(107892);
		expect(() => timecodeFrames("00:01:00;00", { numerator: 30000, denominator: 1001 })).toThrow();
		expect(() => timecodeFrames("00:00:00;00", rate)).toThrow(/Drop-frame/);
	});
	it("rejects unsafe arithmetic and fractional frames", () => {
		expect(() => convertFrames(0.5, rate, rate)).toThrow();
		expect(() => convertFrames(Number.MAX_SAFE_INTEGER, rate, { numerator: 48000, denominator: 1 })).toThrow(
			/safe integer/,
		);
	});
});

describe("stale range mapping", () => {
	it("maps a moved occurrence by source frames, never the other A", () => {
		const original = fixture();
		const current = applyEdits(
			original,
			[{ type: "move", clipId: "a2", timelineStart: 144, mode: "preserve" }],
			media,
		);
		expect(
			mapStaleRange(original, current, { occurrenceId: "a2", sourceIn: 132, sourceOut: 144 }, media),
		).toEqual({ status: "mapped", occurrenceId: "a2", timelineStart: 156, duration: 12 });
	});
	it("requires clarification for removed, trimmed, or split targets", () => {
		const original = fixture();
		const range = { occurrenceId: "a2", sourceIn: 132, sourceOut: 156 };
		for (const operations of [
			[{ type: "remove", clipId: "a2", mode: "preserve" }] as const,
			[{ type: "trim", clipId: "a2", sourceIn: 120, sourceOut: 144, mode: "preserve" }] as const,
		])
			expect(mapStaleRange(original, applyEdits(original, operations, media), range, media).status).toBe(
				"conflict",
			);
		expect(mapStaleRange(original, original, { ...range, sourceIn: 0 }, media).status).toBe("conflict");
	});
});

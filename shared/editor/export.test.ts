import { describe, expect, it } from "vitest";
import { type OriginalAvailability, preflightExport, writeOtio } from "./export.ts";
import { applyEdits } from "./sequence.ts";
import { fixture, media } from "./test-fixtures.ts";
import { rangeDuration } from "./time.ts";

const originals: OriginalAvailability[] = media.map((m) => ({
	mediaId: m.id,
	fingerprint: m.fingerprint,
	status: "verified",
	sizeBytes: 1000,
	downloadAllowed: true,
}));
const options = { name: "A–B–A with music", portable: true };
type Time = { value: number; rate: number };
type Item = {
	OTIO_SCHEMA: string;
	source_range: { start_time: Time; duration: Time };
	metadata: { kinema?: { occurrenceId: string; sourceIn: number; sourceOut: number } };
	media_references?: {
		DEFAULT_MEDIA: { target_url: string; available_range: { start_time: Time; duration: Time } };
	};
};
type Timeline = {
	global_start_time: Time;
	tracks: { children: { kind: string; name: string; children: Item[] }[] };
};

describe("editable OTIO export", () => {
	it("serializes repeated occurrences, gaps, separate linked audio/music and full originals", () => {
		const doc = fixture();
		const exported = writeOtio(doc, media, originals, options);
		const timeline: Timeline = JSON.parse(JSON.stringify(exported.timeline));
		expect(timeline.global_start_time).toMatchObject({ value: 86400, rate: 24 });
		expect(timeline.tracks.children.map((t) => t.kind)).toEqual(["Video", "Audio", "Audio"]);
		// Read serialized timings independently: an OTIO Track concatenates its children's durations.
		for (const track of timeline.tracks.children) {
			let seconds = 0;
			for (const item of track.children) {
				const duration = item.source_range.duration.value / item.source_range.duration.rate;
				if (item.OTIO_SCHEMA === "Clip.2") {
					const placement = doc.clips.find((c) => c.id === item.metadata.kinema?.occurrenceId);
					expect(placement).toBeDefined();
					expect(seconds * 24).toBe(placement?.timelineStart);
					expect(duration * 24).toBe(placement?.duration);
					const reference = item.media_references?.DEFAULT_MEDIA;
					expect(reference).toBeDefined();
					const origin = reference?.available_range.start_time.value ?? 0;
					expect(item.source_range.start_time.value - origin).toBe(placement?.sourceIn);
					expect(item.source_range.start_time.value - origin + item.source_range.duration.value).toBe(
						placement?.sourceOut,
					);
				}
				seconds += duration;
			}
			expect(seconds).toBe(8);
		}
		const picture = timeline.tracks.children[0]?.children;
		expect(
			picture?.filter((c) => c.OTIO_SCHEMA === "Clip.2").map((c) => c.metadata.kinema?.occurrenceId),
		).toEqual(["a1", "b", "a2"]);
		expect(
			picture?.filter((c) => c.OTIO_SCHEMA === "Gap.1").map((c) => c.source_range.duration.value),
		).toEqual([24, 24]);
		const a = picture?.[0];
		expect(a?.source_range.start_time.value).toBe(86424);
		expect(a?.media_references?.DEFAULT_MEDIA.available_range.duration.value).toBe(2400);
		expect(exported.manifest).toHaveLength(3);
		expect(exported.preflight.totalBytes).toBe(3000);
		expect(new Set(exported.manifest.map((m) => m.packagePath)).size).toBe(3);
		expect(exported.manifest.every((m) => m.fullOriginal)).toBe(true);
		expect(a?.media_references?.DEFAULT_MEDIA.target_url).toContain("%20");
	});
	it("requires explicit omission of nonportable gain and never flattens audio", () => {
		const doc = applyEdits(fixture(), [{ type: "gain", clipId: "music", gainDb: -12 }], media);
		expect(preflightExport(doc, media, originals, options).ready).toBe(false);
		expect(() => writeOtio(doc, media, originals, options)).toThrow(/gain/);
		const exported = writeOtio(doc, media, originals, { ...options, omitAudioGain: true });
		expect(exported.preflight.ready).toBe(true);
		expect(exported.preflight.issues.some((i) => i.code === "audio-gain")).toBe(true);
	});
	it("blocks missing, replaced, ambiguous and forbidden originals", () => {
		expect(preflightExport(fixture(), media, originals.slice(1), options).ready).toBe(false);
		for (const patch of [
			{ status: "missing" as const },
			{ fingerprint: "wrong" },
			{ status: "ambiguous" as const },
			{ downloadAllowed: false },
		]) {
			const changed = originals.map((m, i) => (i === 0 ? { ...m, ...patch } : m));
			expect(preflightExport(fixture(), media, changed, options).ready).toBe(false);
		}
		expect(
			preflightExport(fixture(), media, [...originals, originals[0] as OriginalAvailability], options).ready,
		).toBe(false);
		expect(
			preflightExport(
				fixture(),
				media,
				originals.map((m) => ({ ...m, downloadAllowed: false })),
				{ ...options, portable: false },
			).ready,
		).toBe(true);
	});
	it("blocks VFR and rounded mixed-rate timing instead of changing the cut", () => {
		expect(
			preflightExport(
				fixture(),
				media.map((m) => ({ ...m, variableFrameRate: true })),
				originals,
				options,
			).issues.some((i) => i.code === "variable-frame-rate"),
		).toBe(true);
		const doc = fixture();
		const clip = doc.clips.find((c) => c.id === "b");
		if (!clip) throw new Error("fixture");
		clip.sourceOut = 89;
		clip.duration = rangeDuration(
			clip.sourceIn,
			clip.sourceOut,
			{ numerator: 30, denominator: 1 },
			doc.frameRate,
		);
		expect(
			preflightExport(doc, media, originals, options).issues.some((i) => i.code === "inexact-timing"),
		).toBe(true);
	});
	it("uses collision-safe escaped relative references, never remote URLs or host paths", () => {
		const renamed = media.map((m) => ({ ...m, filename: "../../Camera ?#.mov" }));
		const exported = writeOtio(fixture(), renamed, originals, { ...options, portable: false });
		expect(
			exported.manifest.every((m) => /^media\/[0-9a-f]+\/original\/Camera __\.mov$/.test(m.packagePath)),
		).toBe(true);
		expect(JSON.stringify(exported.timeline)).not.toContain('target_url":"/');
	});
	it("keeps drop-frame global metadata and source timecode", () => {
		const doc = fixture();
		doc.clips = [];
		doc.frameRate = { numerator: 30000, denominator: 1001 };
		doc.dropFrame = true;
		doc.startTimecode = "01:00:00;00";
		const exported = writeOtio(doc, media, originals, options);
		expect(exported.timeline.global_start_time).toMatchObject({ value: 107892, rate: 30000 / 1001 });
		expect(exported.timeline.metadata).toMatchObject({
			kinema: { dropFrame: true, frameRate: doc.frameRate },
		});
	});
});

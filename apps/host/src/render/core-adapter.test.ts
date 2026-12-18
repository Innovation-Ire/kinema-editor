import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, media } from "../../../../shared/editor/test-fixtures.ts";
import type { MediaRecord } from "../media/contracts.ts";
import { validateRenderSequence, writeRenderOtio } from "./core-adapter.ts";

const records: MediaRecord[] = media.map((m) => ({
	id: m.id,
	projectId: "p",
	fingerprint: m.fingerprint,
	filename: m.filename,
	contentType: "video/mp4",
	size: 100,
	path: `/private/${m.id}`,
	descriptor: m,
	probe: {
		duration: 100,
		variableFrameRate: false,
		streams: [
			...(m.hasVideo ? [{ index: 0, kind: "video" as const, codec: "h264" }] : []),
			...(m.hasAudio ? [{ index: m.hasVideo ? 1 : 0, kind: "audio" as const, codec: "aac" }] : []),
		],
	},
}));
const references = media.map((m) => ({ mediaId: m.id, targetUrl: `media/${m.fingerprint}.mov` }));
test("core adapter uses exactly the renderer's copied original paths for repeated clips and audio", () => {
	const timeline = JSON.parse(writeRenderOtio(fixture(), records, references));
	const clips = timeline.tracks.children.flatMap((t: { children: { OTIO_SCHEMA: string }[] }) =>
		t.children.filter((c) => c.OTIO_SCHEMA === "Clip.2"),
	);
	assert.equal(clips.length, 6);
	for (const clip of clips)
		assert.equal(
			clip.media_references.DEFAULT_MEDIA.target_url,
			references.find((r) => r.mediaId === clip.metadata.kinema.mediaId)?.targetUrl,
		);
	assert.equal(JSON.stringify(timeline).includes("/private"), false);
});
test("core adapter rejects missing, ambiguous, absolute and traversal references", () => {
	assert.throws(() => writeRenderOtio(fixture(), records, references.slice(1)), /Missing packaged/);
	assert.throws(
		() => writeRenderOtio(fixture(), records, [...references, required(references[0])]),
		/Ambiguous/,
	);
	for (const targetUrl of [
		"/private/source.mov",
		"https://host/source.mov",
		"media/../secret",
		"media/%2e%2e/secret",
		"media/a%2fb.mov",
	])
		assert.throws(() =>
			writeRenderOtio(
				fixture(),
				records,
				references.map((r) => ({ ...r, targetUrl })),
			),
		);
});
test("core adapter validates actual stream indices and requires explicit gain loss consent", () => {
	const doc = fixture();
	required(doc.clips[0]).streamIndex = 99;
	assert.throws(() => validateRenderSequence(doc, records), /stream identity/);
	const gain = fixture();
	required(gain.clips.find((c) => c.id === "music")).gainDb = -6;
	assert.throws(() => writeRenderOtio(gain, records, references), /gain/);
	assert.doesNotThrow(() => writeRenderOtio(gain, records, references, { omitAudioGain: true }));
});

function required<T>(value: T | undefined): T {
	assert.ok(value);
	return value;
}

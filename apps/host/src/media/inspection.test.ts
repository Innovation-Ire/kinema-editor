import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { MediaRecord, MediaRepository } from "./contracts.ts";
import { inspectionFrames, MediaService, parseLocalTranscript } from "./service.ts";

const record = {
	id: "media",
	projectId: "project",
	fingerprint: "hash",
	path: "/unused",
	descriptor: {
		durationFrames: 2400,
		frameRate: { numerator: 24, denominator: 1 },
		hasVideo: true,
		hasAudio: true,
	},
	probe: { duration: 100 },
} as MediaRecord;
test("targeted frames stay in requested half-open range and include adjacent frames", () => {
	const result = inspectionFrames(record, {
		startSeconds: 10,
		endSeconds: 11,
		sampleCount: 3,
		adjacentFrames: 1,
	});
	assert.deepEqual(result.frames, [240, 241, 251, 252, 253, 262, 263]);
	assert.equal(inspectionFrames(record).frames.length, 6);
	for (const options of [
		{ sampleCount: 13 },
		{ sampleCount: 12, adjacentFrames: 2 },
		{ startSeconds: 99, endSeconds: 101 },
		{ startSeconds: NaN },
		{ adjacentFrames: -1 },
	])
		assert.throws(() => inspectionFrames(record, options));
});
test("local transcript validates finite cues and offsets bounded source time", () => {
	assert.deepEqual(
		parseLocalTranscript({ segments: [{ start: 1, end: 4, text: " hello  world " }] }, 10, 13),
		[{ start: 11, end: 13, text: "hello world" }],
	);
	for (const value of [
		{},
		{ segments: [{ start: NaN, end: 4, text: "x" }] },
		{ segments: [{ start: 2, end: 1, text: "x" }] },
	])
		assert.throws(() => parseLocalTranscript(value, 0, 10));
});
async function fixture(configured = false) {
	const root = await mkdtemp(join(tmpdir(), "inspection-"));
	const executable = join(root, "whisper");
	const modelPath = join(root, "model.pt");
	await writeFile(
		executable,
		`#!/bin/sh\nwhile [ "$1" != "--output_dir" ]; do shift; done\nshift\nprintf '%s' '{"segments":[{"start":1,"end":2,"text":"local speech"}]}' > "$1/speech.json"\n`,
	);
	await chmod(executable, 0o700);
	await writeFile(modelPath, "fixture");
	const saved: unknown[] = [];
	const repository = {
		transcript: async () => null,
		putTranscript: async (...args: unknown[]) => {
			saved.push(args);
		},
	} as unknown as MediaRepository;
	const service = new MediaService({
		root,
		importRoots: [],
		repository,
		authorize: async () => {},
		run: async () => "",
		...(configured ? { transcription: { executable, modelPath } } : {}),
	});
	service.resolve = async () => record;
	return { service, root, saved, close: () => rm(root, { recursive: true, force: true }) };
}
test("transcription is explicitly unavailable when not configured or tool absent", async () => {
	const env = await fixture();
	try {
		assert.equal((await env.service.transcript({}, "project", "media", 0, 10)).status, "unavailable");
		env.service.options.transcription = {
			executable: "/not-installed/whisper",
			modelPath: "/missing/model.pt",
		};
		assert.equal((await env.service.transcript({}, "project", "media", 0, 10)).status, "unavailable");
	} finally {
		await env.close();
	}
});
test("configured local executable produces ranged speech without persisting partial transcript", async () => {
	const env = await fixture(true);
	try {
		assert.deepEqual(await env.service.transcript({}, "project", "media", 10, 20), {
			status: "ready",
			cues: [{ start: 11, end: 12, text: "local speech" }],
		});
		assert.equal(env.saved.length, 0);
		await env.service.transcript({}, "project", "media", 0, 100);
		assert.equal(env.saved.length, 1);
		assert.deepEqual(await readdir(join(env.root, "derived")), []);
		const abort = new AbortController();
		abort.abort();
		await assert.rejects(env.service.transcript({}, "project", "media", 0, 10, abort.signal));
	} finally {
		await env.close();
	}
});

test("inspection returns bounded targeted stills and explicit transcription availability", async () => {
	const env = await fixture();
	const times: number[] = [];
	env.service.thumbnail = async (_context, _project, _id, time) => {
		times.push(time);
		return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
	};
	try {
		const evidence = await env.service.inspect({}, "project", "media", {
			startSeconds: 10,
			endSeconds: 11,
			sampleCount: 2,
			adjacentFrames: 1,
		});
		assert.deepEqual(
			evidence.stills.map((s) => s.frame),
			[240, 241, 262, 263],
		);
		assert.equal(evidence.transcript.status, "unavailable");
		assert.equal(times.length, 4);
		env.service.thumbnail = async () =>
			new Response(new Uint8Array(1_500_001), { headers: { "content-type": "image/jpeg" } });
		await assert.rejects(env.service.inspect({}, "project", "media", { sampleCount: 1 }), /budget/);
	} finally {
		await env.close();
	}
});
